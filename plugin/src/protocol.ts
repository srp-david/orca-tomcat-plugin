import { ERP_TYPES, type ErpType, type ErrorInfo, type InstancePorts, type InstanceStatus, type Phase } from "./contract.ts";
import type { EditableKey, SettingsField, SettingsValues } from "./settings-format.ts";

/** 목록 한 줄과 제어 판정에 필요한 요약. 브리지로 보내므로 순수 JSON만 담는다. */
export type InstanceSummary = {
  id: string;
  instanceUuid: string;
  workspaceKey: string;
  /** state.json의 프로젝트. 인스턴스 탭이 프로젝트별로 묶는다. */
  erpType: ErpType;
  /** 목록에 보일 만큼만 남긴 경로. 명령 대상은 workspaceKey로 가린다. */
  displayPath: string;
  workspaceName: string;
  workspaceMissing: boolean;
  status: InstanceStatus;
  phase: Phase;
  /** 기록된 PID가 살아 있고 이 인스턴스의 것이 아니라는 기록이 없다. */
  alive: boolean;
  /** 다른 명령이 이 인스턴스를 바꾸는 중이다. */
  transitioning: boolean;
  /** false면 이번 조회에서 state.json을 읽지 못해 마지막으로 읽은 값을 보인다. */
  stateReadable: boolean;
  httpPort: number;
  /** 이번 기동이 응답하는 것을 확인한 loopback URL */
  openableUrl: string | null;
  /** state.json의 dbMode가 prod. 운영 DB 조회 모드로 뜬 인스턴스다. */
  prodDatabase: boolean;
  /** 작업트리가 없고 JVM이 없어 폴더를 지울 수 있는 인스턴스(cleanupCandidateOf). */
  cleanupCandidate: boolean;
  /** 정리 대상의 인스턴스 폴더 용량(바이트). 정리 대상이 아니거나, 아직 재는 중이거나, 재지 못했으면 null이다. */
  sizeBytes: number | null;
  /** 정리 대상인데 폴더를 재지 못했다(읽을 수 없거나 관리 경로가 링크). 이 기록으로는 다시 재지 않는다. */
  sizeUnknown: boolean;
};

/** 현재 워크트리 카드에만 싣는 상세. 화면에만 쓰는 글은 worker가 바이트 한도에 맞춰 줄인 것이다. */
export type InstanceDetail = InstanceSummary & {
  pid: number | null;
  ports: InstancePorts;
  url: string;
  db: string;
  logPath: string;
  lastError: ErrorInfo | null;
};

export type InstanceCore = Omit<InstanceSummary, "displayPath" | "workspaceName">;

export type CardInstance = Omit<InstanceDetail, "displayPath" | "workspaceName">;

export type ActiveWorkspace =
  | {
      kind: "erp";
      workspacePath: string;
      workspaceKey: string;
      displayName: string;
      branch: string | null;
      erpType: ErpType;
      instance: InstanceDetail | null;
    }
  | {
      /** later: 알아보지만 아직 기동하지 않는 프로젝트 */
      kind: "non-erp" | "remote" | "later";
      workspacePath: string;
      workspaceKey: null;
      displayName: string;
      branch: string | null;
      erpType: null;
      instance: null;
    }
  | {
      kind: "truncated";
      workspacePath: null;
      workspaceKey: null;
      displayName: string;
      branch: string | null;
      erpType: null;
      instance: null;
    }
  | { kind: "none"; workspacePath: null; workspaceKey: null; displayName: null; branch: null; erpType: null; instance: null };

export type DbPreflightStatus =
  | "checking"
  | "dev_ready"
  | "prod_blocked"
  | "context_missing"
  | "config_issue"
  /** 설정의 CLI가 이 플러그인보다 이전 버전이라 호환 표시를 거절했다. */
  | "cli_mismatch"
  | "unknown";

/** 이전 CLI가 호환 표시 인자를 INVALID_ARGUMENT로 거절했을 때의 안내. 이 플러그인은 그 밖의 인자 오류를 만들지 않는다. */
export const CLI_MISMATCH =
  "설정의 CLI가 이 플러그인보다 이전 버전이라 명령을 거절했습니다. 설정의 CLI 경로(cliPath)를 이 저장소의 최신 CLI로 바꾸세요.";

