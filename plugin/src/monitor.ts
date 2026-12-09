import fs from "node:fs";
import type { OrcaWorkerApi } from "orca/worker";
import { clampText, fitSnapshot, MAX_LABEL_BYTES } from "./budget.ts";
import type { ErpType } from "./contract.ts";
import { perProject, UNSUPPORTED_PROJECTS } from "./projects.ts";
import {
  isActive,
  type ActionNotice,
  type ActiveWorkspace,
  type CardInstance,
  type InstanceDetail,
  type DbPreflight,
  type EnvironmentView,
  type DbGuardView,
  type LegacyMigrationView,
  type PendingAction,
  type ProdAllowlistView,
  type ProdSecretsView,
  type RunnerSnapshot,
  type SelectedWorkspace,
  type UnsupportedWorkspace,
  type WorkspaceOption,
} from "./protocol.ts";
import {
  detailOf,
  instanceDir,
  measureInstance,
  readState,
  readStates,
  readStateSync,
  summaryOf,
  toView,
  type StateRead,
  type TrackedInstance,
} from "./state-reader.ts";
import { locateWorkspaces, NO_WORKSPACE, readFocusedId, type LaterErp, type LocalErp } from "./workspace-tracker.ts";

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
  /** 표시 문자열의 마지막 가림. 전송량을 재기 전에 적용한다. 없으면 그대로 둔다. */
  shown?: <T>(value: T) => T;
  /** 상태 갱신을 시작할 때 한 번 부른다. worker가 이번 갱신에 쓸 가림 목록을 이때 새로 만들고, 바뀌었으면 true를 돌려준다. */
  refreshing?: () => boolean;
  log(message: string): void;
  remembered: string | null;
  remember(workspaceKey: string): Promise<void>;
  prodAllowlist(project: ErpType): ProdAllowlistView | null;
  prodSecrets?(project: ErpType): ProdSecretsView;
  legacy?(): LegacyMigrationView;
  dbGuard?(): DbGuardView;
  preflightOf(workspaceKey: string): DbPreflight;
  environmentOf(workspaceKey: string): EnvironmentView | null;
  diagnose(workspace: Workspace, kind: Recheck): void;
  selectionChanged(workspaceKey: string | null): void;
}

export type Inspection =
  | { kind: "ok"; view: TrackedInstance; isUnchanged(): boolean }
  | { kind: "missing" | "unreadable" };

/** 카드 명령은 패널이 고른 작업트리, 팔레트 명령은 활성 워크트리를 대상으로 삼는다. */
export type Scope = "selected" | "active";

export type Workspace = { workspaceKey: string; workspacePath: string; erpType: ErpType };

export type Recheck = "check" | "force";

/**
 * 요청을 받은 순간의 대상. 비동기 확인을 모두 마친 뒤 실행 직전에 대조한다.
 * active는 포커스가 그 워크트리를 떠난 적이 없을 때, selected는 포커스와 선택이 그대로일 때만 유지된다.
 */
export interface Ticket {
  reconfirm(): Promise<{ holds(workspaceKey: string): boolean }>;
}

export interface Monitor {
  refreshStates(): Promise<RunnerSnapshot>;
  refreshWorkspaceAndStates(): Promise<RunnerSnapshot>;
  refreshAndRecheck(): Promise<RunnerSnapshot>;
  /** 진단 입력이 바뀌었을 때. 보이는 패널은 바로 다시 진단하고, 닫힌 패널은 다음에 열 때 진단한다. */
  recheckWhenVisible(): Promise<RunnerSnapshot>;
  settledSnapshot(): Promise<RunnerSnapshot>;
  inspectOnDisk(id: string): Promise<Inspection>;
  find(workspaceKey: string): TrackedInstance | null;
  /** 정리 대상으로 잰 인스턴스 폴더 용량. 이 기록(UUID·갱신 시각)으로 잰 값이 없거나 재지 못했으면 null이다. */
  sizeOf(view: TrackedInstance): number | null;
  /** 정리 대상인데 이 기록으로는 폴더를 재지 못했다. */
  sizeUnknownOf(view: TrackedInstance): boolean;
  selectWorkspace(workspaceKey: string): Promise<RunnerSnapshot | null>;
  workspaceOf(scope: Scope): Workspace | null;
  noteFocus(workspaceId: string | null): void;
  takeTicket(scope: Scope): Ticket;
  setVisible(panel: string, visible: boolean): void;
  dispose(): void;
}

