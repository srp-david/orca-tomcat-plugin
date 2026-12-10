import { randomUUID } from "node:crypto";
import type { RunnerCommand } from "./adapter/allowlist.ts";
import { parseEnvelope, type RunnerClient, type RunnerExit } from "./adapter/runner-client.ts";
import { clampComposed, clampText, MAX_FACT_BYTES, MAX_MESSAGE_BYTES } from "./budget.ts";
import { explainSystemError, isInstanceId, type ErpType } from "./contract.ts";
import { PROD_SHOWN_LIMIT, prodAllowlistView, prodEntryViews, type ProdEntryView } from "./db-lines.ts";
import type { Inspection, Scope, Ticket, Workspace } from "./monitor.ts";
import { PROJECTS } from "./projects.ts";
import {
  CLI_MISMATCH,
  controlOf,
  type ActionKind,
  type ActionNotice,
  type ActionReply,
  type ActionTarget,
  type Control,
  type PendingAction,
  type ProdArmed,
  type ProdConfirmation,
  type RemoveArmed,
  type RemoveConfirmation,
  type RunnerSnapshot,
  formatBytes,
} from "./protocol.ts";
import type { TrackedInstance } from "./state-reader.ts";

export interface Actions {
  start(input: unknown): Promise<ActionReply>;
  restart(input: unknown): Promise<ActionReply>;
  armProd(input: unknown): Promise<ProdConfirmation | ActionReply>;
  /** panelId는 요청한 패널(요청 context의 panel.id)이다. 확인 토큰은 그 패널에만 보내고 그 패널의 요청에만 쓴다. */
  armRemove(input: unknown, panelId: string): Promise<RemoveConfirmation | ActionReply>;
  remove(input: unknown, panelId: string): Promise<ActionReply>;
  sync(input: unknown): Promise<ActionReply>;
  stop(input: unknown): Promise<ActionReply>;
  selectWorkspace(input: unknown): Promise<ActionReply | RunnerSnapshot>;
  runCurrent(kind: "start" | "startDebug" | "stop" | "restart"): Promise<string>;
  activity(): { pending: PendingAction[]; notices: ActionNotice[] };
  /** 새로고침·패널 다시 열기에서 성공·실패 안내를 모두 지운다. */
  clearNotices(): void;
  /** 패널의 닫기(×). 그 안내 하나를 지운다. */
  dismissNotice(input: unknown): boolean;
  dispose(): void;
}

export interface ActionsInput {
  client: RunnerClient;
  refreshStates(): Promise<RunnerSnapshot>;
  refreshWorkspaceAndStates(): Promise<RunnerSnapshot>;
  inspectOnDisk(id: string): Promise<Inspection>;
  find(workspaceKey: string): TrackedInstance | null;
  /** 정리 대상으로 잰 인스턴스 폴더 용량. 아직 재지 못했으면 null이다. */
  sizeOf(view: TrackedInstance): number | null;
  /** 정리 대상인데 폴더를 재지 못했다. */
  sizeUnknownOf(view: TrackedInstance): boolean;
  workspaceOf(scope: Scope): Workspace | null;
  takeTicket(scope: Scope): Ticket;
  selectWorkspace(workspaceKey: string): Promise<RunnerSnapshot | null>;
  now(): number;
  /** 성공 안내를 시간이 지나면 지우는 타이머. 없으면 성공 안내도 새로고침·닫기로만 지워진다. */
  timers?: { setTimeout(run: () => void, ms: number): unknown; clearTimeout(timer: unknown): void };
  /** 그 프로젝트의 설정 운영 DB 접속에 그 프로젝트 보관함의 비밀번호를 붙인 목록 */
  prodDatabases(project: ErpType): string;
  /** 그 프로젝트의 운영 기동을 막는 이유(보관함을 쓸 수 없음, 비밀번호 없음 등). 없으면 null이다. */
  prodBlocked?(project: ErpType): string | null;
  /** 그 작업트리의 마지막 사전 진단이 본 context.xml Resource 이름(가린 값). 모르면 null이다. */
  contextResources?(workspaceKey: string): string[] | null;
  /** 기동·재시작이 state.json에 기록하기 전에 실패했을 때, 원인을 카드에 보이려고 그 작업트리의 doctor를 다시 돌린다. */
  recheck?(workspace: Workspace): void;
  /** 운영 확인 목록의 이름·SID에서 숨길 다른 알려진 호스트(개발 설정·팀 파일). */
  knownHosts?(): readonly string[];
  /** 운영 기동 확인 토큰을 열린 패널에만 보낸다. 요청 응답에는 싣지 않는다. */
  announceProd(armed: ProdArmed): void;
  /** 인스턴스 폴더 정리 확인 토큰을 1단계를 요청한 패널에만 보낸다. 요청 응답에는 싣지 않는다. */
  announceRemove(armed: RemoveArmed, panelId: string): void;
}

