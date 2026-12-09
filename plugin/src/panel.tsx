import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  KeyValue,
  List,
  ListItem,
  Row,
  Select,
  Skeleton,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  atom,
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
  isActive,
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
  PROD_FORMAT,
  DEV_FORMAT,
  TOOL_LABELS,
  parseProdSetting,
  prodNames,
  prodTargets,
  stripProdPasswords,
  type SettingsField,
  type SettingsValues,
} from "./settings-format.ts";
import { TOOL_KEYS, type Phase } from "./contract.ts";

type Origin = "card" | "list";

const CONFIRM_MS = 3_000;

const snapshot = atom<RunnerSnapshot | null>(null);
const failure = atom<string | null>(null);
const sending = atom(false);
const armedStop = atom<string | null>(null);

type ArmedProd = { workspaceKey: string; kind: "start" | "restart"; instanceUuid: string | null; token: string; targets: string[] };
const armedProd = atom<ArmedProd | null>(null);
/** 이 패널이 1단계를 눌러 기다리는 요청. 다른 패널·외부 요청이 만든 확인은 보이지 않는다. */
let awaitingArm: string | null = null;
let armCounter = 0;

type ArmedRemove = Omit<RemoveArmed, "requestId" | "expiresInSeconds">;
/** 인스턴스 폴더 정리의 확인 단계. worker가 이 패널이 기다리는 요청에만 보낸 토큰이 들어 있다. */
const armedRemove = atom<ArmedRemove | null>(null);
let awaitingRemove: string | null = null;

const TABS = ["run", "instances", "settings"] as const;
type TabKey = (typeof TABS)[number];
/** 마지막으로 본 탭. 이 플러그인의 다음 패널 실행에도 남는다. */
const tab = atom<string>("runnerTab", "run", { persist: "plugin" });

/** 설정 탭이 마지막으로 읽은 설정(운영 설정 글은 비밀번호를 지운 것)과 고치는 중인 값 */
const baseline = atom<SettingsValues | null>(null);
const drafts = atom<SettingsValues | null>(null);
/** 칸마다 고치기 시작할 때의 값. 저장할 때 고친 칸만 이 값과 함께 보내, 다른 화면에서 바뀐 칸을 덮어쓰지 않는다. */
const editBases = atom<Partial<SettingsValues>>({});
/** 운영 JNDI 이름별 비밀번호 변경. 문자열은 새 비밀번호, null은 지우기다. 저장하면 비운다. */
const passwordEdits = atom<Record<string, string | null>>({});
const fieldErrors = atom<Partial<Record<SettingsField, string>>>({});
const saveError = atom<string | null>(null);
const saveNotice = atom<string | null>(null);
const saving = atom(false);
/** 저장 1단계를 보내고 worker가 이 패널에 저장 토큰을 보내기를 기다리는 요청 */
let pendingSave: { requestId: string; payload: Omit<SettingsSave, "token"> } | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
const SAVE_WAIT_MS = 10_000;

let visible: ReadonlyAtom<boolean>;
let visibility = createVisibilityReporter();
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

const PREFLIGHT_TONES: Record<DbPreflightStatus, Tone> = {
  checking: "neutral",
  dev_ready: "success",
  prod_blocked: "danger",
  context_missing: "warning",
  config_issue: "warning",
  cli_mismatch: "warning",
  unknown: "warning",
};

/** CLI가 기동을 거절할 것이 분명한 판정. 실행 중인 인스턴스의 중지·브라우저 열기는 막지 않는다. */
const BLOCKS_START: ReadonlySet<DbPreflightStatus> = new Set(["prod_blocked", "context_missing", "cli_mismatch"]);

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

export function setup(ctx: PanelContext): () => void {
  visible = ctx.visible;
  visibility = createVisibilityReporter();
  ctx.subscriptions.push(
    plugin.on("runner.changed", (next) => {
      set(snapshot, next);
      visibility.forgetAcknowledgement();
      visibility.want(read(visible));
    }),
    // 확인 토큰은 요청 응답이 아니라 열린 패널로만 온다.
    plugin.on("runner.prodArmed", ({ requestId, workspaceKey, kind, instanceUuid, token, targets }) => {
      if (awaitingArm === null || requestId !== awaitingArm) return;
      awaitingArm = null;
      set(armedProd, { workspaceKey, kind, instanceUuid, token, targets });
    }),
    plugin.on("runner.removeArmed", ({ requestId, expiresInSeconds: _expires, ...armed }) => {
      if (awaitingRemove === null || requestId !== awaitingRemove) return;
      awaitingRemove = null;
      disarm();
      set(armedRemove, armed);
    }),
    // 저장 토큰도 요청 응답이 아니라 저장을 누른 패널로만 온다.
    plugin.on("runner.settingsArmed", ({ requestId, token }) => {
      if (pendingSave === null || pendingSave.requestId !== requestId) return;
      const { payload } = pendingSave;
      pendingSave = null;
      clearTimeout(saveTimer);
      void submitSettings(token, payload);
    }),
    settings.onDidChange(() => void loadSettings()),
  );
  // 패널을 (다시) 열면 지난 명령의 안내는 지운 상태로 받는다.
  void load("runner.snapshot", { opened: true });
  void loadSettings();
  return () => {
    cancelDisarm();
    clearTimeout(saveTimer);
    pendingSave = null;
    visibility.close();
  };
}

