import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import type { Disposable, OrcaWorkerApi } from "orca/worker";
import { childEnv, type Env } from "./adapter/child-env.ts";
import { isRegularFile, locateCli, type CliLocation } from "./adapter/cli-locator.ts";
import { findOrcaExe } from "./adapter/orca-exe.ts";
import { createRunnerClient, prodFingerprintSources, type Spawn } from "./adapter/runner-client.ts";
import { createActions, type Actions } from "./actions.ts";
import { markProdFingerprintsUnpublished, prodAllowlistView, prodFingerprints, writeProdFingerprints } from "./db-lines.ts";
import { createDbPreview, type DbPreview } from "./db-preview.ts";
import { createMonitor, type Clock, type Monitor } from "./monitor.ts";
import { createNoticeMemory } from "./notice-memory.ts";
import { createPanelOpener, type OrcaResult } from "./open-panel.ts";
import { PROD_FINGERPRINTS_FILE, TOOL_KEYS, type ErpType, type ToolKey } from "./contract.ts";
import { maskDeep, maskText, NO_MASK, outputMaskValues, setDisplayMask, type MaskValues } from "./output-mask.ts";
import { PROJECTS, perProject, type Project } from "./projects.ts";
import type { ActionReply, LegacyMigrationView, ProdSecretsView, RunnerSnapshot } from "./protocol.ts";
import { createSettingsStore, type LoadedSettings, type RawSettings } from "./settings-store.ts";
import { overlappingHttpPortProjects, portOverlapWarningText } from "./settings-format.ts";
import { otrHome } from "./state-reader.ts";
import { createStatusBar } from "./status-bar.ts";

export type RunOrca = (file: string, args: readonly string[], env: Record<string, string>) => Promise<OrcaResult>;

export interface WorkerDeps {
  clock: Clock;
  env: Env;
  home: string;
  execPath: string;
  spawn: Spawn;
  runOrca: RunOrca;
}

const ORCA_TIMEOUT_MS = 10_000;
const SELECTED_KEY = "selectedWorkspaceKey";
/** 운영 지문을 쓰지 못했을 때 다시 쓰는 간격 */
const RETRY_PUBLISH_MS = 30_000;

const REAL_DEPS: WorkerDeps = {
  clock: {
    now: () => Date.now(),
    setTimeout: (run, ms) => setTimeout(run, ms).unref(),
    clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
  },
  env: process.env,
  home: homedir(),
  execPath: process.execPath,
  spawn,
  runOrca: (file, args, env) =>
    new Promise((resolve) => {
      const options = { env, cwd: homedir(), timeout: ORCA_TIMEOUT_MS, shell: false, windowsHide: true } as const;
      execFile(file, [...args], options, (error, stdout) => resolve({ ok: error === null, stdout }));
    }),
};

let deps = REAL_DEPS;

export function setWorkerDeps(next: Partial<WorkerDeps>): void {
  deps = { ...REAL_DEPS, ...next };
}

export function resetWorkerDeps(): void {
  deps = REAL_DEPS;
}

/** 한 프로젝트의 설정. 대상 작업트리의 프로젝트 것만 CLI에 넘긴다. */
interface ProjectState {
  /** CLI가 검증한다. 틀린 값을 여기서 버리면 CLI가 config.json이나 탐지 결과로 조용히 넘어간다. */
  toolPaths: Record<ToolKey, string>;
  /** 사용자 지정 HTTP 포트 대역. CLI가 검증하며 빈 문자열은 프로젝트 기본 대역이다. */
  httpPortRange: string;
  /**
   * 설정의 운영 접속에 그 프로젝트 보관함의 비밀번호를 붙인 목록(settings-store.ts). 운영 기동을 확인한 start·restart에만
   * CLI에 넘기고, 다른 명령에는 모든 프로젝트 지문의 합집합만 넘긴다.
   */
  prodDatabases: string;
  prodSecrets: ProdSecretsView;
}

interface Settings {
  cliPath: string;
  nodePath: string;
  pollIntervalSeconds: number;
  projects: Record<Project, ProjectState>;
  /** 형식 검사와 상관없이 모은 운영 계정·비밀번호(모든 프로젝트). 출력 가림에만 쓴다. */
  maskSecrets: string[];
  legacy: LegacyMigrationView;
  /** 아직 옮기지 못한 예전 운영 접속 칸. 지문과 호스트 가림에만 쓴다. */
  legacyProd: string;
  /** 읽은 적 있는 예전 개발 DB 허용 목록 글. 호스트 가림에만 쓴다. */
  legacyDevText: string;
}

