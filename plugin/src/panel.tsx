import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Field,
  Heading,
  IconButton,
  Input,
  KeyValue,
  List,
  ListItem,
  Row,
  Select,
  Separator,
  Skeleton,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  atom,
  derived,
  host,
  plugin,
  read,
  set,
  settings,
  type JsonValue,
  type OrcaNode,
  type PanelContext,
  type ReadonlyAtom,
  type Tone,
} from "orca";
import {
  controlOf,
  formatBytes,
  HIDE_REQUEST_LIMIT,
  isActive,
  noticeKey,
  textHash,
  openableUrlOf,
  type ActionNotice,
  type ActionReply,
  type ActionTarget,
  type ActiveWorkspace,
  type DbPreflightStatus,
  type CardInstance,
  type CleanupTotals,
  type EnvironmentView,
  type InstanceCore,
  type InstanceSummary,
  type NoticeId,
  type PendingAction,
  type ProdAllowlistView,
  type ProdSecretsView,
  type RemoveArmed,
  type RunnerSnapshot,
  type SelectedWorkspace,
  type SettingsReply,
  type SettingsSave,
} from "./protocol.ts";
import {
  EDITABLE_KEYS,
  FIELD_LABELS,
  PROD_FORMAT,
  TOOL_LABELS,
  overlappingHttpPortProjects,
  parseProdSetting,
  portOverlapWarningText,
  prodNames,
  prodTargets,
  stripProdPasswords,
  targetOf as prodTargetOf,
  type EditableKey,
  type SettingsField,
  type SettingsValues,
} from "./settings-format.ts";
import { buildExport, diffImport, importBase, parseImport, type ImportChange, type ImportedProject } from "./settings-transfer.ts";
import {
  HTTP_PORT_BANDS,
  TOOL_KEYS,
  formatHttpPortRange,
  parseHttpPortRange,
  type ErrorCode,
  type Phase,
} from "./contract.ts";
import { LEGACY_PROJECT, PROJECTS, isProject, settingKey, UNSUPPORTED_PROJECTS, type Project } from "./projects.ts";

type Origin = "card" | "list";

const CONFIRM_MS = 3_000;

const snapshot = atom<RunnerSnapshot | null>(null);
const failure = atom<string | null>(null);
const sending = atom(false);
const armedStop = atom<string | null>(null);
/** 인스턴스 탭에서 누른 명령. 인스턴스 탭은 이 명령의 결과만 보이고, 다른 탭의 안내는 되풀이하지 않는다. */
const listActions = atom<string[]>([]);

type ArmedProd = { workspaceKey: string; kind: "start" | "restart"; instanceUuid: string | null; token: string; targets: string[]; kept: string[] };
const armedProd = atom<ArmedProd | null>(null);
/** 이 패널이 1단계를 눌러 기다리는 요청. 다른 패널·외부 요청이 만든 확인은 보이지 않는다. */
let awaitingArm: string | null = null;
let armCounter = 0;

type ArmedRemove = Omit<RemoveArmed, "requestId" | "expiresInSeconds">;
/** 인스턴스 폴더 정리의 확인 단계. worker가 이 패널이 기다리는 요청에만 보낸 토큰이 들어 있다. */
const armedRemove = atom<ArmedRemove | null>(null);
let awaitingRemove: string | null = null;

const TABS = ["run", "instances", "settings", "share"] as const;
type TabKey = (typeof TABS)[number];
/** 마지막으로 본 탭. 이 플러그인의 다음 패널 실행에도 남는다. */
const tab = atom<string>("runnerTab", "run", { persist: "plugin" });

/**
 * 상태가 이어지는 동안 계속 그려지는 비차단 안내만 둔다.
 * 기동·저장을 막는 오류, 운영 DB 실행 중 표시, 두 단계 확인 상자, 실패 결과는 넣지 않는다.
 */
const NOTICES: Record<NoticeId, string> = {
  sameValues: "설정 값 설명 닫기",
  prodPurpose: "운영 DB 접속 설명 닫기",
  transfer: "내보내기·가져오기 설명 닫기",
  dbWarnings: "DB 설정 경고 닫기",
  portWarnings: "HTTP 포트 대역 경고 닫기",
  prodBlocked: "운영 DB 기동 불가 안내 닫기",
  workspacesError: "작업공간 목록 오류 닫기",
  workspacesTruncated: "작업공간 목록 잘림 경고 닫기",
  cleanup: "정리 대상 안내 닫기",
  readError: "상태 확인 실패 경고 닫기",
  prodListEmpty: "운영 DB 차단 불가 경고 닫기",
  portOverlap: "HTTP 포트 대역 겹침 경고 닫기",
  restoredImport: "가져오기 미리보기 안내 닫기",
};
type StateNotice = { id: NoticeId; key: string; text: string };

const TIPS = {
  sameValues: "Orca 설정의 Tomcat Runner 플러그인 설정과 같은 값입니다. 저장은 고른 프로젝트 몫만 합니다.",
  prodPurpose:
    "운영 데이터 조회 확인용입니다. 여기 적은 운영 DB는 모든 프로젝트의 개발 기동에서 막고, 운영 기동은 실행 탭의 두 단계 확인으로만 합니다. 작업트리 context.xml은 고치지 않습니다.",
  transfer: "팀원에게 프로젝트별 운영 DB 접속(JNDI 이름·호스트·포트·SID·계정)을 나눠 줍니다. 운영 비밀번호와 실행 경로는 넣지 않습니다.",
} as const;
type TipId = keyof typeof TIPS;

const NOTICE_MS = 10_000;
const hiddenNotices: ReadonlyAtom<Record<string, JsonValue>> = atom<Record<string, JsonValue>>("settingsTips", {}, { persist: "storage" });
const hiddenUntilClosed = atom<Record<string, true>>({});

/**
 * 설정 탭의 프로젝트별 편집 상태. baseline은 마지막으로 읽은 설정(운영 설정 글은 비밀번호를 지운 것), draft는 고치는 중인 값,
 * bases는 칸마다 고치기 시작할 때의 값(저장할 때 고친 칸만 이 값과 함께 보내 다른 화면에서 바뀐 칸을 덮어쓰지 않는다),
 * passwords는 운영 JNDI 이름별 비밀번호 변경(문자열은 새 비밀번호, null은 지우기)이다. 프로젝트를 바꿔도 고친 값은 남는다.
 */
type ProjectForm = {
  baseline: SettingsValues;
  draft: SettingsValues;
  bases: Partial<SettingsValues>;
  passwords: Record<string, string | null>;
};
const forms = atom<Record<Project, ProjectForm> | null>(null);
/** 설정 탭에서 고른 프로젝트. 고르지 않았으면 실행 탭에서 고른 작업트리의 프로젝트를 따른다. */
const chosenProject = atom<Project | null>(null);
const fieldErrors = atom<Partial<Record<Project, Partial<Record<SettingsField, string>>>>>({});
const loadError = atom<string | null>(null);
const saveError = atom<string | null>(null);
const saveNotice = atom<string | null>(null);
let saveNoticeTimer: ReturnType<typeof setTimeout> | undefined;
const saving = atom(false);
/** 설정 탭 구역을 사람이 펼치거나 접은 기록(`프로젝트:구역`). 없으면 문제가 있을 때만 펼친다. */
const sectionOpen = atom<Record<string, boolean>>({});
/** 프로젝트별로 직전 스냅샷에서 본 운영 DB·실행 경로·포트 대역 문제 표식. 새 문제가 생기거나 원인이 바뀌면 접어 둔 구역을 다시 펼친다. */
let lastProdProblem: Partial<Record<Project, string | null>> = {};
let lastPathProblem: Partial<Record<Project, string | null>> = {};
let lastPortProblem: Partial<Record<Project, string | null>> = {};
let settingsLoadSeq = 0;
let awaitingToken: { requestId: string; submit: (token: string) => Promise<void>; fail: (message: string) => void } | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
const SAVE_WAIT_MS = 10_000;

const rememberedImport = atom<string | null>("settingsImport", null, { persist: "plugin" });
type OpenedImport = { text: string; projects: ImportedProject[]; base: Partial<Record<Project, string>> };
const openedImport = atom<OpenedImport | null>(null);
const importText = atom("");
const importOpen = atom(false);
/** 다른 탭(예전 버전의 설정 탭 등)에서 재열기 복원이 거절됐을 때 공유 탭 안내를 보여 주기 위한 표시. */
const restoredImportError = atom(false);

type ExportScope = Project | "all";
const exportScope = atom<ExportScope>("all");
const exportShown = atom(false);
type TransferNotice = { tone: "success" | "neutral" | "danger"; title: string; lines: string[] };
const transferNotice = atom<TransferNotice | null>(null);
let transferTimer: ReturnType<typeof setTimeout> | undefined;
const TRANSFER_NOTICE_MS = 10_000;

let visible: ReadonlyAtom<boolean>;
let panelSignal = new AbortController().signal;
let visibility = createVisibilityReporter();
let hideTimers = createHideTimers();
let disarmTimer: ReturnType<typeof setTimeout> | undefined;

function cancelDisarm(): void {
  clearTimeout(disarmTimer);
  disarmTimer = undefined;
}

const PHASES: Record<Phase, string> = {
  preparing: "준비",
  building: "Gradle 빌드",
  staging: "배포 파일 복사",
  launching: "JVM 기동",
  health: "준비 확인",
  ready: "준비됨",
  stopping: "중지",
  idle: "대기",
};

/** 운영 표시는 JVM이 살아 있거나(실패·확인 불가 상태라도) 뜨는 중일 때 보인다. */
const prodLive = (instance: InstanceCore | null): boolean => instance !== null && instance.prodDatabase && isActive(instance);

const STATUS_TONES: Record<InstanceSummary["status"], Tone> = {
  starting: "accent",
  running: "success",
  degraded: "warning",
  failed: "danger",
  stopped: "neutral",
  stale: "warning",
  unknown: "warning",
};

const STATUS_LABELS: Record<InstanceSummary["status"], string> = {
  starting: "기동 중",
  running: "실행 중",
  degraded: "응답 이상",
  failed: "실패",
  stopped: "중지됨",
  stale: "기록만 남음",
  unknown: "확인 불가",
};

/** CLI가 기동을 거절할 것이 분명한 판정. 실행 중인 인스턴스의 중지·브라우저 열기는 막지 않는다. */
const BLOCKS_START: ReadonlySet<DbPreflightStatus> = new Set(["prod_blocked", "context_missing", "cli_mismatch"]);

/** 운영 DB 기동을 막는 판정. 운영 DB 차단 예정(prod_blocked)은 개발 기준 판정이라 운영 기동은 막지 않는다. */
const BLOCKS_PROD_START: ReadonlySet<DbPreflightStatus> = new Set(["context_missing", "cli_mismatch"]);

/** 카드의 마지막 오류 제목. 영문 코드는 본문 끝에 작게 보인다. */
const ERROR_TITLES: Partial<Record<ErrorCode, string>> = {
  BUILD_FAILED: "Gradle 빌드가 실패했습니다",
  BUILD_TIMEOUT: "Gradle 빌드가 시간 안에 끝나지 않았습니다",
  BUILD_OUTPUT_MISSING: "빌드 결과물을 찾지 못했습니다",
  PORT_CONFLICT: "포트가 이미 사용 중입니다",
  JVM_EXITED: "Tomcat이 기동 중에 꺼졌습니다",
  CONTEXT_FAILED: "웹앱 컨텍스트가 시작하지 못했습니다",
  JNDI_FAILED: "기본 JNDI 조회에 실패했습니다",
  HEALTH_TIMEOUT: "Tomcat 준비 확인이 시간 안에 끝나지 않았습니다",
  STAGING_FAILED: "배포 파일을 만들지 못했습니다",
  RENDER_FAILED: "Tomcat 설정을 만들지 못했습니다",
  STOP_TIMEOUT: "Tomcat이 시간 안에 멈추지 않았습니다",
  PROD_DB_BLOCKED: "운영 DB 접속과 같은 DB가 있어 기동을 막았습니다",
  MIXED_DB_BLOCKED: "개발·운영 DB 접속이 섞여 기동을 막았습니다",
  URL_UNRECOGNIZED: "운영으로 바꿀 접속을 확인할 수 없습니다",
  CONFIG_MISSING: "필요한 설정이 빠져 있습니다",
  CONFIG_INVALID: "설정 값이 올바르지 않습니다",
  PROD_MODE_REQUIRED: "운영 DB로 실행 중인 인스턴스입니다",
  INTERRUPTED: "기동이 중간에 멈췄습니다",
};

/** 오류 코드별로 어디를 보면 되는지 덧붙인다. */
const ERROR_HINTS: Partial<Record<ErrorCode, string>> = {
  BUILD_FAILED: "아래 '자세히'의 로그 폴더에서 build.log를 열어 원인을 확인하세요.",
  BUILD_TIMEOUT: "아래 '자세히'의 로그 폴더에서 build.log를 열어 원인을 확인하세요.",
  JVM_EXITED: "아래 '자세히'의 stdout 로그를 확인하세요.",
  CONTEXT_FAILED: "아래 '자세히'의 stdout·catalina 로그를 확인하세요.",
  JNDI_FAILED: "아래 '자세히'의 stdout·catalina 로그를 확인하세요.",
  HEALTH_TIMEOUT: "아래 '자세히'의 stdout·catalina 로그를 확인하세요.",
  PORT_CONFLICT: "잠시 뒤 다시 기동하세요. 다른 Tomcat이 같은 포트를 쓰면 중지하세요.",
  PROD_MODE_REQUIRED: "'운영 DB로 재시작'을 쓰거나 중지한 뒤 다시 기동하세요.",
};

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
}

