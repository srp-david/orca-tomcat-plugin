import {
  isActive,
  type ActiveWorkspace,
  type DbPreflight,
  type InstanceDetail,
  type RunnerSnapshot,
  type SelectedWorkspace,
  type WorkspaceOption,
} from "./protocol.ts";

const WORKSPACE = "C:\\work\\fake\\erp-gg";
const BASE = "C:\\otr\\instances\\0123456789ab";

export function instance(patch: Partial<InstanceDetail> = {}): InstanceDetail {
  return {
    id: "0123456789ab",
    instanceUuid: "00000000-0000-4000-8000-000000000001",
    erpType: "erp-gg",
    workspaceKey: "key-erp-gg",
    displayPath: WORKSPACE,
    workspaceName: "erp-gg",
    workspaceMissing: false,
    status: "running",
    phase: "ready",
    alive: true,
    transitioning: false,
    pid: 4242,
    ports: { http: 18080, shutdown: 18500, jdwp: 15005 },
    url: "http://127.0.0.1:18080/hypertexERP/",
    openableUrl: "http://127.0.0.1:18080/hypertexERP/",
    db: "HYPERTEXERP · DEV ***:1521/dev",
    logPath: `${BASE}\\logs\\stdout.log`,
    httpPort: 18080,
    lastError: null,
    stateReadable: true,
    ...patch,
  };
}

export function stoppedInstance(patch: Partial<InstanceDetail> = {}): InstanceDetail {
  return instance({ status: "stopped", phase: "idle", alive: false, pid: null, openableUrl: null, ...patch });
}

export function erp(own: InstanceDetail | null): Extract<ActiveWorkspace, { kind: "erp" }> {
  return {
    kind: "erp",
    workspacePath: WORKSPACE,
    workspaceKey: "key-erp-gg",
    displayName: "erp-gg",
    branch: "feat/fake",
    erpType: "erp-gg",
    instance: own,
  };
}

export const DEV_READY: DbPreflight = { status: "dev_ready", label: "DEV 준비됨", detail: "HYPERTEXERP · DEV ***:1521/dev" };

export function selectedOf(active: Extract<ActiveWorkspace, { kind: "erp" }>, dbPreflight = DEV_READY): SelectedWorkspace {
  const { workspaceKey, displayName, branch, erpType, instance } = active;
  if (instance === null) return { workspaceKey, displayName, branch, erpType, instance, dbPreflight };
  const { displayPath: _path, workspaceName: _name, ...card } = instance;
  return { workspaceKey, displayName, branch, erpType, instance: card, dbPreflight };
}

export function optionOf({ workspaceKey, displayName, branch, instance }: SelectedWorkspace): WorkspaceOption {
  const running = instance !== null && ["running", "starting", "degraded"].includes(instance.status);
  const base = branch === null ? displayName : `${displayName} · ${branch}`;
  return {
    workspaceKey,
    label: running ? `${base} [실행 중 :${instance.httpPort}]` : base,
    displayName,
    branch,
    running,
    httpPort: running ? instance.httpPort : null,
  };
}

export function snapshot(patch: Partial<RunnerSnapshot> = {}): RunnerSnapshot {
  const active: ActiveWorkspace = patch.active ?? {
    kind: "none",
    workspacePath: null,
    workspaceKey: null,
    displayName: null,
    branch: null,
    erpType: null,
    instance: null,
  };
  const instances = patch.instances ?? (active.instance === null ? [] : [active.instance]);
  const selected = patch.selected !== undefined ? patch.selected : active.kind === "erp" ? selectedOf(active) : null;
  const workspaces = patch.workspaces ?? (selected === null ? [] : [optionOf(selected)]);
  return {
    active,
    workspaces,
    workspacesTotal: workspaces.length,
    workspacesTruncated: false,
    workspacesError: null,
    selected,
    instances,
    totals: { instances: instances.length, active: instances.filter(isActive).length },
    invalidStates: 0,
    readError: null,
    pending: [],
    notices: [],
    cliError: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  };
}

export const BOTS: ActiveWorkspace = {
  kind: "non-erp",
  workspacePath: "C:\\work\\fake\\Bots",
  workspaceKey: null,
  displayName: "Bots",
  branch: null,
  erpType: null,
  instance: null,
};

const MAIN_KEY = "key-erp-gg-main";

export function botChatSelecting(dbPreflight: DbPreflight, chosen: "feat" | "main" = "feat"): RunnerSnapshot {
  const running = instance();
  const feat: SelectedWorkspace = { ...selectedOf(erp(running), dbPreflight), branch: "feat/sr-333-fake" };
  const main: SelectedWorkspace = { ...feat, workspaceKey: MAIN_KEY, branch: "main", instance: null };
  return snapshot({
    active: BOTS,
    instances: [running],
    workspaces: [optionOf(feat), optionOf(main)],
    selected: chosen === "feat" ? feat : main,
  });
}

export const scenarios = {
  empty: snapshot(),
  stopped: snapshot({ active: erp(stoppedInstance()) }),
  starting: snapshot({
    active: erp(
      instance({ status: "starting", phase: "building", alive: false, transitioning: true, pid: null, openableUrl: null }),
    ),
  }),
  running: snapshot({
    active: erp(instance()),
    instances: [
      instance(),
      instance({
        id: "aaaaaaaaaaaa",
        instanceUuid: "00000000-0000-4000-8000-000000000002",
        workspaceKey: "key-deleted",
        displayPath: "C:\\work\\fake\\deleted",
        workspaceName: "deleted",
        workspaceMissing: true,
        httpPort: 18081,
        openableUrl: "http://127.0.0.1:18081/hypertexERP/",
      }),
    ],
  }),
  error: snapshot({
    active: erp(
      stoppedInstance({
        status: "failed",
        phase: "building",
        lastError: { code: "BUILD_FAILED", message: "Gradle classes 빌드가 실패했습니다." },
      }),
    ),
  }),
  "bot-chat-picker": botChatSelecting(DEV_READY),
  "bot-chat-prod-blocked": botChatSelecting(
    { status: "prod_blocked", label: "운영 DB 차단 예정", detail: "DEV 화이트리스트 밖의 Oracle 접속 (PROD_DB_BLOCKED)" },
    "main",
  ),
  "non-erp": snapshot({
    active: {
      kind: "non-erp",
      workspacePath: "C:\\work\\fake\\notes",
      workspaceKey: null,
      displayName: "notes",
      branch: "main",
      erpType: null,
      instance: null,
    },
  }),
} satisfies Record<string, RunnerSnapshot>;
