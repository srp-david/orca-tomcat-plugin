import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type {
  DoctorData,
  ErrorInfo,
  InstanceState,
  InstanceStatus,
  Phase,
  StatusAllData,
  StatusData,
  SyncData,
} from "../plugin/src/contract.ts";
import { buildClasses } from "./builder.ts";
import { newShutdownToken, writeCatalinaBase } from "./catalina.ts";
import { javaExe, loadConfig, type Config } from "./config.ts";
import { guardDatabases, inspectSfwConf, resolveContextXml, type GuardReport } from "./db-guard.ts";
import { detectWorkspace, workspaceId, type Workspace } from "./detector.ts";
import { errorMessage, OtrError } from "./errors.ts";
import {
  CONTEXT_PATH,
  markLogs,
  probeResponds,
  readNewLogs,
  readProbe,
  UNGUARDED_WARNING,
  waitUntilReady,
  writeProbe,
} from "./health.ts";
import { allocatePorts, isPortFree } from "./ports.ts";
import {
  cleanEnv,
  judgeOwnership,
  jvmArguments,
  launchJvm,
  stopProcess,
  takeSnapshot,
  type ExpectedProcess,
  type Snapshot,
} from "./process.ts";
import { redact } from "./redact.ts";
import { assertManagedRoots, forceRealDirectory, removeLink, removeLinksIn } from "./managed-path.ts";
import { deploySfwConf, replaceClasses, stageWebsquareHome, syncLibs, syncWebapp } from "./staging.ts";
import {
  instancePaths,
  isLockHeld,
  isProcessAlive,
  listStates,
  readState,
  withInstanceLock,
  writeState,
  type InstancePaths,
} from "./state.ts";

export interface Runtime {
  home: string;
  dbHosts: readonly string[];
  progress: (message: string) => void;
}

export interface Result<T> {
  data: T;
  warnings: string[];
}

export interface StartOptions {
  workspace: string;
  port: number | "auto";
  debug: number | "auto" | "off";
  build: boolean;
  contextXml: string | null;
  timeoutMs: number;
  foreground: boolean;
}

export const DEFAULT_START_TIMEOUT_MS = 120_000;
export const DEFAULT_STOP_TIMEOUT_MS = 15_000;
const FAILED_START_CLEANUP_MS = 60_000;

/** state.json 계약에 없는 재기동·소유권 확인용 값. 비밀은 담지 않는다. */
interface LaunchRecord {
  javaExe: string;
  contextXml: string | null;
}

function readLaunchRecord(paths: InstancePaths): LaunchRecord | null {
  if (!fs.existsSync(paths.launchFile)) return null;
  const raw = JSON.parse(fs.readFileSync(paths.launchFile, "utf8")) as Record<string, unknown>;
  if (typeof raw.javaExe !== "string") return null;
  return { javaExe: raw.javaExe, contextXml: typeof raw.contextXml === "string" ? raw.contextXml : null };
}

function expectedProcess(home: string, state: InstanceState): ExpectedProcess {
  const paths = instancePaths(home, state.id);
  return {
    pid: state.pid,
    javaExe: readLaunchRecord(paths)?.javaExe ?? javaExe(loadConfig(home).jdk8Home),
    instanceUuid: state.instanceUuid,
    catalinaBase: paths.dir,
    shutdownPort: state.ports.shutdown,
  };
}

function readSfwConf(webappDir: string): Buffer {
  const file = path.join(webappDir, "WEB-INF", "config", "sfw_conf.xml");
  if (!fs.existsSync(file)) throw new OtrError("SFW_CONF_MISSING", "WEB-INF/config/sfw_conf.xml이 없습니다.");
  return fs.readFileSync(file);
}

const webappOf = (workspace: Workspace) => path.join(workspace.path, "src", "main", "webapp");