/** 운영 목록이 비었을 때 사전 진단에 붙이는 경고(패널 기동은 띄우고, 에이전트·CLI 직접 실행은 CLI가 막는다). */
export const PROD_LIST_EMPTY_WARNING =
  "운영 DB 접속이 비어 있어 운영 DB 차단을 할 수 없습니다. 여기서 누른 기동은 띄우지만 에이전트·CLI 직접 실행은 막힙니다. 설정 탭에서 프로젝트마다 운영 DB 접속을 적으세요.";

/** 판정을 고칠 곳. settings면 실행 탭이 「설정 탭 열기」 버튼을 함께 보인다. */
export type PreflightFix = "settings" | "workspace" | "cli" | null;

/**
 * 기동 전에 doctor --json으로 본 DB 설정 판정. 모든 글은 worker가 고정 문구와 검증한 구조(가린 이름·파일 이름·줄 번호)로 만든다.
 * label은 배지, title은 한국어 요약 제목, detail은 무엇이 어디서 틀렸고 어떻게 고치는지, code는 영문 오류 코드(작게 보인다)다.
 */
export type DbPreflight = {
  status: DbPreflightStatus;
  label: string;
  title: string;
  detail: string;
  code: string | null;
  fix: PreflightFix;
  /** 모든 프로젝트 운영 지문(또는 예전 공통 운영 접속) 오류일 때 true다. 표시 문구 마스킹과 무관하게 패널이 판정한다. */
  globalProd?: true;
  /** HTTP 포트 대역 설정(OTR_HTTP_PORT_RANGE) 오류일 때 true다. 실행 탭 설정 열기가 포트 구역을 펼치는 데 쓴다. */
  portIssue?: true;
  /** 기동은 막지 않지만 알릴 DB 설정 경고(보조 JNDI Resource 없음, 판정 불가 접속, 운영 목록 비어 있음 등) */
  warnings: string[];
  /** 기동은 막지 않지만 알릴 HTTP 포트 대역 경고(타 프로젝트 유효 대역과 겹침 등) */
  portWarnings?: string[];
};

/**
 * doctor가 본 경로 한 줄. value는 worker가 구조화된 값으로 만든 글이다.
 * auto는 경로를 자동 탐지로 정하려 했을 때(설정·config.json 값이 없음) 그 결과 글이다. 설정 칸이 비었을 때 칸 설명으로 보인다.
 */
export type EnvironmentItem = { label: string; value: string; ok: boolean; auto?: string };

/** 패널에서 읽기만 하는 실행 환경 점검. 고치는 곳은 플러그인 설정이다. */
export type EnvironmentView = {
  paths: EnvironmentItem[];
};

/**
 * DB 가드 상태. prodListEmpty는 모든 프로젝트 운영 접속이 비어 운영 DB를 알아볼 기준이 없다는 것이다
 * (패널 기동은 경고 후 띄우고, 에이전트·CLI 직접 실행은 CLI가 막는다).
 */
export type DbGuardView = { prodListEmpty: boolean };

/**
 * 플러그인 설정의 운영 DB 접속을 worker가 읽어 가린 요약. 비어 있으면 null이다.
 * error가 있으면 형식이 틀린 것이고 운영 기동을 보이지 않는다.
 */
export type ProdAllowlistView = { count: number; entries: string[]; error: string | null };

/** Orca 암호화 보관함의 보호 상태. unknown은 상태를 묻지 못한 경우다(운영 기동을 막는다). */
export type SecretProtection = "os-keyring" | "unavailable" | "unknown";

/**
 * 운영 비밀번호 보관 상태. saved는 운영 설정 항목 순서대로 보관함에 비밀번호가 있는지다(값은 싣지 않는다).
 * blocked가 있으면 운영 기동 버튼을 막고 설정 탭에 이유를 보인다.
 */
export type ProdSecretsView = { protection: SecretProtection; saved: boolean[]; blocked: ProdBlock | null };