/** 성공 안내는 이 시간이 지나면 저절로 사라진다. 실패 안내는 이유를 읽도록 새로고침이나 닫기 전까지 남는다. */
export const SUCCESS_NOTICE_SECONDS = 10;

/** 인스턴스 폴더 정리 확인은 1단계 뒤 이 시간 안에, 한 번만 쓸 수 있다. */
export const REMOVE_CONFIRM_SECONDS = 60;

interface RemoveTicket {
  token: string;
  /** 1단계를 요청하고 토큰을 받은 패널. 다른 패널의 요청에는 쓰지 못한다. */
  panelId: string;
  workspaceKey: string;
  instanceUuid: string;
  expiresAt: number;
  /** 성공 알림에 쓸 이름과 용량. 지운 뒤에는 기록이 없어 확인할 때 정해 둔다. */
  label: string;
}

/** 운영 기동 확인은 1단계 뒤 이 시간 안에, 한 번만 쓸 수 있다. */
export const PROD_CONFIRM_SECONDS = 60;

type ProdKind = "start" | "restart";
interface ProdTicket {
  token: string;
  workspaceKey: string;
  /** 확인한 작업트리의 프로젝트. 이 프로젝트의 운영 목록만 쓴다. */
  project: ErpType;
  kind: ProdKind;
  instanceUuid: string | null;
  expiresAt: number;
  /** 사람이 확인한 운영 목록. 실행에는 이 값을 넘기고, 그사이 설정이 바뀌었으면 실행하지 않는다. */
  prodDatabases: string;
}

const ALLOWED: Record<ActionKind, readonly Control[]> = {
  start: ["start"],
  stop: ["serve", "stop-only"],
  restart: ["serve", "stop-only"],
  sync: ["serve"],
  remove: ["start"],
};
const LABELS: Record<ActionKind, string> = { start: "기동", stop: "중지", restart: "재시작", sync: "동기화", remove: "정리" };

const refuse = (code: string, message: string): ActionReply => ({ ok: false, code, message });
const INVALID = refuse("INVALID_INPUT", "요청 형식이 올바르지 않습니다.");
const STALE = refuse("STALE_TARGET", "보고 있던 대상이 바뀌어 실행하지 않았습니다. 새 상태를 확인한 뒤 다시 누르세요.");
const UNREADABLE = refuse("STATE_UNREADABLE", "대상의 state.json을 확인하지 못해 실행하지 않았습니다.");
const NOT_ERP = "지원하는 로컬 ERP 워크트리가 아닙니다. Tomcat 패널에서 작업트리를 선택해 실행하세요.";
const NOT_LISTED = refuse("WORKSPACE_NOT_FOUND", "열려 있는 로컬 ERP 작업트리 목록에 없습니다. 새로고침한 뒤 다시 고르세요.");
const PROD_UNCONFIRMED = refuse(
  "PROD_UNCONFIRMED",
  "운영 DB 기동 확인이 없거나 시간이 지났습니다. 패널에서 운영 DB 기동을 다시 눌러 확인하세요.",
);
const PROD_LIST_CHANGED = refuse(
  "PROD_LIST_CHANGED",
  "확인한 뒤 운영 DB 접속 설정이 바뀌어 실행하지 않았습니다. 패널에서 운영 DB 기동을 다시 눌러 확인하세요.",
);
const NOT_CLEANABLE = refuse(
  "NOT_CLEANABLE",
  "작업트리가 없고 중지된 인스턴스만 정리할 수 있습니다. 새 상태를 확인한 뒤 다시 누르세요.",
);
const REMOVE_UNCONFIRMED = refuse(
  "REMOVE_UNCONFIRMED",
  "정리 확인이 없거나 시간이 지났습니다. 목록의 정리 버튼을 다시 눌러 확인하세요.",
);
/** 정리를 모르는 이전 CLI는 remove를 INVALID_ARGUMENT로 거절한다. 플러그인은 그 밖의 인자 오류를 만들지 않는다. */
const REMOVE_CLI_MISMATCH =
  "설정의 CLI가 인스턴스 정리(remove)를 모르는 이전 버전이라 지우지 않았습니다. 설정의 CLI 경로(cliPath)를 이 저장소의 최신 CLI로 바꾸세요.";
