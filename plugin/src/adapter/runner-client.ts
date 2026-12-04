import type { ChildProcess, SpawnOptions } from "node:child_process";
import { isEnvelope, type Envelope } from "../contract.ts";
import { runnerArgs, type RunnerCommand } from "./allowlist.ts";
import { childEnv, type Env } from "./child-env.ts";
import type { CliLocation } from "./cli-locator.ts";

const MAX_STDOUT_BYTES = 1024 * 1024;
const DOCTOR_TIMEOUT_MS = 10_000;

export type Spawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface RunnerExit {
  code: number | null;
  stdout: string | null;
  spawnError: string | null;
  timedOut: boolean;
}

export interface Timers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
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
  clock: Timers;
}

export function parseEnvelope(stdout: string | null): Envelope | null {
  if (stdout === null) return null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    return isEnvelope(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * start·restart는 파이프를 잇지 않는다. worker가 먼저 끝나면 CLI가 진행 문구를 쓰다 EPIPE로 죽고 JVM만 남는다.
 * stop·sync·doctor는 일을 다 끝낸 뒤 결과 문서 하나만 stdout에 쓰므로 stdout만 잇는다.
 */
function pipesStdout({ kind }: RunnerCommand): boolean {
  return kind === "stop" || kind === "sync" || kind === "doctor";
}

/** doctor는 읽기만 하는 진단이라 기다릴 시간을 정해 두고, 넘기면 그 자식만 끝낸다. */
function timeoutOf({ kind }: RunnerCommand): number | null {
  return kind === "doctor" ? DOCTOR_TIMEOUT_MS : null;
}

export function createRunnerClient({ locate, spawn, env, home, otrRoot, clock }: RunnerClientInput): RunnerClient {
  return {
    launch(command) {
      const checked = runnerArgs(command);
      if (!checked.ok) return { ok: false, code: "REJECTED", message: checked.reason };
      const location = locate();
      if (!location.ok) return location;
      const exit = new Promise<RunnerExit>((resolve) => {
        const chunks: Buffer[] = [];
        const piped = pipesStdout(command);
        const timeoutMs = timeoutOf(command);
        let size = 0;
        let timer: unknown = null;
        let settled = false;
        const settle = (result: RunnerExit) => {
          if (settled) return;
          settled = true;
          clock.clearTimeout(timer);
          resolve(result);
        };
        const done = (code: number | null, spawnError: string | null) =>
          settle({ code, stdout: piped ? Buffer.concat(chunks).toString("utf8") : null, spawnError, timedOut: false });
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
          if (timeoutMs !== null) {
            timer = clock.setTimeout(() => {
              child.kill();
              settle({ code: null, stdout: null, spawnError: null, timedOut: true });
            }, timeoutMs);
          }
        } catch (error) {
          done(null, String(error));
        }
      });
      return { ok: true, exit };
    },
  };
}
