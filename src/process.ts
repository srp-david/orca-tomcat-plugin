import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { PANEL_LAUNCH_ENV, PROD_DATABASES_ENV, PROD_FINGERPRINTS_ENV, type ErpType } from "../plugin/src/contract.ts";
import { errorMessage, OtrError } from "./errors.ts";
import { isProcessAlive, type InstancePaths } from "./state.ts";

/** 더 이상 쓰지 않는 개발 DB 허용 목록 환경 변수. 이전 플러그인이 넘겨도 자식에는 닿지 않게 지운다. */
const LEGACY_DEV_DATABASES_ENV = "OTR_DEV_DATABASES";

const REMOVED_ENV = new Set([
  "ELECTRON_RUN_AS_NODE",
  "NODE_OPTIONS",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "JDK_JAVA_OPTIONS",
  "JAVA_HOME",
  "CLASSPATH",
  // DB 목록·패널 실행 표는 CLI만 읽는다. Gradle·Tomcat과 그 로그에 운영 호스트가 닿지 않게 한다.
  LEGACY_DEV_DATABASES_ENV,
  PROD_DATABASES_ENV,
  PROD_FINGERPRINTS_ENV,
  PANEL_LAUNCH_ENV,
]);

const DB_ENV = new Set([LEGACY_DEV_DATABASES_ENV, PROD_DATABASES_ENV, PROD_FINGERPRINTS_ENV, PANEL_LAUNCH_ENV]);

/** CLI가 띄우는 모든 보조 자식(소유권 점검 PowerShell 등)에는 DB 목록·운영 접속을 넘기지 않는다. */
export function withoutDbEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([name]) => !DB_ENV.has(name.toUpperCase())));
}

/** 부모(Orca·IDE)가 주입한 변수가 JVM에 프로파일러·디버거·스케줄러를 켜지 못하게 한다. */
export function cleanEnv(javaHome: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept = Object.entries(source).filter(([name]) => !REMOVED_ENV.has(name.toUpperCase()));
  return { ...Object.fromEntries(kept), JAVA_HOME: javaHome };
}

/**
 * 프로젝트마다 IntelliJ 실행 설정(.run/WEB.run.xml)과 같은 시스템 속성.
 * erp-gg와 erp-ggfac은 S-Framework 3.1.0(FrameworkListener, logback-${sfw.profile}),
 * erp-dcode는 S-Framework 1.0(FrameworkFilter, log4j)이라 -Dsfw.profile 없이 -Ddcode.role=web만 넣는다.
 */
export const PROJECT_JVM_PROPERTIES: Readonly<Record<ErpType, readonly string[]>> = {
  "erp-gg": ["-Dsfw.profile=local", "-Dgg.role=web"],
  "erp-ggfac": ["-Dsfw.profile=local", "-Dgg.role=web"],
  "erp-dcode": ["-Ddcode.role=web"],
};

export interface JvmOptions {
  erpType: ErpType;
  tomcatHome: string;
  paths: InstancePaths;
  instanceUuid: string;
  jdwpPort: number | null;
}

export function jvmArguments({ erpType, tomcatHome, paths, instanceUuid, jdwpPort }: JvmOptions): string[] {
  const bin = path.join(tomcatHome, "bin");
  return [
    "-Xms256m",
    "-Xmx1024m",
    "-XX:MaxMetaspaceSize=384m",
    "-Dfile.encoding=UTF-8",
    `-DWEBSQUARE_HOME=${paths.websquareHome}`,
    `-Dcatalina.home=${tomcatHome}`,
    `-Dcatalina.base=${paths.dir}`,
    `-Djava.io.tmpdir=${path.join(paths.dir, "temp")}`,
    `-Djava.util.logging.config.file=${path.join(paths.conf, "logging.properties")}`,
    "-Djava.util.logging.manager=org.apache.juli.ClassLoaderLogManager",
    ...PROJECT_JVM_PROPERTIES[erpType],
    `-Dotr.instance=${instanceUuid}`,
    // JDK 8은 주소 없이 포트만 주면 모든 인터페이스에 연다.
    ...(jdwpPort === null
      ? []
      : [`-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${jdwpPort}`]),
    "-classpath",
    [path.join(bin, "bootstrap.jar"), path.join(bin, "tomcat-juli.jar")].join(path.delimiter),
    "org.apache.catalina.startup.Bootstrap",
    "start",
  ];
}

export interface Launch {
  javaExe: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  paths: InstancePaths;
  detached: boolean;
}