const NO_TOOL_PATHS = Object.fromEntries(TOOL_KEYS.map((key) => [key, ""])) as Record<ToolKey, string>;

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const rawText = (value: unknown) => (typeof value === "string" ? value : "");

const NO_SECRETS: ProdSecretsView = { protection: "unknown", saved: [], blocked: null };

const EMPTY_PROJECT: ProjectState = { toolPaths: NO_TOOL_PATHS, httpPortRange: "", prodDatabases: "", prodSecrets: NO_SECRETS };

function settingsOf(values: RawSettings, { projects, maskSecrets, legacy, legacyProd, legacyDevText }: Omit<LoadedSettings, "values">): Settings {
  const seconds = typeof values.pollIntervalSeconds === "number" ? values.pollIntervalSeconds : 10;
  return {
    cliPath: text(values.cliPath),
    nodePath: text(values.nodePath),
    pollIntervalSeconds: Math.min(120, Math.max(5, seconds)),
    projects: perProject((project) => {
      const loaded = projects[project];
      return {
        toolPaths: Object.fromEntries(TOOL_KEYS.map((key) => [key, text(loaded.values[key])])) as Record<ToolKey, string>,
        httpPortRange: rawText(loaded.values.httpPortRange),
        prodDatabases: loaded.prodDatabases,
        prodSecrets: loaded.prodSecrets,
      };
    }),
    maskSecrets,
    legacy,
    legacyProd,
    legacyDevText,
  };
}

/** 모든 프로젝트(예전 칸 포함) 운영 접속이 비었는지. 비면 운영 DB를 알아볼 기준이 없다. 형식이 틀린 글은 비지 않은 것으로 본다. */
const prodListEmpty = (settings: Settings) => prodFingerprintSources(settings).every(({ text }) => prodFingerprints([text]) === "");

/** monitor가 만든 snapshot(가림·전송량 맞춤을 마친 것)인지. 요청 응답에서 다시 가리지 않는다. */
function isFittedSnapshot(value: unknown): value is RunnerSnapshot {
  return typeof value === "object" && value !== null && "workspaces" in value && "updatedAt" in value && "totals" in value;
}

/**
 * 그 프로젝트의 doctor 결과를 바꾸는 설정. 운영 목록은 모든 프로젝트 지문의 합집합으로 doctor 판정에 들어가므로
 * 어느 프로젝트의 운영 접속이 바뀌어도 다시 진단한다.
 */
const diagnosisKey = (settings: Settings, project: ErpType) =>
  JSON.stringify([settings.projects[project].toolPaths, settings.projects[project].httpPortRange, prodFingerprintSources(settings)]);
const allDiagnosisKeys = (settings: Settings) => JSON.stringify(PROJECTS.map((project) => diagnosisKey(settings, project)));

async function readRemembered(orca: OrcaWorkerApi, log: (message: string) => void): Promise<string | null> {
  try {
    const value = await orca.storage.get(SELECTED_KEY);
    return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : null;
  } catch (error) {
    log(`마지막으로 고른 작업트리를 읽지 못했습니다: ${String(error)}`);
    return null;
  }
}

interface Session {
  actions: Actions;
  preview: DbPreview;
  monitor: Monitor;
  disposables: Disposable[];
}