const textOf = (value: JsonValue | undefined): string => (typeof value === "string" ? value : "");

/** 설정을 다시 읽는다. 고치는 중이 아니면 입력 칸도 새 값으로 바꾼다. 운영 설정 글의 비밀번호는 패널에 싣지 않는다. */
async function loadSettings(): Promise<void> {
  try {
    const values = await settings.get();
    const next = Object.fromEntries(
      EDITABLE_KEYS.map((key) => [key, key === "prodDatabases" ? stripProdPasswords(textOf(values[key])) : textOf(values[key])]),
    ) as SettingsValues;
    // 고치지 않은 칸은 다른 화면에서 바뀐 새 값을 따르고, 고치는 칸은 입력을 그대로 둔다.
    const editing = read(editBases);
    const current = read(drafts);
    const following = Object.fromEntries(
      EDITABLE_KEYS.map((key) => [key, key in editing && current !== null ? current[key] : next[key]]),
    ) as SettingsValues;
    set(baseline, next);
    set(drafts, following);
    if (current !== null) dropMovedPasswords(current.prodDatabases, following.prodDatabases);
  } catch (error) {
    set(saveError, `설정을 읽지 못했습니다: ${messageOf(error)}`);
  }
}

/**
 * 다른 화면에서 운영 접속이 바뀌어 입력 칸이 새 글을 따르면, 접속 대상이 바뀐 이름의 비밀번호 입력(지우기 포함)은 버린다.
 * 이전 접속에 쓰려던 비밀번호가 새 접속에 저장되지 않게 한다. 사용자가 직접 고친 접속은 화면에 보이므로 입력을 둔다.
 */
function dropMovedPasswords(before: string, after: string): void {
  if (before === after) return;
  const edits = read(passwordEdits);
  const old = prodTargets(before);
  const now = prodTargets(after);
  const moved = Object.keys(edits).filter((name) => edits[name] !== "" && old.get(name) !== now.get(name));
  if (moved.length === 0) return;
  set(passwordEdits, Object.fromEntries(Object.entries(edits).filter(([name]) => !moved.includes(name))));
  set(fieldErrors, {
    ...read(fieldErrors),
    passwords: `다른 화면에서 ${moved.join(", ")}의 운영 접속이 바뀌거나 목록에서 빠져 입력한 비밀번호를 지웠습니다. 바뀐 접속을 확인하고 필요하면 다시 입력하세요.`,
  });
}

function editSetting(key: (typeof EDITABLE_KEYS)[number], value: string): void {
  const current = read(drafts);
  const loaded = read(baseline);
  if (current === null || loaded === null) return;
  const bases = { ...read(editBases) };
  if (!(key in bases)) bases[key] = loaded[key];
  // 시작 값으로 되돌아오면 고치지 않은 칸으로 본다(다른 화면의 새 값을 다시 따른다).
  if (bases[key] === value) delete bases[key];
  set(editBases, bases);
  set(drafts, { ...current, [key]: value });
  set(saveNotice, null);
}

/** 고친 칸과 그 칸을 고치기 시작할 때의 값 */
function changedSettings(): { changes: Partial<SettingsValues>; base: Partial<SettingsValues> } {
  const current = read(drafts);
  const bases = read(editBases);
  const keys = EDITABLE_KEYS.filter((key) => key in bases && current !== null && current[key] !== bases[key]);
  return {
    changes: Object.fromEntries(keys.map((key) => [key, current![key]])),
    base: Object.fromEntries(keys.map((key) => [key, bases[key]!])),
  };
}

function editPassword(name: string, value: string | null): void {
  set(passwordEdits, { ...read(passwordEdits), [name]: value });
  set(saveNotice, null);
}

function revertSettings(): void {
  set(editBases, {});
  set(drafts, read(baseline));
  set(passwordEdits, {});
  set(fieldErrors, {});
  set(saveError, null);
  set(saveNotice, null);
}

/** 저장 1단계. worker가 이 패널에만 보낸 토큰(runner.settingsArmed)을 받으면 2단계(submitSettings)를 보낸다. */
async function saveSettings(): Promise<void> {
  const values = read(drafts);
  if (values === null || read(saving)) return;
  set(fieldErrors, {});
  set(saveError, null);
  set(saveNotice, null);
  set(saving, true);
  const requestId = `settings-${Date.now().toString(36)}-${(armCounter += 1)}`;
  // 비운 칸은 바꾸지 않는 것이다. 목록에서 뺀 이름의 새 비밀번호는 보내지 않는다(worker가 그 이름의 보관값을 지운다).
  const names = new Set(prodNames(values.prodDatabases));
  const passwords = Object.fromEntries(
    Object.entries(read(passwordEdits)).filter(([name, value]) => value === null || (value !== "" && names.has(name))),
  );
  pendingSave = { requestId, payload: { ...changedSettings(), passwords, prodView: values.prodDatabases } };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (pendingSave?.requestId !== requestId) return;
    pendingSave = null;
    set(saving, false);
    set(saveError, "설정 저장 확인을 받지 못해 저장하지 않았습니다. 다시 누르세요.");
  }, SAVE_WAIT_MS);
  try {
    const reply = await plugin.request("runner.armSettings", { requestId });
    if (reply.ok && "expiresInSeconds" in reply) return;
    if (pendingSave?.requestId === requestId) pendingSave = null;
    clearTimeout(saveTimer);
    set(saving, false);
    if (!reply.ok) set(saveError, reply.message);
  } catch (error) {
    if (pendingSave?.requestId === requestId) pendingSave = null;
    clearTimeout(saveTimer);
    set(saving, false);
    set(saveError, messageOf(error));
  }
}