function inspectWorkspace(workspace: Workspace, config: Config, contextXml: string): GuardReport {
  return guardDatabases({
    contextXml: fs.readFileSync(contextXml),
    sfwConfXml: readSfwConf(webappOf(workspace)),
    allowed: config.allowedDevDatabases,
  });
}

function mayBeAlive(state: InstanceState): boolean {
  return state.pid === null ? state.status === "starting" : isProcessAlive(state.pid);
}

async function liveState(home: string, state: InstanceState, snapshot: Snapshot | null): Promise<InstanceState> {
  const offline = (status: InstanceStatus): InstanceState => ({ ...state, status, webReady: false });
  if (state.pid === null && state.status !== "starting") return offline(state.status);
  const paths = instancePaths(home, state.id);
  if (state.status === "starting" && isLockHeld(paths.lockFile)) return state;
  if (!mayBeAlive(state)) return offline("stale");

  const ownership = judgeOwnership(snapshot, expectedProcess(home, state));
  if (ownership.verdict === "unknown") return offline("unknown");
  if (ownership.verdict !== "owned") return offline("stale");

  const probe = readProbe(paths.app, state.instanceUuid);
  const webReady = probe !== null && (await probeResponds(state.ports.http, probe));
  const online: InstanceStatus = webReady ? "running" : state.status === "starting" ? "starting" : "degraded";
  const status = state.status === "failed" || state.status === "degraded" ? state.status : online;
  return { ...state, pid: ownership.pid, processCreatedAt: ownership.createdAt, status, webReady };
}

async function liveStates(home: string, states: InstanceState[]): Promise<InstanceState[]> {
  const asking = states.filter(mayBeAlive);
  const snapshot =
    asking.length === 0 ? null : await takeSnapshot(asking.flatMap((state) => (state.pid === null ? [] : [state.pid])));
  return Promise.all(states.map((state) => liveState(home, state, snapshot)));
}

async function assertNotRunning(home: string, state: InstanceState | null): Promise<void> {
  if (state === null || !mayBeAlive(state)) return;
  const snapshot = await takeSnapshot(state.pid === null ? [] : [state.pid]);
  const { verdict, pid } = judgeOwnership(snapshot, expectedProcess(home, state));
  if (verdict === "owned") {
    throw new OtrError("ALREADY_RUNNING", "이 워크트리의 Tomcat이 이미 실행 중입니다. 먼저 stop하거나 restart하세요.", {
      id: state.id,
      pid,
      url: state.url,
    });
  }
  if (verdict === "unknown") {
    throw new OtrError("OWNERSHIP_UNKNOWN", "이전 Tomcat이 끝났는지 확인하지 못해 시작하지 않았습니다.", {
      id: state.id,
      pid: state.pid,
    });
  }
}

function toErrorInfo(error: unknown, dbHosts: readonly string[]): ErrorInfo {
  return {
    code: error instanceof OtrError ? error.code : "INTERNAL",
    message: redact(errorMessage(error), dbHosts),
  };
}

function catalinaLog(paths: InstancePaths): string {
  const now = new Date();
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, "0"));
  return path.join(paths.logs, `catalina.${date.join("-")}.log`);
}

/** erp-gg의 로컬 로그는 root DEBUG라 계속 커지므로 직전 기동분 하나만 남긴다. */
function rotateLog(file: string): void {
  if (fs.existsSync(file)) fs.renameSync(file, `${file}.prev`);
}

interface PreparedStart {
  workspace: Workspace;
  config: Config;
  guard: GuardReport;
  options: StartOptions;
}

function prepareStart(runtime: Runtime, options: StartOptions): PreparedStart {
  const workspace = detectWorkspace(options.workspace);
  const explicit = options.contextXml === null ? null : path.resolve(options.contextXml);
  const contextXml = resolveContextXml(workspace.path, explicit);
  const config = loadConfig(runtime.home);
  return {
    workspace,
    config,
    guard: inspectWorkspace(workspace, config, contextXml),
    options: { ...options, contextXml: explicit },
  };
}

