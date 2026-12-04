import type { ErpType, ErrorInfo, InstancePorts, InstanceStatus, Phase } from "./contract.ts";

/** 목록 한 줄과 제어 판정에 필요한 요약. 브리지로 보내므로 순수 JSON만 담는다. */
export type InstanceSummary = {
  id: string;
  instanceUuid: string;
  workspaceKey: string;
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
};

/** 현재 워크트리 카드에만 싣는 상세. 화면에만 쓰는 글은 worker가 바이트 한도에 맞춰 줄인 것이다. */
export type InstanceDetail = InstanceSummary & {
  erpType: ErpType;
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
      kind: "non-erp" | "remote";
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
  | "unknown";

/** 기동 전에 doctor --json으로 본 DB 설정 판정. detail은 가린 요약이다. */
export type DbPreflight = {
  status: DbPreflightStatus;
  label: string;
  detail: string;
};

export type WorkspaceOption = {
  workspaceKey: string;
  label: string;
  displayName: string;
  branch: string | null;
  running: boolean;
  httpPort: number | null;
};

/** 패널 카드와 카드 명령의 대상. 활성 워크트리가 ERP가 아니어도 고를 수 있다. */
export type SelectedWorkspace = {
  workspaceKey: string;
  displayName: string;
  branch: string | null;
  erpType: ErpType;
  instance: CardInstance | null;
  dbPreflight: DbPreflight;
};

export type ActionKind = "start" | "stop" | "restart" | "sync";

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
  /** 이 컴퓨터에 열린 erp-gg 작업트리. 표시 한도 안의 것만 싣고 전체 수는 workspacesTotal에 있다. */
  workspaces: WorkspaceOption[];
  workspacesTotal: number;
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
  updatedAt: string;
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
    "runner.snapshot": { output: RunnerSnapshot };
    "runner.refresh": { output: RunnerSnapshot };
    /** 지금 로컬 ERP 목록에 없는 키는 실패로 답하고, 고르면 바뀐 상태를 답한다. */
    "runner.selectWorkspace": { input: { workspaceKey: string }; output: ActionReply | RunnerSnapshot };
    "runner.start": { input: { workspaceKey: string; debug: boolean }; output: ActionReply };
    /** 선택한 작업트리 카드에서만 부르므로 선택과도 대조한다. */
    "runner.restart": { input: ActionTarget; output: ActionReply };
    "runner.sync": { input: ActionTarget; output: ActionReply };
    /** from이 card면 선택한 작업트리와도 대조하고, list면 삭제된 워크트리의 인스턴스도 중지할 수 있다. */
    "runner.stop": { input: ActionTarget & { from: "card" | "list" }; output: ActionReply };
    "runner.visibility": { input: { visible: boolean } };
  }
  interface PluginPanelEvents {
    "runner.changed": RunnerSnapshot;
  }
}