const IN_PROGRESS_MS = 1_000;
const HIDDEN_FACTOR = 3;
const HIDDEN_FLOOR_MS = 30_000;
const LIST_FAILED = "작업공간 목록을 읽지 못했습니다. 새로고침해 다시 시도하세요.";
/** 선택기에 고를 수 없게 싣는 아직 지원하지 않는 작업트리의 최대 수 */
const MAX_LATER = 20;
const NO_SECRETS: ProdSecretsView = { protection: "unknown", saved: [], blocked: null };
const runningSuffix = (httpPort: number) => ` [실행 중 :${httpPort}]`;
const BASE_LABEL_BYTES = MAX_LABEL_BYTES - Buffer.byteLength(runningSuffix(65_535), "utf8");

function serving(view: TrackedInstance | null): view is TrackedInstance {
  return view !== null && (view.status === "running" || view.status === "starting" || view.status === "degraded");
}

function cardOf({ displayPath: _path, workspaceName: _name, ...card }: InstanceDetail): CardInstance {
  return card;
}

export function createMonitor(input: MonitorInput): Monitor {
  const { host, clock, otrRoot, log } = input;
  const closing = new AbortController();
  const watchers = new Map<string, fs.FSWatcher>();
  const visiblePanels = new Set<string>();
  let timer: unknown = null;
  let location: ActiveWorkspace = NO_WORKSPACE;
  let erps: LocalErp[] = [];
  let later: LaterErp[] = [];
  let workspacesTruncated = false;
  let workspacesError: string | null = null;
  let relocate = true;
  let focusedId: string | null | undefined;
  let focusGeneration = 0;
  let appliedFocusGeneration = 0;
  let focusMoved = false;
  let selectedKey: string | null = null;
  let selectionGeneration = 0;
  /**
   * DB 사전 진단은 패널에서 고르거나 새로고침하면 바로 하고, 탭 이동에 따른 선택 전환과 패널 열기는 패널이 보일 때 한다.
   * 상태 폴링과 팔레트 새로고침에서는 하지 않는다.
   */
  let recheck: { kind: Recheck; asked: boolean } | null = null;
  let lastChosen = input.remembered;
  let storedChoice = input.remembered;
  let saving: Promise<void> = Promise.resolve();
  let instances: TrackedInstance[] = [];
  let invalidStates = 0;
  let readError: string | null = null;
  /** 정리 대상 폴더 용량. 기록이 바뀌면(키가 다르면) 다시 잰다. 한 번에 한 폴더만 잰다. */
  const sizes = new Map<string, { key: string; bytes: number | null }>();
  let measuring = false;
  let snapshot = compose();
  let running: Promise<RunnerSnapshot> = Promise.resolve(snapshot);
  let queued: Promise<RunnerSnapshot> | null = null;

  function compose(): RunnerSnapshot {
    const chosen = selectedErp();
    const own = chosen === null ? null : find(chosen.workspaceKey);
    const rest = instances.filter((view) => view !== own);
    const content: RunnerSnapshot = {
      active: activeWorkspace(),
      workspaces: sortedErps().map(optionOf),
      workspacesTotal: erps.length,
      unsupportedWorkspaces: later.slice(0, MAX_LATER).map(laterOf),
      workspacesTruncated,
      workspacesError,
      selected: chosen === null ? null : selectedOf(chosen, own),
      instances: [],
      totals: { instances: instances.length, active: instances.filter(isActive).length },
      invalidStates,
      readError,
      ...input.activity(),
      cliError: input.cliError(),
      prodAllowlist: perProject((project) => input.prodAllowlist(project)),
      prodSecrets: perProject((project) => input.prodSecrets?.(project) ?? NO_SECRETS),
      legacy: input.legacy?.() ?? { pending: [], conflicts: [], error: null },
      dbGuard: input.dbGuard?.() ?? { prodListEmpty: false, ignoredDevSettings: [] },
      cleanup: cleanupTotals(),
      updatedAt: new Date(clock.now()).toISOString(),
    };
    const shown = input.shown ?? (<T>(value: T) => value);
    return fitSnapshot(shown(content), (own === null ? rest : [own, ...rest]).map(summaryOf).map(shown));
  }

  function sizeKey(view: TrackedInstance): string {
    return `${view.instanceUuid}|${view.updatedAt}`;
  }

  function measured(view: TrackedInstance): { bytes: number | null } | null {
    const entry = sizes.get(view.id);
    return entry !== undefined && entry.key === sizeKey(view) ? entry : null;
  }

  function sizeOf(view: TrackedInstance): number | null {
    return view.cleanupCandidate ? (measured(view)?.bytes ?? null) : null;
  }

  function sizeUnknownOf(view: TrackedInstance): boolean {
    return view.cleanupCandidate && measured(view)?.bytes === null;
  }

  function cleanupTotals(): RunnerSnapshot["cleanup"] {
    const candidates = instances.filter((view) => view.cleanupCandidate);
    return {
      count: candidates.length,
      bytes: candidates.reduce((sum, view) => sum + (view.sizeBytes ?? 0), 0),
      measuring: candidates.filter((view) => measured(view) === null).length,
      unknown: candidates.filter(sizeUnknownOf).length,
    };
  }

  /** 정리 대상만 잰다. 다 재면 상태를 다시 밀어 용량을 보인다. */
  function measureNext(): void {
    const candidates = instances.filter((view) => view.cleanupCandidate);
    const ids = new Set(candidates.map(({ id }) => id));
    for (const id of sizes.keys()) if (!ids.has(id)) sizes.delete(id);
    const next = candidates.find((view) => measured(view) === null);
    if (measuring || next === undefined || closing.signal.aborted) return;
    measuring = true;
    const key = sizeKey(next);
    void measureInstance(otrRoot, next.id, closing.signal)
      .catch(() => null)
      .then((bytes) => {
        measuring = false;
        if (closing.signal.aborted) return;
        sizes.set(next.id, { key, bytes });
        void refreshStates();
      });
  }

  function activeWorkspace(): ActiveWorkspace {
    if (location.kind !== "erp") return location;
    const own = find(location.workspaceKey);
    return { ...location, instance: own === null ? null : detailOf(own) };
  }

  function selectedErp(): LocalErp | null {
    return erps.find(({ workspaceKey }) => workspaceKey === selectedKey) ?? null;
  }

  function selectedOf(erp: LocalErp, own: TrackedInstance | null): SelectedWorkspace {
    const { workspaceKey, displayName, branch, erpType } = erp;
    const instance = own === null ? null : cardOf(detailOf(own));
    return {
      workspaceKey,
      displayName,
      branch,
      erpType,
      instance,
      dbPreflight: input.preflightOf(workspaceKey),
      environment: input.environmentOf(workspaceKey),
    };
  }

  /** main과 기능 브랜치가 갈리도록 브랜치 자리를 먼저 잡고 이름만 줄인다. */
  function baseLabel({ displayName, branch }: Pick<LocalErp, "displayName" | "branch">): string {
    const tail = branch === null ? "" : ` · ${clampText(branch, BASE_LABEL_BYTES / 2)}`;
    return `${clampText(displayName, BASE_LABEL_BYTES - Buffer.byteLength(tail, "utf8"))}${tail}`;
  }

  function sortedErps(): LocalErp[] {
    const flags = ({ workspaceKey }: LocalErp) => [
      serving(find(workspaceKey)),
      workspaceKey === location.workspaceKey,
      workspaceKey === lastChosen,
    ];
    const byFlags = (a: LocalErp, b: LocalErp) => {
      const [left, right] = [flags(a), flags(b)];
      const differs = left.findIndex((flag, at) => flag !== right[at]);
      return differs === -1 ? 0 : left[differs] ? -1 : 1;
    };
    const byName = (a: LocalErp, b: LocalErp) =>
      a.displayName.localeCompare(b.displayName) || (a.branch ?? "").localeCompare(b.branch ?? "");
    return erps.toSorted((a, b) => byFlags(a, b) || byName(a, b));
  }

  function optionOf(erp: LocalErp): WorkspaceOption {
    const own = find(erp.workspaceKey);
    const running = serving(own);
    const httpPort = running ? own.httpPort : null;
    const label = running ? `${baseLabel(erp)}${runningSuffix(own.httpPort)}` : baseLabel(erp);
    return { workspaceKey: erp.workspaceKey, erpType: erp.erpType, label, displayName: erp.displayName, branch: erp.branch, running, httpPort };
  }

  function laterOf({ project, displayName, branch }: LaterErp): UnsupportedWorkspace {
    return { project, label: baseLabel({ displayName, branch }), reason: UNSUPPORTED_PROJECTS[project] ?? "아직 지원하지 않음" };
  }

  function wantCheck(kind: Recheck, asked: boolean): void {
    recheck = { kind: recheck?.kind === "force" ? "force" : kind, asked: asked || (recheck?.asked ?? false) };
  }

  function diagnoseIfWanted(): void {
    const chosen = selectedErp();
    if (recheck === null || chosen === null || (!recheck.asked && visiblePanels.size === 0)) return;
    input.diagnose(chosen, recheck.kind);
    recheck = null;
  }

  function choose(workspaceKey: string | null, keep: boolean): void {
    if (selectedKey !== workspaceKey) {
      selectionGeneration++;
      input.selectionChanged(workspaceKey);
      wantCheck("check", false);
    }
    selectedKey = workspaceKey;
    if (keep && workspaceKey !== null) rememberChoice(workspaceKey);
  }

  function rememberChoice(workspaceKey: string): void {
    lastChosen = workspaceKey;
    saving = saving.then(async () => {
      while (!closing.signal.aborted && lastChosen !== null && storedChoice !== lastChosen) {
        const target = lastChosen;
        try {
          await input.remember(target);
          storedChoice = target;
        } catch (error) {
          log(`고른 작업트리를 기억하지 못했습니다: ${String(error)}`);
          return;
        }
      }
    });
  }

  function settleSelection(): void {
    const listed = (key: string | null) => key !== null && erps.some(({ workspaceKey }) => workspaceKey === key);
    const moved = focusMoved;
    focusMoved = false;
    if (moved && location.kind === "erp" && listed(location.workspaceKey)) return choose(location.workspaceKey, true);
    if (listed(lastChosen)) return choose(lastChosen, false);
    const sorted = sortedErps();
    const firstServing = sorted.find(({ workspaceKey }) => serving(find(workspaceKey)));
    if (firstServing !== undefined) return choose(firstServing.workspaceKey, false);
    if (listed(selectedKey)) return;
    choose(sorted[0]?.workspaceKey ?? null, false);
  }

  function find(workspaceKey: string): TrackedInstance | null {
    return instances.find((view) => view.workspaceKey === workspaceKey) ?? null;
  }

  function noteFocus(workspaceId: string | null): void {
    if (focusedId !== workspaceId) focusGeneration++;
    focusedId = workspaceId;
  }

  function workspaceOf(scope: Scope): Workspace | null {
    if (scope === "active") return location.kind === "erp" ? location : null;
    return selectedErp();
  }

  function takeTicket(scope: Scope): Ticket {
    const focusTaken = focusGeneration;
    const selectionTaken = selectionGeneration;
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
          holds(workspaceKey) {
            if (!confirmed || focusTaken !== focusGeneration) return false;
            if (scope === "active") return location.workspaceKey === workspaceKey;
            return selectionTaken === selectionGeneration && selectedKey === workspaceKey;
          },
        };
      },
    };
  }

  async function locate(): Promise<void> {
    relocate = false;
    let contextGeneration: number | null = null;
    const located = await locateWorkspaces(host, (workspaceId) => {
      noteFocus(workspaceId);
      contextGeneration = focusGeneration;
    });
    if (located.contextError !== null) log(`활성 워크트리를 읽지 못했습니다: ${String(located.contextError)}`);
    if (located.listError !== null) log(`작업공간 목록을 읽지 못했습니다: ${String(located.listError)}`);
    ({ active: location, erps, later, truncated: workspacesTruncated } = located);
    workspacesError = located.listError === null ? null : LIST_FAILED;
    if (contextGeneration === null || located.listError !== null) return;
    if (appliedFocusGeneration !== contextGeneration) focusMoved = true;
    appliedFocusGeneration = contextGeneration;
  }

  function unverified(view: TrackedInstance): TrackedInstance {
    return { ...view, stateReadable: false, transitioning: false, openableUrl: null, cleanupCandidate: false, sizeBytes: null, sizeUnknown: false };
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
      .map((view) => ({ ...view, sizeBytes: sizeOf(view), sizeUnknown: sizeUnknownOf(view) }))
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
    // 가림 목록이 바뀌면 이전 진단은 버려졌으므로(db-preview) 보이는 패널은 이번 갱신에서 다시 진단한다.
    if (input.refreshing?.() === true) wantCheck("check", false);
    if (relocate) await locate();
    await readInstances();
    if (closing.signal.aborted) return snapshot;
    settleSelection();
    diagnoseIfWanted();
    snapshot = compose();
    watchTransitions();
    measureNext();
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

  async function selectWorkspace(workspaceKey: string): Promise<RunnerSnapshot | null> {
    await refreshWorkspaceAndStates();
    if (!erps.some((erp) => erp.workspaceKey === workspaceKey)) return null;
    choose(workspaceKey, true);
    wantCheck("check", true);
    return refreshStates();
  }

  return {
    refreshStates,
    refreshWorkspaceAndStates,
    refreshAndRecheck() {
      wantCheck("force", true);
      return refreshWorkspaceAndStates();
    },
    recheckWhenVisible() {
      wantCheck("check", false);
      return refreshStates();
    },
    inspectOnDisk,
    find,
    sizeOf,
    sizeUnknownOf,
    selectWorkspace,
    workspaceOf,
    noteFocus,
    takeTicket,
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
      if (visible && !before) {
        wantCheck("check", false);
        void refreshWorkspaceAndStates();
      } else if (timer !== null) schedule();
    },
    dispose() {
      closing.abort();
      clock.clearTimeout(timer);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}
