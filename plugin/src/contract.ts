// CLI `--json` 봉투와 state.json v1의 단일 원천.
// Orca 플러그인 호스트는 plugin/ 루트 밖 파일을 읽지 못하므로 이 파일은 아무것도 import하지 않는다.

export const SCHEMA_VERSION = 1;

export const COMMANDS = ["doctor", "start", "stop", "restart", "status", "sync", "remove"] as const;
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
  "MIXED_DB_BLOCKED",
  "PROD_MODE_REQUIRED",
  "INSTANCE_CHANGED",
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
  "WORKSPACE_PRESENT",
  "UNSAFE_PATH",
  "REMOVE_FAILED",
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

/** Gradle rootProject.name으로 알아보는 ERP 프로젝트. */
export const KNOWN_ERP_TYPES = ["erp-gg", "erp-ggfac", "erp-dcode"] as const;
export type KnownErpType = (typeof KNOWN_ERP_TYPES)[number];
/** 기동·설정을 지원하는 프로젝트. state.json·doctor의 erpType은 이 가운데 하나다. */
export const ERP_TYPES = ["erp-gg", "erp-ggfac", "erp-dcode"] as const;
export type ErpType = (typeof ERP_TYPES)[number];

export function isErpType(value: unknown): value is ErpType {
  return (ERP_TYPES as readonly unknown[]).includes(value);
}

/**
 * 플러그인이 경로 환경 변수(OTR_TOMCAT_HOME 등)·HTTP 포트 대역(OTR_HTTP_PORT_RANGE)·운영 접속(OTR_PROD_DATABASES)에 담은 값이 어느 프로젝트의 것인지.
 * CLI는 작업트리에서 알아본 프로젝트와 다르면 아무것도 하지 않는다. 이 값이 없으면 그 환경 변수들은 erp-gg의 값으로 본다
 * (이전 버전과 같게). config.json도 erp-gg에만 쓴다.
 */
export const SETTINGS_PROJECT_ENV = "OTR_SETTINGS_PROJECT";

/** 프로젝트별 사용자 지정 HTTP 포트 대역을 CLI에 넘기는 자식 환경 변수. 비어 있으면 프로젝트 기본 대역을 쓴다. */
export const HTTP_PORT_RANGE_ENV = "OTR_HTTP_PORT_RANGE";

export type HttpPortRange = readonly [number, number];

export const HTTP_PORT_MIN = 1024;
export const HTTP_PORT_MAX = 65535;
export const HTTP_PORT_FALLBACK_RANGE: HttpPortRange = [18080, 18179];

/** 같은 /hypertexERP/ 경로를 쓰는 프로젝트끼리 브라우저 캐시·sessionStorage가 섞이지 않도록 프로젝트별 기본 HTTP 대역을 나눈다. */
export const HTTP_PORT_BANDS: Readonly<Record<ErpType, HttpPortRange>> = {
  "erp-gg": [18080, 18109],
  "erp-ggfac": [18110, 18139],
  "erp-dcode": [18140, 18169],
};

/** 내부 예약 포트 대역. HTTP 사용자 지정 대역과 겹치면 충돌하므로 차단한다. */
export const RESERVED_PORT_RANGES = {
  shutdown: [18500, 18599] as HttpPortRange,
  jdwp: [15005, 15104] as HttpPortRange,
} as const;

export const HTTP_PORT_RANGE_ERRORS = [
  "format",
  "bounds",
  "order",
  "overlap_shutdown",
  "overlap_jdwp",
  "overlap_both",
] as const;
export type HttpPortRangeErrorCode = (typeof HTTP_PORT_RANGE_ERRORS)[number];

const HTTP_PORT_RANGE_ERROR_MESSAGES: Readonly<Record<HttpPortRangeErrorCode, string>> = {
  format: "형식은 포트(예: 8082) 또는 시작-끝(예: 18080-18109) 정수여야 합니다(선행 0 불가).",
  bounds: `포트는 ${HTTP_PORT_MIN}~${HTTP_PORT_MAX} 사이의 정수여야 합니다.`,
  order: "시작 포트가 끝 포트보다 클 수 없습니다.",
  overlap_shutdown: `내부 예약 대역(shutdown ${RESERVED_PORT_RANGES.shutdown[0]}~${RESERVED_PORT_RANGES.shutdown[1]})과 겹쳐 사용할 수 없습니다.`,
  overlap_jdwp: `내부 예약 대역(JDWP ${RESERVED_PORT_RANGES.jdwp[0]}~${RESERVED_PORT_RANGES.jdwp[1]})과 겹쳐 사용할 수 없습니다.`,
  overlap_both: `내부 예약 대역(JDWP ${RESERVED_PORT_RANGES.jdwp[0]}~${RESERVED_PORT_RANGES.jdwp[1]}, shutdown ${RESERVED_PORT_RANGES.shutdown[0]}~${RESERVED_PORT_RANGES.shutdown[1]})과 겹쳐 사용할 수 없습니다.`,
};

