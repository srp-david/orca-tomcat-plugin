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
  openableUrlOf,
  type ActionNotice,
  type ActionReply,
  type ActionTarget,
  type ActiveWorkspace,
  type DbPreflightStatus,
  type CardInstance,
  type InstanceCore,
  type InstanceSummary,
  type PendingAction,
  type RunnerSnapshot,
  type SelectedWorkspace,
} from "./protocol.ts";

type Origin = "card" | "list";

const CONFIRM_MS = 3_000;

const snapshot = atom<RunnerSnapshot | null>(null);
const failure = atom<string | null>(null);
const sending = atom(false);
const armedStop = atom<string | null>(null);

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
  unknown: "warning",
};

/** CLI가 기동을 거절할 것이 분명한 판정. 실행 중인 인스턴스의 중지·브라우저 열기는 막지 않는다. */
const BLOCKS_START: ReadonlySet<DbPreflightStatus> = new Set(["prod_blocked", "context_missing"]);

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

function Controls({ workspace, busy }: { workspace: SelectedWorkspace; busy: boolean }) {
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
  return (
    <Row gap="xs" wrap>
      {control === "serve" ? (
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
      <Button
        size="sm"
        variant="outline"
        icon="refresh"
        disabled={disabled}
        onPress={() => send(() => plugin.request("runner.restart", targetOf(instance)))}
      >
        재시작
      </Button>
      <StopButton instance={instance} from="card" />
      {control === "serve" ? <OpenButton instance={instance} from="card" /> : null}
    </Row>
  );
}

const PENDING_LABELS: Record<PendingAction["kind"], string> = {
  start: "기동하는 중",
  restart: "재시작하는 중",
  stop: "중지하는 중",
  sync: "동기화하는 중",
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
          {instance === null || instance.stateReadable ? null : <Badge tone="warning">조회 실패</Badge>}
          <Progress instance={instance} action={action} />
        </Row>
        <Preflight workspace={workspace} />
        <Controls workspace={workspace} busy={action !== undefined} />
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

function InstanceRow({ instance, busy }: { instance: InstanceSummary; busy: boolean }) {
  const control = controlOf(instance, busy);
  const stoppable = control === "serve" || control === "stop-only";
  return (
    <ListItem title={instance.workspaceName} description={`:${instance.httpPort} · ${instance.displayPath}`}>
      <Row gap="xs" align="center" wrap>
        <Badge tone={STATUS_TONES[instance.status]}>{instance.status}</Badge>
        {instance.stateReadable ? null : <Badge tone="warning">조회 실패</Badge>}
        {instance.workspaceMissing ? <Badge tone="warning">워크트리 없음</Badge> : null}
        {control === "serve" ? <OpenButton instance={instance} from="list" /> : null}
        {stoppable ? <StopButton instance={instance} from="list" /> : null}
      </Row>
    </ListItem>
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
              busy={pending.some(({ workspaceKey }) => workspaceKey === instance.workspaceKey)}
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
      {state === null ? <Skeleton lines={4} label="Tomcat 상태를 읽는 중" /> : <Current state={state} />}
      {state === null ? null : <Instances state={state} />}
    </Stack>
  );
}