interface Started extends Result<InstanceState> {
  child: ChildProcess;
}

async function startLocked(
  runtime: Runtime,
  { workspace, config, guard, options }: PreparedStart,
  signal: AbortSignal,
): Promise<Started> {
  const { home, progress } = runtime;
  const paths = instancePaths(home, workspace.id);
  const previous = readState(home, workspace.id);
  await assertNotRunning(home, previous);

  const instanceUuid = randomUUID();
  const sessionCookieName = `JSESSIONID_${workspace.id}`;
  let state = await allocatePorts(
    { home, id: workspace.id, previous: previous?.ports ?? null, http: options.port, jdwp: options.debug },
    (ports) =>
      writeState(home, {
        schemaVersion: 1,
        id: workspace.id,
        instanceUuid,
        erpType: workspace.erpType,
        workspacePath: workspace.path,
        instanceDir: paths.dir,
        status: "starting",
        phase: "preparing",
        pid: null,
        processCreatedAt: null,
        ports,
        url: `http://127.0.0.1:${ports.http}${CONTEXT_PATH}/`,
        sessionCookieName,
        dbSummary: guard.dbSummary,
        webReady: false,
        dbConnectivity: "unverified",
        logs: { stdout: paths.stdoutLog, stderr: paths.stderrLog, catalina: catalinaLog(paths), build: paths.buildLog },
        updatedAt: "",
        lastError: null,
      }),
  );
  const { ports } = state;
  const update = (patch: Partial<InstanceState>) => {
    state = writeState(home, { ...state, ...patch });
  };
  // 배포 복사는 동기라 그동안 온 종료 신호가 밀려 있다. 이벤트 루프를 한 번 돌린 뒤 확인한다.
  const enter = async (phase: Phase, message: string) => {
    await setImmediate();
    signal.throwIfAborted();
    update({ phase });
    progress(message);
  };

  let launchedPid: number | null = null;
  try {
    removeLinksIn(paths.dir, forceRealDirectory(paths.dir, "logs"));
    removeLink(paths.dir, paths.launchFile);
    if (options.build) {
      await enter("building", "Gradle classes 빌드");
      await buildClasses(workspace.path, config, paths.buildLog, signal);
    }

    await enter("staging", "배포 파일 복사");
    syncWebapp(workspace.path, paths.app);
    deploySfwConf(paths.app, guard.sfwConf);
    syncLibs(workspace.path, paths.app);
    replaceClasses(workspace.path, paths.app, path.join(paths.dir, "work"));
    stageWebsquareHome(config.websquareHome, paths.websquareHome, path.join(paths.app, "upload"));
    writeCatalinaBase({
      paths,
      tomcatHome: config.tomcatHome,
      ports,
      shutdownToken: newShutdownToken(),
      sessionCookieName,
      resources: guard.resources,
    });
    const probe = writeProbe(paths.app, instanceUuid);
    const launch: LaunchRecord = { javaExe: javaExe(config.jdk8Home), contextXml: options.contextXml };
    fs.writeFileSync(paths.launchFile, JSON.stringify(launch));

    await enter("launching", "Tomcat JVM 기동");
    rotateLog(paths.stdoutLog);
    rotateLog(paths.stderrLog);
    const marks = markLogs(paths.logs);
    const child = await launchJvm({
      javaExe: launch.javaExe,
      args: jvmArguments({ tomcatHome: config.tomcatHome, paths, instanceUuid, jdwpPort: ports.jdwp }),
      env: cleanEnv(config.jdk8Home),
      paths,
      detached: !options.foreground,
    });
    launchedPid = child.pid;
    update({ pid: launchedPid });

    await enter("health", "준비 확인");
    const { degraded } = await waitUntilReady({
      httpPort: ports.http,
      probe,
      child,
      connections: guard.connections,
      dbHosts: runtime.dbHosts,
      readLogs: () => readNewLogs(paths.logs, marks),
      timeoutMs: options.timeoutMs,
      signal,
    });
    const ownership = judgeOwnership(await takeSnapshot([launchedPid]), expectedProcess(home, state));
    signal.throwIfAborted();
    if (ownership.verdict === "gone" || ownership.verdict === "mismatch") {
      throw new OtrError("JVM_EXITED", "준비 직후 Tomcat JVM이 사라졌습니다.");
    }
    if (ownership.verdict === "owned" && ownership.shutdownListener !== "ours") {
      throw new OtrError("PORT_CONFLICT", `shutdown 포트 ${ports.shutdown}을(를) 이 인스턴스가 열지 못했습니다.`);
    }
    const degradations = [...guard.warnings, ...degraded];
    update({
      status: degradations.length > 0 ? "degraded" : "running",
      phase: "ready",
      processCreatedAt: ownership.createdAt,
      webReady: true,
    });
    const unverified =
      ownership.verdict === "unknown" ? ["프로세스 생성 시각과 shutdown 포트 소유를 확인하지 못했습니다."] : [];
    return { data: state, warnings: [...degradations, ...unverified, UNGUARDED_WARNING], child };
  } catch (error) {
    const pid = launchedPid === null ? null : await cleanUpFailedStart(runtime, state, launchedPid);
    const lastError = toErrorInfo(error, runtime.dbHosts);
    const interrupted = lastError.code === "INTERRUPTED" && pid === null;
    update(interrupted ? { ...stoppedState(state), lastError } : { status: "failed", pid, webReady: false, lastError });
    throw error;
  }
}