interface VisibilityReporter {
  want(visible: boolean): void;
  forgetAcknowledgement(): void;
  close(): void;
}

function createVisibilityReporter(): VisibilityReporter {
  let desired: boolean | null = null;
  let acknowledged: boolean | null = null;
  let inFlight = false;
  let snapshotGeneration = 0;
  let closed = false;

  function sendUntilAcknowledged(): void {
    if (inFlight || desired === null || desired === acknowledged) return;
    const value = desired;
    const sentIn = snapshotGeneration;
    inFlight = true;
    const delivered = () => {
      inFlight = false;
      if (sentIn === snapshotGeneration) acknowledged = value;
      sendUntilAcknowledged();
    };
    const failed = () => {
      inFlight = false;
      if (desired !== value) sendUntilAcknowledged();
    };
    queueMicrotask(() => void plugin.request("runner.visibility", { visible: value }).then(delivered, failed));
  }

  return {
    want(visible) {
      if (closed) return;
      desired = visible;
      sendUntilAcknowledged();
    },
    forgetAcknowledgement() {
      snapshotGeneration++;
      acknowledged = null;
    },
    close() {
      closed = true;
      desired = false;
      sendUntilAcknowledged();
    },
  };
}

type DrawnPlace = Exclude<TabKey, "run"> | `run:${string}`;
const drawnPlace = (current: TabKey, state: RunnerSnapshot | null): DrawnPlace =>
  current === "run" ? `run:${state?.selected?.workspaceKey ?? ""}` : current;