/**
 * 운영 기동을 막는 이유. missing-passwords(보관함에 비밀번호가 없는 운영 접속이 있음)만 사람이 비밀번호를 입력해 푸는 상태 안내이고,
 * vault(보관함을 쓸 수 없거나 확인·읽기 실패)와 migration(예전 설정·보관함 이전 실패)은 패널에서 숨기지 않는다.
 */
export type ProdBlock = { cause: "missing-passwords" | "vault" | "migration"; message: string };

/**
 * 예전 전역 설정·보관함 키를 erp-gg로 옮기는 일의 상태. pending은 옮기지 못한 칸(다음에 다시 옮김), conflicts는 예전 칸과
 * erp-gg 칸 값이 달라 옮기지 않은 칸(erp-gg 칸 값을 씀), error는 사람이 알아야 하는 이유다.
 */
export type LegacyMigrationView = { pending: EditableKey[]; conflicts: EditableKey[]; error: string | null };

/**
 * 설정 탭 저장의 1단계(runner.armSettings)가 받는 답. 저장 토큰은 요청한 패널에만 보낸다(runner.settingsArmed).
 * 패널 편집은 사람만 하도록, 패널 이벤트를 받지 못하는 호출(orca plugin dev request 등)은 저장하지 못한다.
 */
export type SettingsConfirmation = { ok: true; expiresInSeconds: number };

export type SettingsArmed = { requestId: string; token: string };

/**
 * 설정 탭 저장. changes는 패널에서 고친 칸만, base는 그 칸을 고치기 시작할 때의 값이다. worker는 고치지 않은 칸을
 * 건드리지 않고, base와 지금 설정이 다르면(다른 화면에서 바뀜) 저장하지 않는다.
 * passwords는 운영 JNDI 이름별로 새 비밀번호(문자열) 또는 지우기(null)다. 적지 않은 이름은 그대로 둔다.
 */
export type SettingsSave = {
  token: string;
  /** 저장할 프로젝트. 이 프로젝트의 칸과 보관함 키만 바꾼다. */
  project: ErpType;
  changes: Partial<SettingsValues>;
  base: Partial<SettingsValues>;
  passwords: Record<string, string | null>;
  /** 비밀번호 칸을 그린 운영 접속 글(비밀번호 없음). 그사이 운영 접속이 바뀌었으면 비밀번호를 저장하지 않는다. */
  prodView: string;
};

/**
 * 설정 가져오기 저장. text는 붙여넣은 파일 내용 원문이다(worker가 같은 검사를 다시 한다). base는 미리보기에서 본
 * 프로젝트별 운영 접속 글(비밀번호 없음)이고, 지금 설정과 다르면(다른 화면에서 바뀜) 어느 프로젝트도 저장하지 않는다.
 * 토큰은 설정 탭 저장과 같은 1단계(runner.armSettings)로 이 패널에만 온 것이다.
 */
export type SettingsImport = { token: string; text: string; base: Partial<Record<ErpType, string>> };

/** 형식이 틀리면 아무것도 저장하지 않고 칸별 이유(줄 번호만, 줄 내용 없음)를 돌려준다. */
export type SettingsReply =
  | { ok: true }
  | { ok: false; code: string; message: string; fields?: Partial<Record<SettingsField, string>> };

export const NOTICE_IDS = [
  "sameValues",
  "prodPurpose",
  "transfer",
  "dbWarnings",
  "portWarnings",
  "prodBlocked",
  "workspacesError",
  "workspacesTruncated",
  "cleanup",
  "readError",
  "prodListEmpty",
  "portOverlap",
  "restoredImport",
] as const;
export type NoticeId = (typeof NOTICE_IDS)[number];

