import fs from "node:fs";
import type { OrcaWorkerApi } from "orca/worker";
import { fitSnapshot } from "./budget.ts";
import {
  isActive,
  type ActionNotice,
  type ActiveWorkspace,
  type PendingAction,
  type RunnerSnapshot,
} from "./protocol.ts";
import { detailOf, instanceDir, readState, readStates, readStateSync, summaryOf, toView, type StateRead, type TrackedInstance } from "./state-reader.ts";
import { NO_WORKSPACE, readActiveWorkspace, readFocusedId } from "./workspace-tracker.ts";

export interface Clock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

export interface MonitorInput {
  host: OrcaWorkerApi["host"];
  clock: Clock;
  otrRoot: string;
  pollSeconds(): number;
  cliError(): string | null;
  activity(): { pending: PendingAction[]; notices: ActionNotice[] };
  publish(snapshot: RunnerSnapshot): Promise<void> | void;
  log(message: string): void;
}

export type Inspection =
  | { kind: "ok"; view: TrackedInstance; isUnchanged(): boolean }
  | { kind: "missing" | "unreadable" };

/** 요청을 받은 순간의 포커스. 비동기 확인을 모두 마친 뒤 실행 직전에 대조한다. */
export interface FocusTicket {
  reconfirm(): Promise<{ neverLeft(workspaceKey: string): boolean }>;
}

export interface Monitor {
  refreshStates(): Promise<RunnerSnapshot>;
  refreshWorkspaceAndStates(): Promise<RunnerSnapshot>;
  settledSnapshot(): Promise<RunnerSnapshot>;
  inspectOnDisk(id: string): Promise<Inspection>;
  find(workspaceKey: string): TrackedInstance | null;
  noteFocus(workspaceId: string | null): void;
  takeFocusTicket(): FocusTicket;
  setVisible(panel: string, visible: boolean): void;
  dispose(): void;
}

const IN_PROGRESS_MS = 1_000;
const HIDDEN_FACTOR = 3;
const HIDDEN_FLOOR_MS = 30_000;