/** Orca 패널 API에는 렌더 밖의 효과·구독이 없어, 패널을 그릴 때 지금 화면에 보이는 열쇠에 맞춘다. */
function createHideTimers(): { track(notices: readonly StateNotice[], countFrom: DrawnPlace): void; close(): void } {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let closed = false;
  return {
    track(notices, countFrom) {
      if (closed) return;
      const drawn = new Map(notices.map(({ key }) => [`${countFrom}\n${key}`, key]));
      for (const [id, timer] of timers) {
        if (drawn.has(id)) continue;
        clearTimeout(timer);
        timers.delete(id);
      }
      for (const [id, key] of drawn) {
        if (timers.has(id)) continue;
        timers.set(
          id,
          setTimeout(() => {
            timers.delete(id);
            hideNotices([key]);
          }, NOTICE_MS),
        );
      }
    },
    close() {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}

export function setup(ctx: PanelContext): () => void {
  visible = ctx.visible;
  panelSignal = ctx.signal;
  visibility = createVisibilityReporter();
  hideTimers = createHideTimers();
  lastProdProblem = {};
  lastPathProblem = {};
  lastPortProblem = {};
  settingsLoadSeq = 0;
  ctx.subscriptions.push(
    plugin.on("runner.changed", (next) => {
      applySnapshot(next);
      visibility.forgetAcknowledgement();
      visibility.want(read(visible));
    }),
    // 확인 토큰은 요청 응답이 아니라 열린 패널로만 온다.
    plugin.on("runner.prodArmed", ({ requestId, workspaceKey, kind, instanceUuid, token, targets, kept }) => {
      if (awaitingArm === null || requestId !== awaitingArm) return;
      awaitingArm = null;
      set(armedProd, { workspaceKey, kind, instanceUuid, token, targets, kept: Array.isArray(kept) ? kept : [] });
    }),
    plugin.on("runner.removeArmed", ({ requestId, expiresInSeconds: _expires, ...armed }) => {
      if (awaitingRemove === null || requestId !== awaitingRemove) return;
      awaitingRemove = null;
      disarm();
      set(armedRemove, armed);
    }),
    // 저장 토큰도 요청 응답이 아니라 저장을 누른 패널로만 온다.
    plugin.on("runner.settingsArmed", ({ requestId, token }) => {
      const waiting = awaitingToken;
      if (waiting === null || waiting.requestId !== requestId) return;
      awaitingToken = null;
      clearTimeout(saveTimer);
      void waiting.submit(token);
    }),
    settings.onDidChange(() => void loadSettings()),
  );
  // 패널을 (다시) 열면 지난 명령의 안내는 지운 상태로 받는다.
  void load("runner.snapshot", { opened: true });
  void loadSettings();
  return () => {
    cancelDisarm();
    clearTimeout(saveTimer);
    clearTimeout(transferTimer);
    clearTimeout(saveNoticeTimer);
    hideTimers.close();
    awaitingToken = null;
    awaitingArm = null;
    awaitingRemove = null;
    visibility.close();
  };
}

const textOf = (value: JsonValue | undefined): string => (typeof value === "string" ? value : "");

/** 한 프로젝트의 칸 값. 운영 설정 글의 비밀번호는 패널에 싣지 않는다. */
function shownValues(values: Record<string, JsonValue>, project: Project): SettingsValues {
  return Object.fromEntries(
    EDITABLE_KEYS.map((key) => {
      const value = textOf(values[settingKey(project, key)]);
      return [key, key === "prodDatabases" ? stripProdPasswords(value) : value];
    }),
  ) as SettingsValues;
}

/** 설정을 다시 읽는다. 고치는 중이 아닌 칸은 새 값으로 바꾸고, 고치는 칸은 입력을 그대로 둔다. 응답 순서가 뒤바뀌어도 최신 요청만 반영한다. */
async function loadSettings(): Promise<void> {
  const seq = (settingsLoadSeq += 1);
  const open = requestingPanelOpen();
  try {
    const values = await settings.get();
    if (!open() || seq !== settingsLoadSeq) return;
    const before = read(forms);
    const next = Object.fromEntries(
      PROJECTS.map((project) => {
        const baseline = shownValues(values, project);
        const current = before?.[project];
        if (current === undefined) return [project, { baseline, draft: baseline, bases: {}, passwords: {} }];
        const draft = Object.fromEntries(
          EDITABLE_KEYS.map((key) => [key, key in current.bases ? current.draft[key] : baseline[key]]),
        ) as SettingsValues;
        return [project, { ...current, baseline, draft, passwords: keptPasswords(project, current, draft) }];
      }),
    ) as Record<Project, ProjectForm>;
    set(forms, next);
    set(loadError, null);
    const currentState = read(snapshot);
    if (currentState !== null) syncAutoOpen(currentState);
    if (read(openedImport) === null) restoreImport();
  } catch (error) {
    if (!open() || seq !== settingsLoadSeq) return;
    set(loadError, `설정을 읽지 못했습니다: ${messageOf(error)}`);
  }
}

/**
 * 다른 화면에서 운영 접속이 바뀌어 입력 칸이 새 글을 따르면, 접속 대상이 바뀐 이름의 비밀번호 입력(지우기 포함)은 버린다.
 * 이전 접속에 쓰려던 비밀번호가 새 접속에 저장되지 않게 한다. 사용자가 직접 고친 접속은 화면에 보이므로 입력을 둔다.
 */
function keptPasswords(project: Project, current: ProjectForm, draft: SettingsValues): Record<string, string | null> {
  if (current.draft.prodDatabases === draft.prodDatabases) return current.passwords;
  const old = prodTargets(current.draft.prodDatabases);
  const now = prodTargets(draft.prodDatabases);
  const moved = Object.keys(current.passwords).filter((name) => current.passwords[name] !== "" && old.get(name) !== now.get(name));
  if (moved.length === 0) return current.passwords;
  setFieldErrors(project, {
    ...(read(fieldErrors)[project] ?? {}),
    passwords: `다른 화면에서 ${project}의 ${moved.join(", ")} 운영 접속이 바뀌거나 목록에서 빠져 입력한 비밀번호를 지웠습니다. 바뀐 접속을 확인하고 필요하면 다시 입력하세요.`,
  });
  return Object.fromEntries(Object.entries(current.passwords).filter(([name]) => !moved.includes(name)));
}

function setFieldErrors(project: Project, fields: Partial<Record<SettingsField, string>>): void {
  set(fieldErrors, { ...read(fieldErrors), [project]: fields });
  if (fields.prodDatabases !== undefined || fields.passwords !== undefined) toggle(project, "prod", true);
  if (fields.httpPortRange !== undefined) toggle(project, "ports", true);
}

function updateForm(project: Project, change: (form: ProjectForm) => ProjectForm): void {
  const all = read(forms);
  if (all === null) return;
  set(forms, { ...all, [project]: change(all[project]) });
  notifySaved(null);
}

function notifySaved(message: string | null): void {
  clearTimeout(saveNoticeTimer);
  set(saveNotice, message);
  if (message !== null) saveNoticeTimer = setTimeout(() => set(saveNotice, null), NOTICE_MS);
}

function editSetting(project: Project, key: EditableKey, value: string): void {
  if (key === "prodDatabases") toggle(project, "prod", true);
  if (key === "httpPortRange") toggle(project, "ports", true);
  updateForm(project, (form) => {
    const bases = { ...form.bases };
    if (!(key in bases)) bases[key] = form.baseline[key];
    // 시작 값으로 되돌아오면 고치지 않은 칸으로 본다(다른 화면의 새 값을 다시 따른다).
    if (bases[key] === value) delete bases[key];
    return { ...form, bases, draft: { ...form.draft, [key]: value } };
  });
}

/** 고친 칸과 그 칸을 고치기 시작할 때의 값 */
function changedSettings(form: ProjectForm): { changes: Partial<SettingsValues>; base: Partial<SettingsValues> } {
  const keys = EDITABLE_KEYS.filter((key) => key in form.bases && form.draft[key] !== form.bases[key]);
  return {
    changes: Object.fromEntries(keys.map((key) => [key, form.draft[key]])),
    base: Object.fromEntries(keys.map((key) => [key, form.bases[key]!])),
  };
}

/** 저장할 비밀번호 변경. 비운 칸은 바꾸지 않는 것이다. 목록에서 뺀 이름의 새 비밀번호는 보내지 않는다. */
function passwordChanges(form: ProjectForm): Record<string, string | null> {
  const names = new Set(prodNames(form.draft.prodDatabases));
  return Object.fromEntries(Object.entries(form.passwords).filter(([name, value]) => value === null || (value !== "" && names.has(name))));
}

/** 고친 칸 수(경로·목록 칸 + 비밀번호 칸) */
function editedCount(form: ProjectForm): number {
  return Object.keys(changedSettings(form).changes).length + Object.keys(passwordChanges(form)).length;
}

function editPassword(project: Project, name: string, value: string | null): void {
  toggle(project, "prod", true);
  updateForm(project, (form) => ({ ...form, passwords: { ...form.passwords, [name]: value } }));
}

function revertSettings(project: Project): void {
  updateForm(project, (form) => ({ ...form, draft: form.baseline, bases: {}, passwords: {} }));
  setFieldErrors(project, {});
  set(saveError, null);
}

async function armSettings(kind: string, submit: (token: string) => Promise<void>, fail: (message: string) => void): Promise<void> {
  const requestId = `${kind}-${Date.now().toString(36)}-${(armCounter += 1)}`;
  const waiting = { requestId, submit, fail };
  awaitingToken = waiting;
  const giveUp = (message: string) => {
    if (awaitingToken !== waiting) return;
    awaitingToken = null;
    clearTimeout(saveTimer);
    fail(message);
  };
  const unconfirmed = "설정 저장 확인을 받지 못해 저장하지 않았습니다. 다시 누르세요.";
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => giveUp(unconfirmed), SAVE_WAIT_MS);
  try {
    const reply = await plugin.request("runner.armSettings", { requestId });
    if (reply.ok && "expiresInSeconds" in reply) return;
    giveUp(reply.ok ? unconfirmed : reply.message);
  } catch (error) {
    giveUp(messageOf(error));
  }
}

async function saveSettings(project: Project): Promise<void> {
  const form = read(forms)?.[project];
  if (form === undefined || read(saving)) return;
  setFieldErrors(project, {});
  set(saveError, null);
  notifySaved(null);
  set(saving, true);
  const payload = { project, ...changedSettings(form), passwords: passwordChanges(form), prodView: form.draft.prodDatabases };
  await armSettings(
    "settings",
    (token) => submitSettings(token, payload),
    (message) => {
      set(saving, false);
      set(saveError, message);
    },
  );
}

function requestingPanelOpen(): () => boolean {
  const signal = panelSignal;
  return () => !signal.aborted;
}

async function submitSettings(token: string, payload: Omit<SettingsSave, "token">): Promise<void> {
  const { project } = payload;
  const open = requestingPanelOpen();
  try {
    const reply: SettingsReply = await plugin.request("runner.saveSettings", { token, ...payload });
    if (!open()) return;
    if (reply.ok) {
      updateForm(project, (form) => ({ ...form, bases: {}, passwords: {} }));
      await loadSettings();
      if (open()) notifySaved(`${project} 설정을 저장했습니다. 바뀐 설정으로 점검을 다시 돌립니다.`);
    } else {
      setFieldErrors(project, reply.fields ?? {});
      set(saveError, reply.message);
    }
  } catch (error) {
    if (open()) set(saveError, messageOf(error));
  } finally {
    if (open()) set(saving, false);
  }
}

export function tipKey(id: string, text: string): string {
  return `${id}:${textHash(text)}`;
}

function prodProblemSignature(state: RunnerSnapshot, project: Project): string | null {
  const list = state.prodAllowlist[project];
  if (list !== null && list.error !== null) return tipKey("prod", `error:${list.error}`);
  const secrets = state.prodSecrets[project];
  if (prodReady(list) && secrets.blocked !== null) {
    const baseline = read(forms)?.[project].baseline.prodDatabases;
    const entries = baseline === undefined ? [] : parseProdSetting(baseline).entries;
    const missing = secrets.saved
      .map((saved, index) => {
        if (saved) return "";
        const entry = entries[index];
        return entry !== undefined ? `${index}:${entry.name}=${prodTargetOf(entry)}` : `${index}:${list.entries[index] ?? ""}`;
      })
      .filter(Boolean)
      .join("\n");
    return tipKey("prod", `blocked:${secrets.blocked.message}\n${missing}`);
  }
  return null;
}

function pathProblemSignature(state: RunnerSnapshot, project: Project): string | null {
  const environment = environmentFor(state, project);
  if (environment === null) return null;
  const failed = environment.paths.filter(({ ok }) => !ok).map(({ label, value }) => `${label}:${value}`);
  return failed.length === 0 ? null : tipKey("paths", failed.join("\n"));
}

function portProblemSignature(state: RunnerSnapshot, project: Project): string | null {
  const baseline = read(forms)?.[project].baseline.httpPortRange;
  if (baseline !== undefined) {
    const parsed = parseHttpPortRange(baseline);
    if (!parsed.ok) return tipKey("ports", `invalid:${parsed.code}:${baseline}`);
  }
  if (state.selected?.erpType === project && state.selected.dbPreflight.portIssue === true) {
    return tipKey("ports", `preflight:${state.selected.dbPreflight.detail}`);
  }
  return null;
}

/**
 * 새 문제나 원인 변경이 감지되면 수동으로 접어 둔 기록(`false`)을 지워 기본 펼침으로 되돌린다.
 * 문제가 해소되면 자동 펼침이었던 구역은 다시 기본 접힘으로 돌아간다(직접 펼치거나 편집한 `true`는 유지).
 */
function syncAutoOpen(state: RunnerSnapshot): void {
  const currentOpen = read(sectionOpen);
  let nextOpen: Record<string, boolean> | null = null;
  const resetCollapsed = (key: string) => {
    if (currentOpen[key] !== false) return;
    nextOpen ??= { ...currentOpen };
    delete nextOpen[key];
  };
  for (const project of PROJECTS) {
    const signature = prodProblemSignature(state, project);
    const previous = lastProdProblem[project];
    if (signature !== null && signature !== previous) resetCollapsed(`${project}:prod`);
    lastProdProblem[project] = signature;
    if (environmentFor(state, project) !== null) {
      const pathSignature = pathProblemSignature(state, project);
      const previousPath = lastPathProblem[project];
      if (pathSignature !== null && pathSignature !== previousPath) resetCollapsed(`${project}:paths`);
      lastPathProblem[project] = pathSignature;
    }
    const portSignature = portProblemSignature(state, project);
    const previousPort = lastPortProblem[project];
    if (portSignature !== null && portSignature !== previousPort) resetCollapsed(`${project}:ports`);
    lastPortProblem[project] = portSignature;
  }
  if (nextOpen !== null) set(sectionOpen, nextOpen);
}

function applySnapshot(next: RunnerSnapshot): void {
  set(snapshot, next);
  syncAutoOpen(next);
}

function hasProdFieldErrors(project: Project): boolean {
  const errors = read(fieldErrors)[project];
  return errors?.prodDatabases !== undefined || errors?.passwords !== undefined;
}

function isProdSectionOpen(state: RunnerSnapshot, project: Project): boolean {
  return isOpen(project, "prod", problemsOf(state, project).prod);
}

function isPortSectionOpen(state: RunnerSnapshot, project: Project): boolean {
  const saved = read(forms)?.[project].baseline.httpPortRange ?? "";
  const problem = !parseHttpPortRange(saved).ok || (state.selected?.erpType === project && state.selected.dbPreflight.portIssue === true);
  return isOpen(project, "ports", problem);
}

function draftPortOverlap(all: Record<Project, ProjectForm>, project: Project): string | null {
  const ranges = Object.fromEntries(PROJECTS.map((entry) => [entry, entry === project ? all[entry].draft.httpPortRange : all[entry].baseline.httpPortRange]));
  return portOverlapWarningText(overlappingHttpPortProjects(project, ranges as Record<Project, string>));
}

function notice(id: NoticeId, text: string, { project, keyText = text }: { project?: Project; keyText?: string } = {}): StateNotice {
  return { id, key: noticeKey(id, project, keyText), text };
}

const tip = (id: TipId): StateNotice => notice(id, TIPS[id]);

const TRUNCATED = "작업공간 목록이 잘려 일부 작업트리가 빠졌을 수 있습니다.";

function missingPasswords(state: RunnerSnapshot, project: Project): StateNotice[] {
  const { blocked } = state.prodSecrets[project];
  return blocked?.cause === "missing-passwords" ? [notice("prodBlocked", blocked.message, { project })] : [];
}

function runNotices(state: RunnerSnapshot): StateNotice[] {
  const { selected } = state;
  const list = [
    ...(state.workspacesError === null ? [] : [notice("workspacesError", state.workspacesError)]),
    ...(state.workspacesTruncated ? [notice("workspacesTruncated", TRUNCATED)] : []),
  ];
  if (selected === null) return list;
  const project = selected.erpType;
  const { warnings, portWarnings = [] } = selected.dbPreflight;
  return [
    ...list,
    ...warnings.map((line) => notice("dbWarnings", line, { project })),
    ...portWarnings.map((line) => notice("portWarnings", line, { project })),
    ...(prodReady(state.prodAllowlist[project]) ? missingPasswords(state, project) : []),
  ];
}

function instanceNotices({ cleanup, readError }: RunnerSnapshot): StateNotice[] {
  return [
    ...(cleanup.count === 0 ? [] : [notice("cleanup", cleanupTitle(cleanup), { keyText: String(cleanup.count) })]),
    ...(readError === null ? [] : [notice("readError", `${readError} 확인되지 않은 인스턴스는 마지막 상태로 보입니다.`)]),
  ];
}

const PROD_LIST_EMPTY =
  "어느 프로젝트에도 운영 DB 접속이 없어, 작업트리 DB 설정이 운영 DB를 가리켜도 알아보지 못합니다. 패널에서 누른 기동은 경고 후 띄우고, 에이전트·CLI 직접 실행은 막습니다. 아래 운영 DB 접속을 적으세요.";
const RESTORED_IMPORT = "미리보기 확인과 저장·취소는 공유 탭에서 합니다.";

function settingsNotices(state: RunnerSnapshot): StateNotice[] {
  const project = projectShown(state);
  const all = read(forms);
  const opened = read(openedImport);
  const notices = [
    tip("sameValues"),
    ...(opened === null ? [] : [notice("restoredImport", RESTORED_IMPORT, { keyText: opened.text })]),
    ...(state.dbGuard.prodListEmpty ? [notice("prodListEmpty", PROD_LIST_EMPTY)] : []),
  ];
  if (all === null) return notices;
  if (isProdSectionOpen(state, project)) {
    notices.push(tip("prodPurpose"), ...(state.prodAllowlist[project] === null ? [] : missingPasswords(state, project)));
  }
  const overlap = isPortSectionOpen(state, project) ? draftPortOverlap(all, project) : null;
  return overlap === null ? notices : [...notices, notice("portOverlap", overlap, { project })];
}

const drawnNotices = derived((): StateNotice[] => {
  const state = read(snapshot);
  if (state === null) return [];
  const stored = read(hiddenNotices);
  const here = read(hiddenUntilClosed);
  const current = tabOf(read(tab));
  const notices = { run: runNotices, instances: instanceNotices, settings: settingsNotices, share: () => [tip("transfer")] }[current](state);
  return notices.filter(({ key }) => !Object.hasOwn(stored, key) && !Object.hasOwn(here, key));
});

const shownNotices = (id: NoticeId): StateNotice[] => read(drawnNotices).filter((entry) => entry.id === id);

const keepHiddenUntilClosed = (): void => undefined;

function hideNotices(keys: readonly string[]): void {
  set(hiddenUntilClosed, { ...read(hiddenUntilClosed), ...Object.fromEntries(keys.map((key) => [key, true] as const)) });
  for (let start = 0; start < keys.length; start += HIDE_REQUEST_LIMIT) {
    plugin.request("runner.hideNotices", { keys: keys.slice(start, start + HIDE_REQUEST_LIMIT) }).catch(keepHiddenUntilClosed);
  }
}

function CloseNotices({ id, notices }: { id: NoticeId; notices: readonly StateNotice[] }) {
  return <IconButton icon="close" label={NOTICES[id]} size="xs" variant="ghost" onPress={() => hideNotices(notices.map(({ key }) => key))} />;
}

function NoticeLines({ id, title, children }: { id: NoticeId; title?: string; children?: OrcaNode }) {
  const notices = shownNotices(id);
  if (notices.length === 0) return null;
  return (
    <Callout tone="warning" title={title}>
      <Row gap="xs" align="start" justify="between">
        <Stack gap="xs">
          {notices.map(({ key, text }) => (
            <Text key={key} size="sm">
              {text}
            </Text>
          ))}
          {children}
        </Stack>
        <CloseNotices id={id} notices={notices} />
      </Row>
    </Callout>
  );
}

function Tip({ id }: { id: TipId }) {
  const notices = shownNotices(id);
  if (notices.length === 0) return null;
  return (
    <Row gap="xs" align="start" justify="between">
      <Text muted size="xs">
        {TIPS[id]}
      </Text>
      <CloseNotices id={id} notices={notices} />
    </Row>
  );
}

function showTab(value: TabKey): void {
  set(tab, value);
  if (value === "share") set(restoredImportError, false);
}

function notifyTransfer(notice: TransferNotice | null): void {
  clearTimeout(transferTimer);
  set(transferNotice, notice);
  if (notice === null) set(restoredImportError, false);
  if (notice !== null && notice.tone !== "danger") transferTimer = setTimeout(() => set(transferNotice, null), TRANSFER_NOTICE_MS);
}

/**
 * 저장된 설정(편집 칸의 baseline, 비밀번호를 지운 글)으로 파일을 만들어 Orca 저장 창에 넘긴다. 플러그인은 저장 경로를 알 수 없어
 * 제안한 파일 이름만 보인다. files.saveAs는 사람이 누른 직후에만 되므로 그 사이에 다른 비동기 호출을 두지 않는다.
 */
function exportContent(scope: ExportScope): { json: string | null; notes: string[] } | null {
  const all = read(forms);
  if (all === null || read(loadError) !== null) return null;
  const chosen = scope === "all" ? PROJECTS : [scope];
  const { json, notes } = buildExport(Object.fromEntries(chosen.map((project) => [project, all[project].baseline.prodDatabases])));
  const unsaved = chosen.some((project) => editedCount(all[project]) > 0) ? ["설정 탭에서 저장하지 않은 변경은 포함되지 않습니다. 저장된 값으로 만들었습니다."] : [];
  return { json, notes: [...notes, ...unsaved] };
}

async function exportSettings(scope: ExportScope): Promise<void> {
  const content = exportContent(scope);
  if (content === null) return;
  const { json, notes } = content;
  if (json === null) return notifyTransfer({ tone: "danger", title: "내보내지 못했습니다", lines: notes });
  const suggestedName = `tomcat-runner-settings-${scope}.json`;
  const open = requestingPanelOpen();
  try {
    const { status } = await host.call("files.saveAs", { suggestedName, mimeType: "application/json", data: json });
    if (!open()) return;
    notifyTransfer(
      status === "saved"
        ? { tone: "success", title: "설정을 내보냈습니다", lines: [`제안한 파일 이름 ${suggestedName}(으)로 저장했습니다. 저장 위치는 저장 창에서 고른 곳입니다.`, ...notes] }
        : { tone: "neutral", title: "내보내기 취소", lines: ["내보내기를 취소했습니다. 파일을 만들지 않았습니다."] },
    );
  } catch (error) {
    if (open()) notifyTransfer({ tone: "danger", title: "내보내지 못했습니다", lines: [messageOf(error)] });
  }
}

/** Orca 패널 API에 클립보드가 없어, 내보낼 내용을 패널 안에 보여 사람이 직접 복사하게 한다. 보인 내용은 기억하지 않는다. */
function showExportContent(scope: ExportScope): void {
  const content = exportContent(scope);
  if (content === null) return;
  if (content.json === null) return notifyTransfer({ tone: "danger", title: "내보내지 못했습니다", lines: content.notes });
  set(exportShown, true);
}

const importFailed = (message: string): TransferNotice => ({ tone: "danger", title: "가져오지 못했습니다", lines: [message] });

function openImport(text: string, fromRestore = false): void {
  const all = read(forms);
  if (all === null || read(loadError) !== null) return;
  const refuse = (message: string) => {
    closeImport();
    notifyTransfer(importFailed(message));
    if (fromRestore && tabOf(read(tab)) !== "share") set(restoredImportError, true);
  };
  const parsed = parseImport(text);
  if (!parsed.ok) {
    if (parsed.secret) set(importText, "");
    return refuse(parsed.error);
  }
  const base: Partial<Record<Project, string>> = {};
  for (const { project } of parsed.projects) {
    const made = importBase(project, all[project].baseline.prodDatabases);
    if (!made.ok) return refuse(made.problem);
    base[project] = made.base;
  }
  notifyTransfer(null);
  set(rememberedImport, parsed.text);
  set(openedImport, { text: parsed.text, projects: parsed.projects, base });
  set(importText, "");
}

function restoreImport(): void {
  // 앞선 판의 기억 값({ text, base })에서는 글만 쓴다.
  const stored: unknown = read(rememberedImport);
  if (stored === null) return;
  const text = typeof stored === "string" ? stored : typeof stored === "object" && typeof (stored as { text?: unknown }).text === "string" ? (stored as { text: string }).text : null;
  if (text === null) return set(rememberedImport, null);
  openImport(text, true);
}

function closeImport(): void {
  set(rememberedImport, null);
  set(openedImport, null);
}

function cancelImport(): void {
  closeImport();
  set(importText, "");
}

async function confirmImport(shown: Project): Promise<void> {
  const pending = read(openedImport);
  if (pending === null || read(saving)) return;
  set(saving, true);
  await armSettings(
    "transfer",
    (token) => submitImport(token, pending, shown),
    (message) => {
      set(saving, false);
      notifyTransfer(importFailed(message));
    },
  );
}

async function submitImport(token: string, pending: OpenedImport, shown: Project): Promise<void> {
  const projects = PROJECTS.filter((project) => pending.base[project] !== undefined);
  const open = requestingPanelOpen();
  try {
    const reply = await plugin.request("runner.importSettings", { token, text: pending.text, base: pending.base });
    if (!open()) return;
    closeImport();
    if (!reply.ok && reply.code === "SETTINGS_RELOAD_FAILED") {
      await loadSettings();
      if (!open()) return;
      notifyTransfer({ tone: "danger", title: "저장했지만 운영 DB 차단 기준을 맞추지 못했을 수 있습니다", lines: [reply.message] });
      return;
    }
    if (!reply.ok) {
      set(importText, pending.text);
      notifyTransfer(importFailed(reply.message));
      return;
    }
    await loadSettings();
    if (!open()) return;
    if (!projects.includes(shown)) selectProject(projects[0] ?? shown);
    notifyTransfer({
      tone: "success",
      title: "설정을 가져왔습니다",
      lines: [`${projects.join(", ")} 운영 DB 접속을 파일의 목록으로 바꿨습니다.`, "운영 비밀번호는 각자 설정 탭에서 입력하세요. 비밀번호가 없는 운영 접속은 설정 탭의 비밀번호 칸에 없음으로 보입니다."],
    });
  } catch (error) {
    if (!open()) return;
    closeImport();
    set(importText, pending.text);
    notifyTransfer(importFailed(messageOf(error)));
  } finally {
    if (open()) set(saving, false);
  }
}

async function load(name: "runner.snapshot" | "runner.refresh", input?: { opened: boolean }): Promise<void> {
  const open = requestingPanelOpen();
  try {
    const next = name === "runner.snapshot" ? await plugin.request(name, input) : await plugin.request(name);
    if (!open()) return;
    applySnapshot(next);
    set(failure, null);
  } catch (error) {
    if (open()) set(failure, messageOf(error));
  }
}

async function send(request: () => Promise<ActionReply>, from: Origin = "card"): Promise<void> {
  set(sending, true);
  set(failure, null);
  const open = requestingPanelOpen();
  try {
    const reply = await request();
    if (!open()) return;
    if (!reply.ok) set(failure, reply.message);
    else if (from === "list") set(listActions, [...read(listActions).slice(-19), reply.actionId]);
  } catch (error) {
    if (open()) set(failure, messageOf(error));
  } finally {
    if (open()) set(sending, false);
  }
}

async function choose(workspaceKey: string): Promise<void> {
  if (workspaceKey === read(snapshot)?.selected?.workspaceKey) return;
  set(failure, null);
  const open = requestingPanelOpen();
  try {
    const reply = await plugin.request("runner.selectWorkspace", { workspaceKey });
    if (!open()) return;
    if (!("ok" in reply)) applySnapshot(reply);
    else if (!reply.ok) set(failure, reply.message);
  } catch (error) {
    if (open()) set(failure, messageOf(error));
  }
}

async function openUrl(url: string): Promise<void> {
  const open = requestingPanelOpen();
  try {
    await host.call("shell.openExternal", { url });
  } catch (error) {
    if (open()) set(failure, messageOf(error));
  }
}

/** 실행 탭에서 설정 탭으로 간다. 그 작업트리의 프로젝트 설정을 열고, 고칠 구역이 있으면 펼친다. */
function openSettings(project: Project, focus?: "prod" | "paths" | "ports"): void {
  set(chosenProject, project);
  if (focus !== undefined) toggle(project, focus, true);
  showTab("settings");
}

function targetOf({ workspaceKey, id, instanceUuid }: InstanceCore): ActionTarget {
  return { workspaceKey, instanceId: id, instanceUuid };
}

function disarm(): void {
  cancelDisarm();
  set(armedStop, null);
}

function arm(key: string): void {
  cancelDisarm();
  set(armedStop, key);
  disarmTimer = setTimeout(disarm, CONFIRM_MS);
}

function StopButton({ instance, from }: { instance: InstanceCore; from: Origin }) {
  const key = `${from}:${instance.id}:${instance.instanceUuid}`;
  const confirming = read(armedStop) === key;
  const press = () => {
    if (!confirming) return arm(key);
    disarm();
    return send(() => plugin.request("runner.stop", { ...targetOf(instance), from }), from);
  };
  return (
    <Button
      size="sm"
      icon="stop"
      tone="danger"
      variant={confirming ? "solid" : "outline"}
      disabled={read(sending)}
      onPress={press}
    >
      {confirming ? "정말 중지" : "중지"}
    </Button>
  );
}

function OpenButton({ instance, from }: { instance: InstanceCore; from: Origin }) {
  const url = instance.openableUrl === null ? null : openableUrlOf(instance.openableUrl, instance.httpPort);
  if (url === null) return null;
  return (
    <Button size="sm" variant="outline" icon="open-external" onPress={() => openUrl(url)}>
      {from === "card" ? "브라우저 열기 ↗" : "브라우저"}
    </Button>
  );
}

async function armProd(workspaceKey: string, kind: "start" | "restart", instanceUuid?: string): Promise<void> {
  set(failure, null);
  const open = requestingPanelOpen();
  try {
    set(armedProd, null);
    const requestId = `arm-${Date.now().toString(36)}-${(armCounter += 1)}`;
    awaitingArm = requestId;
    const reply = await plugin.request("runner.armProd", {
      requestId,
      workspaceKey,
      kind,
      ...(instanceUuid === undefined ? {} : { instanceUuid }),
    });
    if (!open()) return;
    if (!reply.ok) {
      if (awaitingArm === requestId) awaitingArm = null;
      set(failure, reply.message);
    }
  } catch (error) {
    if (open()) set(failure, messageOf(error));
  }
}

function confirmProd(armed: ArmedProd, instance: InstanceCore | null): Promise<void> {
  set(armedProd, null);
  const { workspaceKey, token } = armed;
  if (armed.kind === "start") return send(() => plugin.request("runner.start", { workspaceKey, debug: false, prodToken: token }));
  if (instance === null) return Promise.resolve();
  return send(() => plugin.request("runner.restart", { ...targetOf(instance), prodToken: token }));
}

function prodReady(list: ProdAllowlistView | null): list is ProdAllowlistView {
  return list !== null && list.error === null && list.count > 0;
}

/** 운영 접속 요약(`erp-ggfac 운영 접속 1/2`). 비밀번호가 보관함에 있는 건수/전체 건수다. */
function prodSummary(project: Project, list: ProdAllowlistView | null, secrets: ProdSecretsView): string {
  if (list === null) return `${project} 운영 접속 없음`;
  if (list.error !== null) return `${project} 운영 접속 형식 오류`;
  return `${project} 운영 접속 ${secrets.saved.filter(Boolean).length}/${list.count}`;
}

type CardProps = { workspace: SelectedWorkspace; state: RunnerSnapshot; busy: boolean };

/** 일반 개발 명령(기동·디버그 기동 또는 동기화·재시작·중지·브라우저). 운영 명령은 ProdControls로 떨어뜨려 둔다. */
function Controls({ workspace, busy }: CardProps) {
  const { instance, workspaceKey } = workspace;
  const control = controlOf(instance, busy);
  const disabled = read(sending);
  if (control === "busy" || control === "unverified") return null;
  if (control === "start" || instance === null) {
    const blocked = disabled || BLOCKS_START.has(workspace.dbPreflight.status);
    const start = (debug: boolean) => () => send(() => plugin.request("runner.start", { workspaceKey, debug }));
    return (
      <Row gap="xs" wrap>
        <Button size="sm" icon="play" disabled={blocked} onPress={start(false)}>
          기동
        </Button>
        <Button size="sm" variant="outline" icon="bug" disabled={blocked} onPress={start(true)}>
          디버그 기동
        </Button>
      </Row>
    );
  }
  const prod = instance.prodDatabase;
  return (
    <Row gap="xs" wrap>
      {control === "serve" && !prod ? (
        <Button size="sm" variant="outline" icon="upload" disabled={disabled} onPress={() => send(() => plugin.request("runner.sync", targetOf(instance)))}>
          동기화
        </Button>
      ) : null}
      {prod ? null : (
        <Button size="sm" variant="outline" icon="refresh" disabled={disabled} onPress={() => send(() => plugin.request("runner.restart", targetOf(instance)))}>
          재시작
        </Button>
      )}
      <StopButton instance={instance} from="card" />
      {control === "serve" ? <OpenButton instance={instance} from="card" /> : null}
    </Row>
  );
}

/**
 * 운영 DB 명령(운영 DB로 기동·재시작, 운영 기록 정리). 일반 버튼과 구분선으로 떨어뜨리고 그 프로젝트의 운영 접속 요약을 붙인다.
 * 운영 접속이 없거나 형식이 틀리면 보이지 않는다(이유는 위쪽 안내와 설정 탭에 있다).
 */
function ProdControls({ workspace, state, busy }: CardProps) {
  const { instance, workspaceKey, erpType: project } = workspace;
  const list = state.prodAllowlist[project];
  const secrets = state.prodSecrets[project];
  const control = controlOf(instance, busy);
  const disabled = read(sending);
  const tooltip = secrets.blocked?.message;
  if (control === "busy" || control === "unverified") return null;
  const starting = control === "start" || instance === null;
  const showStart = prodReady(list) && starting;
  const showRestart = prodReady(list) && !starting && instance.prodDatabase;
  const showCleanup = starting && instance !== null && instance.prodDatabase && instance.stateReadable;
  if (!showStart && !showRestart && !showCleanup) return null;
  return (
    <Stack gap="xs">
      <Separator />
      <Row gap="xs" align="center" wrap>
        {showStart ? (
          <Button
            size="sm"
            variant="outline"
            tone="danger"
            icon="warning"
            disabled={disabled || secrets.blocked !== null || BLOCKS_PROD_START.has(workspace.dbPreflight.status)}
            tooltip={tooltip}
            onPress={() => armProd(workspaceKey, "start")}
          >
            운영 DB로 기동
          </Button>
        ) : null}
        {showRestart ? (
          <Button
            size="sm"
            variant="outline"
            tone="danger"
            icon="refresh"
            disabled={disabled || secrets.blocked !== null}
            tooltip={tooltip}
            onPress={() => armProd(workspaceKey, "restart", instance!.instanceUuid)}
          >
            운영 DB로 재시작
          </Button>
        ) : null}
        {showCleanup ? (
          <Button
            size="sm"
            variant="ghost"
            icon="stop"
            disabled={disabled}
            onPress={() => send(() => plugin.request("runner.stop", { ...targetOf(instance!), from: "card" }))}
          >
            운영 기록 정리
          </Button>
        ) : null}
        {prodReady(list) ? (
          <Text muted size="xs">
            {prodSummary(project, list, secrets)}
          </Text>
        ) : null}
      </Row>
    </Stack>
  );
}

/** 운영 기동 2단계. 브라우저 dialog 없이 패널 안에서 한 번 더 누르게 한다. */
function ProdConfirm({ workspace }: { workspace: SelectedWorkspace }) {
  const armed = read(armedProd);
  if (armed === null || armed.workspaceKey !== workspace.workspaceKey) return null;
  const verb = armed.kind === "start" ? "기동" : "재시작";
  return (
    <Callout tone="danger" title={`${workspace.erpType} 운영 DB로 ${verb}할까요?`}>
      <Stack gap="xs">
        <Text size="sm">운영 DB로 바꿀 Resource:</Text>
        {armed.targets.map((target) => (
          <Text key={target} size="sm" weight="medium">
            {target}
          </Text>
        ))}
        {armed.kept.length === 0 ? null : <Text size="sm">작업트리 값 그대로 두는 것:</Text>}
        {armed.kept.map((line) => (
          <Text key={line} size="sm">
            {line}
          </Text>
        ))}
        <Text size="sm">
          이 앱은 읽기 전용이 아닙니다. 화면에서 저장·삭제하거나 로그인하면 운영 데이터가 실제로 바뀝니다. 조회만 확인하고 바로 중지하세요.
        </Text>
        <Row gap="xs" wrap>
          <Button size="sm" tone="danger" icon="warning" disabled={read(sending)} onPress={() => confirmProd(armed, workspace.instance)}>
            {`운영 DB로 ${verb} 확인`}
          </Button>
          <Button size="sm" variant="ghost" onPress={() => set(armedProd, null)}>
            취소
          </Button>
        </Row>
      </Stack>
    </Callout>
  );
}

const PENDING_LABELS: Record<PendingAction["kind"], string> = {
  start: "기동하는 중",
  restart: "재시작하는 중",
  stop: "중지하는 중",
  sync: "동기화하는 중",
  remove: "정리하는 중",
};

function Progress({ instance, action }: { instance: InstanceCore | null; action: PendingAction | undefined }) {
  if (action === undefined && !instance?.transitioning) return null;
  const doing = action === undefined ? (instance?.phase === "stopping" ? "중지하는 중" : "기동하는 중") : PENDING_LABELS[action.kind];
  const phase = instance?.transitioning ? ` · ${PHASES[instance.phase]}` : "";
  return <Spinner label={`${doing}${phase}`} />;
}

/** Orca는 1,024자를 넘는 값이 하나라도 있으면 KeyValue 전체를 그리지 않는다. 끝의 생략 건수와 파일 이름은 남긴다. */
function fitFact(value: string): string {
  return value.length <= 1_024 ? value : `${value.slice(0, 800)}…${value.slice(-200)}`.toWellFormed();
}

/** 포트·PID·DB 요약·로그 경로. 실행 탭을 짧게 두려고 "자세히"에 접어 둔다(기본 접힘). */
function Details({ instance }: { instance: CardInstance }) {
  const { ports } = instance;
  return (
    <Collapsible title="자세히" description="포트 · PID · DB · 로그" defaultOpen={false}>
      <KeyValue
        label="접속 정보"
        items={[
          { label: "HTTP", value: ports.http },
          { label: "Shutdown", value: ports.shutdown },
          { label: "JDWP", value: ports.jdwp ?? "꺼짐" },
          { label: "PID", value: instance.pid ?? "-" },
          { label: "DB", value: fitFact(instance.db) || "-" },
          { label: "로그", value: fitFact(instance.logPath), code: true },
        ]}
      />
    </Collapsible>
  );
}

async function dismissNotice(actionId: string): Promise<void> {
  const open = requestingPanelOpen();
  try {
    const reply = await plugin.request("runner.dismissNotice", { actionId });
    if (open() && !("ok" in reply)) applySnapshot(reply);
  } catch (error) {
    if (open()) set(failure, messageOf(error));
  }
}

/** 명령 결과 안내. 성공은 worker가 10초 뒤 지우고, 실패는 닫기(×)나 새로고침으로 지운다. */
function Notice({ notice }: { notice: ActionNotice }) {
  return (
    <Callout tone={notice.tone}>
      <Row gap="xs" align="center" justify="between">
        <Text size="sm">{notice.message}</Text>
        <IconButton icon="close" label="안내 닫기" size="xs" variant="ghost" onPress={() => dismissNotice(notice.actionId)} />
      </Row>
    </Callout>
  );
}

/** 영문 오류 코드. 제목은 한국어로 두고 코드는 본문 끝에 작게 둔다(문의·디버깅용). */
function CodeTag({ code }: { code: string | null }) {
  return code === null ? null : (
    <Text muted size="xs">
      {`오류 코드 ${code}`}
    </Text>
  );
}

function SettingsButton({ project, focus }: { project: Project; focus?: "prod" | "paths" | "ports" }) {
  return (
    <Row>
      <Button size="xs" variant="outline" icon="settings" onPress={() => openSettings(project, focus)}>
        {`${project} 설정 열기`}
      </Button>
    </Row>
  );
}

/**
 * 버튼 위에 두는 문제 안내. 사전 진단의 차단·경고, 그 프로젝트의 운영 기동을 막는 이유, CLI 문제, 마지막 오류를 한곳에 모은다.
 * 설정에서 고칠 문제면 「설정 열기」 버튼을 함께 둔다. 문제가 없으면 사전 진단 배지 한 줄만 보인다.
 */
function Problems({ workspace, state }: { workspace: SelectedWorkspace; state: RunnerSnapshot }) {
  const { dbPreflight: preflight, instance, erpType: project } = workspace;
  const secrets = state.prodSecrets[project];
  const list = state.prodAllowlist[project];
  const found = problemsOf(state, project);
  const ownProdInvalid = list !== null && list.error !== null;
  const isGlobalProdPreflight = preflight.code === "PROD_LIST_INVALID" || preflight.globalProd === true;
  const legacyProdBroken = state.legacy.conflicts.includes("prodDatabases") || state.legacy.pending.includes("prodDatabases");
  const invalidProdProjects = PROJECTS.filter((entry) => {
    const item = state.prodAllowlist[entry];
    return item !== null && item.error !== null;
  });
  const globalTargets = isGlobalProdPreflight
    ? invalidProdProjects.length > 0
      ? invalidProdProjects
      : legacyProdBroken
        ? [LEGACY_PROJECT]
        : []
    : [];
  const settingsTarget = preflight.portIssue === true || found.paths > 0 || ownProdInvalid ? project : (globalTargets[0] ?? project);
  const preflightFocus =
    preflight.portIssue === true
      ? "ports"
      : found.paths > 0
        ? "paths"
        : ownProdInvalid || globalTargets.length > 0 || (isGlobalProdPreflight && found.prod) || state.dbGuard.prodListEmpty
          ? "prod"
          : undefined;
  const quiet = preflight.status === "dev_ready" || preflight.status === "checking";
  return (
    <>
      {state.cliError === null ? null : (
        <Callout tone="warning" title="Tomcat Runner CLI를 쓸 수 없습니다">
          <Text size="sm">{state.cliError}</Text>
        </Callout>
      )}
      {quiet ? (
        <Row gap="xs" align="center" wrap>
          <Badge tone={preflight.status === "dev_ready" ? "success" : "neutral"}>{preflight.label}</Badge>
          {preflight.detail === "" ? null : (
            <Text muted size="sm">
              {preflight.detail}
            </Text>
          )}
        </Row>
      ) : (
        <Callout tone={BLOCKS_START.has(preflight.status) ? "danger" : "warning"} title={preflight.title}>
          <Stack gap="xs">
            <Text size="sm">{preflight.detail}</Text>
            <CodeTag code={preflight.code} />
            {preflight.fix === "settings" && isGlobalProdPreflight && invalidProdProjects.length > 1 ? (
              <Text muted size="xs">
                {`형식 오류가 있는 프로젝트: ${invalidProdProjects.join(", ")}`}
              </Text>
            ) : null}
            {preflight.fix === "settings" ? <SettingsButton project={settingsTarget} focus={preflightFocus} /> : null}
          </Stack>
        </Callout>
      )}
      <NoticeLines id="dbWarnings" title="DB 설정 경고" />
      <NoticeLines id="portWarnings" title="HTTP 포트 대역 경고">
        <SettingsButton project={project} focus="ports" />
      </NoticeLines>
      {list !== null && list.error !== null ? (
        <Callout tone="warning" title={`${project} 운영 DB 접속 형식이 틀렸습니다`}>
          <Stack gap="xs">
            <Text size="sm">{`${list.error} 고치기 전에는 ${project} 운영 DB로 기동할 수 없습니다.`}</Text>
            <SettingsButton project={project} focus="prod" />
          </Stack>
        </Callout>
      ) : prodReady(list) && secrets.blocked?.cause === "missing-passwords" ? (
        <NoticeLines id="prodBlocked" title={`${project} 운영 DB로 기동할 수 없습니다`}>
          <SettingsButton project={project} focus="prod" />
        </NoticeLines>
      ) : prodReady(list) && secrets.blocked !== null ? (
        <Callout tone="warning" title={`${project} 운영 DB로 기동할 수 없습니다`}>
          <Stack gap="xs">
            <Text size="sm">{secrets.blocked.message}</Text>
            <SettingsButton project={project} focus="prod" />
          </Stack>
        </Callout>
      ) : null}
      {instance === null || instance.lastError === null ? null : (
        <Callout tone="danger" title={ERROR_TITLES[instance.lastError.code] ?? "마지막 실행이 실패했습니다"}>
          <Stack gap="xs">
            <Text size="sm">{instance.lastError.message}</Text>
            {ERROR_HINTS[instance.lastError.code] === undefined ? null : <Text size="sm">{ERROR_HINTS[instance.lastError.code]}</Text>}
            <CodeTag code={instance.lastError.code} />
          </Stack>
        </Callout>
      )}
    </>
  );
}

/** 실행 탭의 카드. 상태 → 문제·결과 안내 → 일반 명령 → (구분선) 운영 명령 → 자세히 순서다. */
function ErpCard({ workspace, state }: { workspace: SelectedWorkspace; state: RunnerSnapshot }) {
  const { instance, workspaceKey } = workspace;
  const mine = (entry: { workspaceKey: string }) => entry.workspaceKey === workspaceKey;
  const action = state.pending.find(mine);
  const status = instance?.status ?? "stopped";
  const busy = action !== undefined;
  return (
    <Card title={workspace.displayName} description={[workspace.erpType, workspace.branch].filter(Boolean).join(" · ")}>
      <Stack gap="sm">
        <Row gap="xs" align="center" wrap>
          <Badge tone={STATUS_TONES[status]}>{STATUS_LABELS[status]}</Badge>
          {prodLive(instance) ? <Badge tone="danger">운영 DB</Badge> : null}
          {instance === null || instance.stateReadable ? null : <Badge tone="warning">조회 실패</Badge>}
          <Progress instance={instance} action={action} />
        </Row>
        {instance === null ? null : (
          <Row gap="xs" align="center" wrap>
            <Text muted size="sm">
              URL
            </Text>
            <Code>{fitFact(instance.url)}</Code>
          </Row>
        )}
        {prodLive(instance) ? (
          <Callout tone="danger" title="운영 DB로 실행 중">
            <Stack gap="xs">
              {instance!.db === "" ? null : (
                <Text size="sm" weight="medium">
                  {fitFact(instance!.db)}
                </Text>
              )}
              <Text size="sm">저장·삭제하거나 로그인하면 운영 데이터가 바뀝니다. 조회 확인이 끝나면 바로 중지하세요.</Text>
            </Stack>
          </Callout>
        ) : null}
        <Problems workspace={workspace} state={state} />
        {state.notices.filter(mine).map((notice) => (
          <Notice key={notice.actionId} notice={notice} />
        ))}
        <Controls workspace={workspace} state={state} busy={busy} />
        <ProdControls workspace={workspace} state={state} busy={busy} />
        <ProdConfirm workspace={workspace} />
        {instance === null ? null : <Details instance={instance} />}
      </Stack>
    </Card>
  );
}

const OPEN_ONE = `Orca에서 ${PROJECTS.join(", ")} 작업트리를 열면 여기서 고를 수 있습니다.`;

function whyEmpty(state: RunnerSnapshot): string {
  const { active } = state;
  const later =
    state.unsupportedWorkspaces.length === 0
      ? ""
      : ` 열린 ${state.unsupportedWorkspaces.map(({ project }) => project).filter((value, at, all) => all.indexOf(value) === at).join(", ")} 작업트리는 아직 지원하지 않습니다(다음 단계).`;
  switch (active.kind) {
    case "non-erp":
      return `${active.displayName}: 지원하는 ERP 워크트리가 아닙니다. ${OPEN_ONE}${later}`;
    case "later":
      return `${active.displayName}: 이 프로젝트는 아직 지원하지 않습니다(다음 단계). ${OPEN_ONE}`;
    case "remote":
      return `${active.displayName}: 원격·WSL 작업공간에서는 기동할 수 없습니다. ${OPEN_ONE}${later}`;
    case "truncated":
      return `작업공간 목록이 잘려 로컬 ERP 작업트리를 찾지 못했습니다. ${OPEN_ONE}${later}`;
    case "erp":
    case "none":
      return `${OPEN_ONE}${later}`;
  }
}

/** 프로젝트별 묶음. 프로젝트 순서는 지원 목록 순서다. */
function byProject<T extends { erpType: Project }>(items: readonly T[]): { project: Project; items: T[] }[] {
  return PROJECTS.map((project) => ({ project, items: items.filter((item) => item.erpType === project) })).filter(
    ({ items: grouped }) => grouped.length > 0,
  );
}

/** 선택기는 들여쓰기를 그리지 못해 프로젝트 머리를 고를 수 없는 옵션으로 두고, 작업트리 이름 앞에 넓은 빈칸을 둔다. */
const INDENT = "\u3000";

function Picker({ state, selected }: { state: RunnerSnapshot; selected: SelectedWorkspace }) {
  const later = state.unsupportedWorkspaces;
  const laterProjects = later.map(({ project }) => project).filter((value, at, all) => all.indexOf(value) === at);
  const options = [
    ...byProject(state.workspaces).flatMap(({ project, items }) => [
      { value: `project:${project}`, label: project, disabled: true },
      ...items.map(({ workspaceKey, label }) => ({ value: workspaceKey, label: `${INDENT}${label}` })),
    ]),
    // 아직 지원하지 않는 프로젝트는 보이되 고를 수 없게 둔다. 왜 못 띄우는지 머리에 적는다.
    ...laterProjects.flatMap((project) => [
      { value: `project:${project}`, label: `${project} (아직 지원하지 않음)`, disabled: true },
      ...later
        .filter((entry) => entry.project === project)
        .map(({ label }, index) => ({ value: `later:${project}:${index}`, label: `${INDENT}${label}`, disabled: true })),
    ]),
  ];
  return (
    <Box grow>
      <Select label="로컬 ERP 작업트리" labelHidden value={selected.workspaceKey} options={options} onChange={(workspaceKey) => void choose(workspaceKey)} />
    </Box>
  );
}

function PickerNotes({ state }: { state: RunnerSnapshot }) {
  const omitted = state.workspacesTotal - state.workspaces.length;
  const later = state.unsupportedWorkspaces;
  return (
    <>
      {omitted <= 0 ? null : (
        <Text muted size="xs">
          {`외 ${omitted}개는 선택기에 싣지 못했습니다.`}
        </Text>
      )}
      {later.length === 0 ? null : (
        <Text muted size="xs">
          {(() => {
            const reason = UNSUPPORTED_PROJECTS[later[0]!.project] ?? later[0]!.reason;
            return `${later.map(({ project }) => project).filter((value, at, all) => all.indexOf(value) === at).join(", ")} 작업트리 ${later.length}개는 아직 지원하지 않아 고를 수 없습니다.${reason ? ` ${reason}` : ""}`;
          })()}
        </Text>
      )}
    </>
  );
}

function ListWarnings() {
  return (
    <>
      <NoticeLines id="workspacesError" />
      <NoticeLines id="workspacesTruncated" />
    </>
  );
}

function RefreshButton({ label = "새로고침" }: { label?: string }) {
  return <IconButton icon="refresh" label={label} size="sm" variant="ghost" onPress={() => load("runner.refresh")} />;
}

function Current({ state }: { state: RunnerSnapshot }): OrcaNode {
  const { selected } = state;
  return (
    <Stack gap="sm">
      {selected === null ? (
        <>
          <Row justify="end">
            <RefreshButton />
          </Row>
          <ListWarnings />
          <EmptyState icon="rocket" title="열려 있는 로컬 ERP 작업트리가 없습니다" description={whyEmpty(state)} />
        </>
      ) : (
        <>
          <Row gap="xs" align="center">
            <Picker state={state} selected={selected} />
            <RefreshButton />
          </Row>
          <PickerNotes state={state} />
          <ListWarnings />
          <ErpCard workspace={selected} state={state} />
        </>
      )}
    </Stack>
  );
}

function sizeText({ sizeBytes, sizeUnknown }: { sizeBytes: number | null; sizeUnknown: boolean }): string {
  if (sizeBytes !== null) return formatBytes(sizeBytes);
  return sizeUnknown ? "용량 확인 불가" : "용량 확인 중";
}

async function armRemove(instance: InstanceSummary): Promise<void> {
  set(failure, null);
  set(armedRemove, null);
  disarm();
  const requestId = `remove-${Date.now().toString(36)}-${(armCounter += 1)}`;
  awaitingRemove = requestId;
  const open = requestingPanelOpen();
  try {
    const reply = await plugin.request("runner.armRemove", { ...targetOf(instance), requestId });
    if (!open()) return;
    if (!reply.ok) {
      if (awaitingRemove === requestId) awaitingRemove = null;
      set(failure, reply.message);
    }
  } catch (error) {
    if (!open()) return;
    if (awaitingRemove === requestId) awaitingRemove = null;
    set(failure, messageOf(error));
  }
}

function cancelRemove(): void {
  disarm();
  set(armedRemove, null);
}

/** 인스턴스 한 줄. 배지는 상태와 한 가지 보조 표시(운영 DB, 정리 대상·용량 또는 작업트리 없음, 조회 실패)로 줄인다. */
function InstanceRow({ instance, action }: { instance: InstanceSummary; action: PendingAction | undefined }) {
  const control = controlOf(instance, action !== undefined);
  const stoppable = control === "serve" || control === "stop-only";
  const cleanable = instance.cleanupCandidate && control === "start";
  const extra: [string, Tone] | null = !instance.stateReadable
    ? ["조회 실패", "warning"]
    : prodLive(instance)
      ? ["운영 DB", "danger"]
      : instance.cleanupCandidate
        ? [`정리 대상 · ${sizeText(instance)}`, "accent"]
        : instance.workspaceMissing
          ? ["작업트리 없음", "warning"]
          : null;
  return (
    <ListItem title={instance.workspaceName} description={`:${instance.httpPort} · ${instance.displayPath}`}>
      <Row gap="xs" align="center" wrap>
        <Badge tone={STATUS_TONES[instance.status]}>{STATUS_LABELS[instance.status]}</Badge>
        {extra === null ? null : <Badge tone={extra[1]}>{extra[0]}</Badge>}
        {action?.kind === "remove" ? <Spinner label="정리하는 중" /> : null}
        {control === "serve" ? <OpenButton instance={instance} from="list" /> : null}
        {stoppable ? <StopButton instance={instance} from="list" /> : null}
        {cleanable ? (
          <Button size="sm" variant="outline" tone="danger" icon="delete" disabled={read(sending)} onPress={() => armRemove(instance)}>
            정리
          </Button>
        ) : null}
      </Row>
    </ListItem>
  );
}

/**
 * 정리의 확인 단계. 정리 버튼(1) 뒤에 대상과 용량을 보이고, 폴더 지우기(2)와 정말 지우기(3)를 모두 눌러야 worker에 보낸다.
 * 확인한 인스턴스가 목록에서 정리 대상이 아니게 되면 닫힌다.
 */
function RemoveConfirm({ instances }: { instances: InstanceSummary[] }) {
  const armed = read(armedRemove);
  if (armed === null) return null;
  const row = instances.find((instance) => instance.id === armed.instanceId && instance.instanceUuid === armed.instanceUuid);
  if (row === undefined || !row.cleanupCandidate) return null;
  const key = `remove:${armed.token}`;
  const final = read(armedStop) === key;
  const press = () => {
    if (!final) return arm(key);
    cancelRemove();
    const { workspaceKey, instanceId, instanceUuid, token } = armed;
    return send(() => plugin.request("runner.remove", { workspaceKey, instanceId, instanceUuid, removeToken: token }), "list");
  };
  return (
    <Callout tone="danger" title="인스턴스 폴더를 지울까요?">
      <Stack gap="xs">
        <Text size="sm" weight="medium">
          {`${armed.workspaceName} · ${sizeText(row)}`}
        </Text>
        <Text muted size="sm">
          {`작업트리(없음): ${armed.displayPath}`}
        </Text>
        <Text size="sm">
          이 인스턴스의 폴더(배포 사본, Tomcat 설정, 로그)만 지웁니다. 작업트리와 다른 인스턴스는 건드리지 않고, 지운 폴더는 되돌릴 수 없습니다.
        </Text>
        {armed.prodDatabase ? <Text size="sm">운영 DB로 떴던 기록입니다. 폴더 안에 남은 운영 접속 설정도 함께 지워집니다.</Text> : null}
        <Row gap="xs" wrap>
          <Button size="sm" tone="danger" icon="delete" variant={final ? "solid" : "outline"} disabled={read(sending)} onPress={press}>
            {final ? "정말 지우기" : "폴더 지우기"}
          </Button>
          <Button size="sm" variant="ghost" onPress={cancelRemove}>
            취소
          </Button>
        </Row>
      </Stack>
    </Callout>
  );
}

function cleanupTitle({ count, bytes, measuring, unknown }: CleanupTotals): string {
  const excluded = [...(measuring === 0 ? [] : [`확인 중 ${measuring}개`]), ...(unknown === 0 ? [] : [`확인 불가 ${unknown}개`])];
  const size =
    measuring + unknown === count
      ? measuring > 0
        ? "용량 확인 중"
        : "용량 확인 불가"
      : `${formatBytes(bytes)}${excluded.length === 0 ? "" : ` (${excluded.join("·")} 제외)`}`;
  return `정리 대상 ${count}개 · ${size}`;
}

function CleanupSummary() {
  const notices = shownNotices("cleanup");
  if (notices.length === 0) return null;
  return (
    <Callout tone="neutral" title={notices[0]!.text}>
      <Row gap="xs" align="start" justify="between">
        <Text size="sm">작업트리가 지워지고 중지된 인스턴스입니다. 아래 줄의 정리 버튼으로 하나씩 지웁니다.</Text>
        <CloseNotices id="cleanup" notices={notices} />
      </Row>
    </Callout>
  );
}

/** 인스턴스 탭. 제목 → 정리 합계 → 이 탭에서 누른 명령의 결과 → 프로젝트별 묶음(실제 erpType 기준) 순서다. */
function Instances({ state }: { state: RunnerSnapshot }) {
  const { instances, pending, notices, invalidStates, totals } = state;
  const omitted = totals.instances - instances.length;
  const mine = new Set(read(listActions));
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading level={3}>{`인스턴스 ${totals.instances} · 실행 중 ${totals.active}`}</Heading>
        <RefreshButton />
      </Row>
      <CleanupSummary />
      <NoticeLines id="readError" title="상태를 확인하지 못함" />
      {notices
        .filter((notice) => mine.has(notice.actionId))
        .map((notice) => (
          <Notice key={notice.actionId} notice={notice} />
        ))}
      <RemoveConfirm instances={instances} />
      {instances.length === 0 ? (
        <Text muted size="sm">
          기동한 인스턴스가 없습니다.
        </Text>
      ) : (
        PROJECTS.map((project) => {
          const items = instances.filter((instance) => instance.erpType === project);
          const running = items.filter(isActive).length;
          return (
            <Stack key={project} gap="xs">
              <Row gap="xs" align="center">
                <Text size="sm" weight="semibold">
                  {project}
                </Text>
                {items.length === 0 ? (
                  <Text muted size="xs">
                    인스턴스 없음
                  </Text>
                ) : (
                  <Badge tone={running > 0 ? "success" : "neutral"}>{`실행 중 ${running}`}</Badge>
                )}
              </Row>
              {items.length === 0 ? null : (
                <Box direction="row" gap="sm">
                  <Box width={8} shrink={false} />
                  <Box grow>
                    <List label={`${project} Tomcat 인스턴스`}>
                      {items.map((instance) => (
                        <InstanceRow
                          key={instance.id}
                          instance={instance}
                          action={pending.find(({ workspaceKey }) => workspaceKey === instance.workspaceKey)}
                        />
                      ))}
                    </List>
                  </Box>
                </Box>
              )}
            </Stack>
          );
        })
      )}
      {omitted === 0 ? null : (
        <Text muted size="xs">
          {`외 ${omitted}개 더 있음`}
        </Text>
      )}
      {invalidStates === 0 ? null : (
        <Text muted size="xs">
          {`형식이 맞지 않아 건너뛴 state.json ${invalidStates}개`}
        </Text>
      )}
    </Stack>
  );
}