async function submitSettings(token: string, payload: Omit<SettingsSave, "token">): Promise<void> {
  try {
    const reply: SettingsReply = await plugin.request("runner.saveSettings", { token, ...payload });
    if (reply.ok) {
      set(passwordEdits, {});
      set(editBases, {});
      await loadSettings();
      set(saveNotice, "저장했습니다. 바뀐 설정으로 점검을 다시 돌립니다.");
    } else {
      set(fieldErrors, reply.fields ?? {});
      set(saveError, reply.message);
    }
  } catch (error) {
    set(saveError, messageOf(error));
  } finally {
    set(saving, false);
  }
}

async function load(name: "runner.snapshot" | "runner.refresh", input?: { opened: boolean }): Promise<void> {
  try {
    set(snapshot, name === "runner.snapshot" ? await plugin.request(name, input) : await plugin.request(name));
    set(failure, null);
  } catch (error) {
    set(failure, messageOf(error));
  }
}

async function send(request: () => Promise<ActionReply>): Promise<void> {
  set(sending, true);
  set(failure, null);
  try {
    const reply = await request();
    if (!reply.ok) set(failure, reply.message);
  } catch (error) {
    set(failure, messageOf(error));
  } finally {
    set(sending, false);
  }
}

async function choose(workspaceKey: string): Promise<void> {
  if (workspaceKey === read(snapshot)?.selected?.workspaceKey) return;
  set(failure, null);
  try {
    const reply = await plugin.request("runner.selectWorkspace", { workspaceKey });
    if (!("ok" in reply)) set(snapshot, reply);
    else if (!reply.ok) set(failure, reply.message);
  } catch (error) {
    set(failure, messageOf(error));
  }
}

async function openUrl(url: string): Promise<void> {
  try {
    await host.call("shell.openExternal", { url });
  } catch (error) {
    set(failure, messageOf(error));
  }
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
    return send(() => plugin.request("runner.stop", { ...targetOf(instance), from }));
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
    <Button
      size="sm"
      variant="outline"
      icon="open-external"
      onPress={() => openUrl(url)}
    >
      {from === "card" ? "브라우저 열기 ↗" : "브라우저"}
    </Button>
  );
}

/** 운영 DB 기동을 막는 판정. 운영 DB 차단 예정(prod_blocked)은 개발 기준 판정이라 운영 기동은 막지 않는다. */
const BLOCKS_PROD_START: ReadonlySet<DbPreflightStatus> = new Set(["context_missing", "cli_mismatch"]);

async function armProd(workspaceKey: string, kind: "start" | "restart", instanceUuid?: string): Promise<void> {
  set(failure, null);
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
    if (!reply.ok) {
      if (awaitingArm === requestId) awaitingArm = null;
      set(failure, reply.message);
    }
  } catch (error) {
    set(failure, messageOf(error));
  }
}

function confirmProd(armed: ArmedProd, instance: InstanceCore | null): Promise<void> {
  set(armedProd, null);
  const { workspaceKey, token } = armed;
  if (armed.kind === "start") return send(() => plugin.request("runner.start", { workspaceKey, debug: false, prodToken: token }));
  if (instance === null) return Promise.resolve();
  return send(() => plugin.request("runner.restart", { ...targetOf(instance), prodToken: token }));
}

function prodReady(list: ProdAllowlistView | null): boolean {
  return list !== null && list.error === null && list.count > 0;
}

type ControlsProps = { workspace: SelectedWorkspace; busy: boolean; prodList: ProdAllowlistView | null; prodSecrets: ProdSecretsView };