export function httpPortRangeErrorMessage(code: HttpPortRangeErrorCode): string {
  return HTTP_PORT_RANGE_ERROR_MESSAGES[code];
}

export function rangesOverlap(a: HttpPortRange, b: HttpPortRange): boolean {
  return a[0] <= b[1] && b[0] <= a[1];
}

export function formatHttpPortRange([first, last]: HttpPortRange, separator: "-" | "~" = "-"): string {
  return first === last ? String(first) : `${first}${separator}${last}`;
}

export type ParsedHttpPortRange =
  | { ok: true; range: HttpPortRange | null; normalized: string }
  | { ok: false; code: HttpPortRangeErrorCode; message: string };

const HTTP_PORT_RANGE_PATTERN = /^(0|[1-9]\d*)(?:[ \t]*-[ \t]*(0|[1-9]\d*))?$/;

/**
 * HTTP 포트 대역 입력을 검사한다. 패널·worker·CLI가 같은 단일 규칙을 쓴다.
 * 빈 문자열은 기본 대역(null), 단일 포트(8082)는 [8082, 8082], 범위(8082-8090)는 [8082, 8090]이다.
 */
export function parseHttpPortRange(raw: string): ParsedHttpPortRange {
  const fail = (code: HttpPortRangeErrorCode): ParsedHttpPortRange => ({
    ok: false,
    code,
    message: httpPortRangeErrorMessage(code),
  });
  if (/[\u0000\r\n\u2028\u2029]/.test(raw)) return fail("format");
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, range: null, normalized: "" };
  const match = HTTP_PORT_RANGE_PATTERN.exec(trimmed);
  if (match === null) return fail("format");
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < HTTP_PORT_MIN ||
    start > HTTP_PORT_MAX ||
    end < HTTP_PORT_MIN ||
    end > HTTP_PORT_MAX
  ) {
    return fail("bounds");
  }
  if (start > end) return fail("order");
  const range: HttpPortRange = [start, end];
  const hitsShutdown = rangesOverlap(range, RESERVED_PORT_RANGES.shutdown);
  const hitsJdwp = rangesOverlap(range, RESERVED_PORT_RANGES.jdwp);
  if (hitsShutdown && hitsJdwp) return fail("overlap_both");
  if (hitsShutdown) return fail("overlap_shutdown");
  if (hitsJdwp) return fail("overlap_jdwp");
  const normalized = match[2] === undefined ? String(start) : `${start}-${end}`;
  return { ok: true, range, normalized };
}

export interface ErrorInfo {
  code: ErrorCode;
  message: string;
}

export const DB_SOURCES = ["context.xml", "sfw_conf.xml"] as const;
export type DbSource = (typeof DB_SOURCES)[number];

/**
 * 자격 증명·실제 호스트를 담지 않는 판정 요약. target 예: 개발 `DEV ***:1521/dev`, 운영 조회 모드에서 운영으로 바꾼 Resource `PROD ***:1521/prd`,
 * 형식을 판정할 수 없어 운영 목록과 같은지 확인하지 못한 접속 `UNVERIFIED_TARGET`.
 */
export const UNVERIFIED_TARGET = "DEV 판정 불가";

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
  /** 운영 조회 모드로 뜬 인스턴스면 prod. 이 키가 생기기 전의 state.json에는 없고 dev로 본다. */
  dbMode?: DbMode;
}

export const DB_MODES = ["dev", "prod"] as const;
export type DbMode = (typeof DB_MODES)[number];

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * 플러그인이 DB 정책을 쓰는 명령(doctor·start·restart·sync)에 붙이는 호환 표시. CLI는 받기만 하고 아무 일도 하지 않는다.
 * 이 인자를 모르는 이전 CLI는 INVALID_ARGUMENT로 아무것도 하지 않고 끝난다.
 */