const PATH_HINTS: Record<(typeof TOOL_KEYS)[number], string> = {
  tomcatHome: "비우면 자동 탐지 (Tomcat 7.*)",
  jdk8Home: "비우면 자동 탐지 (jdk1.8*)",
  gradleJdkHome: "비우면 자동 탐지 (.jdks, jdk-17*)",
  websquareHome: "비우면 자동 탐지 (.run/WEB.run.xml의 -DWEBSQUARE_HOME → WEBSQUARE_HOME 환경 변수)",
};

/** 칸이 비었고 이 프로젝트 작업트리의 점검 결과가 있으면 자동 탐지 결과를, 아니면 탐지 방법을 보인다. */
function pathHint(key: (typeof TOOL_KEYS)[number], draft: string, environment: EnvironmentView | null): string {
  const auto = draft.trim() === "" ? environment?.paths[TOOL_KEYS.indexOf(key)]?.auto : undefined;
  return auto ?? PATH_HINTS[key];
}

/** 운영 JNDI 이름 하나의 비밀번호 칸. 저장된 비밀번호는 다시 보이지 않고 저장 여부만 보인다. */
function PasswordRow({ project, name, saved, edit, usable, busy }: { project: Project; name: string; saved: boolean; edit: string | null | undefined; usable: boolean; busy: boolean }) {
  const [label, tone]: [string, Tone] =
    edit === null
      ? ["지울 예정", "warning"]
      : typeof edit === "string" && edit !== ""
        ? [saved ? "바꿀 예정" : "저장 예정", "accent"]
        : saved
          ? ["저장됨", "success"]
          : ["없음", "warning"];
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center" wrap>
        <Text size="sm" weight="medium">
          {name}
        </Text>
        <Badge tone={tone}>{label}</Badge>
      </Row>
      <Row gap="xs" align="center" wrap>
        <Box grow>
          <Input
            label={`${project} ${name} 비밀번호`}
            labelHidden
            type="password"
            value={typeof edit === "string" ? edit : ""}
            placeholder={saved ? "바꾸려면 새 비밀번호 입력" : "비밀번호 입력"}
            disabled={!usable || busy}
            onChange={(value) => editPassword(project, name, value)}
          />
        </Box>
        {saved && edit !== null ? (
          <Button size="xs" variant="ghost" tone="danger" icon="delete" disabled={!usable || busy} onPress={() => editPassword(project, name, null)}>
            지우기
          </Button>
        ) : null}
        {edit === null ? (
          <Button size="xs" variant="ghost" disabled={busy} onPress={() => editPassword(project, name, "")}>
            지우기 취소
          </Button>
        ) : null}
      </Row>
    </Stack>
  );
}

