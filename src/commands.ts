import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import {
  ERP_TYPES,
  HTTP_PORT_BANDS,
  UNVERIFIED_TARGET,
  formatHttpPortRange,
  rangesOverlap,
  type DoctorCheck,
  type DoctorData,
  type HttpPortRange,
  type PathSource,
  type ToolPathCheck,
  type ErrorInfo,
  type InstanceState,
  type InstanceStatus,
  type Phase,
  type RemoveData,
  type StatusAllData,
  type StatusData,
  type SyncData,
} from "../plugin/src/contract.ts";
import { buildClasses } from "./builder.ts";
import { newShutdownToken, writeCatalinaBase } from "./catalina.ts";
import {
  environmentOf,
  javaExe,
  loadConfig,
  loadToolPaths,
  PROD_GUARD_EMPTY_WARNING,
  readSetup,
  requireHttpPortRange,
  requireProdAllowlist,
  requireProdFingerprints,
  requireProdGuard,
  type Config,
} from "./config.ts";
import { contextResourceNames, DEV_ONLY, guardDatabases, resolveContextXml, type DbLists, type GuardReport } from "./db-guard.ts";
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
import { SETTING_HINT } from "./tool-paths.ts";
import {
  cleanEnv,
  judgeOwnership,
  jvmArguments,
  launchJvm,
  splitCommandLine,
  stopProcess,
  takeSnapshot,
  type ExpectedProcess,
  type Snapshot,
} from "./process.ts";
import { redact } from "./redact.ts";
import {
  assertManagedRoots,
  forceRealDirectory,
  removeLink,
  removeLinksIn,
  removeTreeWithoutFollowing,
  resolveUnlinkedPath,
  verifiedInstanceDir,
} from "./managed-path.ts";
import { prodContextXml } from "./prod-context.ts";
import {
  deployDcodeSfwConf,
  deployDcodeWebXml,
  deploySfwConf,
  prepareDcodeConfigs,
  replaceClasses,
  stageWebsquareHome,
  syncLibs,
  syncWebapp,
} from "./staging.ts";
import {
  acquireLock,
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
  /** 이번 실행의 --allow-prod. 플러그인이 넘긴 운영 목록과 함께 있을 때만 운영 접속을 허용한다. */
  allowProd: boolean;
  /** 플러그인이 확인한 기존 기록의 UUID, 기록이 없었으면 "none". 잠금 안에서 다르면 띄우지 않는다. */
  expectInstance: string | null;
}

export const DEFAULT_START_TIMEOUT_MS = 120_000;
export const DEFAULT_STOP_TIMEOUT_MS = 15_000;
const FAILED_START_CLEANUP_MS = 60_000;
/** 포그라운드 JVM이 끝난 뒤 정리할 잠금을 기다리는 최대 시간. 빌드가 낀 start보다 길게 둔다. */
const FOREGROUND_CLEANUP_WAIT_MS = 10 * 60_000;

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
    javaExe: readLaunchRecord(paths)?.javaExe ?? javaExe(loadToolPaths(home, state.erpType, process.env, state.workspacePath).jdk8Home),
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