export const SETTINGS_SPLIT_FLAG = "split-settings";
/**
 * 운영 지문(OTR_PROD_FINGERPRINTS)을 읽는 CLI만 아는 호환 표시.
 * 플러그인은 DB 정책을 쓰는 명령에 이것을 붙여, 지문을 무시하는 이전 CLI가 INVALID_ARGUMENT로 아무것도 하지 않게 한다.
 */
export const DB_LISTS_FLAG = "db-lists";

export const TOOL_KEYS = ["tomcatHome", "jdk8Home", "gradleJdkHome", "websquareHome"] as const;
export type ToolKey = (typeof TOOL_KEYS)[number];

/** 플러그인 설정 값을 CLI에 넘기는 자식 환경 변수. 빈 값은 설정하지 않은 것이다. */
export const TOOL_PATH_ENV: Readonly<Record<ToolKey, string>> = {
  tomcatHome: "OTR_TOMCAT_HOME",
  jdk8Home: "OTR_JDK8_HOME",
  gradleJdkHome: "OTR_GRADLE_JDK_HOME",
  websquareHome: "OTR_WEBSQUARE_HOME",
};

export const PATH_SOURCES = ["setting", "config.json", "detected", "none"] as const;
export type PathSource = (typeof PATH_SOURCES)[number];

/**
 * WebSquare 홈 자동 탐지의 출처. 작업트리의 IntelliJ 실행 설정(.run/WEB.run.xml의 -DWEBSQUARE_HOME) → WEBSQUARE_HOME 환경 변수 순서다.
 * 앞 출처에 값이 있으면 틀려도 뒤로 넘어가지 않는다.
 */
export const DETECT_ORIGINS = ["run-config", "env"] as const;
export type DetectOrigin = (typeof DETECT_ORIGINS)[number];
/** 작업트리 기준으로 본 IntelliJ 실행 설정 파일 */
export const WEBSQUARE_RUN_CONFIG = ".run/WEB.run.xml";
export const WEBSQUARE_HOME_ENV = "WEBSQUARE_HOME";

/**
 * WebSquare 홈 자동 탐지 실패 이유. no-run-config·no-property는 두 출처 모두 값이 없을 때다.
 * 나머지는 origin 출처에서 찾은 값을 쓸 수 없는 이유다.
 */
export const DETECT_PROBLEMS = [
  "no-run-config",
  "no-property",
  "unreadable",
  "ambiguous",
  "unresolved-macro",
  "not-absolute",
  "folder-missing",
  "marker-missing",
] as const;
export type DetectProblem = (typeof DETECT_PROBLEMS)[number];

export interface ToolPathCheck {
  key: ToolKey;
  /** 자동 탐지가 값을 찾았지만 쓸 수 없으면(ok false) 찾은 값을 싣는다. */
  path: string | null;
  source: PathSource;
  ok: boolean;
  detail: string;
  /** 자동 탐지가 둘 이상 찾아 고르지 않은 후보 */
  candidates: string[];
  /** 작업트리 설정·환경 변수에서 탐지한 값의 출처(websquareHome). 이 키가 생기기 전의 CLI는 싣지 않는다. */
  origin?: DetectOrigin;
  /** websquareHome 자동 탐지 실패 이유 */
  problem?: DetectProblem;
}

/**
 * 플러그인 설정의 운영 DB 접속(운영 지문의 원천이자 접속 정보, 한 줄에 `JNDI이름=host:port:SID|계정|비밀번호`). 패널에서 사람이 운영 기동을 확인한 start·restart 한 번에만 담아 넘긴다.
 * CLI는 운영 항목을 이 값에서만 읽고, 이번 실행의 --allow-prod가 함께 있을 때만 운영 대상을 허용한다.
 */
export const PROD_DATABASES_ENV = "OTR_PROD_DATABASES";
export const ALLOW_PROD_FLAG = "allow-prod";
/**
 * 모든 프로젝트 운영 DB 접속 각 항목의 지문(소문자 host:port:소문자 SID의 SHA-256 16진수)을 쉼표로 이은 값. 플러그인이 모든 DB 정책 명령에 넘긴다.
 * 운영 허용의 근거가 되지 않고, 작업트리 DB 설정이 운영 DB를 가리키면 일반 실행에서 막는 데만 쓴다.
 */
