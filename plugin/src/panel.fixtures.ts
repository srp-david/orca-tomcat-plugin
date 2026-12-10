import {
  isActive,
  PROD_LIST_EMPTY_WARNING,
  type ActiveWorkspace,
  type DbPreflight,
  type EnvironmentView,
  type InstanceDetail,
  type ProdAllowlistView,
  type ProdSecretsView,
  type RunnerSnapshot,
  type SelectedWorkspace,
  type WorkspaceOption,
} from "./protocol.ts";
import type { ErpType } from "./contract.ts";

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
    db: "개발 DB(운영 목록에 없음): HYPERTEXERP",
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

export const DEV_READY: DbPreflight = {
  status: "dev_ready",
  label: "개발 DB",
  title: "개발 DB로 기동할 수 있습니다",
  detail: "개발 DB(운영 목록에 없음): HYPERTEXERP",
  code: null,
  fix: null,
  warnings: [],
};

/** 판정 하나를 만든다. 나머지 칸은 문제 없는 판정의 값이다. */
export function preflightOf(patch: Partial<DbPreflight>): DbPreflight {
  return { ...DEV_READY, ...patch };
}

export const NO_SECRETS: ProdSecretsView = { protection: "os-keyring", saved: [], blocked: null };

/** 프로젝트별 운영 요약. 적지 않은 프로젝트는 운영 접속이 없다. */
export function prodLists(patch: Partial<Record<ErpType, ProdAllowlistView | null>> = {}): Record<ErpType, ProdAllowlistView | null> {
  return { "erp-gg": null, "erp-ggfac": null, "erp-dcode": null, ...patch };
}

export function prodSecretsOf(patch: Partial<Record<ErpType, ProdSecretsView>> = {}): Record<ErpType, ProdSecretsView> {
  return { "erp-gg": NO_SECRETS, "erp-ggfac": NO_SECRETS, "erp-dcode": NO_SECRETS, ...patch };
}

export const ENV_READY: EnvironmentView = {
  paths: [
    {
      label: "Tomcat 7 홈",
      value: "C:\\Program Files\\Apache Software Foundation\\Tomcat 7.0 · 자동 탐지",
      ok: true,
      auto: "자동 탐지: C:\\Program Files\\Apache Software Foundation\\Tomcat 7.0",
    },
    { label: "JDK 8 홈", value: "C:\\Program Files\\Java\\jdk1.8.0_202 · 자동 탐지", ok: true, auto: "자동 탐지: C:\\Program Files\\Java\\jdk1.8.0_202" },
    { label: "JDK 17 홈 (Gradle)", value: "C:\\tools\\jdk-17 · 플러그인 설정", ok: true },
    { label: "WebSquare 홈", value: "C:\\tools\\websquare · 플러그인 설정", ok: true },
  ],
};

export const ENV_NEEDS_SETTING: EnvironmentView = {
  paths: [
    {
      label: "Tomcat 7 홈",
      value: "자동 탐지 후보 2개라 고르지 않았습니다: C:\\Program Files\\Apache Software Foundation\\Tomcat 7.0, C:\\Program Files\\Apache Software Foundation\\Tomcat 7.0.109",
      ok: false,
      auto: "자동 탐지 후보 2개라 고르지 않았습니다: C:\\Program Files\\Apache Software Foundation\\Tomcat 7.0, C:\\Program Files\\Apache Software Foundation\\Tomcat 7.0.109. 절대 경로를 입력하세요",
    },
    ENV_READY.paths[1]!,
    ENV_READY.paths[2]!,
    {
      label: "WebSquare 홈",
      value: "자동 탐지 실패: .run/WEB.run.xml에 -DWEBSQUARE_HOME이 없고 WEBSQUARE_HOME 환경 변수도 없습니다",
      ok: false,
      auto: "자동 탐지 실패: .run/WEB.run.xml에 -DWEBSQUARE_HOME이 없고 WEBSQUARE_HOME 환경 변수도 없습니다. 절대 경로를 입력하세요",
    },
  ],
};