/**
 * 실패한 기동의 JVM을 정상 종료로만 정리한다. 아직 뜨는 중이면 shutdown 포트가 열릴 때까지 다시 시도하고,
 * 그래도 남으면 PID를 돌려주어 stop이 다시 처리하게 한다.
 */
async function cleanUpFailedStart(runtime: Runtime, state: InstanceState, pid: number): Promise<number | null> {
  const deadline = Date.now() + FAILED_START_CLEANUP_MS;
  for (;;) {
    try {
      await stopProcess({
        expected: expectedProcess(runtime.home, state),
        token: readToken(runtime.home, state.id),
        force: false,
        timeoutMs: DEFAULT_STOP_TIMEOUT_MS,
      });
      return null;
    } catch (error) {
      if (!isProcessAlive(pid)) return null;
      const mayOpenLater = error instanceof OtrError && error.code === "OWNERSHIP_UNKNOWN";
      if (!mayOpenLater || Date.now() >= deadline) {
        runtime.progress(`실패한 기동의 JVM(PID ${pid})이 남아 있습니다. stop으로 다시 정리하세요.`);
        return pid;
      }
    }
  }
}

function readToken(home: string, id: string): string | null {
  const { secretFile } = instancePaths(home, id);
  return fs.existsSync(secretFile) ? fs.readFileSync(secretFile, "utf8") : null;
}

interface Interruption {
  signal: AbortSignal;
  dispose: () => void;
}

/** 어디서 멈출지는 signal을 보는 쪽이 정한다. */
function watchInterruption(): Interruption {
  const controller = new AbortController();
  const interrupt = () => controller.abort(new OtrError("INTERRUPTED", "종료 신호를 받아 기동을 중단했습니다."));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  return {
    signal: controller.signal,
    dispose: () => {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    },
  };
}

/**
 * 포그라운드에서는 잠금을 푼 뒤 JVM이 끝날 때까지 기다린다. 다른 터미널의 stop·status가 계속 동작해야 한다.
 * 준비 중 신호와 달리, stop이 실패하면(다른 명령이 잠금을 쥔 경우 등) 다음 신호로 다시 시도할 수 있다.
 */