export function textHash(text: string): string {
  let hash = 0x811c9dc5;
  for (const char of text) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

export function noticeKey(id: NoticeId, project: ErpType | undefined, text: string): string {
  return `${project === undefined ? id : `${id}:${project}`}:${textHash(text)}`;
}

const NOTICE_KEY = new RegExp(`^(?:${NOTICE_IDS.join("|")})(?::(?:${ERP_TYPES.join("|")}))?:[0-9a-f]{8}$`);

export const isNoticeKey = (key: unknown): key is string => typeof key === "string" && NOTICE_KEY.test(key);
export const HIDE_REQUEST_LIMIT = 50;
export type HideReply = { ok: true } | { ok: false; message: string };

/**
 * 패널의 운영 기동 1단계(runner.armProd)가 받는 답. 확인 토큰은 싣지 않는다.
 * 요청 응답은 패널이 아닌 호출(orca plugin dev request 등)도 받을 수 있기 때문이다.
 */
export type ProdConfirmation = { ok: true; targets: string[]; kept: string[]; expiresInSeconds: number };

/**
 * 운영 기동 확인 토큰. worker가 열린 패널에만 보낸다(runner.prodArmed). 한 번만, 짧은 시간 안에만 쓸 수 있고,
 * 발급할 때의 운영 목록과 인스턴스에 묶인다.
 */
export type ProdArmed = {
  /** 1단계를 누른 패널이 만든 식별자. 패널은 자기가 기다리는 요청의 확인만 보인다. */
  requestId: string;
  workspaceKey: string;
  kind: "start" | "restart";
  instanceUuid: string | null;
  token: string;
  /** 운영 접속으로 바꿀 Resource(`이름 PROD ***:포트/SID`) */
  targets: string[];
  /**
   * 운영 접속에 이름이 없어 작업트리 값(개발 DB) 그대로 둘 것(`FACTORY: 개발 DB 그대로`)과, context.xml에 없어 쓰지 않을 운영 접속 안내.
   * 작업트리의 사전 진단(doctor)이 Resource 이름을 아직 주지 않았으면 일반 안내 한 줄이다.
   */
  kept: string[];
  expiresInSeconds: number;
};

export type WorkspaceOption = {
  workspaceKey: string;
  erpType: ErpType;
  label: string;
  displayName: string;
  branch: string | null;
  running: boolean;
  httpPort: number | null;
};

/** 패널 카드와 카드 명령의 대상. 활성 워크트리가 ERP가 아니어도 고를 수 있다. */
/** 알아보지만 아직 기동하지 않는 프로젝트의 작업트리. 선택기에 고를 수 없게 보인다. */
export type UnsupportedWorkspace = { project: string; label: string; reason: string };

export type SelectedWorkspace = {
  workspaceKey: string;
  displayName: string;
  branch: string | null;
  erpType: ErpType;
  instance: CardInstance | null;
  dbPreflight: DbPreflight;
  /** 이 작업트리의 마지막 doctor가 보인 점검. 진단 전이거나 진단 중이면 null이다. */
  environment: EnvironmentView | null;
};

export type ActionKind = "start" | "stop" | "restart" | "sync" | "remove";

export type PendingAction = { actionId: string; kind: ActionKind; workspaceKey: string };

/** 끝난 명령이 state.json에 남기지 못한 결과 */
export type ActionNotice = {
  actionId: string;
  kind: ActionKind;
  workspaceKey: string;
  tone: "success" | "danger";
  message: string;
};

export type RunnerSnapshot = {
  active: ActiveWorkspace;
  /** 이 컴퓨터에 열린 ERP 작업트리. 표시 한도 안의 것만 싣고 전체 수는 workspacesTotal에 있다. */
  workspaces: WorkspaceOption[];
  workspacesTotal: number;
  /** 아직 지원하지 않는 프로젝트의 작업트리(표시 한도 안의 것) */
  unsupportedWorkspaces: UnsupportedWorkspace[];
  /** workspace.list가 잘려 빠진 작업트리가 있을 수 있다. */
  workspacesTruncated: boolean;
  /** workspace.list를 읽지 못해 작업트리가 하나도 없는 것처럼 보인다. */
  workspacesError: string | null;
  selected: SelectedWorkspace | null;
  /** 표시 한도와 전송 예산 안의 행. 전체 수는 totals에 있다. */
  instances: InstanceSummary[];
  /** 행을 자르기 전 전체에서 센 값 */
  totals: { instances: number; active: number };
  /** v1 계약과 맞지 않아 건너뛴 state.json 수 */
  invalidStates: number;
  /** 읽지 못한 state.json이 있으면 그 사실. 이전 값은 stateReadable이 false로 남는다. */
  readError: string | null;
  pending: PendingAction[];
  notices: ActionNotice[];
  cliError: string | null;
  /** 프로젝트별 운영 DB 접속 요약. 운영 기동은 고른 작업트리의 프로젝트 것만 쓴다. */
  prodAllowlist: Record<ErpType, ProdAllowlistView | null>;
  prodSecrets: Record<ErpType, ProdSecretsView>;
  legacy: LegacyMigrationView;
  dbGuard: DbGuardView;
  /** 행을 자르기 전 전체에서 센 정리 대상. bytes는 잰 것만 더한 값이고, measuring은 아직 재는 수, unknown은 재지 못한 수다. */
  cleanup: CleanupTotals;
  updatedAt: string;
};

export type CleanupTotals = { count: number; bytes: number; measuring: number; unknown: number };

/**
 * 인스턴스 폴더 정리의 1단계(runner.armRemove)가 받는 답. 확인 토큰은 싣지 않는다.
 * 요청 응답은 패널이 아닌 호출도 받을 수 있기 때문이다.
 */
export type RemoveConfirmation = { ok: true; expiresInSeconds: number };

/** 인스턴스 폴더 정리 확인 토큰. worker가 1단계를 요청한 그 패널에만 보낸다(runner.removeArmed). 그 패널에서 한 번만, 짧은 시간 안에만 쓸 수 있다. */
export type RemoveArmed = ActionTarget & {
  requestId: string;
  token: string;
  workspaceName: string;
  displayPath: string;
  sizeBytes: number | null;
  sizeUnknown: boolean;
  prodDatabase: boolean;
  expiresInSeconds: number;
};

/** 패널이 누른 순간 보고 있던 인스턴스. worker가 실행 직전의 상태와 대조한다. */
export type ActionTarget = { workspaceKey: string; instanceId: string; instanceUuid: string };

export type ActionReply =
  | { ok: true; accepted: true; actionId: string }
  | { ok: false; code: string; message: string };

export type Control = "start" | "busy" | "serve" | "stop-only" | "unverified";

/** 패널이 그릴 버튼과 worker가 받아들일 명령을 정하는 단 하나의 판정 */
export function controlOf(instance: InstanceCore | null, pending: boolean): Control {
  if (pending || instance?.transitioning) return "busy";
  if (instance === null) return "start";
  if (!instance.stateReadable) return "unverified";
  if (instance.status === "running" || instance.status === "degraded") return "serve";
  return instance.alive ? "stop-only" : "start";
}

export function isActive(instance: InstanceCore): boolean {
  return instance.alive || instance.status === "starting";
}

const CLEANABLE: ReadonlySet<InstanceStatus> = new Set(["stopped", "stale", "failed"]);

/**
 * 폴더를 지울 수 있는 인스턴스: 작업트리 폴더가 없고, 이번 조회에서 state.json을 읽었고, JVM이 없고, 바뀌는 중이 아니다.
 * 확인 불가(unknown)·기동 중 기록은 넣지 않는다. CLI가 잠금 안에서 같은 조건을 다시 본다.
 */
export function cleanupCandidateOf(instance: Omit<InstanceCore, "cleanupCandidate" | "sizeBytes" | "sizeUnknown">): boolean {
  return (
    instance.workspaceMissing &&
    instance.stateReadable &&
    !instance.alive &&
    !instance.transitioning &&
    CLEANABLE.has(instance.status)
  );
}

/** 폴더 용량을 MB·GB로 짧게 보인다. */
export function formatBytes(bytes: number): string {
  const mib = bytes / 1024 / 1024;
  if (mib >= 1024) return `${(mib / 1024).toFixed(1)} GB`;
  if (mib >= 10) return `${Math.round(mib)} MB`;
  return `${mib.toFixed(1)} MB`;
}

/** 이 인스턴스의 ERP 컨텍스트를 가리키는 URL이면 정규화한 값을, 아니면 null을 준다. */
export function openableUrlOf(raw: string, httpPort: number): string | null {
  const decoded = decodeOrNull(raw);
  if (decoded === null || [raw, decoded].some((text) => /\\|\.\.|%2e|%2f|%5c/i.test(text))) return null;
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (url === null || url.protocol !== "http:" || url.hostname !== "127.0.0.1") return null;
  if (Number(url.port) !== httpPort || url.username !== "" || url.password !== "") return null;
  const inContext = url.pathname === "/hypertexERP" || url.pathname.startsWith("/hypertexERP/");
  return inContext ? url.href : null;
}

function decodeOrNull(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

declare module "orca" {
  interface PluginRequests {
    /** opened는 패널을 (다시) 열 때다. 지난 명령의 성공·실패 안내를 지운 상태를 답한다. */
    "runner.snapshot": { input: { opened?: boolean } | undefined; output: RunnerSnapshot };
    /** 새로고침. 지난 명령의 성공·실패 안내도 지운다. */
    "runner.refresh": { output: RunnerSnapshot };
    /** 안내 하나를 닫는다(×). 지운 뒤의 상태를 답한다. */
    "runner.dismissNotice": { input: { actionId: string }; output: RunnerSnapshot | ActionReply };
    /** 지금 로컬 ERP 목록에 없는 키는 실패로 답하고, 고르면 바뀐 상태를 답한다. */
    "runner.selectWorkspace": { input: { workspaceKey: string }; output: ActionReply | RunnerSnapshot };
    /** prodToken은 runner.prodArmed로 패널에 온 운영 기동 확인이다. 없으면 일반(개발 DB) 기동이다. */
    "runner.start": { input: { workspaceKey: string; debug: boolean; prodToken?: string }; output: ActionReply };
    /** 선택한 작업트리 카드에서만 부르므로 선택과도 대조한다. 운영 인스턴스는 prodToken이 있어야 한다. */
    "runner.restart": { input: ActionTarget & { prodToken?: string }; output: ActionReply };
    /** 운영 기동·재시작의 1단계. 사람이 패널에서 다시 눌러야 하는 확인을 만든다. */
    "runner.armProd": {
      input: { requestId: string; workspaceKey: string; kind: "start" | "restart"; instanceUuid?: string };
      output: ProdConfirmation | ActionReply;
    };
    "runner.sync": { input: ActionTarget; output: ActionReply };
    /** from이 card면 선택한 작업트리와도 대조하고, list면 삭제된 워크트리의 인스턴스도 중지할 수 있다. */
    "runner.stop": { input: ActionTarget & { from: "card" | "list" }; output: ActionReply };
    /** 인스턴스 폴더 정리의 1단계. 정리 대상인지 worker가 확인하고, 패널에서 다시 눌러야 하는 확인을 만든다. */
    "runner.armRemove": { input: ActionTarget & { requestId: string }; output: RemoveConfirmation | ActionReply };
    /** removeToken은 runner.removeArmed로 이 패널에 온 확인이다. 없거나 지났거나 다른 패널이 받은 것이면 CLI를 부르지 않는다. */
    "runner.remove": { input: ActionTarget & { removeToken: string }; output: ActionReply };
    "runner.visibility": { input: { visible: boolean } };
    /** 설정 탭 저장의 1단계. 저장 토큰을 요청한 패널에만 보낸다. */
    "runner.armSettings": { input: { requestId: string }; output: SettingsConfirmation | SettingsReply };
    /** 형식을 검사한 뒤 settings.set·secrets.set으로 저장하고 doctor를 다시 돌린다. */
    "runner.saveSettings": { input: SettingsSave; output: SettingsReply };
    /** 설정 가져오기. 파일에 있는 프로젝트의 운영 접속 목록을 바꾸고, 기존 규칙대로 그 프로젝트 보관함을 정리한다. */
    "runner.importSettings": { input: SettingsImport; output: SettingsReply };
    /** 패널이 숨긴 경고·팁 열쇠를 숨김 기록에 더한다. 기록은 worker만 쓴다. */
    "runner.hideNotices": { input: { keys: string[] }; output: HideReply };
  }
  interface PluginPanelEvents {
    "runner.changed": RunnerSnapshot;
    "runner.prodArmed": ProdArmed;
    "runner.removeArmed": RemoveArmed;
    "runner.settingsArmed": SettingsArmed;
  }
}
