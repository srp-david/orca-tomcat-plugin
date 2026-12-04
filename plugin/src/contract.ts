// CLI `--json` 봉투와 state.json v1의 단일 원천.
// Orca 플러그인 호스트는 plugin/ 루트 밖 파일을 읽지 못하므로 이 파일은 아무것도 import하지 않는다.

export const SCHEMA_VERSION = 1;

export const COMMANDS = ["doctor", "start", "stop", "restart", "status", "sync"] as const;
export type Command = (typeof COMMANDS)[number];

export const ERROR_CODES = [
  "INVALID_ARGUMENT",
  "CONFIG_MISSING",
  "CONFIG_INVALID",
  "UNSUPPORTED_WORKSPACE",
  "UNSUPPORTED_YET",
  "CONTEXT_XML_MISSING",
  "SFW_CONF_MISSING",
  "XML_REJECTED",
  "PROD_DB_BLOCKED",
  "URL_UNRECOGNIZED",
  "DEFAULT_JNDI_MISSING",
  "INSTANCE_BUSY",
  "REGISTRY_BUSY",
  "INSTANCE_NOT_FOUND",
  "STATE_INVALID",
  "ALREADY_RUNNING",
  "PORT_CONFLICT",
  "BUILD_FAILED",
  "BUILD_TIMEOUT",
  "BUILD_OUTPUT_MISSING",
  "STAGING_FAILED",
  "RENDER_FAILED",
  "JVM_EXITED",
  "CONTEXT_FAILED",
  "JNDI_FAILED",
  "HEALTH_TIMEOUT",
  "INTERRUPTED",
  "OWNERSHIP_MISMATCH",
  "OWNERSHIP_UNKNOWN",
  "STOP_TIMEOUT",
  "INTERNAL",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const INSTANCE_STATUSES = [
  "starting",
  "running",
  "degraded",
  "failed",
  "stopped",
  "stale",
  "unknown",
] as const;
export type InstanceStatus = (typeof INSTANCE_STATUSES)[number];

export const PHASES = ["preparing", "building", "staging", "launching", "health", "ready", "stopping", "idle"] as const;
export type Phase = (typeof PHASES)[number];

export type ErpType = "erp-gg";

export interface ErrorInfo {
  code: ErrorCode;
  message: string;
}

export const DB_SOURCES = ["context.xml", "sfw_conf.xml"] as const;
export type DbSource = (typeof DB_SOURCES)[number];

/** 자격 증명·실제 호스트를 담지 않는 판정 요약. target 예: `DEV ***:1521/dev` */
export interface DbTarget {
  name: string;
  source: DbSource;
  target: string;
}

export interface InstancePorts {
  http: number;
  shutdown: number;
  jdwp: number | null;
}

export interface InstanceLogs {
  stdout: string;
  stderr: string;
  catalina: string;
  build: string;
}

export interface InstanceState {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string;
  instanceUuid: string;
  erpType: ErpType;
  workspacePath: string;
  instanceDir: string;
  status: InstanceStatus;
  phase: Phase;
  pid: number | null;
  processCreatedAt: string | null;
  ports: InstancePorts;
  url: string;
  sessionCookieName: string;
  dbSummary: DbTarget[];
  webReady: boolean;
  dbConnectivity: "unverified";
  logs: InstanceLogs;
  updatedAt: string;
  lastError: ErrorInfo | null;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorData {
  id: string;
  workspacePath: string;
  erpType: ErpType;
  checks: DoctorCheck[];
  dbSummary: DbTarget[];
  dbConnectivity: "unverified";
}

export interface StatusData {
  id: string;
  status: InstanceStatus;
  instance: InstanceState | null;
}

export interface StatusAllData {
  instances: InstanceState[];
}

export interface SyncData {
  id: string;
  instanceDir: string;
  copied: number;
  skipped: number;
  removed: number;
}

export interface CommandData {
  doctor: DoctorData;
  start: InstanceState;
  stop: InstanceState;
  restart: InstanceState;
  status: StatusData | StatusAllData;
  sync: SyncData;
}

export interface Success<C extends Command = Command> {
  schemaVersion: typeof SCHEMA_VERSION;
  ok: true;
  command: C;
  data: CommandData[C];
  warnings?: string[];
}

export interface Failure {
  schemaVersion: typeof SCHEMA_VERSION;
  ok: false;
  /** 명령을 해석하지 못한 경우에만 null */
  command: Command | null;
  error: ErrorInfo & { details?: Record<string, unknown> };
}

export type Envelope = Success | Failure;

const STATE_KEYS: ReadonlySet<string> = new Set<keyof InstanceState>([
  "schemaVersion",
  "id",
  "instanceUuid",
  "erpType",
  "workspacePath",
  "instanceDir",
  "status",
  "phase",
  "pid",
  "processCreatedAt",
  "ports",
  "url",
  "sessionCookieName",
  "dbSummary",
  "webReady",
  "dbConnectivity",
  "logs",
  "updatedAt",
  "lastError",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactStrings(value: unknown, keys: readonly string[]): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => typeof value[key] === "string")
  );
}

export function isInstanceId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{12}$/.test(value);
}