let session: Session | null = null;

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const { clock, env, home, execPath, spawn, runOrca } = deps;
  let settings: Settings = {
    cliPath: "",
    nodePath: "",
    pollIntervalSeconds: 10,
    projects: perProject(() => EMPTY_PROJECT),
    maskSecrets: [],
    legacy: { pending: [], conflicts: [], error: null },
    legacyProd: "",
    legacyDevText: "",
  };
  const locate = (): CliLocation =>
    locateCli({ ...settings, workerUrl: import.meta.url, env, isRegularFile });
  const otrRoot = otrHome(env, home);
  /**
   * worker가 직접 내보내는 표시 문자열의 마지막 관문(output-mask.ts). 패널 이벤트·요청 응답, 명령 결과, 상태바,
   * worker 로그가 모두 여기를 지난다. 실행 인자·토큰·식별자는 가리지 않고 표시용 사본만 가린다.
   */
  // 가림 목록은 설정을 읽을 때와 상태 갱신을 시작할 때 한 번씩 만들고, 그 사이에는 같은 목록을 쓴다(파일 재조회 없음).
  let currentMask: MaskValues = NO_MASK;
  const refreshMask = (): boolean => {
    const next = outputMaskValues({
      legacyDevDatabases: settings.legacyDevText,
      prodDatabases: prodFingerprintSources(settings).map(({ text }) => text).join("\n"),
      otrRoot,
      extraSecrets: settings.maskSecrets,
    });
    const changed = JSON.stringify(next) !== JSON.stringify(currentMask);
    currentMask = next;
    return changed;
  };
  const maskValues = () => currentMask;
  const shown = <T>(value: T): T => maskDeep(value, maskValues());
  setDisplayMask(maskValues);
  const log = (message: string) => orca.log(maskText(message, maskValues()));
  /**
   * 요청 응답의 마지막 가림. monitor가 가리고 전송량을 맞춘 snapshot은 이벤트와 같은 것을 그대로 돌려준다
   * (다시 가리면 크기가 달라질 수 있다). 그 밖의 응답(ActionReply·운영 확인)만 여기서 가린다.
   */
  const handle: typeof orca.panels.handle = (name, handler) =>
    orca.panels.handle(name, (async (input: never, context: never) => {
      const result = await (handler as (input: never, context: never) => unknown)(input, context);
      return isFittedSnapshot(result) ? result : shown(result);
    }) as typeof handler);
  const register = (name: string, run: () => unknown) =>
    orca.commands.register(name, async () => shown(await run()) as never);
  const statusBar = createStatusBar(orca.host);
  let posted = "";

  /**
   * 설정을 읽을 때마다 운영 지문 파일을 맞춘다. 몇 번 다시 해도 못 쓰면, 그 설정으로는 CLI를 직접 부른 실행이
   * 이전 지문을 읽을 수 있으므로 플러그인도 DB 정책 명령을 보내지 않고 이유를 알린다.
   * 그 뒤로는 게시될 때까지 주기적으로 다시 써서, 권한이 돌아오면 설정을 다시 저장하지 않아도 지문을 맞춘다.
   */
  let unpublished: string | null = null;
  let retryTimer: unknown = null;
  function publishFingerprints(): void {
    if (retryTimer !== null) clock.clearTimeout(retryTimer);
    retryTimer = null;
    unpublished = null;
    for (let attempt = 1; ; attempt++) {
      try {
        writeProdFingerprints(otrRoot, prodFingerprintSources(settings).map(({ text }) => text));
        return;
      } catch (error) {
        if (attempt < 3) {
          // 다른 프로세스가 잠깐 열어 둔 경우를 넘기려고 조금 기다렸다 다시 한다.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * attempt);
          continue;
        }
        unpublished = `운영 DB 지문 파일(${PROD_FINGERPRINTS_FILE})을 쓰지 못해 기동·재시작·동기화·DB 점검을 보내지 않습니다. OTR_HOME 폴더 권한을 확인하세요. 플러그인이 ${RETRY_PUBLISH_MS / 1000}초마다 다시 씁니다.`;
        log(`운영 DB 지문 파일을 쓰지 못했습니다: ${String(error)}`);
        try {
          markProdFingerprintsUnpublished(otrRoot);
        } catch (marking) {
          log(`운영 DB 지문 파일에 게시 실패도 표시하지 못했습니다: ${String(marking)}`);
        }
        retryTimer = clock.setTimeout(() => {
          retryTimer = null;
          publishFingerprints();
          // 게시에 성공하면 진단 캐시 키(게시 실패 여부 포함)가 바뀌어 쓰기 오류로 끝난 사전 진단을 버린다.
          // 보이는 패널은 바로 doctor를 다시 돌리고, 닫힌 패널은 다음에 열 때 돌린다.
          if (unpublished === null) void monitor.recheckWhenVisible();
        }, RETRY_PUBLISH_MS);
        return;
      }
    }
  }

  const notices = createNoticeMemory(orca.storage, log);
  const store = createSettingsStore({
    orca,
    now: () => clock.now(),
    log,
    announce: (armed, panelId) => {
      try {
        orca.panels.post("runner.settingsArmed", shown(armed), { panel: panelId });
      } catch (error) {
        log(`패널에 설정 저장 확인을 보내지 못했습니다: ${String(error)}`);
      }
    },
    saved: async () => {
      await loadSettings();
      await monitor.refreshAndRecheck();
    },
  });

  async function loadSettings(): Promise<void> {
    const loaded = await store.load();
    settings = settingsOf(loaded.values, loaded);
    // 설정을 읽는 경로에서 가림 목록이 먼저 바뀌어도 재진단 요청을 잃지 않는다(상태 갱신 경로와 같이).
    const maskChanged = refreshMask();
    publishFingerprints();
    if (maskChanged) void monitor.recheckWhenVisible();
  }

  /** monitor가 가린 뒤 전송량에 맞춘 snapshot이다. */
  async function publish(snapshot: RunnerSnapshot): Promise<void> {
    const { updatedAt: _updatedAt, ...content } = snapshot;
    const key = JSON.stringify(content);
    if (key !== posted) {
      try {
        orca.panels.post("runner.changed", snapshot);
        posted = key;
      } catch (error) {
        log(`패널에 상태를 보내지 못했습니다: ${String(error)}`);
      }
    }
    await statusBar.show(snapshot);
  }

  const client = createRunnerClient({
    locate,
    spawn,
    env,
    home,
    otrRoot,
    settings: () => settings,
    clock,
    policyBlocked: () => unpublished,
  });
  const preview = createDbPreview({
    client,
    otrRoot,
    // 가림 목록도 진단 키에 넣는다. 팀 파일에 호스트가 더해지면 이전 doctor의 표시 문자열을 버리고 다시 진단한다.
    settingsKey: (project) => JSON.stringify([diagnosisKey(settings, project), unpublished !== null, currentMask]),
    preflightChanged: () => void monitor.refreshStates(),
    prodListEmpty: () => prodListEmpty(settings),
    portOverlapWarnings: (project) => {
      const rawByProject = perProject((entry) => settings.projects[entry].httpPortRange);
      const warning = portOverlapWarningText(overlappingHttpPortProjects(project, rawByProject));
      return warning === null ? [] : [warning];
    },
  });
  const actions = createActions({
    client,
    refreshStates: () => monitor.refreshStates(),
    refreshWorkspaceAndStates: () => monitor.refreshWorkspaceAndStates(),
    inspectOnDisk: (id) => monitor.inspectOnDisk(id),
    find: (workspaceKey) => monitor.find(workspaceKey),
    sizeOf: (view) => monitor.sizeOf(view),
    sizeUnknownOf: (view) => monitor.sizeUnknownOf(view),
    workspaceOf: (scope) => monitor.workspaceOf(scope),
    takeTicket: (scope) => monitor.takeTicket(scope),
    selectWorkspace: (workspaceKey) => monitor.selectWorkspace(workspaceKey),
    now: () => clock.now(),
    timers: clock,
    prodDatabases: (project) => settings.projects[project].prodDatabases,
    prodBlocked: (project) => settings.projects[project].prodSecrets.blocked?.message ?? null,
    contextResources: (workspaceKey) => preview.resourcesOf(workspaceKey),
    recheck: (workspace) => preview.recheck(workspace),
    knownHosts: () => currentMask.hosts,
    announceProd: (armed) => {
      try {
        orca.panels.post("runner.prodArmed", shown(armed));
      } catch (error) {
        log(`패널에 운영 기동 확인을 보내지 못했습니다: ${String(error)}`);
      }
    },
    announceRemove: (armed, panelId) => {
      try {
        orca.panels.post("runner.removeArmed", shown(armed), { panel: panelId });
      } catch (error) {
        log(`패널에 인스턴스 정리 확인을 보내지 못했습니다: ${String(error)}`);
      }
    },
  });
  const monitor = createMonitor({
    host: orca.host,
    clock,
    otrRoot,
    pollSeconds: () => settings.pollIntervalSeconds,
    cliError: () => {
      const location = locate();
      return location.ok ? null : location.message;
    },
    activity: actions.activity,
    publish,
    shown,
    refreshing: refreshMask,
    log,
    remembered: await readRemembered(orca, log),
    remember: (workspaceKey) => orca.storage.set(SELECTED_KEY, workspaceKey),
    prodAllowlist: (project) => prodAllowlistView(settings.projects[project].prodDatabases, currentMask.hosts),
    prodSecrets: (project) => settings.projects[project].prodSecrets,
    legacy: () => settings.legacy,
    dbGuard: () => ({ prodListEmpty: prodListEmpty(settings) }),
    preflightOf: (workspaceKey) => preview.preflightOf(workspaceKey),
    environmentOf: (workspaceKey) => preview.environmentOf(workspaceKey),
    diagnose: (workspace, kind) => (kind === "force" ? preview.recheck(workspace) : preview.check(workspace)),
    selectionChanged: (workspaceKey) => preview.retargetWithoutDiagnosis(workspaceKey),
  });

  const openPanel = createPanelOpener({
    findOrca: () => findOrcaExe({ env, home, execPath, isRegularFile }),
    run: (file, args) => runOrca(file, args, childEnv(env, home)),
  });
  const relocate = async () => {
    await monitor.refreshWorkspaceAndStates();
  };
  session = {
    actions,
    preview,
    monitor,
    disposables: [
      { dispose: () => retryTimer !== null && clock.clearTimeout(retryTimer) },
      handle("runner.snapshot", (input) => {
        // 패널을 다시 열 때(opened)는 지난 명령 안내를 지운다. 그 밖의 조회는 안내를 그대로 둔다.
        if (typeof input === "object" && input !== null && (input as { opened?: unknown }).opened === true) {
          actions.clearNotices();
          return monitor.refreshStates();
        }
        return monitor.settledSnapshot();
      }),
      handle("runner.refresh", () => {
        actions.clearNotices();
        return monitor.refreshAndRecheck();
      }),
      handle("runner.dismissNotice", async (input): Promise<RunnerSnapshot | ActionReply> =>
        actions.dismissNotice(input) ? monitor.refreshStates() : { ok: false, code: "NOT_FOUND", message: "이미 사라진 안내입니다." },
      ),
      handle("runner.selectWorkspace", (input) => actions.selectWorkspace(input)),
      handle("runner.start", (input) => actions.start(input)),
      handle("runner.restart", (input) => actions.restart(input)),
      handle("runner.armProd", (input) => actions.armProd(input)),
      handle("runner.sync", (input) => actions.sync(input)),
      handle("runner.stop", (input) => actions.stop(input)),
      handle("runner.armRemove", (input, { panel }) => actions.armRemove(input, panel.id)),
      handle("runner.remove", (input, { panel }) => actions.remove(input, panel.id)),
      handle("runner.armSettings", (input, { panel }) => store.arm(input, panel.id)),
      handle("runner.saveSettings", (input, { panel }) => store.save(input, panel.id)),
      handle("runner.importSettings", (input, { panel }) => store.importSettings(input, panel.id)),
      handle("runner.hideNotices", (input) => notices.hide(input)),
      handle("runner.visibility", ({ visible }, { panel }) => {
        monitor.setVisible(panel.id, visible === true);
        return null;
      }),
      register("openPanel", openPanel),
      register("startCurrent", () => actions.runCurrent("start")),
      register("startDebugCurrent", () => actions.runCurrent("startDebug")),
      register("stopCurrent", () => actions.runCurrent("stop")),
      register("restartCurrent", () => actions.runCurrent("restart")),
      register("refresh", async () => {
        const { totals } = await monitor.refreshWorkspaceAndStates();
        return `Tomcat 실행 중 ${totals.active}개`;
      }),
      orca.events.on("workspace.changed", ({ context }) => {
        monitor.noteFocus(context?.workspaceId ?? null);
        return relocate();
      }),
      orca.events.on("workspace.created", relocate),
      orca.events.on("workspace.removed", relocate),
      orca.settings.onDidChange(async () => {
        const before = allDiagnosisKeys(settings);
        try {
          await loadSettings();
        } catch (error) {
          log(`바뀐 설정을 읽지 못해 지난 설정을 그대로 씁니다: ${String(error)}`);
          return;
        }
        await (allDiagnosisKeys(settings) === before ? monitor.refreshStates() : monitor.refreshAndRecheck());
      }),
    ],
  };

  await loadSettings();
  await monitor.refreshWorkspaceAndStates();
}

export function deactivate(): void {
  setDisplayMask(() => NO_MASK);
  session?.actions.dispose();
  session?.preview.dispose();
  session?.monitor.dispose();
  for (const disposable of session?.disposables ?? []) disposable.dispose();
  session = null;
}