export async function launchJvm({ javaExe, args, env, paths, detached }: Launch): Promise<ChildProcess & { pid: number }> {
  const out = fs.openSync(paths.stdoutLog, "a");
  const err = fs.openSync(paths.stderrLog, "a");
  try {
    const child = spawn(javaExe, args, {
      cwd: paths.dir,
      env,
      detached,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", out, err],
    });
    await once(child, "spawn");
    if (detached) child.unref();
    return child as ChildProcess & { pid: number };
  } catch (error) {
    throw new OtrError("JVM_EXITED", `Tomcat JVM을 시작하지 못했습니다: ${errorMessage(error)}`);
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
  }
}

export interface Snapshot {
  processes: { pid: number; executablePath: string | null; commandLine: string | null; createdAt: string | null }[];
  listeners: { address: string; port: number; pid: number }[];
}

const SNAPSHOT_TIMEOUT_MS = 60_000;

function snapshotScript(pids: number[]): string {
  const filter = ["Name='java.exe'", ...pids.map((pid) => `ProcessId=${pid}`)].join(" OR ");
  return `$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding $false
$processes=@(Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { @{
  pid=[int]$_.ProcessId; executablePath=$_.ExecutablePath; commandLine=$_.CommandLine
  createdAt=$(if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}else{$null}) } })
$listeners=@(Get-NetTCPConnection -State Listen | ForEach-Object { @{
  address=$_.LocalAddress; port=[int]$_.LocalPort; pid=[int]$_.OwningProcess } })
@{processes=$processes;listeners=$listeners} | ConvertTo-Json -Depth 4 -Compress`;
}

/** 여러 인스턴스를 한 번에 조회한다(PowerShell 기동 비용이 크다). 조회하지 못하면 null이다. */
export function takeSnapshot(pids: number[]): Promise<Snapshot | null> {
  const powershell = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return new Promise((resolve) => {
    execFile(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", snapshotScript(pids)],
      { timeout: SNAPSHOT_TIMEOUT_MS, windowsHide: true, shell: false, maxBuffer: 16 * 1024 * 1024, env: withoutDbEnv() },
      (error, stdout) => {
        if (error) return resolve(null);
        try {
          resolve(JSON.parse(stdout) as Snapshot);
        } catch {
          resolve(null);
        }
      },
    );
  });
}

/** Windows 따옴표·역슬래시 규칙. Node가 인용해 띄운 명령행을 되돌리는 범위만 다룬다. */
export function splitCommandLine(commandLine: string): string[] {
  const args: string[] = [];
  let current = "";
  let inQuotes = false;
  let started = false;
  for (let at = 0; at < commandLine.length; ) {
    const char = commandLine[at]!;
    if (char === "\\") {
      let count = 0;
      while (commandLine[at + count] === "\\") count++;
      at += count;
      started = true;
      if (commandLine[at] !== '"') {
        current += "\\".repeat(count);
      } else {
        current += "\\".repeat(Math.floor(count / 2));
        if (count % 2 === 1) {
          current += '"';
          at++;
        }
      }
    } else if (char === '"') {
      inQuotes = !inQuotes;
      started = true;
      at++;
    } else if (/\s/.test(char) && !inQuotes) {
      if (started) args.push(current);
      current = "";
      started = false;
      at++;
    } else {
      current += char;
      started = true;
      at++;
    }
  }
  if (started) args.push(current);
  return args;
}

export interface ExpectedProcess {
  pid: number | null;
  javaExe: string;
  instanceUuid: string;
  catalinaBase: string;
  shutdownPort: number;
}

export interface Ownership {
  verdict: "owned" | "gone" | "mismatch" | "unknown";
  pid: number | null;
  createdAt: string | null;
  shutdownListener: "ours" | "other" | "none";
  reasons: string[];
}

const samePath = (a: string, b: string) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

export function judgeOwnership(snapshot: Snapshot | null, expected: ExpectedProcess): Ownership {
  const result = (verdict: Ownership["verdict"], reasons: string[] = []): Ownership => ({
    verdict,
    pid: null,
    createdAt: null,
    shutdownListener: "none",
    reasons,
  });
  if (snapshot === null) return result("unknown", ["프로세스 정보를 조회하지 못함"]);

  const isInstance = (commandLine: string | null) =>
    commandLine !== null && splitCommandLine(commandLine).includes(`-Dotr.instance=${expected.instanceUuid}`);
  const found = snapshot.processes.find((entry) =>
    expected.pid === null ? isInstance(entry.commandLine) : entry.pid === expected.pid,
  );
  if (found === undefined) return result("gone");
  if (found.executablePath === null || found.commandLine === null) {
    return result("unknown", ["프로세스의 실행 경로나 명령행을 읽을 권한이 없음"]);
  }

  const base = splitCommandLine(found.commandLine)
    .find((arg) => arg.startsWith("-Dcatalina.base="))
    ?.slice("-Dcatalina.base=".length);
  const reasons: string[] = [];
  if (!samePath(found.executablePath, expected.javaExe)) reasons.push("실행 파일이 다름");
  if (!isInstance(found.commandLine)) reasons.push("-Dotr.instance가 다름");
  if (base === undefined || !samePath(base, expected.catalinaBase)) reasons.push("-Dcatalina.base가 다름");
  if (reasons.length > 0) return result("mismatch", reasons);

  // 다른 프로세스가 0.0.0.0이나 ::로 같은 포트를 열면 루프백으로 보낸 토큰이 그쪽으로 갈 수 있다.
  const listeners = snapshot.listeners.filter((entry) => entry.port === expected.shutdownPort);
  const taken = listeners.some((entry) => entry.pid !== found.pid);
  const listening = listeners.some((entry) => entry.address === "127.0.0.1");
  return {
    verdict: "owned",
    pid: found.pid,
    createdAt: found.createdAt,
    shutdownListener: taken ? "other" : listening ? "ours" : "none",
    reasons: [],
  };
}