const PROD_INSTANCE = refuse(
  "PROD_INSTANCE",
  "운영 DB로 뜬 인스턴스입니다. 동기화할 수 없고, 재시작은 패널의 운영 DB 재시작 확인으로만 됩니다.",
);

/** 사전 진단이 Resource 이름을 주지 않았을 때 확인 화면에 보이는 안내 */
export const KEPT_UNKNOWN = "운영 DB 접속에 이름이 없는 context.xml Resource는 개발 DB 그대로 둡니다(기동 뒤 카드의 DB 줄에서 확인).";

/**
 * 운영 확인 화면의 두 목록. targets는 context.xml에 같은 이름의 Resource가 있어 운영으로 바뀌는 운영 접속만,
 * kept는 운영 접속에 이름이 없는 Resource(`FACTORY: 개발 DB 그대로`)와 context.xml에 없어 쓰지 않을 운영 접속이다.
 * 운영 접속 이름은 가린 이름으로만 싣는다. Resource 이름을 모르면 운영 접속 전부와 일반 안내 한 줄이다.
 * 운영으로 바뀌는 것이 하나도 없으면 null이다.
 */
function confirmLines(views: readonly ProdEntryView[], resources: readonly string[] | null): { targets: string[]; kept: string[] } | null {
  // 가려진 이름이 있으면 운영 접속 이름과 맞춰 볼 수 없다. 막지 않고 일반 안내만 보인다(CLI가 이름으로 다시 맞춘다).
  if (resources === null || resources.some((name) => !/^[A-Za-z][\w/-]{0,63}$/.test(name))) {
    return { targets: views.map(({ entry }) => entry), kept: [KEPT_UNKNOWN] };
  }
  const used = views.filter(({ name }) => resources.includes(name));
  if (used.length === 0) return null;
  return {
    targets: used.map(({ entry }) => entry),
    kept: [
      ...resources.filter((name) => !views.some((view) => view.name === name)).map((name) => `${name}: 개발 DB 그대로`),
      ...views.filter(({ name }) => !resources.includes(name)).map(({ shownName }) => `${shownName}: context.xml에 없어 쓰지 않음`),
    ],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseTarget(input: unknown): ActionTarget | null {
  if (!isRecord(input)) return null;
  const { workspaceKey, instanceId, instanceUuid } = input;
  if (typeof workspaceKey !== "string" || !isInstanceId(instanceId) || typeof instanceUuid !== "string") return null;
  return { workspaceKey, instanceId, instanceUuid };
}

export function createActions(input: ActionsInput): Actions {
  const { client, refreshStates, refreshWorkspaceAndStates, inspectOnDisk, find, workspaceOf, takeTicket } = input;
  const pending = new Map<string, PendingAction>();
  const prodTickets = new Map<string, ProdTicket>();
  const removeTickets = new Map<string, RemoveTicket>();

  /** 확인은 한 번만 쓴다. 맞지 않거나 지났으면 지우고 거절한다. 맞으면 확인한 운영 목록을 돌려준다. */
  function consumeProd(token: unknown, workspaceKey: string, kind: ProdKind, instanceUuid: string | null): ActionReply | string {
    const ticket = prodTickets.get(workspaceKey);
    prodTickets.delete(workspaceKey);
    const valid =
      ticket !== undefined &&
      typeof token === "string" &&
      ticket.token === token &&
      ticket.kind === kind &&
      ticket.instanceUuid === instanceUuid &&
      input.now() <= ticket.expiresAt;
    if (!valid) return PROD_UNCONFIRMED;
    return ticket.prodDatabases === input.prodDatabases(ticket.project) ? ticket.prodDatabases : PROD_LIST_CHANGED;
  }
  const notices = new Map<string, ActionNotice>();
  const noticeTimers = new Map<string, unknown>();
  let disposed = false;

  function forgetNotice(workspaceKey: string): void {
    const timer = noticeTimers.get(workspaceKey);
    if (timer !== undefined) input.timers?.clearTimeout(timer);
    noticeTimers.delete(workspaceKey);
    notices.delete(workspaceKey);
  }

  function showNotice(notice: ActionNotice): void {
    forgetNotice(notice.workspaceKey);
    notices.set(notice.workspaceKey, notice);
    if (notice.tone !== "success" || input.timers === undefined) return;
    const timer = input.timers.setTimeout(() => {
      noticeTimers.delete(notice.workspaceKey);
      if (disposed || notices.get(notice.workspaceKey)?.actionId !== notice.actionId) return;
      notices.delete(notice.workspaceKey);
      void refreshStates();
    }, SUCCESS_NOTICE_SECONDS * 1_000);
    noticeTimers.set(notice.workspaceKey, timer);
  }

  function launch(
    kind: ActionKind,
    workspace: Workspace,
    instance: TrackedInstance | null,
    command: RunnerCommand,
    prodDatabases: string | null = null,
    successNotice: string | null = null,
    panelLaunch = false,
  ): ActionReply {
    const { workspaceKey, erpType: project } = workspace;
    const control = controlOf(instance, pending.has(workspaceKey));
    if (control === "busy") return refuse("BUSY", "이 워크트리의 다른 명령이 아직 끝나지 않았습니다.");
    // JVM이 없는 운영 기록은 새로 띄우지 않고 기록만 정리하도록 중지를 허용한다(CLI가 운영 표시와 접속 설정을 지운다).
    const prodCleanup = kind === "stop" && control === "start" && instance?.prodDatabase === true;
    if (!prodCleanup && !ALLOWED[kind].includes(control)) return refuse("NOT_AVAILABLE", `지금 상태에서는 ${LABELS[kind]}할 수 없습니다.`);
    // 상태를 다시 읽는 사이 설정에서 운영 목록을 바꾸거나 지웠으면 확인은 끝난 것이다. 띄우기 직전에 다시 본다.
    if (prodDatabases !== null && prodDatabases !== input.prodDatabases(project)) return PROD_LIST_CHANGED;
    const prodBlocked = prodDatabases === null ? null : (input.prodBlocked?.(project) ?? null);
    if (prodBlocked !== null) return refuse("PROD_SECRET_BLOCKED", prodBlocked);
    const launched = client.launch(command, project, prodDatabases, panelLaunch);
    if (!launched.ok) return refuse(launched.code, launched.message);
    const action: PendingAction = { actionId: randomUUID(), kind, workspaceKey };
    pending.set(workspaceKey, action);
    forgetNotice(workspaceKey);
    const prod = prodDatabases !== null;
    void launched.exit.then((exit) => finish(action, workspace, prod, instance?.updatedAt ?? null, exit, successNotice));
    void refreshStates();
    return { ok: true, accepted: true, actionId: action.actionId };
  }

  async function finish(
    action: PendingAction,
    workspace: Workspace,
    prod: boolean,
    updatedAtBefore: string | null,
    exit: RunnerExit,
    successNotice: string | null,
  ): Promise<void> {
    if (disposed) return;
    await refreshStates();
    if (disposed) return;
    const instance = find(action.workspaceKey);
    const recorded = instance !== null && instance.lastError !== null && instance.updatedAt !== updatedAtBefore;
    const result = describeExit(action.kind, workspace.erpType, prod, exit, recorded, successNotice);
    // 기록 전에 실패한 기동은 이유가 state.json에 없다. 터미널 대신 doctor를 다시 돌려 카드 위쪽에 원인을 보인다.
    if (result.recheck) input.recheck?.(workspace);
    pending.delete(action.workspaceKey);
    showNotice({ ...action, tone: result.tone, message: result.message });
    await refreshStates();
  }

  async function onInstance(
    kind: "stop" | "restart" | "sync",
    target: ActionTarget,
    scope: Scope | "list",
    ticket: Ticket,
    prodDatabases: string | null = null,
  ): Promise<ActionReply> {
    const prod = prodDatabases !== null;
    await refreshWorkspaceAndStates();
    if (scope !== "list" && workspaceOf(scope)?.workspaceKey !== target.workspaceKey) return STALE;
    const inspection = await inspectOnDisk(target.instanceId);
    if (inspection.kind === "unreadable") return UNREADABLE;
    if (inspection.kind !== "ok") return STALE;
    const { view: instance } = inspection;
    if (instance.instanceUuid !== target.instanceUuid || instance.workspaceKey !== target.workspaceKey) return STALE;
    if (kind !== "stop" && instance.prodDatabase !== prod) return instance.prodDatabase ? PROD_INSTANCE : STALE;
    if (scope !== "list") {
      const confirmed = await ticket.reconfirm();
      if (!confirmed.holds(target.workspaceKey)) return STALE;
    }
    if (!inspection.isUnchanged()) return STALE;
    const command: RunnerCommand =
      kind === "stop"
        ? { kind, instanceId: instance.id }
        : kind === "restart"
          ? { kind, workspacePath: instance.workspacePath, instanceUuid: instance.instanceUuid, prod }
          : { kind, workspacePath: instance.workspacePath };
    // 팔레트(active) 실행은 패널 표를 받지 않는다. 운영 목록이 비면 CLI 직접 실행처럼 막힌다.
    return launch(kind, instance, instance, command, prodDatabases, null, scope !== "active");
  }

  async function startAt(
    workspaceKey: string,
    debug: boolean,
    scope: Scope,
    ticket: Ticket,
    prod: { databases: string; expectInstance: string | null } | null = null,
  ): Promise<ActionReply> {
    await refreshWorkspaceAndStates();
    const workspace = workspaceOf(scope);
    if (workspace === null || workspace.workspaceKey !== workspaceKey) return STALE;
    const confirmed = await ticket.reconfirm();
    if (!confirmed.holds(workspaceKey)) return STALE;
    return launch(
      "start",
      workspace,
      find(workspaceKey),
      {
        kind: "start",
        workspacePath: workspace.workspacePath,
        debug,
        prod: prod !== null,
        // 운영 기동은 확인 때 본 기록을 CLI 잠금 안에서도 대조한다(없었으면 "none").
        expectInstance: prod === null ? null : (prod.expectInstance ?? "none"),
      },
      prod?.databases ?? null,
      null,
      scope !== "active",
    );
  }

  type Removable = Extract<Inspection, { kind: "ok" }>;

  /** 디스크의 지금 기록이 패널이 본 인스턴스이고 정리 대상인지 본다. 아니면 거절할 답을 준다. */
  async function removable(target: ActionTarget): Promise<Removable | ActionReply> {
    await refreshWorkspaceAndStates();
    const inspection = await inspectOnDisk(target.instanceId);
    if (inspection.kind === "unreadable") return UNREADABLE;
    if (inspection.kind !== "ok") return STALE;
    const { view } = inspection;
    if (view.instanceUuid !== target.instanceUuid || view.workspaceKey !== target.workspaceKey) return STALE;
    if (!view.cleanupCandidate || controlOf(view, pending.has(view.workspaceKey)) !== "start") return NOT_CLEANABLE;
    return inspection;
  }

  async function armRemove(request: unknown, panelId: string): Promise<RemoveConfirmation | ActionReply> {
    const target = parseTarget(request);
    if (target === null || !isRecord(request) || typeof request.requestId !== "string" || !/^[\w-]{1,64}$/.test(request.requestId)) {
      return INVALID;
    }
    // 패널을 알 수 없으면 토큰을 모든 패널에 보내게 되므로 만들지 않는다.
    if (typeof panelId !== "string" || panelId === "") return INVALID;
    const { requestId } = request;
    const checked = await removable(target);
    if (!("view" in checked)) return checked;
    const { view } = checked;
    const sizeBytes = input.sizeOf(view);
    const token = randomUUID();
    const label = `${view.workspaceName}${sizeBytes === null ? "" : `(${formatBytes(sizeBytes)})`}`;
    removeTickets.set(target.instanceId, {
      token,
      panelId,
      workspaceKey: target.workspaceKey,
      instanceUuid: target.instanceUuid,
      expiresAt: input.now() + REMOVE_CONFIRM_SECONDS * 1_000,
      label,
    });
    input.announceRemove({
      ...target,
      requestId,
      token,
      workspaceName: view.workspaceName,
      displayPath: view.displayPath,
      sizeBytes,
      sizeUnknown: input.sizeUnknownOf(view),
      prodDatabase: view.prodDatabase,
      expiresInSeconds: REMOVE_CONFIRM_SECONDS,
    }, panelId);
    return { ok: true, expiresInSeconds: REMOVE_CONFIRM_SECONDS };
  }

  /** 확인은 한 번만 쓴다. 맞지 않거나 지났으면 지우고 거절한다. 맞으면 성공 알림에 쓸 이름을 돌려준다. */
  function consumeRemove(token: unknown, target: ActionTarget, panelId: string): string | null {
    const ticket = removeTickets.get(target.instanceId);
    removeTickets.delete(target.instanceId);
    const valid =
      ticket !== undefined &&
      typeof token === "string" &&
      ticket.token === token &&
      ticket.panelId === panelId &&
      ticket.workspaceKey === target.workspaceKey &&
      ticket.instanceUuid === target.instanceUuid &&
      input.now() <= ticket.expiresAt;
    return valid ? ticket.label : null;
  }

  async function armProd(request: unknown): Promise<ProdConfirmation | ActionReply> {
    if (
      !isRecord(request) ||
      typeof request.workspaceKey !== "string" ||
      typeof request.requestId !== "string" ||
      !/^[\w-]{1,64}$/.test(request.requestId) ||
      (request.kind !== "start" && request.kind !== "restart")
    ) {
      return INVALID;
    }
    const { workspaceKey, kind, requestId } = request;
    const requested = typeof request.instanceUuid === "string" ? request.instanceUuid : null;
    await refreshWorkspaceAndStates();
    const workspace = workspaceOf("selected");
    if (workspace?.workspaceKey !== workspaceKey) return STALE;
    // 고른 작업트리의 프로젝트 운영 목록만 확인한다. JNDI 이름이 같아도 프로젝트마다 운영 DB가 다르다.
    const project = workspace.erpType;
    const prodDatabases = input.prodDatabases(project);
    const list = prodAllowlistView(prodDatabases, input.knownHosts?.() ?? []);
    if (list === null) return refuse("PROD_LIST_EMPTY", `${project} 운영 DB 접속이 비어 있습니다. 설정 탭에서 ${project}을(를) 고르고 입력하세요.`);
    if (list.error !== null) return refuse("PROD_LIST_INVALID", `${project} 운영 DB 접속: ${list.error} 설정 탭에서 고치세요.`);
    const blocked = input.prodBlocked?.(project) ?? null;
    if (blocked !== null) return refuse("PROD_SECRET_BLOCKED", blocked);
    if (list.count > PROD_SHOWN_LIMIT || list.entries.some((entry) => clampComposed(entry, MAX_FACT_BYTES) !== entry)) {
      return refuse(
        "PROD_LIST_TOO_LONG",
        `${project} 운영 DB 접속을 확인 화면에 다 보일 수 없습니다. ${PROD_SHOWN_LIMIT}건 이하, 짧은 이름으로 줄이세요.`,
      );
    }
    const instance = find(workspaceKey);
    const control = controlOf(instance, pending.has(workspaceKey));
    const fits =
      kind === "start"
        ? requested === null && control === "start"
        : instance !== null && instance.prodDatabase && instance.instanceUuid === requested && ALLOWED.restart.includes(control);
    if (!fits) return STALE;
    const views = prodEntryViews(prodDatabases, input.knownHosts?.() ?? []);
    const lines = typeof views === "string" ? null : confirmLines(views, input.contextResources?.(workspaceKey) ?? null);
    if (lines === null) {
      return refuse(
        "PROD_NO_MATCH",
        `작업트리 context.xml에 ${project} 운영 DB 접속과 이름이 같은 Resource가 없어 운영으로 바꿀 것이 없습니다. 설정 탭의 운영 DB 접속 이름을 context.xml의 Resource 이름과 같게 적으세요.`,
      );
    }
    // start도 확인할 때 있던 기록(중지된 인스턴스 포함)에 묶어, 그사이 다른 기동이 끼면 다시 확인하게 한다.
    const instanceUuid = kind === "start" ? (instance?.instanceUuid ?? null) : requested;
    const token = randomUUID();
    const expiresAt = input.now() + PROD_CONFIRM_SECONDS * 1_000;
    prodTickets.set(workspaceKey, { token, workspaceKey, project, kind, instanceUuid, expiresAt, prodDatabases });
    const { targets, kept } = lines;
    input.announceProd({ requestId, workspaceKey, kind, instanceUuid: requested, token, targets, kept, expiresInSeconds: PROD_CONFIRM_SECONDS });
    return { ok: true, targets, kept, expiresInSeconds: PROD_CONFIRM_SECONDS };
  }

  return {
    async start(request) {
      const ticket = takeTicket("selected");
      if (!isRecord(request) || typeof request.workspaceKey !== "string" || typeof request.debug !== "boolean") return INVALID;
      if (request.prodToken === undefined) return startAt(request.workspaceKey, request.debug, "selected", ticket);
      // 확인할 때 있던 기록과 지금 기록이 같아야 한다. 그사이 다른 기동·중지가 끼었으면 다시 확인한다.
      await refreshWorkspaceAndStates();
      const expectInstance = find(request.workspaceKey)?.instanceUuid ?? null;
      const confirmed = consumeProd(request.prodToken, request.workspaceKey, "start", expectInstance);
      if (typeof confirmed !== "string") return confirmed;
      return startAt(request.workspaceKey, false, "selected", ticket, { databases: confirmed, expectInstance });
    },
    async restart(request) {
      const ticket = takeTicket("selected");
      const target = parseTarget(request);
      if (target === null) return INVALID;
      const token = isRecord(request) ? request.prodToken : undefined;
      if (token === undefined) return onInstance("restart", target, "selected", ticket);
      const confirmed = consumeProd(token, target.workspaceKey, "restart", target.instanceUuid);
      if (typeof confirmed !== "string") return confirmed;
      return onInstance("restart", target, "selected", ticket, confirmed);
    },
    armProd,
    armRemove,
    async remove(request, panelId) {
      const target = parseTarget(request);
      if (target === null) return INVALID;
      const label = consumeRemove(isRecord(request) ? request.removeToken : undefined, target, panelId);
      if (label === null) return REMOVE_UNCONFIRMED;
      const checked = await removable(target);
      if (!("view" in checked)) return checked;
      if (!checked.isUnchanged()) return STALE;
      const { view } = checked;
      const command: RunnerCommand = { kind: "remove", instanceId: view.id, instanceUuid: view.instanceUuid };
      return launch("remove", view, view, command, null, `${label} 인스턴스 폴더를 지웠습니다.`);
    },
    async sync(request) {
      const ticket = takeTicket("selected");
      const target = parseTarget(request);
      return target === null ? INVALID : onInstance("sync", target, "selected", ticket);
    },
    async stop(request) {
      const ticket = takeTicket("selected");
      const target = parseTarget(request);
      const from = isRecord(request) ? request.from : null;
      if (target === null || (from !== "card" && from !== "list")) return INVALID;
      return onInstance("stop", target, from === "card" ? "selected" : "list", ticket);
    },
    async selectWorkspace(request) {
      if (!isRecord(request) || typeof request.workspaceKey !== "string" || !/^[0-9a-f]{64}$/.test(request.workspaceKey)) {
        return INVALID;
      }
      return (await input.selectWorkspace(request.workspaceKey)) ?? NOT_LISTED;
    },
    async runCurrent(kind) {
      const ticket = takeTicket("active");
      const { active } = await refreshWorkspaceAndStates();
      if (active.kind === "later") return `${active.displayName}: 이 프로젝트는 아직 지원하지 않습니다(다음 단계). 지금은 ${PROJECTS.join(", ")}만 기동합니다.`;
      if (active.kind !== "erp") return NOT_ERP;
      const isStart = kind === "start" || kind === "startDebug";
      if (!isStart && active.instance === null) return "이 워크트리에서 기동한 Tomcat이 없습니다.";
      const reply =
        isStart || active.instance === null
          ? await startAt(active.workspaceKey, kind === "startDebug", "active", ticket)
          : await onInstance(
              kind,
              {
                workspaceKey: active.workspaceKey,
                instanceId: active.instance.id,
                instanceUuid: active.instance.instanceUuid,
              },
              "active",
              ticket,
            );
      return reply.ok ? `${active.displayName}: Tomcat ${LABELS[isStart ? "start" : kind]} 요청을 보냈습니다.` : reply.message;
    },
    activity: () => ({ pending: [...pending.values()], notices: [...notices.values()] }),
    clearNotices() {
      for (const workspaceKey of [...notices.keys()]) forgetNotice(workspaceKey);
    },
    dismissNotice(request) {
      const actionId = isRecord(request) ? request.actionId : null;
      const found = [...notices.values()].find((notice) => notice.actionId === actionId);
      if (found === undefined) return false;
      forgetNotice(found.workspaceKey);
      return true;
    },
    dispose() {
      disposed = true;
      for (const timer of noticeTimers.values()) input.timers?.clearTimeout(timer);
      noticeTimers.clear();
    },
  };
}

type ExitResult = Pick<ActionNotice, "tone" | "message"> & { recheck: boolean };

function describeExit(
  kind: ActionKind,
  project: ErpType,
  prod: boolean,
  { code, stdout, spawnError }: RunnerExit,
  recorded: boolean,
  successNotice: string | null,
): ExitResult {
  const result = (tone: ActionNotice["tone"], message: string, recheck = false): ExitResult => ({ tone, message, recheck });
  if (spawnError !== null) {
    return result("danger", `${LABELS[kind]} 명령을 실행하지 못했습니다: ${clampText(explainSystemError(spawnError), MAX_MESSAGE_BYTES)}`);
  }
  if (kind === "start" || kind === "restart") {
    const verb = `${prod ? "운영 DB로 " : ""}${LABELS[kind]}`;
    if (code === 0) return result("success", `${verb}했습니다.`);
    // 기록된 실패의 자세한 이유는 인스턴스 카드의 마지막 오류에 계속 보인다. 안내는 결과만 알린다.
    if (recorded) return result("danger", `${verb}하지 못했습니다(종료 코드 ${code ?? "없음"}). 이유는 카드의 마지막 오류를 확인하세요.`);
    // 플러그인의 인자는 허용 목록으로 고정돼 있어, 종료 코드 2(INVALID_ARGUMENT)는 호환 표시를 모르는 이전 CLI다.
    if (code === 2) return result("danger", CLI_MISMATCH);
    const why = prod
      ? `개발 기준 점검을 다시 돌려 카드 위쪽에 보입니다. 점검에 문제가 없으면 작업트리 context.xml의 Resource 이름이 설정 탭의 ${project} 운영 DB 접속에 모두 있는지 확인하세요.`
      : "기동 전 점검을 다시 돌려 원인을 카드 위쪽에 보입니다. 점검에 문제가 없으면 다른 명령이 이 작업트리를 쓰는 중일 수 있으니 잠시 뒤 다시 누르세요.";
    return result("danger", `${verb}하지 못했습니다(종료 코드 ${code ?? "없음"}, 기록 전에 멈춤). ${why}`, true);
  }
  const envelope = parseEnvelope(stdout);
  if (envelope === null) return result("danger", `${LABELS[kind]} 결과를 읽지 못했습니다(종료 코드 ${code ?? "없음"}).`);
  if (!envelope.ok && envelope.error.code === "INVALID_ARGUMENT") {
    return result("danger", kind === "remove" ? REMOVE_CLI_MISMATCH : CLI_MISMATCH);
  }
  if (!envelope.ok) {
    return result("danger", `${clampText(explainSystemError(envelope.error.message), MAX_MESSAGE_BYTES)} (${envelope.error.code})`);
  }
  if (successNotice !== null) return result("success", successNotice);
  if (!("copied" in envelope.data)) return result("success", `${LABELS[kind]}했습니다.`);
  const { copied, skipped, removed } = envelope.data;
  return result("success", `복사 ${copied} · 건너뜀 ${skipped} · 정리 ${removed}`);
}