/** 저장된 운영 설정의 이름별 보관 여부. worker가 같은 글을 같은 순서로 읽어 saved를 만든다. */
function savedNames(saved: string, secrets: ProdSecretsView): Set<string> {
  const { entries } = parseProdSetting(saved);
  return new Set(entries.filter((_, index) => secrets.saved[index] === true).map(({ name }) => name));
}

/** 설정 탭에서 볼 프로젝트. 고르지 않았으면 실행 탭에서 고른 작업트리의 프로젝트, 그것도 없으면 erp-gg다. */
function projectShown(state: RunnerSnapshot): Project {
  return read(chosenProject) ?? state.selected?.erpType ?? LEGACY_PROJECT;
}

/** 이 프로젝트의 점검 결과. 실행 탭에서 고른 작업트리가 이 프로젝트일 때만 있다. */
function environmentFor(state: RunnerSnapshot, project: Project): EnvironmentView | null {
  return state.selected?.erpType === project ? state.selected.environment : null;
}

type ProjectProblems = { paths: number; prod: boolean };

/** 프로젝트의 문제 요약. 경로는 점검 결과(그 프로젝트 작업트리를 골랐을 때), 운영은 설정·보관함 요약에서 센다. */
function problemsOf(state: RunnerSnapshot, project: Project): ProjectProblems {
  const environment = environmentFor(state, project);
  const list = state.prodAllowlist[project];
  const secrets = state.prodSecrets[project];
  return {
    paths: environment?.paths.filter(({ ok }) => !ok).length ?? 0,
    prod: (list !== null && list.error !== null) || (prodReady(list) && secrets.blocked !== null),
  };
}

