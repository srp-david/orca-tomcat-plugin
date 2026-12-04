import type { ChildProcess, SpawnOptions } from "node:child_process";
import { runnerArgs, type RunnerCommand } from "./allowlist.ts";
import { childEnv, type Env } from "./child-env.ts";
import type { CliLocation } from "./cli-locator.ts";

const MAX_STDOUT_BYTES = 1024 * 1024;

export type Spawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface RunnerExit {
  code: number | null;
  stdout: string | null;
  spawnError: string | null;
}

export type LaunchResult = { ok: true; exit: Promise<RunnerExit> } | { ok: false; code: string; message: string };

export interface RunnerClient {
  launch(command: RunnerCommand): LaunchResult;
}

export interface RunnerClientInput {
  locate(): CliLocation;
  spawn: Spawn;
  env: Env;
  home: string;
  /** worker가 state.json을 읽는 홈. CLI가 다른 홈을 고르지 않도록 그대로 넘긴다. */
  otrRoot: string;
}

/**
 * start·restart는 파이프를 잇지 않는다. worker가 먼저 끝나면 CLI가 진행 문구를 쓰다 EPIPE로 죽고 JVM만 남는다.
 * stop·sync는 일을 다 끝낸 뒤 결과 문서 하나만 stdout에 쓰므로 stdout만 잇는다.
 */
function pipesStdout({ kind }: RunnerCommand): boolean {
  return kind === "stop" || kind === "sync";
}

export function createRunnerClient({ locate, spawn, env, home, otrRoot }: RunnerClientInput): RunnerClient {
  return {
    launch(command) {
      const checked = runnerArgs(command);
      if (!checked.ok) return { ok: false, code: "REJECTED", message: checked.reason };
      const location = locate();
      if (!location.ok) return location;
      const exit = new Promise<RunnerExit>((resolve) => {
        const chunks: Buffer[] = [];
        const piped = pipesStdout(command);
        let size = 0;
        const done = (code: number | null, spawnError: string | null) =>
          resolve({ code, stdout: piped ? Buffer.concat(chunks).toString("utf8") : null, spawnError });
        try {
          const child = spawn(location.node, [location.cli, ...checked.args], {
            cwd: home,
            env: childEnv(env, home, { OTR_HOME: otrRoot }),
            detached: true,
            shell: false,
            windowsHide: true,
            stdio: piped ? ["ignore", "pipe", "ignore"] : "ignore",
          });
          child.on("error", (error) => done(null, error.message));
          child.on("close", (code) => done(code, null));
          child.stdout?.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size <= MAX_STDOUT_BYTES) chunks.push(chunk);
          });
          child.unref();
        } catch (error) {
          done(null, String(error));
        }
      });
      return { ok: true, exit };
    },
  };
}
