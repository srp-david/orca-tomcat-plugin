import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Heading,
  KeyValue,
  List,
  ListItem,
  Row,
  Select,
  Skeleton,
  Spinner,
  Stack,
  Text,
  atom,
  host,
  plugin,
  read,
  set,
  type OrcaNode,
  type PanelContext,
  type ReadonlyAtom,
  type Tone,
} from "orca";
import type { Phase } from "./contract.ts";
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
  type RemoveArmed,
  type RunnerSnapshot,
  type SelectedWorkspace,
} from "./protocol.ts";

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
  );
  void load("runner.snapshot");
  return () => {
    cancelDisarm();
    visibility.close();
  };
}

async function load(name: "runner.snapshot" | "runner.refresh"): Promise<void> {
  try {
    set(snapshot, await plugin.request(name));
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

function Controls({ workspace, busy, prodList }: { workspace: SelectedWorkspace; busy: boolean; prodList: ProdAllowlistView | null }) {
  const { instance, workspaceKey } = workspace;
  const control = controlOf(instance, busy);
  const disabled = read(sending);
  if (control === "busy" || control === "unverified") return null;
  if (control === "start" || instance === null) {
    const blocked = disabled || BLOCKS_START.has(workspace.dbPreflight.status);
    const prodBlocked = disabled || BLOCKS_PROD_START.has(workspace.dbPreflight.status);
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
          <Button size="sm" variant="outline" tone="danger" icon="warning" disabled={prodBlocked} onPress={() => armProd(workspaceKey, "start")}>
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
            disabled={disabled}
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

function Facts({ instance }: { instance: CardInstance }) {
  const { ports } = instance;
  return (
    <KeyValue
      label="접속 정보"
      items={[
        { label: "URL", value: fitFact(instance.url), code: true },
        { label: "HTTP", value: ports.http },
        { label: "Shutdown", value: ports.shutdown },
        { label: "JDWP", value: ports.jdwp ?? "꺼짐" },
        { label: "PID", value: instance.pid ?? "-" },
        { label: "DB", value: fitFact(instance.db) || "-" },
        { label: "로그", value: fitFact(instance.logPath), code: true },
      ]}
    />
  );
}

function Notice({ notice }: { notice: ActionNotice }) {
  return (
    <Callout tone={notice.tone}>
      <Text size="sm">{notice.message}</Text>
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

function prodItem(list: ProdAllowlistView | null): { label: string; value: string; ok: boolean } {
  const label = "운영 DB 접속";
  if (list === null) return { label, value: "없음 · 운영 DB로 기동하지 않음", ok: true };
  if (list.error !== null) return { label, value: `형식 오류 · ${list.error}`, ok: false };
  return { label, value: `${list.count}건 · 플러그인 설정 · 운영 기동을 확인할 때만 CLI에 넘김`, ok: true };
}

/** 읽기 전용이다. 경로와 개발·운영 DB 목록은 플러그인 설정에서, 팀 파일은 파일로만 바꾼다. */
function Environment({ environment, prodList }: { environment: EnvironmentView | null; prodList: ProdAllowlistView | null }) {
  if (environment === null) return null;
  const { paths, allowlist, ignored } = environment;
  const prod = prodItem(prodList);
  const unresolved = paths.filter(({ ok }) => !ok);
  return (
    <Stack gap="xs">
      <KeyValue
        label="실행 환경 (읽기 전용)"
        items={[...paths, allowlist, prod].map(({ label, value, ok }) => ({
          label,
          value: fitFact(value),
          tone: ok ? undefined : "warning",
          code: ok,
        }))}
      />
      <Text muted size="xs">
        경로, 개발 DB 허용 목록, 운영 DB 접속은 Orca 설정의 Tomcat Runner 플러그인 설정에서 고칩니다. 패널에서는 고칠 수 없습니다.
      </Text>
      {unresolved.length === 0 ? null : (
        <Callout tone="warning" title="플러그인 설정에서 지정">
          <Text size="sm">
            {`${unresolved.map(({ label }) => label).join(", ")} 경로를 정하지 못해 기동할 수 없습니다. Orca 설정의 Tomcat Runner 플러그인 설정에서 절대 경로를 지정하세요.`}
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
            패널에서는 고칠 수 없습니다. 플러그인 설정의 개발 DB 허용 목록에 입력하거나, 팀에서 받은 allowed-dev-databases.json을 .orca-tomcat-runner 폴더에 넣은 뒤 새로고침하세요.
          </Text>
        </Callout>
      )}
      {prod.ok ? null : (
        <Callout tone="warning" title="운영 DB 접속 확인">
          <Text size="sm">{`플러그인 설정의 운영 DB 접속을 고치기 전에는 운영 DB로 기동할 수 없습니다. ${prod.value}`}</Text>
        </Callout>
      )}
    </Stack>
  );
}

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
        {prodLive(instance) ? (
          <Callout tone="danger" title="운영 DB로 실행 중">
            <Text size="sm">저장·삭제하거나 로그인하면 운영 데이터가 바뀝니다. 조회 확인이 끝나면 바로 중지하세요.</Text>
          </Callout>
        ) : null}
        <Preflight workspace={workspace} />
        <Controls workspace={workspace} busy={action !== undefined} prodList={state.prodAllowlist} />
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
        {instance === null ? null : <Facts instance={instance} />}
        <Environment environment={workspace.environment} prodList={state.prodAllowlist} />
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

function Picker({ state, selected }: { state: RunnerSnapshot; selected: SelectedWorkspace }) {
  const omitted = state.workspacesTotal - state.workspaces.length;
  return (
    <Stack gap="xs">
      <Select
        label="로컬 ERP 작업트리"
        value={selected.workspaceKey}
        options={state.workspaces.map(({ workspaceKey, label }) => ({ value: workspaceKey, label }))}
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

function Current({ state }: { state: RunnerSnapshot }): OrcaNode {
  const { selected } = state;
  return (
    <Stack gap="sm">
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
  const elsewhere = notices.filter((notice) => notice.workspaceKey !== state.selected?.workspaceKey);
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading level={3}>{`인스턴스 ${totals.instances} · 실행 중 ${totals.active}`}</Heading>
        <Button size="xs" variant="ghost" icon="refresh" onPress={() => load("runner.refresh")}>
          새로고침
        </Button>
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
        <List label="Tomcat 인스턴스">
          {instances.map((instance) => (
            <InstanceRow
              key={instance.id}
              instance={instance}
              action={pending.find(({ workspaceKey }) => workspaceKey === instance.workspaceKey)}
            />
          ))}
        </List>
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

export default function Panel() {
  visibility.want(read(visible));
  const state = read(snapshot);
  const problem = read(failure);
  return (
    <Stack gap="md">
      {problem === null ? null : (
        <Callout tone="danger" title="요청을 처리하지 못했습니다">
          <Text size="sm">{problem}</Text>
        </Callout>
      )}
      {state === null ? null : <CleanupSummary cleanup={state.cleanup} />}
      {state === null ? <Skeleton lines={4} label="Tomcat 상태를 읽는 중" /> : <Current state={state} />}
      {state === null ? null : <Instances state={state} />}
    </Stack>
  );
}