/** 운영 접속 요약(`운영 접속 2건 · 비밀번호 1/2`) */
function prodStatus(list: ProdAllowlistView | null, secrets: ProdSecretsView): string {
  if (list === null) return "운영 접속 없음";
  if (list.error !== null) return "운영 접속 형식 오류";
  return `운영 접속 ${list.count}건 · 비밀번호 ${secrets.saved.filter(Boolean).length}/${list.count}`;
}

/** 프로젝트 고르기에 붙이는 상태 요약(`erp-gg · 운영 접속 2건 · 비밀번호 2/2`, `· 경로 문제 1곳`, `· 포트 대역 오류`) */
function projectLabel(state: RunnerSnapshot, project: Project, form: ProjectForm | undefined): string {
  const found = problemsOf(state, project);
  const portInvalid = form !== undefined && !parseHttpPortRange(form.baseline.httpPortRange).ok;
  const parts = [
    prodStatus(state.prodAllowlist[project], state.prodSecrets[project]),
    ...(found.paths > 0 ? [`경로 문제 ${found.paths}곳`] : []),
    ...(portInvalid ? ["포트 대역 오류"] : []),
  ];
  const edited = form === undefined ? 0 : editedCount(form);
  return `${project} · ${parts.join(" · ")}${edited === 0 ? "" : ` · 고침 ${edited}`}`;
}