function isPort(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= 65535;
}

function isPid(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
}

function isCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function isInstanceStatus(value: unknown): value is InstanceStatus {
  return (INSTANCE_STATUSES as readonly unknown[]).includes(value);
}

function isDbTarget(value: unknown): value is DbTarget {
  return (
    hasExactStrings(value, ["name", "source", "target"]) &&
    (DB_SOURCES as readonly unknown[]).includes((value as Record<string, unknown>).source)
  );
}

function isDbSummary(value: unknown): value is DbTarget[] {
  return Array.isArray(value) && value.every(isDbTarget);
}

function isErrorInfo(value: unknown): boolean {
  return (
    isRecord(value) &&
    (ERROR_CODES as readonly unknown[]).includes(value.code) &&
    typeof value.message === "string"
  );
}

/**
 * state.json v1인지 검사한다. 정의되지 않은 키가 하나라도 있으면 거부한다.
 * (shutdown 토큰·비밀번호·원본 JDBC URL이 새 필드로 섞여 드는 것을 막는 장치다.)
 */
export function isInstanceState(value: unknown): value is InstanceState {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== STATE_KEYS.size || !keys.every((key) => STATE_KEYS.has(key))) return false;
  const { ports, dbSummary, logs, lastError, pid, processCreatedAt } = value;
  return (
    value.schemaVersion === SCHEMA_VERSION &&
    isInstanceId(value.id) &&
    typeof value.instanceUuid === "string" &&
    value.erpType === "erp-gg" &&
    typeof value.workspacePath === "string" &&
    typeof value.instanceDir === "string" &&
    isInstanceStatus(value.status) &&
    (PHASES as readonly unknown[]).includes(value.phase) &&
    (pid === null || isPid(pid)) &&
    (processCreatedAt === null || typeof processCreatedAt === "string") &&
    isRecord(ports) &&
    Object.keys(ports).length === 3 &&
    isPort(ports.http) &&
    isPort(ports.shutdown) &&
    (ports.jdwp === null || isPort(ports.jdwp)) &&
    typeof value.url === "string" &&
    typeof value.sessionCookieName === "string" &&
    isDbSummary(dbSummary) &&
    typeof value.webReady === "boolean" &&
    value.dbConnectivity === "unverified" &&
    hasExactStrings(logs, ["stdout", "stderr", "catalina", "build"]) &&
    typeof value.updatedAt === "string" &&
    (lastError === null || (isErrorInfo(lastError) && hasExactStrings(lastError, ["code", "message"])))
  );
}

function isDoctorCheck(value: unknown): value is DoctorCheck {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.ok === "boolean" &&
    typeof value.detail === "string"
  );
}

function isDoctorData(value: unknown): value is DoctorData {
  return (
    isRecord(value) &&
    isInstanceId(value.id) &&
    typeof value.workspacePath === "string" &&
    value.erpType === "erp-gg" &&
    Array.isArray(value.checks) &&
    value.checks.every(isDoctorCheck) &&
    isDbSummary(value.dbSummary) &&
    value.dbConnectivity === "unverified"
  );
}

function isStatusData(value: unknown): value is StatusData | StatusAllData {
  if (!isRecord(value)) return false;
  if ("instances" in value) return Array.isArray(value.instances) && value.instances.every(isInstanceState);
  return (
    isInstanceId(value.id) &&
    isInstanceStatus(value.status) &&
    (value.instance === null || isInstanceState(value.instance))
  );
}

function isSyncData(value: unknown): value is SyncData {
  return (
    isRecord(value) &&
    isInstanceId(value.id) &&
    typeof value.instanceDir === "string" &&
    isCount(value.copied) &&
    isCount(value.skipped) &&
    isCount(value.removed)
  );
}

const DATA_GUARDS: { [C in Command]: (value: unknown) => value is CommandData[C] } = {
  doctor: isDoctorData,
  start: isInstanceState,
  stop: isInstanceState,
  restart: isInstanceState,
  status: isStatusData,
  sync: isSyncData,
};

function isCommand(value: unknown): value is Command {
  return (COMMANDS as readonly unknown[]).includes(value);
}

export function isEnvelope(value: unknown): value is Envelope {
  if (!isRecord(value) || value.schemaVersion !== SCHEMA_VERSION) return false;
  if (value.ok === true) {
    return (
      isCommand(value.command) &&
      DATA_GUARDS[value.command](value.data) &&
      !("error" in value) &&
      (value.warnings === undefined ||
        (Array.isArray(value.warnings) && value.warnings.every((warning) => typeof warning === "string")))
    );
  }
  return (
    value.ok === false &&
    (isCommand(value.command) || value.command === null) &&
    !("data" in value) &&
    isErrorInfo(value.error) &&
    ((value.error as Record<string, unknown>).details === undefined ||
      isRecord((value.error as Record<string, unknown>).details))
  );
}