async function attendForeground(runtime: Runtime, { data, child }: Started, startup: Interruption): Promise<void> {
  let stopping: Promise<unknown> | null = null;
  const interrupt = () => {
    if (stopping !== null) return;
    runtime.progress("종료 신호를 받아 Tomcat을 정상 종료합니다");
    stopping = stop(runtime, { id: data.id, force: false, timeoutMs: DEFAULT_STOP_TIMEOUT_MS })
      .catch((error: unknown) => runtime.progress(errorMessage(error)))
      .finally(() => {
        stopping = null;
      });
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  startup.dispose();
  try {
    if (startup.signal.aborted) interrupt();
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
    await stopping;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  const state = readState(runtime.home, data.id);
  if (state !== null && state.instanceUuid === data.instanceUuid && state.status !== "stopped") {
    writeState(runtime.home, stoppedState(state));
  }
}

export interface StartResult extends Result<InstanceState> {
  waitForJvmExit: (() => Promise<void>) | null;
}

export async function start(runtime: Runtime, options: StartOptions): Promise<StartResult> {
  const interruption = options.foreground ? watchInterruption() : null;
  try {
    const prepared = prepareStart(runtime, options);
    const signal = interruption?.signal ?? new AbortController().signal;
    const started = await withInstanceLock(runtime.home, prepared.workspace.id, () => startLocked(runtime, prepared, signal));
    return {
      data: started.data,
      warnings: started.warnings,
      waitForJvmExit: interruption === null ? null : () => attendForeground(runtime, started, interruption),
    };
  } catch (error) {
    interruption?.dispose();
    throw error;
  }
}

function stoppedState(state: InstanceState): InstanceState {
  return {
    ...state,
    status: "stopped",
    phase: "idle",
    pid: null,
    processCreatedAt: null,
    webReady: false,
    lastError: null,
  };
}

function stateAfterFailedStop(state: InstanceState, error: unknown, dbHosts: readonly string[]): InstanceState {
  const rejected = { ...state, lastError: toErrorInfo(error, dbHosts) };
  if (rejected.lastError.code === "OWNERSHIP_UNKNOWN") return { ...rejected, status: "unknown" };
  if (rejected.lastError.code !== "OWNERSHIP_MISMATCH") return rejected;
  return { ...rejected, status: "stale", webReady: false };
}

async function stopLocked(
  runtime: Runtime,
  state: InstanceState,
  options: { force: boolean; timeoutMs: number },
): Promise<Result<InstanceState>> {
  const { home } = runtime;
  const warnings: string[] = [];
  if (mayBeAlive(state)) {
    writeState(home, { ...state, phase: "stopping" });
    runtime.progress("Tomcat 정상 종료");
    try {
      const outcome = await stopProcess({
        expected: expectedProcess(home, state),
        token: readToken(home, state.id),
        ...options,
      });
      if (outcome.forced) warnings.push("정상 종료되지 않아 강제 종료했습니다.");
    } catch (error) {
      writeState(home, stateAfterFailedStop(state, error, runtime.dbHosts));
      throw error;
    }
  }
  for (const port of [state.ports.http, state.ports.shutdown]) {
    if (!(await isPortFree(port))) warnings.push(`포트 ${port}을(를) 다른 프로세스가 쓰고 있습니다.`);
  }
  return { data: writeState(home, stoppedState(state)), warnings };
}

export async function stop(
  runtime: Runtime,
  options: { id: string; force: boolean; timeoutMs: number },
): Promise<Result<InstanceState>> {
  const { home } = runtime;
  const load = () => {
    const state = readState(home, options.id);
    if (state === null) {
      throw new OtrError("INSTANCE_NOT_FOUND", "기동한 적 없는 인스턴스입니다.", { id: options.id });
    }
    return state;
  };
  assertManagedRoots(home, options.id);
  load();
  return withInstanceLock(home, options.id, () => stopLocked(runtime, load(), options));
}

export async function restart(
  runtime: Runtime,
  options: { workspace: string; build: boolean },
): Promise<Result<InstanceState>> {
  const { home } = runtime;
  const id = workspaceId(options.workspace);
  const paths = instancePaths(home, id);
  assertManagedRoots(home, id);
  // 새 설정이 차단 대상이면 실행 중인 서버를 끄기 전에 멈춘다.
  const prepared = prepareStart(runtime, {
    workspace: options.workspace,
    port: "auto",
    debug: readState(home, id)?.ports.jdwp ?? "off",
    build: options.build,
    contextXml: readLaunchRecord(paths)?.contextXml ?? null,
    timeoutMs: DEFAULT_START_TIMEOUT_MS,
    foreground: false,
  });
  return withInstanceLock(home, id, async () => {
    const state = readState(home, id);
    const stopWarnings =
      state === null || state.status === "stopped"
        ? []
        : (await stopLocked(runtime, state, { force: false, timeoutMs: DEFAULT_STOP_TIMEOUT_MS })).warnings;
    const { data, warnings } = await startLocked(runtime, prepared, new AbortController().signal);
    return { data, warnings: [...stopWarnings, ...warnings] };
  });
}

export async function status(runtime: Runtime, options: { workspace: string }): Promise<Result<StatusData>> {
  const id = workspaceId(options.workspace);
  const recorded = readState(runtime.home, id);
  if (recorded === null) return { data: { id, status: "stopped", instance: null }, warnings: [] };
  const [instance] = await liveStates(runtime.home, [recorded]);
  return { data: { id, status: instance!.status, instance: instance! }, warnings: [] };
}

export async function statusAll(runtime: Runtime): Promise<Result<StatusAllData>> {
  const { states, invalidIds } = listStates(runtime.home);
  return {
    data: { instances: await liveStates(runtime.home, states) },
    warnings: invalidIds.map((id) => `인스턴스 ${id}의 state.json이 v1 계약과 맞지 않아 건너뛰었습니다.`),
  };
}

export async function sync(runtime: Runtime, options: { workspace: string }): Promise<Result<SyncData>> {
  const workspace = detectWorkspace(options.workspace);
  const paths = instancePaths(runtime.home, workspace.id);
  assertManagedRoots(runtime.home, workspace.id);
  if (readState(runtime.home, workspace.id) === null) {
    throw new OtrError("INSTANCE_NOT_FOUND", "기동한 적 없는 워크트리입니다. 먼저 start하세요.", { id: workspace.id });
  }
  const config = loadConfig(runtime.home);
  return withInstanceLock(runtime.home, workspace.id, async () => {
    const sfwConf = inspectSfwConf(readSfwConf(webappOf(workspace)), config.allowedDevDatabases);
    const webapp = syncWebapp(workspace.path, paths.app);
    const conf = deploySfwConf(paths.app, sfwConf);
    return {
      data: {
        id: workspace.id,
        instanceDir: paths.dir,
        copied: webapp.copied + conf.copied,
        skipped: webapp.skipped + conf.skipped,
        removed: webapp.removed + conf.removed,
      },
      warnings: [],
    };
  });
}

export function doctor(runtime: Runtime, options: { workspace: string }): Result<DoctorData> {
  const workspace = detectWorkspace(options.workspace);
  const contextXml = resolveContextXml(workspace.path, null);
  const config = loadConfig(runtime.home);
  const guard = inspectWorkspace(workspace, config, contextXml);
  return {
    data: {
      id: workspace.id,
      workspacePath: workspace.path,
      erpType: workspace.erpType,
      checks: [
        { name: "workspace", ok: true, detail: workspace.erpType },
        { name: "config", ok: true, detail: path.join(runtime.home, "config.json") },
        { name: "context.xml", ok: true, detail: contextXml },
        { name: "db-guard", ok: true, detail: `활성 접속 ${guard.dbSummary.length}건 모두 DEV` },
      ],
      dbSummary: guard.dbSummary,
      dbConnectivity: "unverified",
    },
    warnings: [...guard.warnings, UNGUARDED_WARNING],
  };
}