function isOpen(project: Project, section: string, problem: boolean): boolean {
  return read(sectionOpen)[`${project}:${section}`] ?? problem;
}

function toggle(project: Project, section: string, open: boolean): void {
  const key = `${project}:${section}`;
  if (read(sectionOpen)[key] === open) return;
  set(sectionOpen, { ...read(sectionOpen), [key]: open });
}

function selectProject(project: Project): void {
  set(chosenProject, project);
}

function LegacyNotice({ state }: { state: RunnerSnapshot }) {
  const { pending, conflicts, error } = state.legacy;
  if (pending.length === 0 && conflicts.length === 0 && error === null) return null;
  const labels = (keys: readonly EditableKey[]) => keys.map((key) => FIELD_LABELS[key]).join(", ");
  return (
    <Callout tone="warning" title="예전 설정을 erp-gg로 옮기는 중 문제가 있습니다">
      <Stack gap="xs">
        {error === null ? null : <Text size="sm">{error}</Text>}
        {conflicts.length === 0 ? null : (
          <Text size="sm">{`예전 칸(${labels(conflicts)})과 erp-gg 칸의 값이 달라 옮기지 않고, 지금은 erp-gg 칸 값을 씁니다. 예전 칸은 Orca 설정 화면에 보이지 않습니다. 예전 값을 erp-gg로 가져오려면 설정 탭에서 erp-gg의 그 칸을 비우고 저장하세요. 운영 DB 접속 칸을 비우면 erp-gg의 저장된 운영 비밀번호가 지워지므로 다시 입력해야 합니다.`}</Text>
        )}
        {pending.length === 0 ? null : <Text size="sm">{`아직 옮기지 못한 칸: ${labels(pending)}`}</Text>}
      </Stack>
    </Callout>
  );
}

function SettingsForm({ state, project }: { state: RunnerSnapshot; project: Project }) {
  const all = read(forms);
  const readFailure = read(loadError);
  if (all === null) {
    return readFailure === null ? (
      <Skeleton lines={3} label="설정을 읽는 중" />
    ) : (
      <Callout tone="danger" title="설정을 읽지 못했습니다">
        <Text size="sm">{readFailure}</Text>
      </Callout>
    );
  }
  const form = all[project];
  const { draft, baseline } = form;
  const errors = read(fieldErrors)[project] ?? {};
  const busy = read(saving);
  const edited = editedCount(form);
  const secrets = state.prodSecrets[project];
  const list = state.prodAllowlist[project];
  const usable = secrets.protection === "os-keyring";
  const stored = savedNames(baseline.prodDatabases, secrets);
  const names = prodNames(draft.prodDatabases);
  const found = problemsOf(state, project);
  const environment = environmentFor(state, project);
  const pathErrors = TOOL_KEYS.filter((key) => errors[key] !== undefined).length;
  const pathCount = TOOL_KEYS.filter((key) => draft[key].trim() !== "").length;
  const prodEdited =
    ("prodDatabases" in form.bases && draft.prodDatabases !== form.bases.prodDatabases ? 1 : 0) + Object.keys(passwordChanges(form)).length;
  const prodDescription = [
    prodStatus(list, secrets),
    ...(secrets.protection === "unavailable" ? ["보관함 사용 불가"] : secrets.protection === "unknown" ? ["보관함 확인 필요"] : []),
    ...(hasProdFieldErrors(project) ? ["오류 확인 필요"] : []),
    ...(prodEdited > 0 ? [`고침 ${prodEdited}`] : []),
  ].join(" · ");
  const prodOpen = isProdSectionOpen(state, project);
  const defaultBand = HTTP_PORT_BANDS[project];
  const defaultPortText = formatHttpPortRange(defaultBand, "-");
  const parsedDraftPort = parseHttpPortRange(draft.httpPortRange);
  const parsedSavedPort = parseHttpPortRange(baseline.httpPortRange);
  const portEdited = "httpPortRange" in form.bases && draft.httpPortRange !== form.bases.httpPortRange;
  const rawPortsSaved = Object.fromEntries(
    PROJECTS.map((entry) => [entry, all[entry].baseline.httpPortRange]),
  ) as Record<Project, string>;
  const savedPortOverlaps = overlappingHttpPortProjects(project, rawPortsSaved);
  const portFieldError = errors.httpPortRange ?? (portEdited && !parsedDraftPort.ok ? parsedDraftPort.message : undefined);
  const portSummary = !parsedSavedPort.ok
    ? "형식 오류"
    : parsedSavedPort.range === null
      ? `기본 ${formatHttpPortRange(defaultBand, "~")}`
      : `사용자 지정 ${formatHttpPortRange(parsedSavedPort.range, "~")}`;
  const portDescription = [
    portSummary,
    ...(savedPortOverlaps.length > 0 ? [`${savedPortOverlaps.map((entry) => entry.project).join("·")} 대역과 겹침`] : []),
    ...(portFieldError !== undefined ? ["오류 확인 필요"] : []),
    ...(portEdited ? ["고침 1"] : []),
  ].join(" · ");
  const portOpen = isPortSectionOpen(state, project);
  const problem = read(saveError);
  const notice = read(saveNotice);
  return (
    <Stack gap="sm">
      {readFailure === null ? null : (
        <Callout tone="danger" title="설정을 읽지 못했습니다">
          <Text size="sm">{readFailure}</Text>
        </Callout>
      )}
      <Collapsible title="운영 DB 접속" description={prodDescription} open={prodOpen} onChange={(open) => toggle(project, "prod", open)}>
        <Stack gap="sm">
          <Tip id="prodPurpose" />
          {list !== null && list.error !== null ? (
            <Callout tone="warning" title={`${project} 운영 DB 접속 형식이 틀렸습니다`}>
              <Text size="sm">{list.error}</Text>
            </Callout>
          ) : null}
          {secrets.blocked === null || list === null ? null : secrets.blocked.cause === "missing-passwords" ? (
            <NoticeLines id="prodBlocked" title={`${project} 운영 DB로 기동할 수 없습니다`} />
          ) : (
            <Callout tone="warning" title={`${project} 운영 DB로 기동할 수 없습니다`}>
              <Text size="sm">{secrets.blocked.message}</Text>
            </Callout>
          )}
          <Field
            label="접속 줄"
            description={`한 줄에 ${PROD_FORMAT}. 이름은 작업트리 context.xml의 Resource 이름(이름이 없는 Resource는 운영 기동에서도 개발 DB 그대로). 비밀번호는 아래 칸에.`}
            error={errors.prodDatabases}
          >
            <Textarea
              label={`${project} 운영 DB 접속`}
              labelHidden
              rows={3}
              value={draft.prodDatabases}
              placeholder={PROD_FORMAT}
              invalid={errors.prodDatabases !== undefined}
              disabled={busy}
              onChange={(value) => editSetting(project, "prodDatabases", value)}
            />
          </Field>
          {usable || secrets.blocked !== null ? null : (
            <Callout tone="warning" title="암호화 보관함을 쓸 수 없음">
              <Text size="sm">
                {secrets.protection === "unavailable"
                  ? "이 PC에서는 Orca 암호화 보관함(OS 키링)을 쓸 수 없어 운영 비밀번호를 저장하지 않습니다. 운영 DB로 기동할 수 없습니다."
                  : "Orca 암호화 보관함의 상태를 확인하지 못해 운영 비밀번호를 저장하지 않습니다. Orca를 다시 시작한 뒤 확인하세요."}
              </Text>
            </Callout>
          )}
          {names.length === 0 ? null : (
            <Field label={`${project} 운영 비밀번호`} description="Orca 암호화 보관함(OS 키링)에 저장되고 다시 보이지 않습니다." error={errors.passwords}>
              <Stack gap="sm">
                {names.map((name) => (
                  <PasswordRow key={name} project={project} name={name} saved={stored.has(name)} edit={form.passwords[name]} usable={usable} busy={busy} />
                ))}
              </Stack>
            </Field>
          )}
          {names.length > 0 || errors.passwords === undefined ? null : (
            <Text tone="danger" size="xs">
              {errors.passwords}
            </Text>
          )}
        </Stack>
      </Collapsible>
      <Collapsible
        title="실행 경로 (고급)"
        description={`${pathCount}/4 직접 지정 · 비우면 자동 탐지${found.paths > 0 ? ` · 경로 문제 ${found.paths}곳` : ""}`}
        open={pathErrors > 0 || isOpen(project, "paths", found.paths > 0)}
        onChange={(open) => toggle(project, "paths", open)}
      >
        <Stack gap="sm">
          {environment === null ? (
            <Text muted size="sm">
              {state.selected?.erpType === project
                ? `${state.selected.displayName}의 점검 결과를 기다리는 중입니다.`
                : `실행 탭에서 ${project} 작업트리를 고르면 그 작업트리 기준으로 쓰는 경로와 출처를 보입니다.`}
            </Text>
          ) : (
            <KeyValue
              label={`${project} 쓰는 경로 (${state.selected?.displayName ?? ""} 기준)`}
              items={environment.paths.map(({ label, value, ok }) => ({ label, value: fitFact(value), tone: ok ? undefined : "warning", code: ok }))}
            />
          )}
          {TOOL_KEYS.map((key) => (
            <Field key={key} label={TOOL_LABELS[key]} description={pathHint(key, draft[key], environment)} error={errors[key]}>
              <Input
                label={`${project} ${TOOL_LABELS[key]}`}
                labelHidden
                value={draft[key]}
                placeholder={"비우면 자동 탐지 · C:\\…"}
                invalid={errors[key] !== undefined}
                disabled={busy}
                onChange={(value) => editSetting(project, key, value)}
              />
            </Field>
          ))}
        </Stack>
      </Collapsible>
      <Collapsible title="HTTP 포트 대역 (고급)" description={portDescription} open={portOpen} onChange={(open) => toggle(project, "ports", open)}>
        <Stack gap="sm">
          {parsedSavedPort.ok ? null : (
            <Callout tone="warning" title={`${project} HTTP 포트 대역 형식이 틀렸습니다`}>
              <Text size="sm">{parsedSavedPort.message}</Text>
            </Callout>
          )}
          <NoticeLines id="portOverlap" title="다른 프로젝트 HTTP 포트 대역과 겹칩니다" />
          <Field
            label="HTTP 포트 대역"
            description={`비우면 기본 대역(${defaultPortText})을 씁니다. 1024~65535 단일 포트(예: 8082) 또는 시작-끝(예: ${defaultPortText}), shutdown(18500~18599)·JDWP(15005~15104) 제외.`}
            error={portFieldError}
          >
            <Input
              label={`${project} HTTP 포트 대역`}
              labelHidden
              value={draft.httpPortRange}
              placeholder={`비우면 기본값: ${defaultPortText} (예: 8082 또는 ${defaultPortText})`}
              invalid={portFieldError !== undefined}
              disabled={busy}
              onChange={(value) => editSetting(project, "httpPortRange", value)}
            />
          </Field>
        </Stack>
      </Collapsible>
      {problem === null ? null : (
        <Callout tone="danger" title="저장하지 못했습니다">
          <Text size="sm">{problem}</Text>
        </Callout>
      )}
      {notice === null ? null : (
        <Callout tone="success">
          <Row gap="xs" align="center" justify="between">
            <Text size="sm">{notice}</Text>
            <IconButton icon="close" label="저장 안내 닫기" size="xs" variant="ghost" onPress={() => notifySaved(null)} />
          </Row>
        </Callout>
      )}
      <Separator />
      <Row gap="xs" align="center" justify="between" wrap>
        <Text muted size="sm">
          {edited === 0 ? `${project} 고친 칸 없음` : `${project} 고친 칸 ${edited}개`}
        </Text>
        <Row gap="xs">
          <Button size="sm" variant="ghost" disabled={busy || edited === 0} onPress={() => revertSettings(project)}>
            되돌리기
          </Button>
          <Button size="sm" icon="check" disabled={busy || edited === 0} onPress={() => saveSettings(project)}>
            {busy ? "저장하는 중" : "저장"}
          </Button>
        </Row>
      </Row>
    </Stack>
  );
}