export const PROD_FINGERPRINTS_ENV = "OTR_PROD_FINGERPRINTS";
/**
 * 플러그인 worker가 설정을 읽거나 바꿀 때마다 OTR_HOME에 쓰는 운영 지문 파일. CLI를 직접 불러도 읽는다.
 * 지문이 하나도 없으면(파일 없음 포함) 운영 DB를 알아볼 기준이 없으므로, CLI는 패널이 보낸 기동(PANEL_LAUNCH_ENV)만 경고와 함께 띄운다.
 * { schemaVersion: 1, prodFingerprints: string[], invalid: boolean }. invalid면 운영 목록 형식이 틀린 것이다.
 */
export const PROD_FINGERPRINTS_FILE = "prod-fingerprints.json";
/**
 * 지문 갱신 중 표시. worker가 지문을 바꾸기 전에 만들고 바꾼 뒤에만 지운다. 남아 있으면 CLI는 DB 접속을 판정하지 않는다.
 * 지문 파일을 다른 프로그램이 열어 두어 바꾸지 못해도, 이 파일은 따로 만들 수 있어 이전 지문을 믿지 않게 된다.
 */
export const PROD_FINGERPRINTS_PENDING_FILE = "prod-fingerprints.pending";
/** restart가 잠금 안에서 대조할 인스턴스 UUID. 플러그인이 확인한 인스턴스가 바뀌었으면 아무것도 하지 않는다. */
export const EXPECT_INSTANCE_FLAG = "instance";

/**
 * 운영 목록이 비었을 때 패널(사람이 누른 기동·재시작·동기화)과 CLI 직접 실행을 가르는 일회용 표.
 * worker가 실행마다 임의 값을 만들어 이 환경 변수로 넘기고, 그 값의 SHA-256 16진수 이름으로 OTR_HOME/PANEL_LAUNCH_DIR에 빈 파일을 만든다.
 * CLI는 그 파일을 지워(한 번만) 패널 실행으로 본다. 값은 worker 메모리와 자식 환경에만 있어 에이전트가 쉽게 흉내 내지 못한다.
 */
export const PANEL_LAUNCH_ENV = "OTR_PANEL_LAUNCH";
export const PANEL_LAUNCH_DIR = "panel-launches";

/**
 * 더 이상 쓰지 않는 예전 개발 DB 허용 목록 파일·키. 남아 있어도 기동 판정에 쓰지 않고, doctor가 "더 이상 쓰지 않음"으로만 알린다.
 * config.json에서는 allowedDevDatabases 키다.
 */
export const ALLOWLIST_FILE = "allowed-dev-databases.json";
export const LEGACY_DEV_LIST_SOURCES = [ALLOWLIST_FILE, "config.json"] as const;
export type LegacyDevListSource = (typeof LEGACY_DEV_LIST_SOURCES)[number];

/** 기동에 필요한 경로의 점검 결과. doctor 성공의 data와 실패의 error.details에 실린다. */
export interface DoctorEnvironment {
  paths: ToolPathCheck[];
  /** 남아 있지만 쓰지 않는 예전 개발 DB 허용 목록(erp-gg만). */
  ignoredDevLists: LegacyDevListSource[];
  /** 운영 DB 접속 건수. 플러그인이 운영 목록을 넘긴 실행에서만 싣고, 그 밖에는 null이다. */
  prodCount: number | null;
  /** 모든 프로젝트 운영 지문 수. 0이면 운영 DB 차단을 할 수 없다. 지문을 읽지 못했으면 null이다. */
  prodFingerprints: number | null;
}

export interface DoctorData {
  id: string;
  workspacePath: string;
  erpType: ErpType;
  checks: DoctorCheck[];
  dbSummary: DbTarget[];
  dbConnectivity: "unverified";
  environment: DoctorEnvironment;
  /**
   * 기동은 막지 않지만 패널에 보일 DB 설정 경고. 자유 문구 대신 구조로 싣는다(이름은 CLI가 가린 JNDI 이름).
   * 이 키가 생기기 전의 CLI는 싣지 않는다.
   */
  dbNotices?: DbNotice[];
  /**
   * 작업트리 context.xml의 Resource 이름(가린 값). 운영 기동 확인 화면이 운영으로 바꿀 것과 개발 그대로 둘 것을 나눠 보이는 데 쓴다.
   * 판정이 실패한 doctor는 error.details에 같은 키로 싣는다. 이 키가 생기기 전의 CLI는 싣지 않는다.
   */
  contextResources?: string[];
}

