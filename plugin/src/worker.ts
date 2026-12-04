import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import type { Disposable, OrcaWorkerApi } from "orca/worker";
import { childEnv, type Env } from "./adapter/child-env.ts";
import { isRegularFile, locateCli, type CliLocation } from "./adapter/cli-locator.ts";
import { findOrcaExe } from "./adapter/orca-exe.ts";
import { createRunnerClient, type Spawn } from "./adapter/runner-client.ts";
import { createActions, type Actions } from "./actions.ts";
import { createMonitor, type Clock, type Monitor } from "./monitor.ts";
import { createPanelOpener, type OrcaResult } from "./open-panel.ts";
import type { RunnerSnapshot } from "./protocol.ts";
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

interface Settings {
  cliPath: string;
  nodePath: string;
  pollIntervalSeconds: number;
}

async function readSettings(orca: OrcaWorkerApi): Promise<Settings> {
  const { cliPath, nodePath, pollIntervalSeconds } = await orca.settings.get();
  const seconds = typeof pollIntervalSeconds === "number" ? pollIntervalSeconds : 10;
  return {
    cliPath: typeof cliPath === "string" ? cliPath.trim() : "",
    nodePath: typeof nodePath === "string" ? nodePath.trim() : "",
    pollIntervalSeconds: Math.min(120, Math.max(5, seconds)),
  };
}

interface Session {
  actions: Actions;
  monitor: Monitor;
  disposables: Disposable[];
}

let session: Session | null = null;

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const { clock, env, home, execPath, spawn, runOrca } = deps;
  let settings: Settings = { cliPath: "", nodePath: "", pollIntervalSeconds: 10 };
  const locate = (): CliLocation =>
    locateCli({ ...settings, workerUrl: import.meta.url, env, isRegularFile });
  const otrRoot = otrHome(env, home);
  const statusBar = createStatusBar(orca.host);
  let posted = "";

  async function publish(snapshot: RunnerSnapshot): Promise<void> {
    const { updatedAt: _updatedAt, ...content } = snapshot;
    const key = JSON.stringify(content);
    if (key !== posted) {
      try {
        orca.panels.post("runner.changed", snapshot);
        posted = key;
      } catch (error) {
        orca.log(`패널에 상태를 보내지 못했습니다: ${String(error)}`);
      }
    }
    await statusBar.show(snapshot);
  }

  const actions = createActions({
    client: createRunnerClient({ locate, spawn, env, home, otrRoot }),
    refreshStates: () => monitor.refreshStates(),
    refreshWorkspaceAndStates: () => monitor.refreshWorkspaceAndStates(),
    inspectOnDisk: (id) => monitor.inspectOnDisk(id),
    find: (workspaceKey) => monitor.find(workspaceKey),
    takeFocusTicket: () => monitor.takeFocusTicket(),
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
    log: (message) => orca.log(message),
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
    monitor,
    disposables: [
      orca.panels.handle("runner.snapshot", () => monitor.settledSnapshot()),
      orca.panels.handle("runner.refresh", () => monitor.refreshWorkspaceAndStates()),
      orca.panels.handle("runner.start", (input) => actions.start(input)),
      orca.panels.handle("runner.restart", (input) => actions.restart(input)),
      orca.panels.handle("runner.sync", (input) => actions.sync(input)),
      orca.panels.handle("runner.stop", (input) => actions.stop(input)),
      orca.panels.handle("runner.visibility", ({ visible }, { panel }) => {
        monitor.setVisible(panel.id, visible === true);
        return null;
      }),
      orca.commands.register("openPanel", openPanel),
      orca.commands.register("startCurrent", () => actions.runCurrent("start")),
      orca.commands.register("startDebugCurrent", () => actions.runCurrent("startDebug")),
      orca.commands.register("stopCurrent", () => actions.runCurrent("stop")),
      orca.commands.register("restartCurrent", () => actions.runCurrent("restart")),
      orca.commands.register("refresh", async () => {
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
        settings = await readSettings(orca);
        await monitor.refreshStates();
      }),
    ],
  };

  settings = await readSettings(orca);
  await monitor.refreshWorkspaceAndStates();
}

export function deactivate(): void {
  session?.actions.dispose();
  session?.monitor.dispose();
  for (const disposable of session?.disposables ?? []) disposable.dispose();
  session = null;
}