const EXPORT_SCOPES = [{ value: "all", label: "전체 프로젝트" }, ...PROJECTS.map((project) => ({ value: project, label: project }))];

function TransferNoticeView() {
  const notice = read(transferNotice);
  if (notice === null) return null;
  return (
    <Callout tone={notice.tone} title={notice.title}>
      <Row gap="xs" align="start" justify="between">
        <Stack gap="xs">
          {notice.lines.map((line) => (
            <Text key={line} size="sm">
              {line}
            </Text>
          ))}
        </Stack>
        <IconButton icon="close" label="내보내기·가져오기 안내 닫기" size="xs" variant="ghost" onPress={() => notifyTransfer(null)} />
      </Row>
    </Callout>
  );
}

function ExportContentView() {
  const scope = read(exportScope);
  const json = read(exportShown) ? (exportContent(scope)?.json ?? null) : null;
  if (json === null) return null;
  return (
    <Stack gap="xs">
      <Field label="내보낼 내용" description={`「내보내기」로 저장되는 내용과 같습니다(${scope === "all" ? "전체 프로젝트" : scope}). 칸을 눌러 모두 선택(Ctrl+A)해 복사하면 메신저로 보낼 수 있습니다.`}>
        <Textarea label="내보낼 내용" labelHidden rows={12} value={json} />
      </Field>
      <Row gap="xs">
        <Button size="sm" variant="ghost" onPress={() => set(exportShown, false)}>
          내용 닫기
        </Button>
      </Row>
    </Stack>
  );
}

const CHANGE_LABELS: Record<ImportChange, [string, Tone]> = {
  added: ["새로 생김", "accent"],
  changed: ["바뀜", "warning"],
  same: ["그대로", "neutral"],
  removed: ["지워짐", "danger"],
};

function ImportPreview({ state, pending, shown }: { state: RunnerSnapshot; pending: OpenedImport; shown: Project }) {
  const all = read(forms);
  if (all === null) return null;
  const busy = read(saving);
  const untouched = PROJECTS.filter((project) => pending.base[project] === undefined);
  return (
    <Callout tone="warning" title="가져오기 미리보기 · 아직 저장하지 않았습니다">
      <Stack gap="sm">
        {pending.projects.map(({ project, entries }) => {
          const rows = diffImport(pending.base[project] ?? "", entries, savedNames(all[project].baseline.prodDatabases, state.prodSecrets[project]));
          const count = (change: ImportChange) => rows.filter((row) => row.change === change).length;
          const drops = rows.filter(({ dropsPassword }) => dropsPassword).length;
          return (
            <Stack key={project} gap="xs">
              <Text size="sm" weight="medium">
                {`${project} 운영 DB 접속을 파일의 목록으로 바꿉니다 · 새로 생김 ${count("added")} · 바뀜 ${count("changed")} · 그대로 ${count("same")} · 지워짐 ${count("removed")}`}
              </Text>
              {rows.map(({ name, change, dropsPassword }) => (
                <Row key={`import:${project}:${name}`} gap="xs" align="center" wrap>
                  <Text size="sm">{name}</Text>
                  <Badge tone={CHANGE_LABELS[change][1]}>{CHANGE_LABELS[change][0]}</Badge>
                  {dropsPassword ? <Badge tone="danger">저장된 비밀번호 지워짐</Badge> : null}
                </Row>
              ))}
              {drops === 0 ? null : (
                <Text size="sm">{`저장하면 ${project} 보관함에 저장된 비밀번호 ${drops}건이 지워집니다(접속 대상이 바뀌거나 목록에서 빠진 이름).`}</Text>
              )}
            </Stack>
          );
        })}
        {untouched.length === 0 ? null : (
          <Text muted size="sm">
            {`파일에 없는 ${untouched.join(", ")}은(는) 그대로 둡니다.`}
          </Text>
        )}
        <Text size="sm">경로와 다른 설정은 바꾸지 않습니다. 운영 비밀번호는 파일에 없으니 저장한 뒤 각자 설정 탭에서 입력하세요.</Text>
        <Row gap="xs" wrap>
          <Button size="sm" disabled={busy} onPress={() => confirmImport(shown)}>
            {busy ? "저장하는 중" : "확인하고 저장"}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onPress={cancelImport}>
            취소
          </Button>
        </Row>
      </Stack>
    </Callout>
  );
}

/**
 * 팀원에게 운영 DB 접속을 나눠 주는 구역. 비밀번호와 경로 4개는 주고받지 않는다.
 * Orca 패널 API에는 파일 열기 창이 없어(files.saveAs만 있음) 가져오기는 파일 내용을 붙여넣는다.
 */
function SettingsTransfer({ state, shown }: { state: RunnerSnapshot; shown: Project }) {
  const scope = read(exportScope);
  const pending = read(openedImport);
  const busy = read(saving);
  const draft = read(importText);
  const unavailable = read(forms) === null || read(loadError) !== null;
  return (
    <Stack gap="sm">
      <Tip id="transfer" />
      <Row gap="xs" align="end" wrap>
        <Box grow>
          <Select
            label="내보낼 프로젝트"
            value={scope}
            options={EXPORT_SCOPES}
            onChange={(value) => {
              if (value === "all" || isProject(value)) set(exportScope, value);
            }}
          />
        </Box>
        <Button size="sm" variant="outline" disabled={unavailable} onPress={() => exportSettings(scope)}>
          내보내기
        </Button>
        <Button size="sm" variant="ghost" disabled={unavailable} onPress={() => showExportContent(scope)}>
          내용 보기
        </Button>
      </Row>
      <ExportContentView />
      <Collapsible
        title="가져오기"
        description="내보낸 파일의 내용을 붙여넣어 그 프로젝트의 운영 DB 접속 목록을 바꿉니다."
        open={pending !== null || read(importOpen)}
        onChange={(open) => set(importOpen, open)}
      >
        {pending !== null ? (
          <ImportPreview state={state} pending={pending} shown={shown} />
        ) : (
          <Stack gap="sm">
            <Field
              label="가져올 설정 파일 내용"
              description="내보낸 .json 파일을 열어 내용을 모두 복사해 붙여넣고 미리보기를 누르세요. Orca 패널에는 파일 열기 창이 없어 붙여넣기로 가져옵니다."
            >
              <Textarea
                label="가져올 설정 파일 내용"
                labelHidden
                rows={6}
                value={draft}
                placeholder={'{ "format": "orca-tomcat-runner.settings", … }'}
                disabled={busy}
                onChange={(value) => set(importText, value)}
              />
            </Field>
            <Row gap="xs">
              <Button size="sm" variant="outline" disabled={busy || draft.trim() === "" || unavailable} onPress={() => openImport(read(importText))}>
                미리보기
              </Button>
            </Row>
          </Stack>
        )}
      </Collapsible>
      <TransferNoticeView />
    </Stack>
  );
}

/** 이전 버전의 설정 탭 등에서 복원된 가져오기 미리보기·거절 안내를 공유 탭으로 연결한다. */
function RestoredImportBanner() {
  if (read(openedImport) !== null) {
    return (
      <NoticeLines id="restoredImport" title="가져오기 미리보기가 공유 탭에 열려 있습니다">
        <Row>
          <Button size="xs" variant="outline" onPress={() => showTab("share")}>
            공유 탭 열기
          </Button>
        </Row>
      </NoticeLines>
    );
  }
  const notice = read(transferNotice);
  if (!read(restoredImportError) || notice === null) return null;
  return (
    <Callout tone="danger" title={notice.title}>
      <Stack gap="xs">
        {notice.lines.map((line) => (
          <Text key={line} size="sm">
            {line}
          </Text>
        ))}
        <Row gap="xs">
          <Button size="xs" variant="outline" onPress={() => showTab("share")}>
            공유 탭 열기
          </Button>
          <Button size="xs" variant="ghost" onPress={() => notifyTransfer(null)}>
            닫기
          </Button>
        </Row>
      </Stack>
    </Callout>
  );
}

/**
 * 설정 탭. 프로젝트 고르기(기본: 실행 탭에서 고른 작업트리의 프로젝트) → 운영 DB 접속·비밀번호(문제가 없으면 접힘) → 실행 경로(고급, 문제가 없으면 접힘) 순서다.
 * 저장은 고른 프로젝트 몫만 한다. Orca 설정의 Tomcat Runner 플러그인 설정과 같은 값이다.
 */
function SettingsTab({ state }: { state: RunnerSnapshot }) {
  const project = projectShown(state);
  const all = read(forms);
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={3}>설정</Heading>
        <Button size="xs" variant="ghost" icon="refresh" onPress={() => load("runner.refresh")}>
          다시 점검
        </Button>
      </Row>
      <Select
        label="프로젝트"
        value={project}
        options={PROJECTS.map((value) => ({ value, label: projectLabel(state, value, all?.[value]) }))}
        onChange={(value) => {
          if (isProject(value)) selectProject(value);
        }}
      />
      <Tip id="sameValues" />
      <RestoredImportBanner />
      <LegacyNotice state={state} />
      <NoticeLines id="prodListEmpty" title="운영 DB 접속이 비어 있어 운영 DB 차단을 할 수 없습니다" />
      <SettingsForm state={state} project={project} />
    </Stack>
  );
}

/** 공유 탭. 팀원에게 프로젝트별 운영 DB 접속을 내보내거나 가져온다. */
function ShareTab({ state }: { state: RunnerSnapshot }) {
  const project = projectShown(state);
  const readFailure = read(loadError);
  return (
    <Stack gap="md">
      <Heading level={3}>설정 내보내기·가져오기</Heading>
      {readFailure === null ? null : (
        <Callout tone="danger" title="설정을 읽지 못했습니다">
          <Text size="sm">{readFailure}</Text>
        </Callout>
      )}
      <SettingsTransfer state={state} shown={project} />
    </Stack>
  );
}

const tabOf = (value: string): TabKey => ((TABS as readonly string[]).includes(value) ? (value as TabKey) : "run");

export default function Panel() {
  const seen = read(visible);
  const drawn = read(drawnNotices);
  visibility.want(seen);
  const state = read(snapshot);
  const current = tabOf(read(tab));
  hideTimers.track(seen ? drawn : [], drawnPlace(current, state));
  const problem = read(failure);
  return (
    <Stack gap="md">
      {problem === null ? null : (
        <Callout tone="danger" title="요청을 처리하지 못했습니다">
          <Row gap="xs" align="center" justify="between">
            <Text size="sm">{problem}</Text>
            <IconButton icon="close" label="안내 닫기" size="xs" variant="ghost" onPress={() => set(failure, null)} />
          </Row>
        </Callout>
      )}
      {state === null ? (
        <Skeleton lines={4} label="Tomcat 상태를 읽는 중" />
      ) : (
        <Tabs label="Tomcat Runner" value={tabOf(read(tab))} onChange={(value) => showTab(tabOf(value))}>
          <Tab value="run" label="실행" icon="play">
            <Current state={state} />
          </Tab>
          <Tab value="instances" label="인스턴스" icon="layers">
            <Instances state={state} />
          </Tab>
          <Tab value="settings" label="설정" icon="settings">
            <SettingsTab state={state} />
          </Tab>
          <Tab value="share" label="공유" icon="package">
            <ShareTab state={state} />
          </Tab>
        </Tabs>
      )}
    </Stack>
  );
}