/** WebSquare 홈을 작업트리 실행 설정에서 자동 탐지한 점검. 가짜 경로만 쓴다. */
export const ENV_WEBSQUARE_DETECTED: EnvironmentView = {
  ...ENV_READY,
  paths: [
    ...ENV_READY.paths.slice(0, 3),
    {
      label: "WebSquare 홈",
      value: "C:\\example\\websquare_home · 자동 탐지(.run/WEB.run.xml)",
      ok: true,
      auto: "자동 탐지: C:\\example\\websquare_home (출처: .run/WEB.run.xml)",
    },
  ],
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

export function optionOf({ workspaceKey, displayName, branch, instance, erpType }: SelectedWorkspace): WorkspaceOption {
  const running = instance !== null && ["running", "starting", "degraded"].includes(instance.status);
  const base = branch === null ? displayName : `${displayName} · ${branch}`;
  return {
    workspaceKey,
    erpType,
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
    unsupportedWorkspaces: [],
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
    prodAllowlist: prodLists(),
    prodSecrets: prodSecretsOf(),
    legacy: { pending: [], conflicts: [], error: null },
    dbGuard: { prodListEmpty: false },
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

const GGFAC_WORKSPACE = "C:\\work\\fake\\erp-ggfac-fix";

/** erp-ggfac 작업트리. 인스턴스가 있으면 그 기록도 erp-ggfac이다. */
export function ggfac(own: InstanceDetail | null): Extract<ActiveWorkspace, { kind: "erp" }> {
  return {
    kind: "erp",
    workspacePath: GGFAC_WORKSPACE,
    workspaceKey: "key-erp-ggfac",
    displayName: "fix-sys0117-save",
    branch: "fix/sys0117-save",
    erpType: "erp-ggfac",
    instance: own,
  };
}

export function ggfacInstance(patch: Partial<InstanceDetail> = {}): InstanceDetail {
  return instance({
    id: "bbbbbbbbbbbb",
    instanceUuid: "00000000-0000-4000-8000-00000000000b",
    erpType: "erp-ggfac",
    workspaceKey: "key-erp-ggfac",
    displayPath: GGFAC_WORKSPACE,
    workspaceName: "fix-sys0117-save",
    httpPort: 18081,
    ports: { http: 18081, shutdown: 18501, jdwp: null },
    url: "http://127.0.0.1:18081/hypertexERP/",
    openableUrl: "http://127.0.0.1:18081/hypertexERP/",
    ...patch,
  });
}

const DCODE_WORKSPACE = "C:\\work\\fake\\erp-dcode";

/** erp-dcode 작업트리. 인스턴스가 있으면 그 기록도 erp-dcode이다. */
export function dcode(own: InstanceDetail | null): Extract<ActiveWorkspace, { kind: "erp" }> {
  return {
    kind: "erp",
    workspacePath: DCODE_WORKSPACE,
    workspaceKey: "key-erp-dcode",
    displayName: "erp-dcode",
    branch: "main",
    erpType: "erp-dcode",
    instance: own,
  };
}

export function dcodeInstance(patch: Partial<InstanceDetail> = {}): InstanceDetail {
  return instance({
    id: "eeeeeeeeeeee",
    instanceUuid: "00000000-0000-4000-8000-00000000000e",
    erpType: "erp-dcode",
    workspaceKey: "key-erp-dcode",
    displayPath: DCODE_WORKSPACE,
    workspaceName: "erp-dcode",
    httpPort: 18083,
    ports: { http: 18083, shutdown: 18503, jdwp: null },
    url: "http://127.0.0.1:18083/hypertexERP/",
    openableUrl: "http://127.0.0.1:18083/hypertexERP/",
    ...patch,
  });
}

const GGFAC_PROD_BLOCKED = "erp-ggfac 운영 접속 1건의 비밀번호가 보관함에 없어 운영 DB로 기동할 수 없습니다. 설정 탭에서 erp-ggfac을(를) 고르고 입력하세요.";

/** erp-gg·erp-ggfac·erp-dcode 세 프로젝트의 작업트리가 함께 열려 있는 상태 */
export function multiProject(dbPreflight: DbPreflight = DEV_READY): RunnerSnapshot {
  const ggRunning = instance();
  const chosen = selectedOf(ggfac(null), dbPreflight);
  const gg = selectedOf(erp(ggRunning));
  const dcRunning = dcodeInstance();
  const dc = selectedOf(dcode(dcRunning));
  return snapshot({
    active: ggfac(null),
    selected: chosen,
    workspaces: [optionOf(gg), optionOf(chosen), optionOf(dc)],
    unsupportedWorkspaces: [],
    instances: [ggRunning, ggfacInstance({ status: "stopped", phase: "idle", alive: false, pid: null, openableUrl: null }), dcRunning, cleanupInstance()],
    prodAllowlist: prodLists({
      "erp-gg": { count: 2, entries: ["HYPERTEXERP PROD ***:1521/prod1", "FACTORY PROD ***:1521/prod2"], error: null },
      "erp-ggfac": { count: 2, entries: ["HYPERTEXERP PROD ***:1521/prod3", "CONTROL PROD ***:1521/prod1"], error: null },
      "erp-dcode": { count: 1, entries: ["HYPERTEXERP PROD ***:1521/prod4"], error: null },
    }),
    prodSecrets: prodSecretsOf({
      "erp-gg": { protection: "os-keyring", saved: [true, true], blocked: null },
      "erp-ggfac": { protection: "os-keyring", saved: [true, false], blocked: GGFAC_PROD_BLOCKED },
      "erp-dcode": { protection: "os-keyring", saved: [true], blocked: null },
    }),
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
    preflightOf({
      status: "prod_blocked",
      label: "운영 DB 차단 예정",
      title: "운영 DB 접속과 같은 DB가 있어 기동을 막습니다",
      detail:
        "[erp-gg] 작업트리 context.xml의 HYPERTEXERP이(가) 운영 DB 접속(모든 프로젝트의 운영 접속)과 같은 DB를 가리킵니다. 작업트리 context.xml을 개발 DB로 바꾼 뒤 새로고침하세요. 운영 데이터 조회 확인이 목적이면 '운영 DB로 기동'을 쓰세요.",
      code: "PROD_DB_BLOCKED",
      fix: "workspace",
    }),
    "main",
  ),
  "env-needs-setting": snapshot({
    active: erp(null),
    selected: selectedOf(
      erp(null),
      preflightOf({
        status: "config_issue",
        label: "설정 확인 필요",
        title: "실행 경로를 정하지 못했습니다",
        detail:
          "[erp-gg] Tomcat 7 홈, WebSquare 홈 경로를 정하지 못해 기동하면 CLI가 막습니다. 설정 탭에서 erp-gg의 경로를 절대 경로로 입력하고 저장하세요. DB 접속: 개발 DB(운영 목록에 없음): HYPERTEXERP",
        code: "CONFIG_MISSING",
        fix: "settings",
      }),
      ENV_NEEDS_SETTING,
    ),
  }),
  "websquare-detected": snapshot({ active: erp(null), selected: selectedOf(erp(null), DEV_READY, ENV_WEBSQUARE_DETECTED) }),
  "prod-running": snapshot({
    active: erp(instance({ prodDatabase: true, db: "운영 DB(확인 필요): HYPERTEXERP · 개발 DB 그대로: FACTORY" })),
    prodAllowlist: prodLists({ "erp-gg": { count: 1, entries: ["HYPERTEXERP PROD ***:1521/prod1"], error: null } }),
    prodSecrets: prodSecretsOf({ "erp-gg": { protection: "os-keyring", saved: [true], blocked: null } }),
  }),
  /** 모든 프로젝트 운영 접속이 비었다. 패널 기동은 경고 후 띄우고, 설정 탭은 운영 DB 차단을 할 수 없다고 알린다. */
  "prod-list-empty": snapshot({
    active: erp(null),
    selected: selectedOf(erp(null), preflightOf({ warnings: [PROD_LIST_EMPTY_WARNING] }), ENV_READY),
    dbGuard: { prodListEmpty: true },
  }),
  "db-unverified": snapshot({
    active: erp(null),
    selected: selectedOf(
      erp(null),
      preflightOf({
        detail: "개발 DB(운영 목록에 없음): HYPERTEXERP · 판정 불가(개발로 봄): context.xml의 FACTORY",
        warnings: [
          "context.xml의 FACTORY은(는) 접속 형식을 판정할 수 없어 운영 DB 접속과 같은지 확인하지 못했습니다. 개발 DB로 보고 띄웁니다. 운영 DB가 아닌지 작업트리 DB 설정을 확인하세요.",
        ],
      }),
      ENV_READY,
    ),
    prodAllowlist: prodLists({ "erp-gg": { count: 1, entries: ["HYPERTEXERP PROD ***:1521/prod1"], error: null } }),
    prodSecrets: prodSecretsOf({ "erp-gg": { protection: "os-keyring", saved: [true], blocked: null } }),
  }),
  "erp-dcode-unverified": snapshot({
    active: dcode(null),
    selected: selectedOf(
      dcode(null),
      preflightOf({
        detail: "개발 DB(운영 목록에 없음): HYPERTEXERP · 판정 불가(개발로 봄): sfw_conf.xml의 MSSQL_TEST",
        warnings: [
          "sfw_conf.xml의 MSSQL_TEST은(는) 접속 형식을 판정할 수 없어 운영 DB 접속과 같은지 확인하지 못했습니다. 개발 DB로 보고 띄웁니다. 운영 DB가 아닌지 작업트리 DB 설정을 확인하세요.",
        ],
      }),
      ENV_READY,
    ),
    prodAllowlist: prodLists({ "erp-dcode": { count: 1, entries: ["HYPERTEXERP PROD ***:1521/prod4"], error: null } }),
    prodSecrets: prodSecretsOf({ "erp-dcode": { protection: "os-keyring", saved: [true], blocked: null } }),
  }),
  "prod-keyring-unavailable": snapshot({
    active: erp(null),
    prodAllowlist: prodLists({ "erp-gg": { count: 1, entries: ["HYPERTEXERP PROD ***:1521/prod1"], error: null } }),
    prodSecrets: prodSecretsOf({
      "erp-gg": {
        protection: "unavailable",
        saved: [false],
        blocked: "이 PC에서는 Orca 암호화 보관함(OS 키링)을 쓸 수 없어 운영 비밀번호를 저장하지 않습니다. 운영 DB로 기동할 수 없습니다.",
      },
    }),
  }),
  cleanup: snapshot({
    active: erp(instance()),
    instances: [
      instance(),
      cleanupInstance(),
      cleanupInstance({ id: "dddddddddddd", workspaceKey: "key-gone-prod", workspaceName: "gone-prod", prodDatabase: true, status: "failed", sizeBytes: null }),
    ],
  }),
  "multi-project": multiProject(),
  "multi-project-prod-blocked": multiProject(
    preflightOf({
      status: "prod_blocked",
      label: "운영 DB 차단 예정",
      title: "운영 DB 접속과 같은 DB가 있어 기동을 막습니다",
      detail:
        "[erp-ggfac] 작업트리 context.xml의 HYPERTEXERP, context.xml의 CONTROL이(가) 운영 DB 접속(모든 프로젝트의 운영 접속)과 같은 DB를 가리킵니다. 작업트리 context.xml을 개발 DB로 바꾼 뒤 새로고침하세요. 운영 데이터 조회 확인이 목적이면 '운영 DB로 기동'을 쓰세요.",
      code: "PROD_DB_BLOCKED",
      fix: "workspace",
    }),
  ),
  "error-guide": {
    ...multiProject(
      preflightOf({
        status: "config_issue",
        label: "설정 확인 필요",
        title: "실행 경로를 정하지 못했습니다",
        detail:
          "[erp-ggfac] WebSquare 홈 경로를 정하지 못해 기동하면 CLI가 막습니다. 설정 탭에서 erp-ggfac의 경로를 절대 경로로 입력하고 저장하세요. DB 접속: 개발 DB(운영 목록에 없음): HYPERTEXERP",
        code: "CONFIG_MISSING",
        fix: "settings",
        warnings: ["보조 JNDI CONTROL의 Resource가 작업트리 context.xml에 없습니다. 그 연결을 쓰는 화면은 오류가 날 수 있습니다."],
      }),
    ),
    notices: [
      {
        actionId: "00000000-0000-4000-8000-0000000000f1",
        kind: "start",
        workspaceKey: "key-erp-ggfac",
        tone: "danger",
        message:
          "기동하지 못했습니다(종료 코드 1, 기록 전에 멈춤). 기동 전 점검을 다시 돌려 원인을 카드 위쪽에 보입니다. 점검에 문제가 없으면 다른 명령이 이 작업트리를 쓰는 중일 수 있으니 잠시 뒤 다시 누르세요.",
      },
    ],
  },
  "legacy-conflict": {
    ...multiProject(),
    legacy: { pending: [], conflicts: ["prodDatabases"], error: null },
  },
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