export function createMonitor(input: MonitorInput): Monitor {
  const { host, clock, otrRoot, log } = input;
  const closing = new AbortController();
  const watchers = new Map<string, fs.FSWatcher>();
  const visiblePanels = new Set<string>();
  let timer: unknown = null;
  let location: ActiveWorkspace = NO_WORKSPACE;
  let relocate = true;
  let focusedId: string | null | undefined;
  let focusGeneration = 0;
  let instances: TrackedInstance[] = [];
  let invalidStates = 0;
  let readError: string | null = null;
  let snapshot = compose();
  let running: Promise<RunnerSnapshot> = Promise.resolve(snapshot);
  let queued: Promise<RunnerSnapshot> | null = null;

  function compose(): RunnerSnapshot {
    const { active, own } = activeWorkspace();
    const rest = instances.filter((view) => view !== own);
    const content: RunnerSnapshot = {
      active,
      instances: [],
      totals: { instances: instances.length, active: instances.filter(isActive).length },
      invalidStates,
      readError,
      ...input.activity(),
      cliError: input.cliError(),
      updatedAt: new Date(clock.now()).toISOString(),
    };
    return fitSnapshot(content, (own === null ? rest : [own, ...rest]).map(summaryOf));
  }

  function activeWorkspace(): { active: ActiveWorkspace; own: TrackedInstance | null } {
    if (location.kind !== "erp") return { active: location, own: null };
    const own = find(location.workspaceKey);
    return { active: { ...location, instance: own === null ? null : detailOf(own) }, own };
  }

  function find(workspaceKey: string): TrackedInstance | null {
    return instances.find((view) => view.workspaceKey === workspaceKey) ?? null;
  }

  function noteFocus(workspaceId: string | null): void {
    if (focusedId !== workspaceId) focusGeneration++;
    focusedId = workspaceId;
  }

  function takeFocusTicket(): FocusTicket {
    const taken = focusGeneration;
    return {
      async reconfirm() {
        const confirmed = await readFocusedId(host).then(
          (workspaceId) => {
            noteFocus(workspaceId);
            return true;
          },
          () => false,
        );
        return {
          neverLeft: (workspaceKey) =>
            confirmed && taken === focusGeneration && location.workspaceKey === workspaceKey,
        };
      },
    };
  }

  async function locate(): Promise<void> {
    relocate = false;
    try {
      location = await readActiveWorkspace(host, noteFocus);
    } catch (error) {
      location = NO_WORKSPACE;
      log(`활성 워크트리를 읽지 못했습니다: ${String(error)}`);
    }
  }

  function unverified(view: TrackedInstance): TrackedInstance {
    return { ...view, stateReadable: false, transitioning: false, openableUrl: null };
  }

  function reportReadError(message: string | null): void {
    if (message !== null && message !== readError) log(message);
    readError = message;
  }

  async function viewOf(id: string, read: StateRead): Promise<TrackedInstance | null> {
    if (read.kind === "ok") return toView(otrRoot, read.state, clock.now(), closing.signal);
    const previous = read.kind === "unreadable" ? instances.find((view) => view.id === id) : undefined;
    return previous === undefined ? null : unverified(previous);
  }

  async function readInstances(): Promise<void> {
    const listing = await readStates(otrRoot);
    if (listing.kind === "folder-unreadable") {
      instances = instances.map(unverified);
      reportReadError(`인스턴스 폴더를 읽지 못했습니다(${listing.code}).`);
      return;
    }
    const { reads } = listing;
    const views = await Promise.all([...reads].map(([id, read]) => viewOf(id, read)));
    instances = views
      .filter((view) => view !== null)
      .sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || a.workspaceName.localeCompare(b.workspaceName));
    const results = [...reads.values()];
    invalidStates = results.filter(({ kind }) => kind === "invalid").length;
    const codes = results.flatMap((read) => (read.kind === "unreadable" ? [read.code] : []));
    reportReadError(
      codes.length === 0 ? null : `상태 파일 ${codes.length}개를 읽지 못했습니다(${[...new Set(codes)].join(", ")}).`,
    );
  }

  async function inspectOnDisk(id: string): Promise<Inspection> {
    const before = await readState(otrRoot, id);
    if (before.kind === "missing") return { kind: "missing" };
    if (before.kind !== "ok") return { kind: "unreadable" };
    const view = await toView(otrRoot, before.state, clock.now(), closing.signal);
    const seen = JSON.stringify(before.state);
    return {
      kind: "ok",
      view,
      isUnchanged() {
        const now = readStateSync(otrRoot, id);
        return now.kind === "ok" && JSON.stringify(now.state) === seen;
      },
    };
  }

  function transitioningIds(): string[] {
    const isPending = (view: TrackedInstance) =>
      snapshot.pending.some(({ workspaceKey }) => workspaceKey === view.workspaceKey);
    return instances.filter((view) => view.transitioning || isPending(view)).map(({ id }) => id);
  }

  function watchTransitions(): void {
    const ids = new Set(transitioningIds());
    for (const [id, watcher] of watchers) {
      if (ids.has(id)) continue;
      watcher.close();
      watchers.delete(id);
    }
    for (const id of ids) {
      if (watchers.has(id)) continue;
      try {
        const watcher = fs.watch(instanceDir(otrRoot, id), { persistent: false }, (_event, name) => {
          if (name === "state.json") void refreshStates();
        });
        watcher.on("error", () => watcher.close());
        watchers.set(id, watcher);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`상태 파일을 감시하지 못했습니다: ${String(error)}`);
      }
    }
  }

  function schedule(): void {
    clock.clearTimeout(timer);
    const visible = input.pollSeconds() * 1_000;
    const idle = visiblePanels.size > 0 ? visible : Math.max(HIDDEN_FLOOR_MS, visible * HIDDEN_FACTOR);
    const inProgress = snapshot.pending.length > 0 || instances.some((view) => view.transitioning);
    timer = clock.setTimeout(() => void refreshStates(), inProgress ? IN_PROGRESS_MS : idle);
  }

  async function run(): Promise<RunnerSnapshot> {
    queued = null;
    if (closing.signal.aborted) return snapshot;
    if (relocate) await locate();
    await readInstances();
    if (closing.signal.aborted) return snapshot;
    snapshot = compose();
    watchTransitions();
    schedule();
    try {
      await input.publish(snapshot);
    } catch (error) {
      log(`상태를 표시하지 못했습니다: ${String(error)}`);
    }
    return snapshot;
  }

  function refreshStates(): Promise<RunnerSnapshot> {
    queued ??= running = running.then(run);
    return queued;
  }

  function refreshWorkspaceAndStates(): Promise<RunnerSnapshot> {
    relocate = true;
    return refreshStates();
  }

  return {
    refreshStates,
    refreshWorkspaceAndStates,
    inspectOnDisk,
    find,
    noteFocus,
    takeFocusTicket,
    async settledSnapshot() {
      for (;;) {
        const current = running;
        const result = await current;
        if (current === running) return result;
      }
    },
    setVisible(panel, visible) {
      const before = visiblePanels.size > 0;
      if (visible) visiblePanels.add(panel);
      else visiblePanels.delete(panel);
      if (visible && !before) void refreshWorkspaceAndStates();
      else if (timer !== null) schedule();
    },
    dispose() {
      closing.abort();
      clock.clearTimeout(timer);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}