function sendShutdownToken(port: number, token: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => socket.end(`${token}\n`));
    socket.setTimeout(5_000, () => socket.destroy(new Error("shutdown 포트 응답 없음")));
    socket.resume();
    socket.once("error", reject);
    socket.once("close", () => resolve());
  });
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
  return true;
}

export interface StopRequest {
  expected: ExpectedProcess;
  token: string | null;
  force: boolean;
  timeoutMs: number;
  takeSnapshot?: (pids: number[]) => Promise<Snapshot | null>;
}

export interface StopOutcome {
  forced: boolean;
  alreadyGone: boolean;
}

const FORCED_EXIT_WAIT_MS = 10_000;

function mismatch(reasons: string[]): never {
  throw new OtrError("OWNERSHIP_MISMATCH", "기록된 PID가 이 인스턴스의 프로세스로 확인되지 않아 신호를 보내지 않았습니다.", {
    status: "stale",
    reasons,
  });
}

function unknown(reasons: string[]): never {
  throw new OtrError("OWNERSHIP_UNKNOWN", "프로세스 소유권을 확인하지 못해 신호를 보내지 않았습니다.", {
    status: "unknown",
    reasons,
  });
}

/** 신호를 보내기 전에 매번 소유권을 확인한다. 확인하지 못하면 force여도 아무것도 보내지 않는다. */
export async function stopProcess(request: StopRequest): Promise<StopOutcome> {
  const { expected, token, force, timeoutMs } = request;
  const query = request.takeSnapshot ?? takeSnapshot;
  const verify = async (): Promise<Ownership> => {
    const ownership = judgeOwnership(await query(expected.pid === null ? [] : [expected.pid]), expected);
    if (ownership.verdict === "mismatch") mismatch(ownership.reasons);
    if (ownership.verdict === "unknown") unknown(ownership.reasons);
    if (ownership.shutdownListener === "other") mismatch(["shutdown 포트를 다른 프로세스가 쥐고 있음"]);
    return ownership;
  };

  const ownership = await verify();
  if (ownership.verdict === "gone" || ownership.pid === null) return { forced: false, alreadyGone: true };
  const { pid } = ownership;
  if (ownership.shutdownListener !== "ours") unknown(["shutdown 포트가 열려 있지 않음"]);
  if (token === null) unknown(["shutdown 토큰이 없음"]);

  try {
    await sendShutdownToken(expected.shutdownPort, token);
  } catch (error) {
    if (!force && isProcessAlive(pid)) {
      throw new OtrError("STOP_TIMEOUT", `shutdown 신호를 보내지 못했습니다: ${errorMessage(error)}`, { pid });
    }
  }
  if (await waitForExit(pid, timeoutMs)) return { forced: false, alreadyGone: false };
  if (!force) {
    throw new OtrError(
      "STOP_TIMEOUT",
      `${Math.round(timeoutMs / 1000)}초 안에 종료되지 않았습니다. 자동으로 강제 종료하지 않습니다.`,
      { reason: "stop_timeout", pid },
    );
  }

  // Tomcat은 종료를 시작하면 shutdown 소켓부터 닫으므로, 여기서는 리스너가 없는 것까지 허용한다.
  const confirmed = await verify();
  if (confirmed.verdict === "gone") return { forced: false, alreadyGone: false };
  if (confirmed.createdAt === null || ownership.createdAt === null) unknown(["프로세스 생성 시각을 읽지 못함"]);
  if (confirmed.pid !== pid || confirmed.createdAt !== ownership.createdAt) mismatch(["프로세스가 바뀜"]);
  process.kill(pid, "SIGKILL");
  if (!(await waitForExit(pid, FORCED_EXIT_WAIT_MS))) {
    throw new OtrError("STOP_TIMEOUT", "강제 종료 후에도 프로세스가 남아 있습니다.", { reason: "stop_timeout", pid });
  }
  return { forced: true, alreadyGone: false };
}