function inspectWorkspace(workspace: Workspace, lists: DbLists, contextXml: Uint8Array): GuardReport {
  return guardDatabases({
    contextXml,
    sfwConfXml: readSfwConf(webappOf(workspace)),
    lists,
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
  dcodeWebXml?: Buffer;
  options: StartOptions;
  /** 운영 목록이 비어 차단 기준 없이 띄우는 등, 설정 상태 경고 */
  warnings: string[];
}

function prepareStart(runtime: Runtime, options: StartOptions): PreparedStart {
  const workspace = detectWorkspace(options.workspace);
  const explicit = options.contextXml === null ? null : path.resolve(options.contextXml);
  const contextXml = resolveContextXml(workspace.path, explicit);
  const config = loadConfig(runtime.home, workspace.erpType, process.env, workspace.path);
  if (options.allowProd && config.prodDatabases.length === 0) {
    throw new OtrError(
      "CONFIG_MISSING",
      `--allow-prod를 받았지만 ${workspace.erpType} 운영 DB 접속이 없습니다. 운영 접속은 Tomcat 패널에서 운영 기동을 확인할 때만 넘어옵니다.`,
      { kind: "prod" },
    );
  }
  const warnings = requireProdGuard(runtime.home, config.prodFingerprints);
  const lists: DbLists = { prod: config.prodDatabases, allowProd: options.allowProd, prodFingerprints: config.prodFingerprints };
  // 운영 기동은 작업트리의 개발용 context.xml을 틀로 운영 접속 정보를 채운 결과를 검사한다. 작업트리 파일은 그대로다.
  const guard = inspectWorkspace(
    workspace,
    lists,
    options.allowProd ? prodContextXml(fs.readFileSync(contextXml), config.prodDatabases) : fs.readFileSync(contextXml),
  );
  const dcodeWebXml =
    workspace.erpType === "erp-dcode"
      ? prepareDcodeConfigs(workspace.path, guard.sfwConf, instancePaths(runtime.home, workspace.id).app).webXml
      : undefined;
  return {
    workspace,
    config,
    warnings,
    guard,
    dcodeWebXml,
    options: { ...options, contextXml: explicit },
  };
}

interface Started extends Result<InstanceState> {
  child: ChildProcess;
}

async function startLocked(runtime: Runtime, prepared: PreparedStart, signal: AbortSignal): Promise<Started> {
  const { workspace, config, guard, options } = prepared;
  const { home, progress } = runtime;
  // 작업트리 DB 설정에서 본 호스트(개발 포함)도 이 기동의 로그 발췌·오류 문구에서 가린다.
  const dbHosts = [...runtime.dbHosts, ...guard.hosts];
  const paths = instancePaths(home, workspace.id);
  const previous = readState(home, workspace.id);
  assertExpectedPrevious(previous, options.expectInstance);
  await assertNotRunning(home, previous);
  // 이전 기동이 남긴 접속 설정(운영일 수 있음)은 빌드가 실패해도 남지 않게 먼저 지운다.
  forgetConnection(home, workspace);

  const instanceUuid = randomUUID();
  const sessionCookieName = `JSESSIONID_${workspace.id}`;
  let state = await allocatePorts(
    {
      home,
      id: workspace.id,
      erpType: workspace.erpType,
      httpPortRange: config.httpPortRange,
      previous: previous?.ports ?? null,
      http: options.port,
      jdwp: options.debug,
    },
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
        dbMode: guard.dbMode,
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
    syncWebapp(workspace.path, paths.app, workspace.erpType);
    if (workspace.erpType === "erp-dcode") {
      deployDcodeWebXml(workspace.path, paths.app, prepared.dcodeWebXml);
      deployDcodeSfwConf(paths.app, guard.sfwConf);
    } else {
      deploySfwConf(paths.app, guard.sfwConf);
    }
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
      args: jvmArguments({ erpType: workspace.erpType, tomcatHome: config.tomcatHome, paths, instanceUuid, jdwpPort: ports.jdwp }),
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
      dbHosts,
      erpType: workspace.erpType,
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
    return {
      data: state,
      warnings: [...prepared.warnings, ...dbModeWarnings(guard, options), ...guard.cautions, ...degradations, ...unverified, UNGUARDED_WARNING],
      child,
    };
  } catch (error) {
    const pid = launchedPid === null ? null : await cleanUpFailedStart(runtime, state, launchedPid);
    const lastError = toErrorInfo(error, dbHosts);
    const interrupted = lastError.code === "INTERRUPTED" && pid === null;
    // JVM이 남지 않았으면 운영 표시와 운영 접속 설정도 지운다. 남았으면 stop이 정리할 때까지 운영으로 둔다.
    if (pid === null) forgetConnection(home, state);
    update(
      interrupted
        ? { ...stoppedState(state), lastError }
        : { status: "failed", pid, webReady: false, lastError, ...(pid === null ? { dbMode: "dev" as const } : {}) },
    );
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
  // 잠금 안에서 UUID를 다시 본다. 그사이 다른 start·restart가 들어왔으면 그 기동의 접속 설정과 상태를 건드리지 않는다.
  // 다른 명령이 잠금을 쥐고 있으면 풀릴 때까지 기다렸다 다시 본다. 끝내 못 얻거나 지우지 못하면 오류로 끝내 알린다.
  await withInstanceLock(
    runtime.home,
    data.id,
    async () => {
      const state = readState(runtime.home, data.id);
      if (state !== null && state.instanceUuid === data.instanceUuid && state.status !== "stopped") {
        // JVM이 스스로 끝나도 접속 설정(운영일 수 있음)부터 지운 뒤 운영 표시를 내린다.
        forgetConnection(runtime.home, state);
        writeState(runtime.home, stoppedState(state));
      }
    },
    FOREGROUND_CLEANUP_WAIT_MS,
  );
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

const PROD_WARNING = "운영 DB로 기동했습니다. 화면에서 저장·삭제하거나 로그인하면 운영 데이터가 실제로 바뀝니다. 조회만 확인하고 바로 중지하세요.";

/** 운영 기동에서 운영 접속에 이름이 없어 개발 값 그대로 둔 Resource를 알린다(FACTORY: 개발 DB 그대로). */
function dbModeWarnings(guard: GuardReport, options: StartOptions): string[] {
  if (guard.dbMode !== "prod") {
    return options.allowProd ? ["운영 허용으로 기동했지만 운영 목록과 일치한 접속이 없어 개발 DB로 떴습니다."] : [];
  }
  const kept = guard.dbSummary.filter(({ source, target }) => source === "context.xml" && !target.startsWith("PROD ")).map(({ name }) => name);
  return [PROD_WARNING, ...(kept.length === 0 ? [] : [`운영 기동이지만 ${kept.join(", ")}은(는) 개발 DB 그대로입니다.`])];
}

/** 운영 조회 모드로 뜬 인스턴스에는 운영 허용 없이 코드를 밀어 넣거나 다시 띄우지 못한다. 중지는 언제나 된다. */
function assertNotProdWithout(state: InstanceState | null, allowProd: boolean, action: string): void {
  if (state?.dbMode !== "prod" || allowProd) return;
  throw new OtrError("PROD_MODE_REQUIRED", `운영 DB로 뜬 인스턴스라 운영 허용 없이 ${action}할 수 없습니다. 중지한 뒤 다시 기동하세요.`, {
    id: state.id,
  });
}

/** 플러그인이 운영 기동을 확인할 때 본 기록이 잠금 안에서도 그대로인지 본다. 그사이 다른 기동이 끼었으면 띄우지 않는다. */
function assertExpectedPrevious(previous: InstanceState | null, expected: string | null): void {
  if (expected === null || (previous?.instanceUuid ?? "none") === expected) return;
  throw new OtrError("INSTANCE_CHANGED", "확인한 뒤 인스턴스 기록이 바뀌어 기동하지 않았습니다. 상태를 다시 확인하세요.");
}

/**
 * 인스턴스의 Context 설정(DB 접속 정보 포함)을 지운다. 운영 접속이 들었을 수 있으므로 기록의 모드와 상관없이 지운다.
 * 다음 기동은 작업트리 context.xml로 새로 만든다.
 */
function forgetConnection(home: string, state: Pick<InstanceState, "id">): void {
  const paths = instancePaths(home, state.id);
  if (!fs.existsSync(path.join(paths.conf, "Catalina", "localhost"))) return;
  const descriptors = resolveUnlinkedPath(paths.dir, "conf", "Catalina", "localhost");
  fs.rmSync(path.join(descriptors, "hypertexERP.xml"), { force: true });
}

/** 플러그인이 확인한 인스턴스가 잠금 안에서도 그대로인지 본다. 바뀌었으면 끄거나 띄우기 전에 멈춘다. */
function assertSameInstance(state: InstanceState | null, expected: string | null): void {
  if (expected === null) return;
  if (state?.instanceUuid !== expected) {
    throw new OtrError("INSTANCE_CHANGED", "확인한 인스턴스가 바뀌어 재시작하지 않았습니다. 상태를 다시 확인하세요.");
  }
  // 확인한 뒤 누군가 먼저 중지했으면 그 확인은 끝난 것이다. 다시 띄우지 않는다.
  if (state.status === "stopped") {
    throw new OtrError("INSTANCE_CHANGED", "확인한 인스턴스가 이미 중지되어 재시작하지 않았습니다. 필요하면 다시 기동하세요.");
  }
}

/** 중지하면 운영 표시를 지운다. 다음 기동은 다시 개발 DB가 기본이다. */
function stoppedState(state: InstanceState): InstanceState {
  return {
    ...state,
    dbMode: "dev",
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
  forgetConnection(home, state);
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
  options: { workspace: string; build: boolean; allowProd: boolean; expectInstance: string | null },
): Promise<Result<InstanceState>> {
  const { home } = runtime;
  const id = workspaceId(options.workspace);
  const paths = instancePaths(home, id);
  assertManagedRoots(home, id);
  assertNotProdWithout(readState(home, id), options.allowProd, "재시작");
  // 새 설정이 차단 대상이면 실행 중인 서버를 끄기 전에 멈춘다.
  const prepared = prepareStart(runtime, {
    workspace: options.workspace,
    port: "auto",
    debug: readState(home, id)?.ports.jdwp ?? "off",
    build: options.build,
    contextXml: readLaunchRecord(paths)?.contextXml ?? null,
    timeoutMs: DEFAULT_START_TIMEOUT_MS,
    foreground: false,
    allowProd: options.allowProd,
    // restart는 아래 잠금 안에서 --instance로 실행 중 인스턴스를 대조한다.
    expectInstance: null,
  });
  return withInstanceLock(home, id, async () => {
    const state = readState(home, id);
    assertSameInstance(state, options.expectInstance);
    assertNotProdWithout(state, options.allowProd, "재시작");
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
  const recorded = readState(runtime.home, workspace.id);
  if (recorded === null) {
    throw new OtrError("INSTANCE_NOT_FOUND", "기동한 적 없는 워크트리입니다. 먼저 start하세요.", { id: workspace.id });
  }
  // sync에는 운영 허용 인자가 없다. 운영 인스턴스에는 언제나 막는다.
  assertNotProdWithout(recorded, false, "동기화");
  const setup = readSetup(runtime.home, workspace.erpType, process.env, workspace.path);
  if (setup.configError !== null) throw setup.configError;
  requireHttpPortRange(setup);
  const prodFingerprints = requireProdFingerprints(setup);
  const warnings = requireProdGuard(runtime.home, prodFingerprints);
  return withInstanceLock(runtime.home, workspace.id, async () => {
    assertNotProdWithout(readState(runtime.home, workspace.id), false, "동기화");
    const lists = DEV_ONLY(prodFingerprints);
    // 작업트리 context.xml은 복사하지 않지만, 운영을 가리키게 바뀌었으면 start·doctor처럼 동기화도 막는다.
    // 지금 작업트리의 기본 위치와 지난 기동에 지정한 파일을 모두 검사하고, 검사한 그 SFW 바이트만 배포한다.
    const sfwConfXml = readSfwConf(webappOf(workspace));
    const defaultContext = path.join(workspace.path, "src", "main", "webapp", "META-INF", "context.xml");
    const recordedContext = readLaunchRecord(paths)?.contextXml ?? null;
    const contexts = new Set([
      ...(fs.statSync(defaultContext, { throwIfNoEntry: false })?.isFile() ? [defaultContext] : []),
      ...(recordedContext === null ? [] : [resolveContextXml(workspace.path, recordedContext)]),
    ]);
    // 둘 다 없었으면 기본 위치를 한 번 더 찾는다. 그사이 생겼으면 그 파일을 검사하고, 여전히 없으면 CONTEXT_XML_MISSING이다.
    if (contexts.size === 0) contexts.add(resolveContextXml(workspace.path, null));
    const [verified] = [...contexts].map((file) => guardDatabases({ contextXml: fs.readFileSync(file), sfwConfXml, lists }));
    // 가드를 다 통과한 뒤에만 복사를 시작한다.
    if (workspace.erpType === "erp-dcode") {
      const dcode = prepareDcodeConfigs(workspace.path, verified!.sfwConf, paths.app);
      const webapp = syncWebapp(workspace.path, paths.app, workspace.erpType);
      const webXml = deployDcodeWebXml(workspace.path, paths.app, dcode.webXml);
      const conf = deployDcodeSfwConf(paths.app, verified!.sfwConf);
      return {
        data: {
          id: workspace.id,
          instanceDir: paths.dir,
          copied: webapp.copied + webXml.copied + conf.copied,
          skipped: webapp.skipped + webXml.skipped + conf.skipped,
          removed: webapp.removed + webXml.removed + conf.removed,
        },
        warnings: [...warnings, ...verified!.cautions, ...verified!.warnings],
      };
    }
    const webapp = syncWebapp(workspace.path, paths.app);
    const conf = deploySfwConf(paths.app, verified!.sfwConf);
    return {
      data: {
        id: workspace.id,
        instanceDir: paths.dir,
        copied: webapp.copied + conf.copied,
        skipped: webapp.skipped + conf.skipped,
        removed: webapp.removed + conf.removed,
      },
      warnings: [...warnings, ...verified!.cautions, ...verified!.warnings],
    };
  });
}

/** remove가 다른 명령(기동·중지)이 끝나기를 기다리는 최대 시간. 빌드가 낀 기동은 기다리지 않고 INSTANCE_BUSY로 끝난다. */
const REMOVE_LOCK_WAIT_MS = 10_000;
const RENAME_ATTEMPTS = 10;

/** 작업트리 폴더가 없다고 확인될 때만 true다. 권한·장치 오류처럼 확인하지 못한 경우는 남아 있는 것으로 본다. */
function workspaceGone(workspacePath: string): boolean {
  if (!path.isAbsolute(workspacePath)) return false;
  try {
    fs.lstatSync(workspacePath);
    return false;
  } catch (error) {
    return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

function assertWorkspaceGone(state: InstanceState): void {
  if (workspaceGone(state.workspacePath)) return;
  throw new OtrError("WORKSPACE_PRESENT", "작업트리 폴더가 남아 있거나 확인하지 못해 지우지 않았습니다. 작업트리가 없는 인스턴스만 지웁니다.", {
    id: state.id,
    workspacePath: state.workspacePath,
  });
}

type SnapshotQuery = (pids: number[]) => Promise<Snapshot | null>;

/**
 * 이 인스턴스의 JVM이 없다고 확인될 때만 지나간다. 기록의 상태·PID와 상관없이 매번 프로세스를 조회한다.
 * 기록된 PID가 이 인스턴스의 JVM이거나, 어떤 프로세스든 이 기동의 -Dotr.instance를 달고 있거나(PID를 기록하기 전에 뜬 JVM),
 * 조회하지 못했거나, 명령행을 읽지 못해 이 기동의 JVM이 아니라고 말할 수 없는 프로세스가 있으면 지우지 않는다.
 */
async function assertNoJvm(home: string, state: InstanceState, query: SnapshotQuery): Promise<void> {
  const snapshot = await query(state.pid === null ? [] : [state.pid]);
  if (snapshot === null) {
    throw new OtrError("OWNERSHIP_UNKNOWN", "프로세스를 조회하지 못해 이 인스턴스의 Tomcat이 끝났는지 모릅니다. 지우지 않았습니다.", { id: state.id });
  }
  const marker = `-Dotr.instance=${state.instanceUuid}`;
  const carrying = snapshot.processes.find(
    (entry) => entry.commandLine !== null && splitCommandLine(entry.commandLine).includes(marker),
  );
  if (carrying !== undefined) {
    throw new OtrError("ALREADY_RUNNING", "이 인스턴스의 Tomcat이 실행 중이라 지우지 않았습니다. 먼저 중지하세요.", { id: state.id, pid: carrying.pid });
  }
  const unreadable = snapshot.processes.find((entry) => entry.commandLine === null);
  if (unreadable !== undefined) {
    throw new OtrError(
      "OWNERSHIP_UNKNOWN",
      "명령행을 읽을 수 없는 Java 프로세스가 있어 이 인스턴스의 Tomcat이 끝났는지 모릅니다. 지우지 않았습니다.",
      { id: state.id, pid: unreadable.pid },
    );
  }
  if (state.pid === null) return;
  const { verdict, pid } = judgeOwnership(snapshot, expectedProcess(home, state));
  if (verdict === "owned") {
    throw new OtrError("ALREADY_RUNNING", "이 인스턴스의 Tomcat이 실행 중이라 지우지 않았습니다. 먼저 중지하세요.", { id: state.id, pid });
  }
  if (verdict === "unknown") {
    throw new OtrError("OWNERSHIP_UNKNOWN", "이 인스턴스의 Tomcat이 끝났는지 확인하지 못해 지우지 않았습니다.", { id: state.id, pid: state.pid });
  }
}

/**
 * 인스턴스 폴더를 같은 instances 폴더 안의 숨은 이름으로 옮긴다. 다른 프로그램이 폴더 안의 파일을 열고 있으면 옮기지 못하고,
 * 그때는 아무것도 지우지 않는다. 다시 시도할 때마다 지울 조건(recheck)을 먼저 다시 본다.
 * 옮긴 뒤에는 새 기동이 같은 id로 새 폴더를 만들어도 지우는 중인 파일과 섞이지 않는다.
 */
function moveAside(dir: string, id: string, recheck: () => void): string {
  const aside = path.join(path.dirname(dir), `.removing-${id}-${randomUUID()}`);
  for (let attempt = 1; ; attempt++) {
    recheck();
    try {
      fs.renameSync(dir, aside);
      return aside;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt < RENAME_ATTEMPTS && ["EPERM", "EBUSY", "EACCES"].includes(code)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * attempt);
        continue;
      }
      throw new OtrError("REMOVE_FAILED", `인스턴스 폴더를 다른 프로그램이 쓰고 있어 지우지 않았습니다(${code || errorMessage(error)}).`, {
        path: dir,
      });
    }
  }
}

async function removeLocked(
  runtime: Runtime,
  id: string,
  expectInstance: string | null,
  query: SnapshotQuery,
): Promise<Result<RemoveData>> {
  const { home } = runtime;
  const state = readState(home, id);
  if (state === null) throw new OtrError("INSTANCE_NOT_FOUND", "기동한 적 없는 인스턴스입니다.", { id });
  if (expectInstance !== null && state.instanceUuid !== expectInstance) {
    throw new OtrError("INSTANCE_CHANGED", "확인한 뒤 인스턴스 기록이 바뀌어 지우지 않았습니다. 상태를 다시 확인하세요.", { id });
  }
  assertWorkspaceGone(state);
  await assertNoJvm(home, state, query);
  const recheck = () => {
    assertWorkspaceGone(state);
    verifiedInstanceDir(home, id, state.instanceDir);
  };
  const dir = verifiedInstanceDir(home, id, state.instanceDir);
  runtime.progress("인스턴스 폴더 삭제");
  const aside = moveAside(dir, id, recheck);
  // 옮기는 사이 작업트리가 다시 생겼으면 지우지 않고 제자리로 돌린 뒤, 그 뒤의 파일 상태와 상관없이 정리를 취소한다.
  if (!workspaceGone(state.workspacePath)) {
    try {
      fs.renameSync(aside, dir);
    } catch (error) {
      throw new OtrError("REMOVE_FAILED", `작업트리가 다시 생겨 지우지 않았지만 옮긴 폴더를 되돌리지 못했습니다(${errorMessage(error)}).`, {
        path: aside,
      });
    }
    throw new OtrError("WORKSPACE_PRESENT", "정리하는 사이 작업트리 폴더가 다시 생겨 지우지 않고 제자리로 되돌렸습니다.", {
      id,
      workspacePath: state.workspacePath,
    });
  }
  try {
    removeTreeWithoutFollowing(aside);
  } catch (error) {
    throw new OtrError("REMOVE_FAILED", `인스턴스 폴더 일부를 지우지 못했습니다(${errorMessage(error)}). 남은 폴더를 직접 지우세요.`, {
      path: aside,
    });
  }
  return { data: { id, instanceUuid: state.instanceUuid, instanceDir: dir }, warnings: [] };
}

/** remove가 다른 명령이 잠금을 쥐고 있어 기다리기 시작할 때 알리는 진행 문구 */
export const REMOVE_WAIT_PROGRESS = "다른 명령이 이 인스턴스를 처리 중이라 끝나기를 기다립니다";

/**
 * 있는 인스턴스 폴더의 잠금만 잡는다. 시도마다 경로를 먼저 보고(링크된 폴더에 잠금을 쓰면 밖의 폴더가 바뀐다),
 * 폴더를 만들지 않는다. 앞선 remove가 폴더를 치웠으면 빈 폴더를 되살리지 않고 INSTANCE_NOT_FOUND로 끝난다.
 */
async function lockExistingInstance(runtime: Runtime, id: string): Promise<() => void> {
  const { lockFile } = instancePaths(runtime.home, id);
  const deadline = Date.now() + REMOVE_LOCK_WAIT_MS;
  let waiting = false;
  for (;;) {
    verifiedInstanceDir(runtime.home, id, null);
    try {
      return acquireLock(lockFile, "INSTANCE_BUSY", false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new OtrError("INSTANCE_NOT_FOUND", "인스턴스 폴더가 없습니다.", { id });
      }
      if (!(error instanceof OtrError) || Date.now() >= deadline) throw error;
      if (!waiting) runtime.progress(REMOVE_WAIT_PROGRESS);
      waiting = true;
      await sleep(100);
    }
  }
}

/**
 * 작업트리가 없고 JVM이 없는 인스턴스의 폴더(OTR_HOME/instances/<id>)만 지운다. 조건은 모두 인스턴스 잠금 안에서 다시 본다.
 * expectInstance는 플러그인이 확인한 기록의 UUID다. 그사이 다른 기동이 끼었으면 지우지 않는다.
 */
export async function remove(
  runtime: Runtime,
  options: { id: string; expectInstance: string | null; takeSnapshot?: SnapshotQuery },
): Promise<Result<RemoveData>> {
  const release = await lockExistingInstance(runtime, options.id);
  try {
    return await removeLocked(runtime, options.id, options.expectInstance, options.takeSnapshot ?? takeSnapshot);
  } finally {
    release();
  }
}

const SOURCE_LABELS: Record<PathSource, string> = {
  setting: "플러그인 설정",
  "config.json": "config.json",
  detected: "자동 탐지",
  none: "없음",
};

function pathCheck({ key, path: value, source, ok, detail, candidates }: ToolPathCheck): DoctorCheck {
  if (ok) return { name: key, ok, detail: `${value} (${SOURCE_LABELS[source]})` };
  return { name: key, ok, detail: candidates.length === 0 ? detail : `${detail} 후보: ${candidates.join(", ")}` };
}

/**
 * 경로가 틀려도 DB 판정까지 마저 보인다. config.json·운영 목록·DB 판정이 실패하면 그 오류에 경로 점검과 context.xml Resource 이름을 붙여 던진다.
 * 점검 요약과 DB 가드 입력은 설정 파일을 한 번 읽은 같은 결과에서 만든다. doctor는 아무것도 띄우지 않으므로 운영 목록이 비어도 막지 않고 알린다.
 */
export function doctor(runtime: Runtime, options: { workspace: string }): Result<DoctorData> {
  const workspace = detectWorkspace(options.workspace);
  const setup = readSetup(runtime.home, workspace.erpType, process.env, workspace.path);
  const environment = environmentOf(setup);
  let contextXml: string;
  let guard: GuardReport;
  let contextResources: string[] = [];
  let customPortRange: HttpPortRange | null;
  try {
    if (setup.configError !== null) throw setup.configError;
    customPortRange = requireHttpPortRange(setup);
    contextXml = resolveContextXml(workspace.path, null);
    const lists: DbLists = { prod: requireProdAllowlist(setup), allowProd: false, prodFingerprints: requireProdFingerprints(setup) };
    const bytes = fs.readFileSync(contextXml);
    contextResources = contextResourceNames(bytes, lists);
    guard = inspectWorkspace(workspace, lists, bytes);
    if (workspace.erpType === "erp-dcode") {
      prepareDcodeConfigs(workspace.path, guard.sfwConf, instancePaths(runtime.home, workspace.id).app);
    }
  } catch (error) {
    if (!(error instanceof OtrError)) throw error;
    throw new OtrError(error.code, error.message, { ...error.details, environment, contextResources });
  }
  const unresolved = environment.paths.filter((check) => !check.ok).map((check) => check.key);
  const pathWarning =
    unresolved.length === 0 ? [] : [`${unresolved.join(", ")} 경로를 정하지 못해 기동할 수 없습니다. ${SETTING_HINT}`];
  const guarded = (environment.prodFingerprints ?? 0) > 0;
  const unverified = guard.dbSummary.filter(({ target }) => target === UNVERIFIED_TARGET).length;
  const ignoredWarning =
    environment.ignoredDevLists.length === 0
      ? []
      : [`${environment.ignoredDevLists.join("·")}의 개발 DB 허용 목록은 더 이상 쓰지 않습니다(운영 DB 접속과 같은 DB만 막습니다).`];
  const portOverlapWarning =
    customPortRange === null
      ? []
      : (() => {
          const overlaps = ERP_TYPES.filter(
            (other) => other !== workspace.erpType && rangesOverlap(customPortRange, HTTP_PORT_BANDS[other]),
          );
          if (overlaps.length === 0) return [];
          const targets = overlaps
            .map((other) => `${other} 기본 대역(${formatHttpPortRange(HTTP_PORT_BANDS[other], "~")})`)
            .join(", ");
          return [
            `사용자 지정 HTTP 포트 대역(${formatHttpPortRange(customPortRange, "~")})이 ${targets}과 겹칩니다. 해당 프로젝트의 대역을 따로 바꾸지 않았다면 같은 /hypertexERP/ 경로의 브라우저 캐시·sessionStorage가 섞일 수 있습니다.`,
          ];
        })();
  return {
    data: {
      id: workspace.id,
      workspacePath: workspace.path,
      erpType: workspace.erpType,
      checks: [
        { name: "workspace", ok: true, detail: workspace.erpType },
        ...environment.paths.map(pathCheck),
        {
          name: "http-port-range",
          ok: true,
          detail:
            customPortRange === null
              ? `${formatHttpPortRange(HTTP_PORT_BANDS[workspace.erpType], "~")} (기본 대역)`
              : `${formatHttpPortRange(customPortRange, "~")} (사용자 지정)`,
        },
        {
          name: "prod-guard",
          ok: guarded,
          detail: guarded ? `운영 DB 지문 ${environment.prodFingerprints}건(모든 프로젝트)` : PROD_GUARD_EMPTY_WARNING,
        },
        { name: "context.xml", ok: true, detail: contextXml },
        {
          name: "db-guard",
          ok: true,
          detail: `활성 접속 ${guard.dbSummary.length}건 · 운영 DB 접속과 같은 것 없음${unverified === 0 ? "" : ` · 판정 불가 ${unverified}건`}`,
        },
        ...(workspace.erpType === "erp-dcode"
          ? [{ name: "dcode-config", ok: true, detail: "WEB-INF/web.xml(1곳) · sfw_conf.xml(6곳) 경로 치환 대상 확인" }]
          : []),
      ],
      dbSummary: guard.dbSummary,
      dbConnectivity: "unverified",
      environment,
      dbNotices: guard.notices,
      contextResources,
    },
    warnings: [...ignoredWarning, ...pathWarning, ...portOverlapWarning, ...(guarded ? [] : [PROD_GUARD_EMPTY_WARNING]), ...guard.cautions, ...guard.warnings, UNGUARDED_WARNING],
  };
}
