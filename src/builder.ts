import { spawn } from "node:child_process";
import fs from "node:fs";
import { errorMessage, OtrError } from "./errors.ts";
import { javaExe, type Config } from "./config.ts";
import { cleanEnv } from "./process.ts";
import { redact } from "./redact.ts";

const BUILD_TIMEOUT_MS = 300_000;

// Node는 shell 없이 .bat을 실행하지 못한다(EINVAL). gradlew.bat이 하는 일을 직접 한다.
export function gradleInvocation(gradleJdkHome: string, jdk8Home: string): { file: string; args: string[] } {
  return {
    file: javaExe(gradleJdkHome),
    args: [
      "-Dorg.gradle.appname=gradlew",
      "-jar",
      "gradle/wrapper/gradle-wrapper.jar",
      "classes",
      "--console=plain",
      `-Dorg.gradle.java.installations.paths=${jdk8Home}`,
    ],
  };
}

export interface GradleRun {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  logFile: string;
  timeoutMs: number;
  signal: AbortSignal;
}

function logTail(logFile: string): string[] {
  return fs.readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean).slice(-15).map((line) => redact(line));
}

/** 남아 있는 Gradle 데몬이 출력 핸들을 물 수 있어 파이프와 close를 쓰지 않고 파일과 exit으로 판정한다. */
export async function runGradle(run: GradleRun): Promise<void> {
  const log = fs.openSync(run.logFile, "w");
  const outcome = await new Promise<{ code: number | null } | "timeout" | Error>((resolve) => {
    // Windows에서는 실행할 수 없는 파일이면 spawn이 error 이벤트 대신 바로 던지기도 한다.
    const child = spawn(run.file, run.args, {
      cwd: run.cwd,
      env: run.env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", log, log],
    });
    const timer = setTimeout(() => {
      child.kill();
      resolve("timeout");
    }, run.timeoutMs);
    const abort = () => child.kill();
    run.signal.addEventListener("abort", abort, { once: true });
    const settle = (value: { code: number | null } | Error) => {
      clearTimeout(timer);
      run.signal.removeEventListener("abort", abort);
      resolve(value);
    };
    child.once("error", settle);
    child.once("exit", (code) => settle({ code }));
  })
    .catch((error: Error) => error)
    .finally(() => fs.closeSync(log));
  run.signal.throwIfAborted();
  if (outcome === "timeout") {
    throw new OtrError("BUILD_TIMEOUT", `빌드가 ${Math.round(run.timeoutMs / 1000)}초 안에 끝나지 않았습니다.`, {
      log: run.logFile,
    });
  }
  if (outcome instanceof Error) {
    throw new OtrError("BUILD_FAILED", `Gradle을 실행하지 못했습니다: ${errorMessage(outcome)}`);
  }
  if (outcome.code !== 0) {
    throw new OtrError("BUILD_FAILED", `빌드가 실패했습니다(종료 코드 ${outcome.code}).`, {
      log: run.logFile,
      tail: logTail(run.logFile),
    });
  }
}

export async function buildClasses(workspacePath: string, config: Config, logFile: string, signal: AbortSignal): Promise<void> {
  await runGradle({
    ...gradleInvocation(config.gradleJdkHome, config.jdk8Home),
    cwd: workspacePath,
    env: cleanEnv(config.gradleJdkHome),
    logFile,
    timeoutMs: BUILD_TIMEOUT_MS,
    signal,
  });
}
