import { randomUUID } from "node:crypto";
import type { RunnerCommand } from "./adapter/allowlist.ts";
import { parseEnvelope, type RunnerClient, type RunnerExit } from "./adapter/runner-client.ts";
import { clampPath, clampText, MAX_FACT_BYTES, MAX_MESSAGE_BYTES } from "./budget.ts";
import { isInstanceId } from "./contract.ts";
import type { Inspection, Scope, Ticket, Workspace } from "./monitor.ts";
import {
  controlOf,
  type ActionKind,
  type ActionNotice,
  type ActionReply,
  type ActionTarget,
  type Control,
  type PendingAction,
  type RunnerSnapshot,
} from "./protocol.ts";
import type { TrackedInstance } from "./state-reader.ts";

export interface Actions {
  start(input: unknown): Promise<ActionReply>;
  restart(input: unknown): Promise<ActionReply>;
  sync(input: unknown): Promise<ActionReply>;
  stop(input: unknown): Promise<ActionReply>;
  selectWorkspace(input: unknown): Promise<ActionReply | RunnerSnapshot>;
  runCurrent(kind: "start" | "startDebug" | "stop" | "restart"): Promise<string>;
  activity(): { pending: PendingAction[]; notices: ActionNotice[] };
  dispose(): void;
}

export interface ActionsInput {
  client: RunnerClient;
  refreshStates(): Promise<RunnerSnapshot>;
  refreshWorkspaceAndStates(): Promise<RunnerSnapshot>;
  inspectOnDisk(id: string): Promise<Inspection>;
  find(workspaceKey: string): TrackedInstance | null;
  workspaceOf(scope: Scope): Workspace | null;
  takeTicket(scope: Scope): Ticket;
  selectWorkspace(workspaceKey: string): Promise<RunnerSnapshot | null>;
}

const ALLOWED: Record<ActionKind, readonly Control[]> = {
  start: ["start"],
  stop: ["serve", "stop-only"],
  restart: ["serve", "stop-only"],
  sync: ["serve"],
};
const LABELS: Record<ActionKind, string> = { start: "기동", stop: "중지", restart: "재시작", sync: "동기화" };

