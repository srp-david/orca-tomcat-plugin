import { isActive, type ActiveWorkspace, type InstanceDetail, type RunnerSnapshot } from "./protocol.ts";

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

export function erp(own: InstanceDetail | null): ActiveWorkspace {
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
  return {
    active,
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