export const DB_NOTICE_CODES = ["SECONDARY_JNDI_MISSING", "DB_UNVERIFIED"] as const;
export type DbNoticeCode = (typeof DB_NOTICE_CODES)[number];
/**
 * SECONDARY_JNDI_MISSING: sfw_conf.xml의 보조 JNDI(name)에 해당하는 Resource가 context.xml에 없다.
 * DB_UNVERIFIED: 접속 형식을 판정할 수 없어(Oracle host:port:SID가 아님 등) 운영 목록과 같은지 확인하지 못하고 개발로 띄운다.
 */
export interface DbNotice {
  code: DbNoticeCode;
  name: string;
  source?: DbSource;
}

export const RENDER_FILES = ["WEB-INF/web.xml", "WEB-INF/config/sfw_conf.xml"] as const;
export type RenderFile = (typeof RENDER_FILES)[number];

export const DCODE_SFW_PATH_VARIABLES = [
  "WORK_DIR",
  "SERVER_DIR",
  "SERVER_DOC_DIR",
  "ATTCH_DIR",
  "REPORT_DIR",
  "UPLOAD_DIR",
] as const;
export type DcodeSfwPathVariable = (typeof DCODE_SFW_PATH_VARIABLES)[number];

export const RENDER_ITEMS = ["FrameworkFilter.config", ...DCODE_SFW_PATH_VARIABLES] as const;
export type RenderItem = (typeof RENDER_ITEMS)[number];

/**
 * CONFIG_MISSING·CONFIG_INVALID 오류의 details.kind. 어느 설정이 원인인지 패널이 나눠 보이는 데 쓴다.
 * paths: 경로 4개(details.key), ports: HTTP 포트 대역(OTR_HTTP_PORT_RANGE), prod: 운영 DB 접속(형식 오류, --allow-prod인데 비어 있음, 모든 프로젝트 운영 접속이 비어 CLI 직접 실행을 막음),
 * config: config.json, fingerprints: 운영 지문, project: 플러그인이 넘긴 설정의 프로젝트가 작업트리와 다름.
 */
export const CONFIG_PROBLEM_KINDS = ["paths", "ports", "prod", "config", "fingerprints", "project"] as const;
export type ConfigProblemKind = (typeof CONFIG_PROBLEM_KINDS)[number];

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

/** remove가 지운 인스턴스. 지운 폴더는 OTR_HOME/instances/<id> 하나뿐이다. */
export interface RemoveData {
  id: string;
  instanceUuid: string;
  instanceDir: string;
}