const refuse = (code: string, message: string): ActionReply => ({ ok: false, code, message });
const INVALID = refuse("INVALID_INPUT", "요청 형식이 올바르지 않습니다.");
const STALE = refuse("STALE_TARGET", "보고 있던 대상이 바뀌어 실행하지 않았습니다. 새 상태를 확인한 뒤 다시 누르세요.");
const UNREADABLE = refuse("STATE_UNREADABLE", "대상의 state.json을 확인하지 못해 실행하지 않았습니다.");
const NOT_ERP = "지원하는 로컬 ERP 워크트리가 아닙니다. Tomcat 패널에서 작업트리를 선택해 실행하세요.";
const NOT_LISTED = refuse("WORKSPACE_NOT_FOUND", "열려 있는 로컬 ERP 작업트리 목록에 없습니다. 새로고침한 뒤 다시 고르세요.");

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
  const notices = new Map<string, ActionNotice>();
  let disposed = false;

  function launch(
    kind: ActionKind,
    { workspaceKey, workspacePath }: Workspace,
    instance: TrackedInstance | null,
    command: RunnerCommand,
  ): ActionReply {
    const control = controlOf(instance, pending.has(workspaceKey));
    if (control === "busy") return refuse("BUSY", "이 워크트리의 다른 명령이 아직 끝나지 않았습니다.");
    if (!ALLOWED[kind].includes(control)) return refuse("NOT_AVAILABLE", `지금 상태에서는 ${LABELS[kind]}할 수 없습니다.`);
    const launched = client.launch(command);
    if (!launched.ok) return refuse(launched.code, launched.message);
    const action: PendingAction = { actionId: randomUUID(), kind, workspaceKey };
    pending.set(workspaceKey, action);
    notices.delete(workspaceKey);
    void launched.exit.then((exit) => finish(action, workspacePath, instance?.updatedAt ?? null, exit));
    void refreshStates();
    return { ok: true, accepted: true, actionId: action.actionId };
  }

  async function finish(
    action: PendingAction,
    workspacePath: string,
    updatedAtBefore: string | null,
    exit: RunnerExit,
  ): Promise<void> {
    if (disposed) return;
    await refreshStates();
    if (disposed) return;
    const instance = find(action.workspaceKey);
    const recorded = instance !== null && instance.lastError !== null && instance.updatedAt !== updatedAtBefore;
    const result = describeExit(action.kind, workspacePath, exit, recorded);
    pending.delete(action.workspaceKey);
    if (result !== null) notices.set(action.workspaceKey, { ...action, ...result });
    await refreshStates();
  }

  async function onInstance(
    kind: "stop" | "restart" | "sync",
    target: ActionTarget,
    scope: Scope | "list",
    ticket: Ticket,
  ): Promise<ActionReply> {
    await refreshWorkspaceAndStates();
    if (scope !== "list" && workspaceOf(scope)?.workspaceKey !== target.workspaceKey) return STALE;
    const inspection = await inspectOnDisk(target.instanceId);
    if (inspection.kind === "unreadable") return UNREADABLE;
    if (inspection.kind !== "ok") return STALE;
    const { view: instance } = inspection;
    if (instance.instanceUuid !== target.instanceUuid || instance.workspaceKey !== target.workspaceKey) return STALE;
    if (scope !== "list") {
      const confirmed = await ticket.reconfirm();
      if (!confirmed.holds(target.workspaceKey)) return STALE;
    }
    if (!inspection.isUnchanged()) return STALE;
    const command: RunnerCommand =
      kind === "stop" ? { kind, instanceId: instance.id } : { kind, workspacePath: instance.workspacePath };
    return launch(kind, instance, instance, command);
  }

  async function startAt(workspaceKey: string, debug: boolean, scope: Scope, ticket: Ticket): Promise<ActionReply> {
    await refreshWorkspaceAndStates();
    const workspace = workspaceOf(scope);
    if (workspace === null || workspace.workspaceKey !== workspaceKey) return STALE;
    const confirmed = await ticket.reconfirm();
    if (!confirmed.holds(workspaceKey)) return STALE;
    return launch("start", workspace, find(workspaceKey), {
      kind: "start",
      workspacePath: workspace.workspacePath,
      debug,
    });
  }

  return {
    async start(request) {
      const ticket = takeTicket("selected");
      if (!isRecord(request) || typeof request.workspaceKey !== "string" || typeof request.debug !== "boolean") return INVALID;
      return startAt(request.workspaceKey, request.debug, "selected", ticket);
    },
    async restart(request) {
      const ticket = takeTicket("selected");
      const target = parseTarget(request);
      return target === null ? INVALID : onInstance("restart", target, "selected", ticket);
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
    dispose() {
      disposed = true;
    },
  };
}

function describeExit(
  kind: ActionKind,
  workspacePath: string,
  { code, stdout, spawnError }: RunnerExit,
  recorded: boolean,
): Pick<ActionNotice, "tone" | "message"> | null {
  if (spawnError !== null) return { tone: "danger", message: `${LABELS[kind]} 명령을 실행하지 못했습니다: ${clampText(spawnError, MAX_MESSAGE_BYTES)}` };
  if (kind === "start" || kind === "restart") {
    if (code === 0 || recorded) return null;
    const fitsWhole = clampPath(workspacePath, MAX_FACT_BYTES) === workspacePath;
    const doctor = fitsWhole
      ? `터미널에서 orca-tomcat-runner doctor --workspace "${workspacePath}"로`
      : "해당 워크트리의 터미널에서 orca-tomcat-runner doctor로";
    return {
      tone: "danger",
      message: `${LABELS[kind]}하지 못했습니다(종료 코드 ${code ?? "없음"}). ${doctor} 원인을 확인하세요.`,
    };
  }
  const envelope = parseEnvelope(stdout);
  if (envelope === null) return { tone: "danger", message: `${LABELS[kind]} 결과를 읽지 못했습니다(종료 코드 ${code ?? "없음"}).` };
  if (!envelope.ok) return { tone: "danger", message: `${clampText(envelope.error.message, MAX_MESSAGE_BYTES)} (${envelope.error.code})` };
  if (!("copied" in envelope.data)) return null;
  const { copied, skipped, removed } = envelope.data;
  return { tone: "success", message: `복사 ${copied} · 건너뜀 ${skipped} · 정리 ${removed}` };
}
