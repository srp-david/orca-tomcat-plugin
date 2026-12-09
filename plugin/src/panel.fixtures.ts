import {
  isActive,
  type ActiveWorkspace,
  type DbPreflight,
  type EnvironmentView,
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
    prodDatabase: false,
    cleanupCandidate: false,
    sizeBytes: null,
    sizeUnknown: false,
    ...patch,
  };
}

/** 작업트리가 지워지고 중지된, 폴더를 지울 수 있는 인스턴스 */
export function cleanupInstance(patch: Partial<InstanceDetail> = {}): InstanceDetail {
  return stoppedInstance({
    id: "cccccccccccc",
    instanceUuid: "00000000-0000-4000-8000-00000000000c",
    workspaceKey: "key-gone",
    displayPath: "C:\\work\\fake\\gone",
    workspaceName: "gone",
    workspaceMissing: true,
    httpPort: 18082,
    cleanupCandidate: true,
    sizeBytes: 240 * 1024 * 1024,
    ...patch,
  });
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

export const ENV_READY: EnvironmentView = {
  paths: [
    { label: "Tomcat 7 홈", value: "C:\\Program Files\\Apache Software Foundation\\Tomcat 7.0 · 자동 탐지", ok: true },
    { label: "JDK 8 홈", value: "C:\\Program Files\\Java\\jdk1.8.0_202 · 자동 탐지", ok: true },
    { label: "JDK 17 홈 (Gradle)", value: "C:\\tools\\jdk-17 · 플러그인 설정", ok: true },
    { label: "WebSquare 홈", value: "C:\\tools\\websquare · 플러그인 설정", ok: true },
  ],
  allowlist: { label: "개발 DB 허용 목록", value: "1건 · allowed-dev-databases.json · fake-dev DEV ***:1521/dev", ok: true },
  ignored: [],
};

export const ENV_NEEDS_SETTING: EnvironmentView = {
  paths: [
    {
      label: "Tomcat 7 홈",
      value: "자동 탐지 후보 2개라 고르지 않았습니다: C:\\Program Files\\Apache Software Foundation\\Tomcat 7.0, C:\\Program Files\\Apache Software Foundation\\Tomcat 7.0.109",
      ok: false,
    },
    ENV_READY.paths[1]!,
    ENV_READY.paths[2]!,
    { label: "WebSquare 홈", value: "자동 탐지하지 않습니다", ok: false },
  ],
  allowlist: { label: "개발 DB 허용 목록", value: "없음 · 플러그인 설정에 입력하거나 팀에서 받은 allowed-dev-databases.json을(를) .orca-tomcat-runner 폴더에 넣으세요", ok: false },
  ignored: [],
};

export function selectedOf(
  active: Extract<ActiveWorkspace, { kind: "erp" }>,
  dbPreflight = DEV_READY,
  environment: EnvironmentView | null = ENV_READY,
): SelectedWorkspace {
  const { workspaceKey, displayName, branch, erpType, instance } = active;
  if (instance === null) return { workspaceKey, displayName, branch, erpType, instance, dbPreflight, environment };
  const { displayPath: _path, workspaceName: _name, ...card } = instance;
  return { workspaceKey, displayName, branch, erpType, instance: card, dbPreflight, environment };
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
    cleanup: {
      count: instances.filter((row) => row.cleanupCandidate).length,
      bytes: instances.reduce((sum, row) => sum + (row.cleanupCandidate ? (row.sizeBytes ?? 0) : 0), 0),
      measuring: instances.filter((row) => row.cleanupCandidate && row.sizeBytes === null && !row.sizeUnknown).length,
      unknown: instances.filter((row) => row.cleanupCandidate && row.sizeUnknown).length,
    },
    invalidStates: 0,
    readError: null,
    pending: [],
    notices: [],
    cliError: null,
    prodAllowlist: null,
    prodSecrets: { protection: "os-keyring", saved: [], blocked: null },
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
  "env-needs-setting": snapshot({
    active: erp(null),
    selected: selectedOf(
      erp(null),
      { status: "config_issue", label: "DB 설정 확인 필요", detail: "DEV DB 허용 목록(allowed-dev-databases.json)이 없습니다." },
      ENV_NEEDS_SETTING,
    ),
  }),
  "prod-running": snapshot({
    active: erp(instance({ prodDatabase: true, db: "HYPERTEXERP · PROD ***:1521/prod1" })),
    prodAllowlist: { count: 1, entries: ["운영 조회 PROD ***:1521/prod1"], error: null },
    prodSecrets: { protection: "os-keyring", saved: [true], blocked: null },
  }),
  "prod-keyring-unavailable": snapshot({
    active: erp(null),
    prodAllowlist: { count: 1, entries: ["운영 조회 PROD ***:1521/prod1"], error: null },
    prodSecrets: {
      protection: "unavailable",
      saved: [false],
      blocked: "이 PC에서는 Orca 암호화 보관함(OS 키링)을 쓸 수 없어 운영 비밀번호를 저장하지 않습니다. 운영 DB로 기동할 수 없습니다.",
    },
  }),
  cleanup: snapshot({
    active: erp(instance()),
    instances: [
      instance(),
      cleanupInstance(),
      cleanupInstance({ id: "dddddddddddd", workspaceKey: "key-gone-prod", workspaceName: "gone-prod", prodDatabase: true, status: "failed", sizeBytes: null }),
    ],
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