export interface CommandData {
  doctor: DoctorData;
  start: InstanceState;
  stop: InstanceState;
  restart: InstanceState;
  status: StatusData | StatusAllData;
  sync: SyncData;
  remove: RemoveData;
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
  const required = keys.filter((key) => key !== "dbMode");
  if (required.length !== STATE_KEYS.size || !required.every((key) => STATE_KEYS.has(key))) return false;
  if ("dbMode" in value && !(DB_MODES as readonly unknown[]).includes(value.dbMode)) return false;
  const { ports, dbSummary, logs, lastError, pid, processCreatedAt } = value;
  return (
    value.schemaVersion === SCHEMA_VERSION &&
    isInstanceId(value.id) &&
    typeof value.instanceUuid === "string" &&
    isErpType(value.erpType) &&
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

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isToolPathCheck(value: unknown): value is ToolPathCheck {
  return (
    isRecord(value) &&
    (TOOL_KEYS as readonly unknown[]).includes(value.key) &&
    (value.path === null || typeof value.path === "string") &&
    (PATH_SOURCES as readonly unknown[]).includes(value.source) &&
    typeof value.ok === "boolean" &&
    typeof value.detail === "string" &&
    isStringArray(value.candidates) &&
    (value.origin === undefined || (DETECT_ORIGINS as readonly unknown[]).includes(value.origin)) &&
    (value.problem === undefined || (DETECT_PROBLEMS as readonly unknown[]).includes(value.problem))
  );
}

export function isDoctorEnvironment(value: unknown): value is DoctorEnvironment {
  return (
    isRecord(value) &&
    Array.isArray(value.paths) &&
    value.paths.length === TOOL_KEYS.length &&
    value.paths.every(isToolPathCheck) &&
    TOOL_KEYS.every((key, at) => (value.paths as ToolPathCheck[])[at]!.key === key) &&
    Array.isArray(value.ignoredDevLists) &&
    value.ignoredDevLists.every((source) => (LEGACY_DEV_LIST_SOURCES as readonly unknown[]).includes(source)) &&
    (value.prodCount === null || isCount(value.prodCount)) &&
    (value.prodFingerprints === null || isCount(value.prodFingerprints))
  );
}

function isDbNotice(value: unknown): value is DbNotice {
  if (!isRecord(value)) return false;
  const required = Object.keys(value).filter((key) => key !== "source");
  if (required.length !== 2 || !required.includes("code") || !required.includes("name")) return false;
  if (!(DB_NOTICE_CODES as readonly unknown[]).includes(value.code) || typeof value.name !== "string") return false;
  return !("source" in value) || value.source === undefined || (DB_SOURCES as readonly unknown[]).includes(value.source);
}

function isDoctorData(value: unknown): value is DoctorData {
  return (
    isRecord(value) &&
    isInstanceId(value.id) &&
    typeof value.workspacePath === "string" &&
    isErpType(value.erpType) &&
    Array.isArray(value.checks) &&
    value.checks.every(isDoctorCheck) &&
    isDbSummary(value.dbSummary) &&
    value.dbConnectivity === "unverified" &&
    isDoctorEnvironment(value.environment) &&
    (value.dbNotices === undefined || (Array.isArray(value.dbNotices) && value.dbNotices.every(isDbNotice))) &&
    (value.contextResources === undefined ||
      (Array.isArray(value.contextResources) && value.contextResources.every((name) => typeof name === "string")))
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

function isRemoveData(value: unknown): value is RemoveData {
  return hasExactStrings(value, ["id", "instanceUuid", "instanceDir"]) && isInstanceId((value as Record<string, unknown>).id);
}

const DATA_GUARDS: { [C in Command]: (value: unknown) => value is CommandData[C] } = {
  doctor: isDoctorData,
  start: isInstanceState,
  stop: isInstanceState,
  restart: isInstanceState,
  status: isStatusData,
  sync: isSyncData,
  remove: isRemoveData,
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

/**
 * 운영체제·Node가 영문으로 주는 오류 코드의 한국어 설명. CLI와 플러그인이 오류 문구 앞에 붙여, 영문 원문만 보이지 않게 한다.
 */
export const SYSTEM_ERROR_HINTS: Readonly<Record<string, string>> = {
  EBUSY: "다른 프로그램(탐색기·편집기·백신 등)이 파일이나 폴더를 쓰고 있습니다. 그 프로그램을 닫고 다시 하세요",
  EPERM: "권한이 없거나 다른 프로그램이 잠가 두어 파일을 바꾸지 못했습니다. 그 파일을 연 프로그램을 닫고 다시 하세요",
  EACCES: "파일이나 폴더에 접근할 권한이 없습니다. 폴더 권한을 확인하세요",
  ENOENT: "필요한 파일이나 폴더가 없습니다. 경로를 확인하세요",
  ENOTDIR: "폴더여야 할 자리에 파일이 있습니다. 경로를 확인하세요",
  EEXIST: "같은 이름의 파일이나 폴더가 이미 있습니다",
  ENOSPC: "디스크 공간이 부족합니다. 공간을 확보한 뒤 다시 하세요",
  EMFILE: "열린 파일이 너무 많습니다. 잠시 뒤 다시 하세요",
  ENAMETOOLONG: "경로가 너무 깁니다. 더 짧은 폴더에서 작업하세요",
};

/** `EBUSY: resource busy…`처럼 알려진 코드로 시작하는 문구면 한국어 설명을 앞에 붙인다. 이미 설명이 붙었으면 그대로 둔다. */
export function explainSystemError(message: string, code?: unknown): string {
  const found = typeof code === "string" && Object.hasOwn(SYSTEM_ERROR_HINTS, code) ? code : /\b(E[A-Z]{3,15})\b/.exec(message)?.[1];
  if (found === undefined || !Object.hasOwn(SYSTEM_ERROR_HINTS, found)) return message;
  const hint = `${SYSTEM_ERROR_HINTS[found]}(${found})`;
  return message.startsWith(hint) ? message : `${hint}. 원문: ${message}`;
}