function Controls({ workspace, busy, prodList, prodSecrets }: ControlsProps) {
  const { instance, workspaceKey } = workspace;
  const control = controlOf(instance, busy);
  const disabled = read(sending);
  /** 보관함을 쓸 수 없거나 비밀번호가 없으면 운영 기동 버튼을 막는다. 이유는 설정 탭과 버튼 설명에 보인다. */
  const secretBlocked = prodSecrets.blocked;
  const prodTooltip = secretBlocked ?? undefined;
  if (control === "busy" || control === "unverified") return null;
  if (control === "start" || instance === null) {
    const blocked = disabled || BLOCKS_START.has(workspace.dbPreflight.status);
    const prodBlocked = disabled || secretBlocked !== null || BLOCKS_PROD_START.has(workspace.dbPreflight.status);
    const start = (debug: boolean) => () => send(() => plugin.request("runner.start", { workspaceKey, debug }));
    return (
      <Row gap="xs" wrap>
        <Button size="sm" icon="play" disabled={blocked} onPress={start(false)}>
          기동
        </Button>
        <Button size="sm" variant="outline" icon="bug" disabled={blocked} onPress={start(true)}>
          디버그 기동
        </Button>
        {prodReady(prodList) ? (
          <Button
            size="sm"
            variant="outline"
            tone="danger"
            icon="warning"
            disabled={prodBlocked}
            tooltip={prodTooltip}
            onPress={() => armProd(workspaceKey, "start")}
          >
            운영 DB로 기동
          </Button>
        ) : null}
        {instance?.prodDatabase && instance.stateReadable ? (
          <Button
            size="sm"
            variant="ghost"
            icon="stop"
            disabled={disabled}
            onPress={() => send(() => plugin.request("runner.stop", { ...targetOf(instance), from: "card" }))}
          >
            운영 기록 정리
          </Button>
        ) : null}
      </Row>
    );
  }
  const prod = instance.prodDatabase;
  return (
    <Row gap="xs" wrap>
      {control === "serve" && !prod ? (
        <Button
          size="sm"
          variant="outline"
          icon="upload"
          disabled={disabled}
          onPress={() => send(() => plugin.request("runner.sync", targetOf(instance)))}
        >
          동기화
        </Button>
      ) : null}
      {prod ? (
        prodReady(prodList) ? (
          <Button
            size="sm"
            variant="outline"
            tone="danger"
            icon="refresh"
            disabled={disabled || secretBlocked !== null}
            tooltip={prodTooltip}
            onPress={() => armProd(workspaceKey, "restart", instance.instanceUuid)}
          >
            운영 DB로 재시작
          </Button>
        ) : null
      ) : (
        <Button
          size="sm"
          variant="outline"
          icon="refresh"
          disabled={disabled}
          onPress={() => send(() => plugin.request("runner.restart", targetOf(instance)))}
        >
          재시작
        </Button>
      )}
      <StopButton instance={instance} from="card" />
      {control === "serve" ? <OpenButton instance={instance} from="card" /> : null}
    </Row>
  );
}

/** 운영 기동 2단계. 브라우저 dialog 없이 패널 안에서 한 번 더 누르게 한다. */
function ProdConfirm({ workspace }: { workspace: SelectedWorkspace }) {
  const armed = read(armedProd);
  if (armed === null || armed.workspaceKey !== workspace.workspaceKey) return null;
  const verb = armed.kind === "start" ? "기동" : "재시작";
  return (
    <Callout tone="danger" title={`운영 DB로 ${verb}할까요?`}>
      <Stack gap="xs">
        <Text size="sm">운영으로 붙을 수 있는 대상:</Text>
        {armed.targets.map((target) => (
          <Text key={target} size="sm" weight="medium">
            {target}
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
  try {
    const reply = await plugin.request("runner.dismissNotice", { actionId });
    if (!("ok" in reply)) set(snapshot, reply);
  } catch (error) {
    set(failure, messageOf(error));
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

function Preflight({ workspace }: { workspace: SelectedWorkspace }) {
  const { status, label, detail } = workspace.dbPreflight;
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center" wrap>
        <Badge tone={PREFLIGHT_TONES[status]}>{label}</Badge>
        {detail === "" ? null : (
          <Text muted size="sm">
            {detail}
          </Text>
        )}
      </Row>
      {BLOCKS_START.has(status) ? (
        <Callout tone="warning" title={label}>
          <Text size="sm">CLI가 기동을 거절할 설정입니다. 설정을 고친 뒤 새로고침하세요.</Text>
        </Callout>
      ) : null}
    </Stack>
  );
}

function prodItem(list: ProdAllowlistView | null, secrets: ProdSecretsView): { label: string; value: string; ok: boolean } {
  const label = "운영 DB 접속";
  if (list === null) return { label, value: "없음 · 운영 DB로 기동하지 않음", ok: true };
  if (list.error !== null) return { label, value: `형식 오류 · ${list.error}`, ok: false };
  const saved = secrets.saved.filter(Boolean).length;
  return {
    label,
    value: `${list.count}건 · 비밀번호 보관함 ${saved}/${list.count} · 운영 기동을 확인할 때만 CLI에 넘김`,
    ok: secrets.blocked === null,
  };
}

/** doctor의 점검 결과. 고치는 곳은 아래 설정 칸(Orca 설정의 플러그인 설정과 같은 값)과 팀 허용 목록 파일이다. */
function Environment({ environment, prodList, prodSecrets }: { environment: EnvironmentView; prodList: ProdAllowlistView | null; prodSecrets: ProdSecretsView }) {
  const { paths, allowlist, ignored } = environment;
  const prod = prodItem(prodList, prodSecrets);
  const unresolved = paths.filter(({ ok }) => !ok);
  return (
    <Stack gap="xs">
      <KeyValue
        label="실행 환경 점검"
        items={[...paths, allowlist, prod].map(({ label, value, ok }) => ({
          label,
          value: fitFact(value),
          tone: ok ? undefined : "warning",
          code: ok,
        }))}
      />
      {unresolved.length === 0 ? null : (
        <Callout tone="warning" title="경로를 지정하세요">
          <Text size="sm">
            {`${unresolved.map(({ label }) => label).join(", ")} 경로를 정하지 못해 기동할 수 없습니다. 아래 경로 칸에 절대 경로를 입력하고 저장하세요.`}
          </Text>
        </Callout>
      )}
      {ignored.length === 0 ? null : (
        <Callout tone="warning" title="개발 DB 허용 목록이 여러 곳에 있음">
          <Text size="sm">
            {`${ignored.join("·")}의 개발 DB 허용 목록은 쓰지 않습니다(우선순위: 플러그인 설정 → allowed-dev-databases.json → config.json). 혼동하지 않도록 쓰지 않는 쪽을 지우세요.`}
          </Text>
        </Callout>
      )}
      {allowlist.ok ? null : (
        <Callout tone="warning" title="개발 DB 허용 목록 확인">
          <Text size="sm">
            아래 개발 DB 허용 목록에 입력하고 저장하거나, 팀에서 받은 allowed-dev-databases.json을 .orca-tomcat-runner 폴더에 넣은 뒤 다시 점검하세요.
          </Text>
        </Callout>
      )}
      {prodList === null || prodList.error === null ? null : (
        <Callout tone="warning" title="운영 DB 접속 확인">
          <Text size="sm">{`아래 운영 DB 접속을 고치기 전에는 운영 DB로 기동할 수 없습니다. ${prod.value}`}</Text>
        </Callout>
      )}
    </Stack>
  );
}

/** 실행 탭의 카드. 상태·URL·명령만 두고 포트·PID·DB·로그는 "자세히"에 접는다. 운영·오류·CLI 경고는 접지 않는다. */
function ErpCard({ workspace, state }: { workspace: SelectedWorkspace; state: RunnerSnapshot }) {
  const { instance, workspaceKey } = workspace;
  const mine = (entry: { workspaceKey: string }) => entry.workspaceKey === workspaceKey;
  const action = state.pending.find(mine);
  const status = instance?.status ?? "stopped";
  return (
    <Card title={workspace.displayName} description={[workspace.branch, workspace.erpType].filter(Boolean).join(" · ")}>
      <Stack gap="sm">
        <Row gap="xs" align="center" wrap>
          <Badge tone={STATUS_TONES[status]}>{status}</Badge>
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
            <Text size="sm">저장·삭제하거나 로그인하면 운영 데이터가 바뀝니다. 조회 확인이 끝나면 바로 중지하세요.</Text>
          </Callout>
        ) : null}
        <Preflight workspace={workspace} />
        <Controls workspace={workspace} busy={action !== undefined} prodList={state.prodAllowlist} prodSecrets={state.prodSecrets} />
        {prodReady(state.prodAllowlist) && state.prodSecrets.blocked !== null ? (
          <Text muted size="xs">
            운영 DB 기동을 막았습니다. 이유는 설정 탭에서 확인하세요.
          </Text>
        ) : null}
        <ProdConfirm workspace={workspace} />
        {state.cliError === null ? null : (
          <Callout tone="warning" title="CLI를 쓸 수 없음">
            <Text size="sm">{state.cliError}</Text>
          </Callout>
        )}
        {state.notices.filter(mine).map((notice) => (
          <Notice key={notice.actionId} notice={notice} />
        ))}
        {instance === null || instance.lastError === null ? null : (
          <Callout tone="danger" title={`마지막 오류 ${instance.lastError.code}`}>
            <Text size="sm">{instance.lastError.message}</Text>
          </Callout>
        )}
        {instance === null ? null : <Details instance={instance} />}
      </Stack>
    </Card>
  );
}

const OPEN_ONE = "Orca에서 erp-gg 작업트리를 열면 여기서 고를 수 있습니다.";

function whyEmpty(active: ActiveWorkspace): string {
  switch (active.kind) {
    case "non-erp":
      return `${active.displayName}: 지원하는 ERP 워크트리가 아닙니다. ${OPEN_ONE}`;
    case "remote":
      return `${active.displayName}: 원격·WSL 작업공간에서는 기동할 수 없습니다. ${OPEN_ONE}`;
    case "truncated":
      return `작업공간 목록이 잘려 로컬 ERP 작업트리를 찾지 못했습니다. ${OPEN_ONE}`;
    case "erp":
    case "none":
      return OPEN_ONE;
  }
}

/**
 * 프로젝트별 묶음. 지금 지원하는 ERP는 erp-gg 하나라 묶음도 하나다. erp-ggfac·erp-dcode를 지원하면
 * projectOf가 항목의 ERP 종류를 돌려주고, 작업트리 선택기와 인스턴스 목록이 같은 묶음 머리를 쓴다.
 */
const SUPPORTED_PROJECT = "erp-gg";
const projectOf = (_item: unknown): string => SUPPORTED_PROJECT;

function byProject<T>(items: readonly T[]): { project: string; items: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const project = projectOf(item);
    groups.set(project, [...(groups.get(project) ?? []), item]);
  }
  return [...groups].map(([project, grouped]) => ({ project, items: grouped }));
}

/** 선택기는 들여쓰기를 그리지 못해 프로젝트 머리를 고를 수 없는 옵션으로 두고, 작업트리 이름 앞에 넓은 빈칸을 둔다. */
const INDENT = "\u3000";

function Picker({ state, selected }: { state: RunnerSnapshot; selected: SelectedWorkspace }) {
  const omitted = state.workspacesTotal - state.workspaces.length;
  const options = byProject(state.workspaces).flatMap(({ project, items }) => [
    { value: `project:${project}`, label: project, disabled: true },
    ...items.map(({ workspaceKey, label }) => ({ value: workspaceKey, label: `${INDENT}${label}` })),
  ]);
  return (
    <Stack gap="xs">
      <Select
        label="로컬 ERP 작업트리"
        value={selected.workspaceKey}
        options={options}
        onChange={(workspaceKey) => void choose(workspaceKey)}
      />
      {omitted <= 0 ? null : (
        <Text muted size="xs">
          {`외 ${omitted}개는 선택기에 싣지 못했습니다.`}
        </Text>
      )}
    </Stack>
  );
}

function ListWarnings({ state }: { state: RunnerSnapshot }) {
  return (
    <>
      {state.workspacesError === null ? null : (
        <Callout tone="warning">
          <Text size="sm">{state.workspacesError}</Text>
        </Callout>
      )}
      {state.workspacesTruncated ? (
        <Callout tone="warning">
          <Text size="sm">작업공간 목록이 잘려 일부 작업트리가 빠졌을 수 있습니다.</Text>
        </Callout>
      ) : null}
    </>
  );
}

function RefreshButton({ label = "새로고침" }: { label?: string }) {
  return (
    <Button size="xs" variant="ghost" icon="refresh" onPress={() => load("runner.refresh")}>
      {label}
    </Button>
  );
}

function Current({ state }: { state: RunnerSnapshot }): OrcaNode {
  const { selected } = state;
  return (
    <Stack gap="sm">
      <Row justify="end">
        <RefreshButton />
      </Row>
      <ListWarnings state={state} />
      {selected === null ? (
        <EmptyState icon="rocket" title="열려 있는 로컬 ERP 작업트리가 없습니다" description={whyEmpty(state.active)} />
      ) : (
        <>
          <Picker state={state} selected={selected} />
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
  try {
    const reply = await plugin.request("runner.armRemove", { ...targetOf(instance), requestId });
    if (!reply.ok) {
      if (awaitingRemove === requestId) awaitingRemove = null;
      set(failure, reply.message);
    }
  } catch (error) {
    if (awaitingRemove === requestId) awaitingRemove = null;
    set(failure, messageOf(error));
  }
}

function cancelRemove(): void {
  disarm();
  set(armedRemove, null);
}

function InstanceRow({ instance, action }: { instance: InstanceSummary; action: PendingAction | undefined }) {
  const control = controlOf(instance, action !== undefined);
  const stoppable = control === "serve" || control === "stop-only";
  const cleanable = instance.cleanupCandidate && control === "start";
  return (
    <ListItem title={instance.workspaceName} description={`:${instance.httpPort} · ${instance.displayPath}`}>
      <Row gap="xs" align="center" wrap>
        <Badge tone={STATUS_TONES[instance.status]}>{instance.status}</Badge>
        {prodLive(instance) ? <Badge tone="danger">운영 DB</Badge> : null}
        {instance.stateReadable ? null : <Badge tone="warning">조회 실패</Badge>}
        {instance.workspaceMissing ? <Badge tone="warning">워크트리 없음</Badge> : null}
        {instance.cleanupCandidate ? <Badge tone="accent">정리 대상</Badge> : null}
        {instance.cleanupCandidate ? (
          <Text muted size="sm">
            {sizeText(instance)}
          </Text>
        ) : null}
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
    return send(() => plugin.request("runner.remove", { workspaceKey, instanceId, instanceUuid, removeToken: token }));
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
        {armed.prodDatabase ? (
          <Text size="sm">운영 DB로 떴던 기록입니다. 폴더 안에 남은 운영 접속 설정도 함께 지워집니다.</Text>
        ) : null}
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

/** 패널 위쪽의 정리 대상 합계. 행을 자르기 전 전체에서 센 값이다. */
function CleanupSummary({ cleanup }: { cleanup: CleanupTotals }) {
  if (cleanup.count === 0) return null;
  const { count, bytes, measuring, unknown } = cleanup;
  const excluded = [...(measuring === 0 ? [] : [`확인 중 ${measuring}개`]), ...(unknown === 0 ? [] : [`확인 불가 ${unknown}개`])];
  const size =
    measuring + unknown === count
      ? measuring > 0
        ? "용량 확인 중"
        : "용량 확인 불가"
      : `${formatBytes(bytes)}${excluded.length === 0 ? "" : ` (${excluded.join("·")} 제외)`}`;
  return (
    <Callout tone="neutral" title={`정리 대상 ${cleanup.count}개 · ${size}`}>
      <Text size="sm">작업트리가 삭제되고 Tomcat이 중지된 인스턴스의 폴더입니다. 아래 인스턴스 목록의 정리 버튼으로 하나씩 지울 수 있습니다.</Text>
    </Callout>
  );
}

function Instances({ state }: { state: RunnerSnapshot }) {
  const { instances, pending, notices, invalidStates, readError, totals } = state;
  const omitted = totals.instances - instances.length;
  // 목록에서 누른 명령의 결과도 이 탭에서 보이게, 고른 작업트리의 안내까지 모두 보인다.
  const elsewhere = notices;
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading level={3}>{`인스턴스 ${totals.instances} · 실행 중 ${totals.active}`}</Heading>
        <RefreshButton />
      </Row>
      {readError === null ? null : (
        <Callout tone="warning" title="상태를 확인하지 못함">
          <Text size="sm">{`${readError} 확인되지 않은 인스턴스는 마지막 상태로 보입니다.`}</Text>
        </Callout>
      )}
      {elsewhere.map((notice) => (
        <Notice key={notice.actionId} notice={notice} />
      ))}
      <RemoveConfirm instances={instances} />
      {instances.length === 0 ? (
        <Text muted size="sm">
          기동한 인스턴스가 없습니다.
        </Text>
      ) : (
        byProject(instances).map(({ project, items }) => (
          <Stack key={project} gap="xs">
            <Text size="sm" weight="semibold">
              {project}
            </Text>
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
          </Stack>
        ))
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
  tomcatHome: "비우면 자동 탐지 (C:\\Program Files\\Apache Software Foundation\\Tomcat 7.*)",
  jdk8Home: "비우면 자동 탐지 (C:\\Program Files\\Java\\jdk1.8*)",
  gradleJdkHome: "비우면 자동 탐지 (사용자 폴더의 .jdks, Eclipse Adoptium jdk-17*)",
  websquareHome: "비우면 config.json 값 (자동 탐지하지 않음)",
};

function FieldError({ field }: { field: SettingsField }) {
  const message = read(fieldErrors)[field];
  if (message === undefined) return null;
  return (
    <Text tone="danger" size="xs">
      {message}
    </Text>
  );
}

/** 운영 JNDI 이름 하나의 비밀번호 칸. 저장된 비밀번호는 다시 보이지 않고 저장 여부만 보인다. */
function PasswordRow({ name, saved, usable, busy }: { name: string; saved: boolean; usable: boolean; busy: boolean }) {
  const edit = read(passwordEdits)[name];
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
            label={`${name} 비밀번호`}
            labelHidden
            type="password"
            value={typeof edit === "string" ? edit : ""}
            placeholder={saved ? "바꾸려면 새 비밀번호 입력" : "비밀번호 입력"}
            disabled={!usable || busy}
            onChange={(value) => editPassword(name, value)}
          />
        </Box>
        {saved && edit !== null ? (
          <Button size="xs" variant="ghost" tone="danger" icon="delete" disabled={!usable || busy} onPress={() => editPassword(name, null)}>
            지우기
          </Button>
        ) : null}
        {edit === null ? (
          <Button size="xs" variant="ghost" disabled={busy} onPress={() => editPassword(name, "")}>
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

function SettingsForm({ state }: { state: RunnerSnapshot }) {
  const current = read(drafts);
  const loaded = read(baseline);
  if (current === null || loaded === null) {
    const problem = read(saveError);
    return problem === null ? (
      <Skeleton lines={3} label="설정을 읽는 중" />
    ) : (
      <Callout tone="danger" title="설정을 읽지 못했습니다">
        <Text size="sm">{problem}</Text>
      </Callout>
    );
  }
  const errors = read(fieldErrors);
  const edits = read(passwordEdits);
  const busy = read(saving);
  const dirty = Object.keys(changedSettings().changes).length > 0 || Object.values(edits).some((value) => value !== "");
  const usable = state.prodSecrets.protection === "os-keyring";
  const stored = savedNames(loaded.prodDatabases, state.prodSecrets);
  const names = prodNames(current.prodDatabases);
  const problem = read(saveError);
  const notice = read(saveNotice);
  return (
    <Stack gap="sm">
      <Heading level={3}>설정 고치기</Heading>
      <Text muted size="xs">
        Orca 설정의 Tomcat Runner 플러그인 설정과 같은 값입니다. 어느 쪽에서 고쳐도 같고, 운영 비밀번호만 암호화 보관함에 따로 둡니다.
      </Text>
      {TOOL_KEYS.map((key) => (
        <Stack key={key} gap="xs">
          <Input
            label={TOOL_LABELS[key]}
            value={current[key]}
            placeholder={PATH_HINTS[key]}
            invalid={errors[key] !== undefined}
            disabled={busy}
            onChange={(value) => editSetting(key, value)}
          />
          <FieldError field={key} />
        </Stack>
      ))}
      <Text muted size="xs">
        경로를 비우면 자동 탐지합니다(WebSquare는 config.json 값을 씁니다). 탐지 후보가 여럿이면 직접 지정해야 합니다.
      </Text>
      <Stack gap="xs">
        <Textarea
          label="개발 DB 허용 목록"
          rows={4}
          value={current.devDatabases}
          placeholder={DEV_FORMAT}
          invalid={errors.devDatabases !== undefined}
          disabled={busy}
          onChange={(value) => editSetting("devDatabases", value)}
        />
        <FieldError field="devDatabases" />
        <Text muted size="xs">
          {`한 줄에 하나씩 ${DEV_FORMAT}로 적고, #으로 시작하는 줄은 주석입니다. 비우면 팀 파일(allowed-dev-databases.json), 그다음 config.json의 목록을 씁니다.`}
        </Text>
      </Stack>
      <Stack gap="xs">
        <Textarea
          label="운영 DB 접속 (조회 확인용)"
          rows={3}
          value={current.prodDatabases}
          placeholder={PROD_FORMAT}
          invalid={errors.prodDatabases !== undefined}
          disabled={busy}
          onChange={(value) => editSetting("prodDatabases", value)}
        />
        <FieldError field="prodDatabases" />
        <Text muted size="xs">
          {`한 줄에 하나씩 ${PROD_FORMAT}로 적습니다. 이름은 작업트리 context.xml의 Resource 이름입니다. 비밀번호는 줄에 적지 말고 아래 칸에 입력하면 Orca 암호화 보관함(OS 키링)에 저장되고 다시 보이지 않습니다.`}
        </Text>
      </Stack>
      {usable || state.prodSecrets.blocked !== null ? null : (
        <Callout tone="warning" title="암호화 보관함을 쓸 수 없음">
          <Text size="sm">
            {state.prodSecrets.protection === "unavailable"
              ? "이 PC에서는 Orca 암호화 보관함(OS 키링)을 쓸 수 없어 운영 비밀번호를 저장하지 않습니다. 운영 DB로 기동할 수 없습니다."
              : "Orca 암호화 보관함의 상태를 확인하지 못해 운영 비밀번호를 저장하지 않습니다. Orca를 다시 시작한 뒤 확인하세요."}
          </Text>
        </Callout>
      )}
      {names.length === 0 ? null : (
        <Stack gap="sm">
          {names.map((name) => (
            <PasswordRow key={name} name={name} saved={stored.has(name)} usable={usable} busy={busy} />
          ))}
        </Stack>
      )}
      <FieldError field="passwords" />
      {problem === null ? null : (
        <Callout tone="danger" title="저장하지 못했습니다">
          <Text size="sm">{problem}</Text>
        </Callout>
      )}
      {notice === null ? null : (
        <Callout tone="success">
          <Text size="sm">{notice}</Text>
        </Callout>
      )}
      <Row gap="xs" wrap>
        <Button size="sm" icon="check" disabled={busy || !dirty} onPress={saveSettings}>
          {busy ? "저장하는 중" : "저장"}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy || !dirty} onPress={revertSettings}>
          되돌리기
        </Button>
      </Row>
    </Stack>
  );
}

/** 설정 탭. 위에는 고른 작업트리의 doctor 점검 결과, 아래에는 편집 칸이 있다. */
function SettingsTab({ state }: { state: RunnerSnapshot }) {
  const { selected } = state;
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={3}>실행 환경</Heading>
        <RefreshButton label="다시 점검" />
      </Row>
      {state.prodSecrets.blocked === null ? null : (
        <Callout tone="warning" title="운영 DB로 기동할 수 없음">
          <Text size="sm">{state.prodSecrets.blocked}</Text>
        </Callout>
      )}
      {selected === null ? (
        <Text muted size="sm">
          로컬 ERP 작업트리를 열면 그 작업트리 기준으로 경로와 DB 허용 목록을 점검합니다.
        </Text>
      ) : selected.environment === null ? (
        <Text muted size="sm">
          {`${selected.displayName}의 점검 결과를 기다리는 중입니다.`}
        </Text>
      ) : (
        <Environment environment={selected.environment} prodList={state.prodAllowlist} prodSecrets={state.prodSecrets} />
      )}
      <SettingsForm state={state} />
    </Stack>
  );
}

const tabOf = (value: string): TabKey => ((TABS as readonly string[]).includes(value) ? (value as TabKey) : "run");

export default function Panel() {
  visibility.want(read(visible));
  const state = read(snapshot);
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
        <Tabs label="Tomcat Runner" value={tabOf(read(tab))} onChange={(value) => set(tab, tabOf(value))}>
          <Tab value="run" label="실행" icon="play">
            <Current state={state} />
          </Tab>
          <Tab value="instances" label="인스턴스" icon="layers">
            <Stack gap="md">
              <CleanupSummary cleanup={state.cleanup} />
              <Instances state={state} />
            </Stack>
          </Tab>
          <Tab value="settings" label="설정" icon="settings">
            <SettingsTab state={state} />
          </Tab>
        </Tabs>
      )}
    </Stack>
  );
}
