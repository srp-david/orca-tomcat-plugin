import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, describe, mockHost, mount, mountWorker, test, type MockHost, type TestWorker } from "orca/testing";
import { orcaArgs, runnerArgs } from "./adapter/allowlist.ts";
import { childEnv } from "./adapter/child-env.ts";
import { locateCli } from "./adapter/cli-locator.ts";
import type { InstanceState } from "./contract.ts";
import type { ActionReply, ActiveWorkspace, RunnerSnapshot } from "./protocol.ts";
import { fitSnapshot } from "./budget.ts";
import * as panel from "./panel.tsx";
import { workspaceKeyOf } from "./workspace-key.ts";
import * as main from "./worker.ts";

const WORKTREE = "C:\\work\\fake\\erp-gg";

describe("allowlist", () => {
  test("변경 명령 네 가지를 정해진 인자 배열로만 바꾼다", () => {
    assert.deepEqual(runnerArgs({ kind: "start", workspacePath: WORKTREE, debug: false }), {
      ok: true,
      args: ["start", "--workspace", WORKTREE],
    });
    assert.deepEqual(runnerArgs({ kind: "start", workspacePath: WORKTREE, debug: true }), {
      ok: true,
      args: ["start", "--workspace", WORKTREE, "--debug"],
    });
    assert.deepEqual(runnerArgs({ kind: "restart", workspacePath: WORKTREE }), {
      ok: true,
      args: ["restart", "--workspace", WORKTREE],
    });
    assert.deepEqual(runnerArgs({ kind: "sync", workspacePath: WORKTREE }), {
      ok: true,
      args: ["sync", "--workspace", WORKTREE, "--json"],
    });
    assert.deepEqual(runnerArgs({ kind: "stop", instanceId: "0123456789ab" }), {
      ok: true,
      args: ["stop", "--id", "0123456789ab", "--json"],
    });
  });

  test("목록 밖의 명령·인자 형태는 실행하지 않는다", () => {
    const rejected: unknown[] = [
      { kind: "doctor", workspacePath: WORKTREE },
      { kind: "status" },
      { kind: "toString" },
      { kind: "start", workspacePath: WORKTREE },
      { kind: "start", workspacePath: WORKTREE, debug: "15005" },
      { kind: "start", workspacePath: WORKTREE, debug: false, port: 1 },
      { kind: "restart", workspacePath: "erp-gg" },
      { kind: "restart", workspacePath: "--foreground" },
      { kind: "restart", workspacePath: "C:erp-gg" },
      { kind: "restart", workspacePath: ["C:", "work", "..", "erp-gg"].join("\\") },
      { kind: "restart", workspacePath: "C:\\work\\a\nb" },
      { kind: "restart", workspacePath: 'C:\\work\\a" --force' },
      { kind: "sync", workspacePath: "\\\\wsl.localhost\\Ubuntu\\erp-gg" },
      { kind: "stop", instanceId: "0123456789AB" },
      { kind: "stop", instanceId: "--force" },
      { kind: "stop", instanceId: "0123456789ab", force: true },
      null,
      ["start"],
    ];
    for (const command of rejected) {
      assert.equal(runnerArgs(command as never).ok, false, JSON.stringify(command));
    }
  });

  test("orca는 플러그인 목록 조회와 자기 패널 열기만 부른다", () => {
    assert.deepEqual(orcaArgs({ kind: "plugin.list" }), { ok: true, args: ["plugin", "list", "--json"] });
    assert.deepEqual(orcaArgs({ kind: "plugin.open", key: "local.tomcat-runner" }), {
      ok: true,
      args: ["plugin", "open", "local.tomcat-runner", "--panel", "runner", "--json"],
    });
    for (const key of ["local.bot-board", "--help.tomcat-runner", "local.tomcat-runner --approve", "tomcat-runner"]) {
      assert.equal(orcaArgs({ kind: "plugin.open", key }).ok, false, key);
    }
    assert.equal(orcaArgs({ kind: "plugin.dev.load" } as never).ok, false);
  });
});

describe("child-env", () => {
  test("Orca와 Electron이 넣은 변수를 대소문자와 관계없이 지운다", () => {
    const env = childEnv(
      {
        ELECTRON_RUN_AS_NODE: "1",
        Orca_Environment: "x",
        ORCA_PAIRING_CODE: "x",
        node_options: "--inspect",
        PATH: "C:\\bin",
        EMPTY: undefined,
      },
      "C:\\fake\\home",
    );
    assert.deepEqual(env, {
      PATH: "C:\\bin",
      USERPROFILE: "C:\\fake\\home",
      APPDATA: "C:\\fake\\home\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\fake\\home\\AppData\\Local",
    });
  });

  test("이미 있는 Windows 폴더 변수는 바꾸지 않는다", () => {
    const source = { UserProfile: "D:\\u", AppData: "D:\\r", LocalAppData: "D:\\l", OTR_HOME: "D:\\otr" };
    assert.deepEqual(childEnv(source, "C:\\fake\\home"), source);
  });
});

describe("cli-locator", () => {
  const workerUrl = "file:///C:/fake/otr/plugin/src/worker.ts";
  const bundledCli = "C:\\fake\\otr\\bin\\orca-tomcat-runner.mjs";
  const programNode = "C:\\Program Files\\nodejs\\node.exe";
  const locate = (files: string[], settings: { cliPath?: string; nodePath?: string } = {}, env = {}) =>
    locateCli({
      cliPath: settings.cliPath ?? "",
      nodePath: settings.nodePath ?? "",
      workerUrl,
      env,
      isRegularFile: (file) => files.includes(file),
    });

  test("설정이 비어 있으면 플러그인 루트 옆 bin의 CLI를 쓴다", () => {
    assert.deepEqual(locate([bundledCli, programNode]), { ok: true, node: programNode, cli: bundledCli });
  });

  test("cliPath를 지정했으면 그 파일만 보고, 없으면 폴백하지 않는다", () => {
    const chosen = "D:\\tools\\orca-tomcat-runner.mjs";
    assert.deepEqual(locate([bundledCli, programNode, chosen], { cliPath: chosen }), {
      ok: true,
      node: programNode,
      cli: chosen,
    });
    for (const cliPath of [chosen, "orca-tomcat-runner.mjs", "D:\\tools\\other.mjs", "\\\\host\\s\\orca-tomcat-runner.mjs"]) {
      const result = locate([bundledCli, programNode, "orca-tomcat-runner.mjs", "D:\\tools\\other.mjs"], { cliPath });
      assert.equal(result.ok, false, cliPath);
      assert.equal(!result.ok && result.code, "CLI_NOT_FOUND");
    }
  });

  test("CLI가 없으면 CLI_NOT_FOUND다", () => {
    const result = locate([programNode]);
    assert.equal(!result.ok && result.code, "CLI_NOT_FOUND");
  });

  test("node.exe는 설정, PATH, 기본 설치 폴더 순서로 찾는다", () => {
    const pathNode = "E:\\node\\node.exe";
    const setNode = "D:\\node24\\node.exe";
    const env = { Path: `relative;"E:\\node";C:\\other` };
    const all = [bundledCli, programNode, pathNode, setNode, "relative\\node.exe"];
    const nodeOf = (result: ReturnType<typeof locate>) => (result.ok ? result.node : result.code);
    assert.equal(nodeOf(locate(all, { nodePath: setNode }, env)), setNode);
    assert.equal(nodeOf(locate(all, {}, env)), pathNode);
    assert.equal(nodeOf(locate([bundledCli, programNode], {}, env)), programNode);
    assert.equal(nodeOf(locate([bundledCli], {}, env)), "NODE_NOT_FOUND");
  });

  test("node.exe 자리에 Orca.exe를 쓰지 않고 잘못된 nodePath에서 폴백하지 않는다", () => {
    const orcaExe = "C:\\fake\\Orca\\Orca.exe";
    for (const nodePath of [orcaExe, "node.exe", "D:\\missing\\node.exe"]) {
      const result = locate([bundledCli, programNode, orcaExe, "node.exe"], { nodePath });
      assert.equal(!result.ok && result.code, "NODE_NOT_FOUND", nodePath);
    }
    const onlyOrca = locate([bundledCli, orcaExe], {}, { PATH: "C:\\fake\\Orca" });
    assert.equal(!onlyOrca.ok && onlyOrca.code, "NODE_NOT_FOUND");
  });
});

const DEAD_PID = 99_999_996;
const ID = "0123456789ab";
const UUID = "00000000-0000-4000-8000-000000000001";
const OTHER_UUID = "00000000-0000-4000-8000-000000000002";

interface SpawnCall {
  file: string;
  args: string[];
  options: Record<string, unknown>;
  child: FakeChild;
}

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  unreferenced = false;
  killed = false;
  unref() {
    this.unreferenced = true;
  }
  kill() {
    this.killed = true;
    return true;
  }
}

class FakeClock {
  time = Date.parse("2026-01-01T00:00:00.000Z");
  private timers = new Map<number, { at: number; run: () => void }>();
  private next = 1;
  now = () => this.time;
  setTimeout = (run: () => void, ms: number) => {
    this.timers.set(this.next, { at: this.time + ms, run });
    return this.next++;
  };
  clearTimeout = (id: unknown) => {
    this.timers.delete(id as number);
  };
  delays = () => [...this.timers.values()].map(({ at }) => at - this.time);
  advance(ms: number) {
    this.time += ms;
    for (const [id, timer] of [...this.timers]) {
      if (timer.at > this.time || !this.timers.delete(id)) continue;
      timer.run();
    }
  }
}

interface Row {
  id: string;
  kind: "worktree" | "folder";
  name: string;
  path: string;
  branch: string | null;
  hostId: string | null;
}

class Gate {
  readonly held = Promise.withResolvers<void>();
  private readonly released = Promise.withResolvers<void>();
  private seen = 0;
  constructor(private readonly passing: number) {}
  async pass(): Promise<void> {
    if (this.seen++ !== this.passing) return;
    this.held.resolve();
    await this.released.promise;
  }
  release(): void {
    this.released.resolve();
  }
}

class Harness {
  readonly root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "otr-plugin-")));
  otrHome = path.join(this.root, "otr");
  readonly clock = new FakeClock();
  readonly spawned: SpawnCall[] = [];
  readonly orcaCalls: { file: string; args: readonly string[]; env: Record<string, string> }[] = [];
  orcaAnswer: (args: readonly string[]) => { ok: boolean; stdout: string } = () => ({ ok: false, stdout: "" });
  rows: Row[] = [];
  truncated = false;
  focused: string | null = null;
  settings: Record<string, string | number> = {};
  host!: MockHost;
  worker!: TestWorker;
  realSpawn = false;
  failingPosts = 0;
  contextFails = false;
  env: Record<string, string> | null = null;
  private servers: http.Server[] = [];
  private probeGate: Gate | null = null;
  private contextGate: Gate | null = null;

  holdOneProbeAfter(passing: number): Gate {
    this.probeGate = new Gate(passing);
    return this.probeGate;
  }

  holdNextContext(): Gate {
    this.contextGate = new Gate(0);
    return this.contextGate;
  }

  constructor() {
    fs.mkdirSync(path.join(this.root, "home"));
    this.settings = { cliPath: this.file("tools", "orca-tomcat-runner.mjs"), nodePath: this.file("tools", "node.exe") };
  }

  file(...parts: string[]): string {
    const target = path.join(this.root, ...parts);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (!fs.existsSync(target)) fs.writeFileSync(target, "");
    return target;
  }

  erpWorktree(name: string, project = "erp-gg"): string {
    const dir = path.join(this.root, name);
    this.file(name, "src", "main", "webapp", "WEB-INF", "web.xml");
    this.file(name, "gradle", "wrapper", "gradle-wrapper.jar");
    fs.writeFileSync(path.join(dir, "settings.gradle"), `rootProject.name = '${project}'\n`);
    return dir;
  }

  addWorkspace(dir: string, extra: Partial<Row> = {}): string {
    const id = extra.id ?? `ws-${this.rows.length + 1}`;
    this.rows.push({ id, kind: "worktree", name: path.basename(dir), path: dir, branch: "main", hostId: "local", ...extra });
    return id;
  }

  state(workspacePath: string, patch: Partial<InstanceState> = {}): InstanceState {
    const id = patch.id ?? ID;
    const instanceDir = path.join(this.otrHome, "instances", id);
    const port = patch.ports?.http ?? 18080;
    return {
      schemaVersion: 1,
      id,
      instanceUuid: UUID,
      erpType: "erp-gg",
      workspacePath,
      instanceDir,
      status: "stopped",
      phase: "idle",
      pid: null,
      processCreatedAt: null,
      ports: { http: port, shutdown: 18500, jdwp: null },
      url: `http://127.0.0.1:${port}/hypertexERP/`,
      sessionCookieName: `JSESSIONID_${id}`,
      dbSummary: [{ name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" }],
      webReady: false,
      dbConnectivity: "unverified",
      logs: {
        stdout: path.join(instanceDir, "logs", "stdout.log"),
        stderr: path.join(instanceDir, "logs", "stderr.log"),
        catalina: path.join(instanceDir, "logs", "catalina.log"),
        build: path.join(instanceDir, "logs", "build.log"),
      },
      updatedAt: new Date(this.clock.time).toISOString(),
      lastError: null,
      ...patch,
    };
  }

  writeState(state: InstanceState): InstanceState {
    const dir = path.join(this.otrHome, "instances", state.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
    return state;
  }

  async running(workspacePath: string, patch: Partial<InstanceState> = {}): Promise<InstanceState> {
    const body = "probe-body";
    const uuid = patch.instanceUuid ?? UUID;
    const server = http.createServer((request, response) => {
      const found = request.url === `/hypertexERP/.otr-${uuid}.txt`;
      const answer = () => response.writeHead(found ? 200 : 404).end(found ? body : "");
      void (this.probeGate?.pass() ?? Promise.resolve()).then(answer);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    this.servers.push(server);
    const { port } = server.address() as { port: number };
    const id = patch.id ?? ID;
    fs.writeFileSync(this.file("otr", "instances", id, "app", `.otr-${uuid}.txt`), body);
    return this.writeState(
      this.state(workspacePath, {
        status: "running",
        phase: "ready",
        pid: process.pid,
        webReady: true,
        ...patch,
        ports: { http: port, shutdown: 18500, jdwp: patch.ports?.jdwp ?? null },
        url: `http://127.0.0.1:${port}/hypertexERP/`,
      }),
    );
  }

  async closeServers(): Promise<void> {
    for (const server of this.servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  beforeNextContext: (() => void) | null = null;

  context() {
    this.beforeNextContext?.();
    this.beforeNextContext = null;
    if (this.focused === null) return null;
    const row = this.rows.find(({ id }) => id === this.focused);
    return { workspaceId: this.focused, branch: row?.branch ?? "main", displayName: row?.name ?? "unlisted", terminals: [] };
  }

  /** Orca 1.4.288은 경로가 1,024자를 넘는 행을 빼고 truncated로 답한다. */
  list() {
    const workspaces = this.rows.filter((row) => row.path.length <= 1_024);
    return { workspaces, truncated: this.truncated || workspaces.length < this.rows.length };
  }

  async start(): Promise<TestWorker> {
    main.setWorkerDeps({
      clock: this.clock,
      env: this.env ?? { OTR_HOME: this.otrHome, ELECTRON_RUN_AS_NODE: "1", PATH: "" },
      home: path.join(this.root, "home"),
      execPath: path.join(this.root, "Orca", "Orca.exe"),
      spawn: (file, args, options) => {
        if (this.realSpawn) return spawn(file, args, options);
        const child = new FakeChild();
        this.spawned.push({ file, args: [...args], options: { ...options }, child });
        return child as never;
      },
      runOrca: async (file, args, env) => {
        this.orcaCalls.push({ file, args, env });
        return this.orcaAnswer(args);
      },
    });
    this.host = mockHost({
      settings: this.settings,
      results: {
        "workspace.readContext": async () => {
          if (this.contextFails) throw new Error("readContext failed");
          await this.contextGate?.pass();
          return this.context();
        },
        "workspace.list": () => this.list(),
      },
    });
    const failable: typeof main = {
      ...main,
      default: (orca) =>
        main.default({
          ...orca,
          panels: {
            ...orca.panels,
            post: (event: string, payload: unknown) => {
              if (this.failingPosts-- > 0) throw new Error("post refused");
              orca.panels.post(event as "runner.changed", payload as RunnerSnapshot);
            },
          } as typeof orca.panels,
        }),
    };
    this.worker = await mountWorker(failable, { host: this.host });
    return this.worker;
  }

  snapshot(): Promise<RunnerSnapshot> {
    return this.worker.request("runner.snapshot");
  }

  async active(): Promise<ActiveWorkspace> {
    return (await this.worker.request("runner.refresh")).active;
  }

  async focus(id: string | null): Promise<void> {
    this.focused = id;
    await this.worker.emit("workspace.changed", { context: this.context() });
  }

  statusBar(): { text: string; tone: string; tooltip: string }[] {
    return this.host.callsOf("statusBar.update").map((params) => {
      const { text, tone, tooltip } = params as { text: string; tone: string; tooltip: string };
      return { text, tone, tooltip };
    });
  }

  async close(): Promise<void> {
    await this.closeServers();
    await this.worker?.deactivate();
    main.resetWorkerDeps();
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 5 });
  }
}

let open: Harness[] = [];
function harness(): Harness {
  const created = new Harness();
  open.push(created);
  return created;
}
afterEach(async () => {
  for (const created of open.splice(0)) await created.close();
});

describe("활성 워크트리", () => {
  test("로컬 erp-gg 워크트리를 workspace.list의 경로로 찾고 state.json과 정규화 경로로 맞춘다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(`${dir.toUpperCase()}\\`, { branch: "feat/x", name: "erp-gg" });
    h.writeState(h.state(dir.toLowerCase()));
    await h.start();
    const { active } = await h.snapshot();
    assert.equal(active.kind, "erp");
    assert.equal(active.branch, "feat/x");
    assert.equal(active.erpType, "erp-gg");
    assert.equal(active.workspacePath?.toLowerCase(), dir.toLowerCase());
    assert.equal(active.instance?.id, ID);
    assert.deepEqual(h.worker.refusals, []);
  });

  test("아직 지원하지 않는 ERP와 일반 폴더는 non-erp다", async () => {
    const h = harness();
    const plain = path.join(h.root, "plain");
    fs.mkdirSync(plain);
    h.addWorkspace(h.erpWorktree("fac", "erp-ggfac"), { id: "fac" });
    h.addWorkspace(plain, { id: "plain" });
    await h.start();
    for (const id of ["fac", "plain"]) {
      await h.focus(id);
      const { active } = await h.snapshot();
      assert.equal(active.kind, "non-erp", id);
      assert.equal(active.instance, null);
    }
  });

  test("원격·WSL은 remote이고 hostId가 null이면 로컬 폴더만 로컬로 본다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.addWorkspace(dir, { id: "ssh", hostId: "ssh:fake" });
    h.addWorkspace(dir, { id: "runtime", hostId: "runtime:fake" });
    h.addWorkspace("\\\\wsl.localhost\\Ubuntu\\home\\fake\\erp-gg", { id: "wsl" });
    h.addWorkspace("/home/fake/erp-gg", { id: "posix", hostId: null, kind: "folder" });
    h.addWorkspace(dir, { id: "null-worktree", hostId: null });
    h.addWorkspace(dir, { id: "null-folder", hostId: null, kind: "folder" });
    await h.start();
    const kinds: Record<string, string> = {};
    for (const { id } of h.rows) {
      await h.focus(id);
      kinds[id] = (await h.snapshot()).active.kind;
    }
    assert.deepEqual(kinds, {
      ssh: "remote",
      runtime: "remote",
      wsl: "remote",
      posix: "remote",
      "null-worktree": "remote",
      "null-folder": "erp",
    });
  });

  test("잘린 목록에 없거나 여러 개와 맞거나 포커스가 없으면 추측하지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.addWorkspace(dir, { id: "dup" });
    h.addWorkspace(h.erpWorktree("other"), { id: "dup" });
    h.truncated = true;
    h.focused = "unlisted";
    await h.start();
    assert.equal((await h.snapshot()).active.kind, "truncated");
    h.truncated = false;
    assert.equal((await h.active()).kind, "none");
    h.focused = "dup";
    assert.equal((await h.active()).kind, "none");
    h.focused = null;
    assert.equal((await h.active()).kind, "none");
  });
});

describe("state.json 조회", () => {
  test("생존 여부와 이번 기동의 응답을 확인해 상태를 정한다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    const missing = path.join(h.root, "deleted");
    const up = await h.running(dir);
    const states: Record<string, Partial<InstanceState>> = {
      aaaaaaaaaaaa: { status: "running", phase: "ready", pid: DEAD_PID, webReady: true },
      bbbbbbbbbbbb: { status: "running", phase: "ready", pid: process.pid, webReady: true, ports: { http: 1, shutdown: 2, jdwp: null } },
      cccccccccccc: { status: "starting", phase: "building" },
      dddddddddddd: { status: "starting", phase: "building", updatedAt: "2025-12-31T23:00:00.000Z" },
      eeeeeeeeeeee: { status: "failed", phase: "health", pid: process.pid },
      ffffffffffff: { status: "stale", phase: "ready", pid: process.pid },
    };
    for (const [id, patch] of Object.entries(states)) h.writeState(h.state(id === "eeeeeeeeeeee" ? missing : dir, { id, ...patch }));
    await h.start();
    const snapshot = await h.snapshot();
    const seen = Object.fromEntries(snapshot.instances.map((view) => [view.id, [view.status, view.alive, view.openableUrl]]));
    assert.deepEqual(seen, {
      [ID]: ["running", true, up.url],
      aaaaaaaaaaaa: ["stale", false, null],
      bbbbbbbbbbbb: ["degraded", true, null],
      cccccccccccc: ["starting", false, null],
      dddddddddddd: ["stale", false, null],
      eeeeeeeeeeee: ["failed", true, null],
      ffffffffffff: ["stale", false, null],
    });
    assert.deepEqual(
      snapshot.instances.filter((view) => view.workspaceMissing).map((view) => view.id),
      ["eeeeeeeeeeee"],
    );
  });

  test("JVM이 뜬 기동은 CLI의 최대 준비 시간까지 starting으로 두고 그 뒤에는 확인 불가로 본다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    const minutesAgo = (minutes: number) => new Date(h.clock.time - minutes * 60_000).toISOString();
    const health = { status: "starting", phase: "health", pid: process.pid } as const;
    h.writeState(h.state(dir, { id: "aaaaaaaaaaaa", ...health, updatedAt: minutesAgo(59) }));
    h.writeState(h.state(dir, { id: "bbbbbbbbbbbb", ...health, updatedAt: minutesAgo(70) }));
    await h.start();
    const seen = (await h.snapshot()).instances.map((view) => [view.id, view.status, view.transitioning]);
    assert.deepEqual(seen.sort(), [
      ["aaaaaaaaaaaa", "starting", true],
      ["bbbbbbbbbbbb", "unknown", false],
    ]);
  });

  test("같은 포트에서 다른 기동이 답하면 URL을 열 수 없다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    await h.running(dir);
    fs.writeFileSync(path.join(h.otrHome, "instances", ID, "app", `.otr-${UUID}.txt`), "another-body");
    await h.start();
    const [view] = (await h.snapshot()).instances;
    assert.equal(view?.status, "degraded");
    assert.equal(view?.openableUrl, null);
  });

  test("state.json의 url이 자기 포트의 ERP 컨텍스트가 아니면 열지 않는다", async () => {
    const h = harness();
    const state = await h.running(h.erpWorktree("erp-gg"));
    await h.start();
    const opened = async (url: string) => {
      h.writeState({ ...state, url });
      return (await h.worker.request("runner.refresh")).instances[0]?.openableUrl;
    };
    const origin = `http://127.0.0.1:${state.ports.http}`;
    for (const url of [
      "http://example.invalid/hypertexERP/",
      `http://127.0.0.1:${state.ports.http + 1}/hypertexERP/`,
      `${origin}/hypertexERP2/`,
      `${origin}/hypertexERP/%2e%2e/x`,
      `${origin}/hypertexERP/%2f`,
      `${origin}/hypertexERP/%5c`,
    ]) {
      assert.equal(await opened(url), null, url);
    }
    assert.equal(await opened(`${origin}/hypertexERP/`), `${origin}/hypertexERP/`);
  });

  test("계약과 맞지 않거나 폴더와 id가 다른 state.json은 건너뛰고 수만 센다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.writeState(h.state(dir));
    h.writeState({ ...h.state(dir, { id: "aaaaaaaaaaaa" }), extra: 1 } as never);
    fs.writeFileSync(h.file("otr", "instances", "bbbbbbbbbbbb", "state.json"), JSON.stringify(h.state(dir)));
    fs.writeFileSync(h.file("otr", "instances", "cccccccccccc", "state.json"), "{");
    h.file("otr", "instances", "not-an-id", "state.json");
    await h.start();
    const snapshot = await h.snapshot();
    assert.deepEqual(snapshot.instances.map(({ id }) => id), [ID]);
    assert.equal(snapshot.invalidStates, 3);
  });

  test("OTR_HOME 폴더가 아직 없어도 빈 목록을 준다", async () => {
    const h = harness();
    await h.start();
    const snapshot = await h.snapshot();
    assert.deepEqual(snapshot.instances, []);
    assert.equal(snapshot.invalidStates, 0);
  });

  test("오류와 DB 요약에 남은 접속 정보를 가린다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    const message = `failed jdbc:oracle:thin:@db.example:1521:x ${["password", "=fake-pw"].join("")} at 192.0.2.7`;
    h.focused = h.addWorkspace(dir);
    h.writeState(h.state(dir, { status: "failed", lastError: { code: "JNDI_FAILED", message } }));
    await h.start();
    const view = (await h.snapshot()).active.instance;
    assert.equal(view?.lastError?.message, "failed jdbc:*** password=*** at ***");
    assert.equal(view?.db, "HYPERTEXERP · DEV ***:1521/dev");
  });

  test("폴링은 state.json 변화를 패널에 밀어 주고 CLI를 띄우지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    h.writeState(h.state(dir));
    await h.start();
    await h.snapshot();
    for (let tick = 0; tick < 30; tick++) {
      h.clock.advance(60_000);
      await h.snapshot();
    }
    const before = h.worker.posts.length;
    await h.running(dir);
    h.clock.advance(60_000);
    await h.snapshot();
    const posts = h.worker.posts.slice(before);
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.event, "runner.changed");
    assert.equal((posts[0]?.payload as RunnerSnapshot).active.instance?.status, "running");
    assert.equal(h.spawned.length, 0);
    assert.deepEqual(h.orcaCalls, []);
  });
});

describe("폴링 간격", () => {
  test("패널이 보이면 설정 간격, 보이지 않으면 완화, 진행 중이면 1초다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.settings.pollIntervalSeconds = 12;
    await h.start();
    assert.deepEqual(h.clock.delays(), [36_000]);
    await h.worker.request("runner.visibility", { visible: true });
    await h.snapshot();
    assert.deepEqual(h.clock.delays(), [12_000]);
    await h.worker.request("runner.visibility", { visible: false });
    await h.snapshot();
    assert.deepEqual(h.clock.delays(), [36_000]);
    h.writeState(h.state(dir, { status: "starting", phase: "building" }));
    await h.worker.request("runner.refresh");
    assert.deepEqual(h.clock.delays(), [1_000]);
  });

  test("진행 중인 인스턴스의 state.json 변경은 타이머 없이도 반영한다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.writeState(h.state(dir, { status: "starting", phase: "building" }));
    await h.start();
    await h.worker.request("runner.visibility", { visible: true });
    await h.snapshot();
    const before = h.worker.posts.length;
    h.writeState(h.state(dir, { status: "starting", phase: "staging" }));
    for (let wait = 0; wait < 100 && h.worker.posts.length === before; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const last = h.worker.posts.at(-1)?.payload as RunnerSnapshot;
    assert.equal(last.instances[0]?.phase, "staging");
  });

  test("deactivate 뒤에는 타이머도 host 호출도 남지 않는다", async () => {
    const h = harness();
    h.writeState(h.state(h.erpWorktree("erp-gg"), { status: "starting", phase: "building" }));
    await h.start();
    await h.worker.deactivate();
    const calls = h.host.calls.length;
    assert.deepEqual(h.clock.delays(), []);
    h.clock.advance(600_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.host.calls.length, calls);
  });
});

describe("상태바", () => {
  test("활성 워크트리 상태와 전체 실행 수를 보여 준다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    const plain = path.join(h.root, "plain");
    fs.mkdirSync(plain);
    const erp = h.addWorkspace(dir);
    const folder = h.addWorkspace(plain);
    h.focused = erp;
    await h.start();
    const last = async () => {
      await h.worker.request("runner.refresh");
      const { text, tone } = h.statusBar().at(-1)!;
      return `${text}/${tone}`;
    };
    assert.equal(await last(), "Tomcat 중지/neutral");

    h.writeState(h.state(dir, { status: "starting", phase: "building" }));
    assert.equal(await last(), "Tomcat 기동 중…/accent");

    const state = await h.running(dir);
    const { http: port } = state.ports;
    assert.equal(await last(), `Tomcat :${port}/success`);
    h.writeState({ ...state, ports: { ...state.ports, jdwp: 15005 } });
    assert.equal(await last(), `Tomcat :${port} · dbg/success`);

    await h.running(path.join(h.root, "deleted"), { id: "aaaaaaaaaaaa", instanceUuid: OTHER_UUID });
    assert.equal(await last(), `Tomcat :${port} · dbg (2)/success`);
    assert.match(h.statusBar().at(-1)!.tooltip, /실행 중 2개/);

    h.focused = folder;
    assert.equal(await last(), "Tomcat (2)/neutral");
    h.focused = erp;
    h.writeState(h.state(dir, { status: "failed", lastError: { code: "BUILD_FAILED", message: "컴파일 실패" } }));
    assert.equal(await last(), "Tomcat 오류 (1)/danger");
    assert.match(h.statusBar().at(-1)!.tooltip, /컴파일 실패/);
  });

  test("표시가 같으면 다시 보내지 않는다", async () => {
    const h = harness();
    h.focused = h.addWorkspace(h.erpWorktree("erp-gg"));
    await h.start();
    for (let tick = 0; tick < 5; tick++) await h.worker.request("runner.refresh");
    assert.deepEqual(h.host.callsOf("statusBar.update").length, 1);
  });

  test("CLI를 찾지 못하면 중지된 워크트리에 오류를 보인다", async () => {
    const h = harness();
    h.settings.cliPath = "D:\\missing\\orca-tomcat-runner.mjs";
    h.focused = h.addWorkspace(h.erpWorktree("erp-gg"));
    await h.start();
    const { cliError } = await h.snapshot();
    assert.match(cliError ?? "", /CLI 경로/);
    assert.deepEqual(h.statusBar().map(({ text, tone }) => `${text}/${tone}`), ["Tomcat 오류/warning"]);
  });
});

async function settle(h: Harness): Promise<RunnerSnapshot> {
  await new Promise((resolve) => setImmediate(resolve));
  return h.snapshot();
}

const startOf = (workspacePath: string, debug = false) => ({ workspaceKey: workspaceKeyOf(workspacePath), debug });

const targetOf = (state: InstanceState) => ({
  workspaceKey: workspaceKeyOf(state.workspacePath),
  instanceId: state.id,
  instanceUuid: state.instanceUuid,
});

function hangulPath(h: Harness, length: number): string {
  const segments: string[] = [];
  let left = length - h.root.length;
  while (left > 0) {
    const taken = left > 250 ? 200 : left;
    segments.push("긴".repeat(taken - path.sep.length));
    left -= taken;
  }
  return path.join(...segments);
}

function envelope(command: "stop" | "sync", data: unknown): string {
  return JSON.stringify({ schemaVersion: 1, ok: true, command, data });
}

describe("기동과 재시작", () => {
  test("start는 바로 actionId로 답하고 CLI를 파이프 없이 분리해 띄운다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    await h.start();
    const reply = await h.worker.request("runner.start", startOf(dir));
    assert.equal(reply.ok, true);
    assert.equal(h.spawned.length, 1);
    const { file, args, options, child } = h.spawned[0]!;
    assert.equal(file, h.settings.nodePath);
    assert.deepEqual(args, [h.settings.cliPath, "start", "--workspace", dir]);
    assert.equal(options.detached, true);
    assert.equal(options.stdio, "ignore");
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal((options.env as Record<string, string>).ELECTRON_RUN_AS_NODE, undefined);
    assert.equal((options.env as Record<string, string>).OTR_HOME, h.otrHome);
    assert.equal(child.unreferenced, true);

    const snapshot = await settle(h);
    assert.deepEqual(snapshot.pending, [
      { actionId: reply.ok ? reply.actionId : "", kind: "start", workspaceKey: workspaceKeyOf(dir) },
    ]);
    assert.equal(h.statusBar().at(-1)?.text, "Tomcat 기동 중…");
    assert.deepEqual(h.clock.delays(), [1_000]);
  });

  test("기동 중에는 state.json의 단계를 따라가고 CLI가 끝나면 감시를 멈춘다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    await h.snapshot();
    h.writeState(h.state(dir, { status: "starting", phase: "building" }));
    h.clock.advance(1_000);
    assert.equal((await h.snapshot()).active.instance?.phase, "building");
    await h.running(dir);
    h.spawned[0]!.child.emit("close", 0);
    const done = await settle(h);
    assert.deepEqual(done.pending, []);
    assert.deepEqual(done.notices, []);
    assert.equal(done.active.instance?.status, "running");
    assert.equal(h.clock.delays().includes(1_000), false);
    assert.equal(h.spawned.length, 1);
  });

  test("CLI가 state.json을 남기지 못하고 실패하면 원인을 확인할 방법을 알린다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    h.spawned[0]!.child.emit("close", 1);
    const [notice] = (await settle(h)).notices;
    assert.equal(notice?.tone, "danger");
    assert.ok(notice?.message.includes(`orca-tomcat-runner doctor --workspace "${dir}"`), notice?.message);
    assert.equal(h.statusBar().at(-1)?.text, "Tomcat 오류");
  });

  test("기동 실패 안내는 긴 경로를 줄여서 명령에 넣지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree(hangulPath(h, 574));
    assert.equal(dir.length, 574);
    assert.ok(Buffer.byteLength(dir, "utf8") > 1_024);
    h.focused = h.addWorkspace(dir);
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    h.spawned[0]!.child.emit("close", 1);
    const [notice] = (await settle(h)).notices;
    assert.equal(notice?.tone, "danger");
    assert.equal(/--workspace|…/.test(notice?.message ?? ""), false);
    assert.match(notice?.message ?? "", /해당 워크트리의 터미널에서 orca-tomcat-runner doctor로 원인을 확인하세요/);
  });

  test("실패가 state.json에 남았으면 그 오류만 보인다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    h.writeState(
      h.state(dir, { instanceUuid: OTHER_UUID, status: "failed", phase: "building", lastError: { code: "BUILD_FAILED", message: "빌드 실패" } }),
    );
    h.spawned[0]!.child.emit("close", 1);
    const snapshot = await settle(h);
    assert.deepEqual(snapshot.notices, []);
    assert.equal(snapshot.active.instance?.lastError?.code, "BUILD_FAILED");
  });

  test("node를 띄우지 못하면 진행 중으로 남기지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    h.spawned[0]!.child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    const snapshot = await settle(h);
    assert.deepEqual(snapshot.pending, []);
    assert.match(snapshot.notices[0]?.message ?? "", /ENOENT/);
  });

  test("디버그 기동은 --debug를, 재시작은 대상 확인 뒤 restart를 띄운다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    const other = h.erpWorktree("other");
    h.focused = h.addWorkspace(dir);
    h.addWorkspace(other, { id: "other" });
    await h.start();
    await h.worker.request("runner.start", startOf(dir, true));
    assert.deepEqual(h.spawned[0]?.args.slice(1), ["start", "--workspace", dir, "--debug"]);
    await h.focus("other");
    const state = await h.running(other, { id: "aaaaaaaaaaaa" });
    const reply = await h.worker.request("runner.restart", targetOf(state));
    assert.equal(reply.ok, true);
    assert.deepEqual(h.spawned[1]?.args.slice(1), ["restart", "--workspace", other]);
    assert.equal(h.spawned[1]?.options.stdio, "ignore");
  });

  test("같은 워크트리의 명령이 끝나기 전에는 다음 명령을 받지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    await h.start();
    const replies = await Promise.all([
      h.worker.request("runner.start", startOf(dir)),
      h.worker.request("runner.start", startOf(dir, true)),
    ]);
    assert.deepEqual(replies.map((reply) => (reply.ok ? "ok" : reply.code)), ["ok", "BUSY"]);
    assert.equal(h.spawned.length, 1);
  });

  test("이미 실행 중이거나 활성 워크트리가 아니면 기동하지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    const other = h.erpWorktree("other");
    const plain = path.join(h.root, "plain");
    fs.mkdirSync(plain);
    h.focused = h.addWorkspace(dir);
    h.addWorkspace(plain, { id: "plain" });
    h.addWorkspace(dir, { id: "ssh", hostId: "ssh:fake" });
    await h.running(dir);
    await h.start();
    const start = async (workspacePath: string) => {
      const reply = await h.worker.request("runner.start", startOf(workspacePath));
      return reply.ok ? "ok" : reply.code;
    };
    assert.equal(await start(dir), "NOT_AVAILABLE");
    assert.equal(await start(other), "STALE_TARGET");
    h.focused = "plain";
    assert.equal(await start(plain), "STALE_TARGET");
    h.focused = "ssh";
    assert.equal(await start(dir), "STALE_TARGET");
    assert.equal(h.spawned.length, 0);
  });

  test("CLI를 찾지 못하면 실행하지 않고 이유를 답한다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.settings.cliPath = "D:\\missing\\orca-tomcat-runner.mjs";
    h.focused = h.addWorkspace(dir);
    await h.start();
    const reply = await h.worker.request("runner.start", startOf(dir));
    assert.equal(!reply.ok && reply.code, "CLI_NOT_FOUND");
    assert.equal(h.spawned.length, 0);
  });
});

describe("오래된 액션 차단", () => {
  test("패널이 보던 기동과 지금 기동이 다르면 stop·restart·sync를 거부한다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    const state = await h.running(dir);
    await h.start();
    const target = targetOf(state);
    h.writeState({ ...state, instanceUuid: OTHER_UUID });
    const stale = [
      target,
      { ...target, instanceUuid: OTHER_UUID, instanceId: "ffffffffffff" },
      { ...target, instanceUuid: OTHER_UUID, workspaceKey: workspaceKeyOf(path.join(h.root, "elsewhere")) },
    ];
    for (const input of stale) {
      for (const reply of [
        await h.worker.request("runner.stop", { ...input, from: "list" }),
        await h.worker.request("runner.restart", input),
        await h.worker.request("runner.sync", input),
      ]) {
        assert.equal(!reply.ok && reply.code, "STALE_TARGET");
      }
    }
    assert.equal(h.spawned.length, 0);
  });

  test("카드에서 누른 명령은 워크트리를 바꾼 뒤에는 거부한다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    const other = h.erpWorktree("other");
    h.focused = h.addWorkspace(dir);
    const next = h.addWorkspace(other);
    const state = await h.running(dir);
    await h.start();
    h.focused = next;
    const target = targetOf(state);
    for (const reply of [
      await h.worker.request("runner.stop", { ...target, from: "card" }),
      await h.worker.request("runner.restart", target),
      await h.worker.request("runner.sync", target),
    ]) {
      assert.equal(!reply.ok && reply.code, "STALE_TARGET");
    }
    assert.equal(h.spawned.length, 0);
    const listed = await h.worker.request("runner.stop", { ...target, from: "list" });
    assert.equal(listed.ok, true);
  });

  test("모양이 틀린 요청은 실행하지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    const state = await h.running(dir);
    await h.start();
    const request = h.worker.request as (name: string, input: unknown) => Promise<{ ok: boolean; code: string }>;
    for (const [name, input] of [
      ["runner.start", { workspaceKey: workspaceKeyOf(dir) }],
      ["runner.start", null],
      ["runner.stop", targetOf(state)],
      ["runner.stop", { from: "list", workspaceKey: workspaceKeyOf(dir) }],
      ["runner.restart", { ...targetOf(state), instanceId: 1 }],
      ["runner.sync", "x"],
    ] as const) {
      const reply = await request(name, input);
      assert.equal(reply.ok, false, name);
      assert.equal(reply.code, "INVALID_INPUT", name);
    }
    assert.equal(h.spawned.length, 0);
  });
});

describe("조회 실패 격리", () => {
  /** state.json 자리에 폴더를 두면 읽기가 EISDIR로 실패한다. */
  function breakState(h: Harness, id: string): void {
    const file = path.join(h.otrHome, "instances", id, "state.json");
    fs.rmSync(file, { force: true });
    fs.mkdirSync(file, { recursive: true });
  }

  async function replies(h: Harness, state: InstanceState): Promise<string[]> {
    const target = targetOf(state);
    const answers = [
      await h.worker.request("runner.stop", { ...target, from: "list" }),
      await h.worker.request("runner.restart", target),
      await h.worker.request("runner.sync", target),
    ];
    return answers.map((reply) => (reply.ok ? "ok" : reply.code));
  }

  test("다른 인스턴스를 읽지 못해도 바뀐 UUID를 알아채 stale 명령을 막는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    const state = await h.running(dir);
    h.writeState(h.state(path.join(h.root, "other"), { id: "aaaaaaaaaaaa" }));
    await h.start();
    await h.snapshot();

    h.writeState({ ...state, instanceUuid: OTHER_UUID });
    breakState(h, "aaaaaaaaaaaa");
    assert.deepEqual(await replies(h, state), ["STALE_TARGET", "STALE_TARGET", "STALE_TARGET"]);
    assert.equal(h.spawned.length, 0);

    const snapshot = await h.worker.request("runner.refresh");
    assert.equal(snapshot.active.instance?.instanceUuid, OTHER_UUID);
    assert.match(snapshot.readError ?? "", /1개.*EISDIR/);
    const broken = snapshot.instances.find(({ id }) => id === "aaaaaaaaaaaa");
    assert.equal(broken?.stateReadable, false);
  });

  test("대상 자체를 읽지 못하거나 계약과 맞지 않으면 거부하고 조회 오류를 드러낸다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    const state = await h.running(dir);
    await h.start();
    await h.snapshot();

    breakState(h, ID);
    assert.deepEqual(await replies(h, state), ["STATE_UNREADABLE", "STATE_UNREADABLE", "STATE_UNREADABLE"]);
    const unreadable = await h.snapshot();
    assert.match(unreadable.readError ?? "", /EISDIR/);
    assert.equal(unreadable.active.instance?.stateReadable, false);
    assert.equal(unreadable.active.instance?.openableUrl, null);
    assert.match(h.statusBar().at(-1)!.tooltip, /읽지 못/);
    const start = await h.worker.request("runner.start", startOf(dir));
    assert.equal(!start.ok && start.code, "NOT_AVAILABLE");

    fs.rmdirSync(path.join(h.otrHome, "instances", ID, "state.json"));
    fs.writeFileSync(path.join(h.otrHome, "instances", ID, "state.json"), "{");
    assert.deepEqual(await replies(h, state), ["STATE_UNREADABLE", "STATE_UNREADABLE", "STATE_UNREADABLE"]);
    assert.equal((await h.snapshot()).invalidStates, 1);
    assert.equal(h.spawned.length, 0);

    h.writeState(state);
    const reply = await h.worker.request("runner.stop", { ...targetOf(state), from: "card" });
    assert.equal(reply.ok, true);
    assert.equal((await h.snapshot()).readError, null);
  });

  test("확인 파일을 읽지 못해도 그 인스턴스만 응답 없음으로 본다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    await h.running(dir);
    const probe = path.join(h.otrHome, "instances", ID, "app", `.otr-${UUID}.txt`);
    fs.rmSync(probe);
    fs.mkdirSync(probe);
    await h.running(path.join(h.root, "other"), { id: "aaaaaaaaaaaa", instanceUuid: OTHER_UUID });
    await h.start();
    const seen = (await h.snapshot()).instances.map(({ id, status }) => [id, status]);
    assert.deepEqual(seen.sort(), [[ID, "degraded"], ["aaaaaaaaaaaa", "running"]]);
  });

  test("인스턴스 폴더 전체를 읽지 못하면 마지막 상태를 확인 안 됨으로 둔다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    const state = await h.running(dir);
    await h.start();
    await h.snapshot();
    const root = path.join(h.otrHome, "instances");
    fs.renameSync(root, `${root}-moved`);
    fs.writeFileSync(root, "");
    const snapshot = await h.worker.request("runner.refresh");
    assert.match(snapshot.readError ?? "", /ENOTDIR/);
    assert.deepEqual(snapshot.instances.map(({ id, stateReadable }) => [id, stateReadable]), [[state.id, false]]);
  });
});

describe("확인 중 포커스 전환", () => {
  async function twoWorktrees(): Promise<{ h: Harness; state: InstanceState; a: string; b: string }> {
    const h = harness();
    const dirA = h.erpWorktree("erp-a");
    const a = h.addWorkspace(dirA);
    const b = h.addWorkspace(h.erpWorktree("erp-b"));
    h.focused = a;
    const state = await h.running(dirA);
    await h.start();
    await h.snapshot();
    return { h, state, a, b };
  }

  const send = (h: Harness, kind: "stop" | "restart" | "sync", state: InstanceState): Promise<ActionReply> =>
    kind === "stop"
      ? h.worker.request("runner.stop", { ...targetOf(state), from: "card" })
      : h.worker.request(kind === "restart" ? "runner.restart" : "runner.sync", targetOf(state));

  const outcome = (reply: ActionReply) => (reply.ok ? "ok" : reply.code);

  for (const kind of ["stop", "restart", "sync"] as const) {
    test(`카드의 ${kind}는 확인을 기다리는 동안 다른 워크트리로 옮기면 실행하지 않는다`, async () => {
      const { h, state, b } = await twoWorktrees();
      const gate = h.holdOneProbeAfter(1);
      const reply = send(h, kind, state);
      await gate.held.promise;
      await h.focus(b);
      const published = h.worker.posts.at(-1)?.payload as RunnerSnapshot;
      assert.equal(published.active.displayName, "erp-b");
      gate.release();
      assert.equal(outcome(await reply), "STALE_TARGET");
      assert.equal(h.spawned.length, 0);
    });

    test(`카드의 ${kind}는 다른 워크트리에 갔다가 돌아와도 실행하지 않는다`, async () => {
      const { h, state, a, b } = await twoWorktrees();
      const gate = h.holdOneProbeAfter(1);
      const reply = send(h, kind, state);
      await gate.held.promise;
      await h.focus(b);
      await h.focus(a);
      gate.release();
      assert.equal(outcome(await reply), "STALE_TARGET");
      assert.equal(h.spawned.length, 0);
    });

    test(`카드의 ${kind}는 이벤트가 아직 오지 않은 전환도 실행 직전에 알아챈다`, async () => {
      const { h, state, b } = await twoWorktrees();
      const gate = h.holdOneProbeAfter(1);
      const reply = send(h, kind, state);
      await gate.held.promise;
      h.focused = b;
      gate.release();
      assert.equal(outcome(await reply), "STALE_TARGET");
      assert.equal(h.spawned.length, 0);
    });

    test(`카드의 ${kind}는 같은 워크트리의 터미널만 바뀌면 그대로 실행한다`, async () => {
      const { h, state, a } = await twoWorktrees();
      const gate = h.holdOneProbeAfter(1);
      const reply = send(h, kind, state);
      await gate.held.promise;
      await h.focus(a);
      gate.release();
      assert.equal(outcome(await reply), "ok");
      assert.equal(h.spawned.length, 1);
    });
  }

  test("확인이 끝난 뒤 실행 직전에 기동이 바뀌어도 실행하지 않는다", async () => {
    const { h, state } = await twoWorktrees();
    const gate = h.holdOneProbeAfter(1);
    const reply = send(h, "sync", state);
    await gate.held.promise;
    h.beforeNextContext = () => h.writeState({ ...state, instanceUuid: OTHER_UUID });
    gate.release();
    assert.equal(outcome(await reply), "STALE_TARGET");
    assert.equal(h.spawned.length, 0);
  });

  test("목록에서 지정한 중지는 포커스를 옮겨도 그 인스턴스를 멈춘다", async () => {
    const { h, state, b } = await twoWorktrees();
    const gate = h.holdOneProbeAfter(1);
    const reply = h.worker.request("runner.stop", { ...targetOf(state), from: "list" });
    await gate.held.promise;
    await h.focus(b);
    gate.release();
    assert.equal(outcome(await reply), "ok");
    assert.deepEqual(h.spawned[0]?.args.slice(1), ["stop", "--id", ID, "--json"]);
  });

  test("기동은 상태를 읽는 동안 다른 워크트리로 옮기면 실행하지 않는다", async () => {
    const { h, state, b } = await twoWorktrees();
    h.writeState({ ...state, status: "stopped", phase: "idle", pid: null, webReady: false });
    await h.running(path.join(h.root, "other"), { id: "aaaaaaaaaaaa", instanceUuid: OTHER_UUID });
    const gate = h.holdOneProbeAfter(0);
    const reply = h.worker.request("runner.start", startOf(state.workspacePath));
    await gate.held.promise;
    const moved = h.focus(b);
    gate.release();
    assert.equal(outcome(await reply), "STALE_TARGET");
    await moved;
    assert.equal(h.spawned.length, 0);
  });
});

describe("팔레트 명령의 첫 조회 중 포커스 전환", () => {
  const PALETTE = [
    { command: "startCurrent", instances: "stopped" },
    { command: "startDebugCurrent", instances: "stopped" },
    { command: "stopCurrent", instances: "running" },
    { command: "restartCurrent", instances: "running" },
  ] as const;

  async function pressed(command: string, instances: "stopped" | "running", focusUnknown = false) {
    const h = harness();
    const dirA = h.erpWorktree("erp-a");
    const dirB = h.erpWorktree("erp-b");
    const a = h.addWorkspace(dirA);
    const b = h.addWorkspace(dirB);
    h.focused = a;
    if (instances === "running") {
      await h.running(dirA);
      await h.running(dirB, { id: "aaaaaaaaaaaa", instanceUuid: OTHER_UUID });
    }
    h.contextFails = focusUnknown;
    await h.start();
    h.contextFails = false;
    const gate = h.holdNextContext();
    const message = h.worker.command(command);
    await gate.held.promise;
    return { h, a, b, gate, message };
  }

  for (const { command, instances } of PALETTE) {
    test(`${command}는 다른 워크트리로 옮기면 실행하지 않는다`, async () => {
      const { h, b, gate, message } = await pressed(command, instances);
      const moved = h.focus(b);
      gate.release();
      assert.match(String(await message), /대상이 바뀌어 실행하지 않았습니다/);
      await moved;
      assert.equal(h.spawned.length, 0);
    });

    test(`${command}는 다른 워크트리에 갔다가 돌아와도 실행하지 않는다`, async () => {
      const { h, a, b, gate, message } = await pressed(command, instances);
      const moved = [h.focus(b), h.focus(a)];
      gate.release();
      assert.match(String(await message), /대상이 바뀌어 실행하지 않았습니다/);
      await Promise.all(moved);
      assert.equal(h.spawned.length, 0);
    });

    test(`${command}는 이벤트가 아직 오지 않은 전환도 알아챈다`, async () => {
      const { h, b, gate, message } = await pressed(command, instances);
      h.focused = b;
      gate.release();
      assert.match(String(await message), /대상이 바뀌어 실행하지 않았습니다/);
      assert.equal(h.spawned.length, 0);
    });

    test(`${command}는 포커스를 아직 모를 때 누른 뒤 옮겨도 실행하지 않는다`, async () => {
      const { h, b, gate, message } = await pressed(command, instances, true);
      const moved = h.focus(b);
      gate.release();
      assert.match(String(await message), /대상이 바뀌어 실행하지 않았습니다/);
      await moved;
      assert.equal(h.spawned.length, 0);
    });

    test(`${command}는 같은 워크트리의 터미널만 바뀌면 그대로 실행한다`, async () => {
      const { h, a, gate, message } = await pressed(command, instances);
      const moved = h.focus(a);
      gate.release();
      assert.match(String(await message), /요청을 보냈습니다/);
      await moved;
      assert.equal(h.spawned.length, 1);
    });
  }
});

describe("중지와 동기화", () => {
  test("삭제된 워크트리의 인스턴스도 id로 중지하고 자동으로는 건드리지 않는다", async () => {
    const h = harness();
    const deleted = path.join(h.root, "deleted");
    const state = await h.running(deleted);
    await h.start();
    await h.worker.emit("workspace.removed", { workspaceId: "ws", kind: "worktree", path: deleted });
    const [view] = (await h.snapshot()).instances;
    assert.equal(view?.workspaceMissing, true);
    assert.equal(view?.status, "running");
    assert.equal(h.spawned.length, 0);

    const reply = await h.worker.request("runner.stop", { ...targetOf(state), from: "list" });
    assert.equal(reply.ok, true);
    const { args, options } = h.spawned[0]!;
    assert.deepEqual(args.slice(1), ["stop", "--id", ID, "--json"]);
    assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
    assert.equal(options.shell, false);
    assert.equal(options.detached, true);

    h.writeState({ ...state, status: "stopped", phase: "idle", pid: null, webReady: false });
    h.spawned[0]!.child.stdout.emit("data", Buffer.from(envelope("stop", { ...state, status: "stopped", pid: null })));
    h.spawned[0]!.child.emit("close", 0);
    const done = await settle(h);
    assert.deepEqual(done.pending, []);
    assert.deepEqual(done.notices, []);
    assert.equal(done.instances[0]?.status, "stopped");
  });

  test("CLI가 거절한 이유를 봉투에서 읽어 알린다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    const state = await h.running(dir);
    await h.start();
    await h.worker.request("runner.stop", { ...targetOf(state), from: "card" });
    const failure = JSON.stringify({
      schemaVersion: 1,
      ok: false,
      command: "stop",
      error: { code: "INSTANCE_BUSY", message: "다른 명령이 처리 중입니다." },
    });
    const bytes = Buffer.from(failure);
    h.spawned[0]!.child.stdout.emit("data", bytes.subarray(0, 90));
    h.spawned[0]!.child.stdout.emit("data", bytes.subarray(90));
    h.spawned[0]!.child.emit("close", 1);
    const { notices } = await settle(h);
    assert.deepEqual(notices.map(({ tone, message }) => [tone, message]), [["danger", "다른 명령이 처리 중입니다. (INSTANCE_BUSY)"]]);
  });

  test("동기화 결과를 알리고 다음 명령을 받으면 지운다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    const state = await h.running(dir);
    await h.start();
    await h.worker.request("runner.sync", targetOf(state));
    assert.deepEqual(h.spawned[0]?.args.slice(1), ["sync", "--workspace", dir, "--json"]);
    const data = { id: ID, instanceDir: state.instanceDir, copied: 3, skipped: 10, removed: 1 };
    h.spawned[0]!.child.stdout.emit("data", Buffer.from(envelope("sync", data)));
    h.spawned[0]!.child.emit("close", 0);
    const { notices } = await settle(h);
    assert.deepEqual(notices.map(({ tone, message }) => [tone, message]), [["success", "복사 3 · 건너뜀 10 · 정리 1"]]);
    assert.match(h.statusBar().at(-1)!.text, /^Tomcat :\d+$/);

    await h.worker.request("runner.restart", targetOf(state));
    assert.deepEqual((await h.snapshot()).notices, []);
  });

  test("봉투가 아닌 출력은 성공으로 보지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    const state = await h.running(dir);
    await h.start();
    await h.worker.request("runner.sync", targetOf(state));
    h.spawned[0]!.child.stdout.emit("data", Buffer.from(envelope("sync", null).slice(1)));
    h.spawned[0]!.child.emit("close", 0);
    assert.equal((await settle(h)).notices[0]?.tone, "danger");
  });

  test("deactivate는 진행 중인 CLI도 실행 중인 JVM도 끝내지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    const other = h.erpWorktree("other");
    h.focused = h.addWorkspace(dir);
    const state = await h.running(other, { id: "aaaaaaaaaaaa" });
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    await h.worker.request("runner.stop", { ...targetOf(state), from: "list" });
    await h.worker.deactivate();
    assert.deepEqual(h.spawned.map(({ child }) => child.killed), [false, false]);
    assert.equal(h.spawned.length, 2);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.otrHome, "instances", "aaaaaaaaaaaa", "state.json"), "utf8")).status, "running");
    const calls = h.host.calls.length;
    h.spawned[0]!.child.emit("close", 0);
    h.spawned[1]!.child.emit("close", 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.host.calls.length, calls);
    assert.deepEqual(h.clock.delays(), []);
  });
});

describe("실제 자식 프로세스", () => {
  async function withScript(h: Harness, script: string): Promise<string> {
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    h.settings.nodePath = process.execPath;
    h.settings.cliPath = h.file("real", "orca-tomcat-runner.mjs");
    h.realSpawn = true;
    fs.writeFileSync(h.settings.cliPath, script);
    return dir;
  }

  async function until(check: () => Promise<boolean> | boolean): Promise<void> {
    for (let wait = 0; wait < 250; wait++) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail("기다린 상태가 되지 않았다");
  }

  test("worker가 내려가도 기동 중인 CLI는 끝까지 실행된다", async () => {
    const h = harness();
    const mark = path.join(h.root, "finished.txt");
    const dir = await withScript(
      h,
      `import fs from "node:fs";
       console.log("x".repeat(200000)); console.error("progress");
       setTimeout(() => fs.writeFileSync(${JSON.stringify(mark)}, process.argv.slice(2).join(" ")), 700);`,
    );
    await h.start();
    const reply = await h.worker.request("runner.start", startOf(dir, true));
    assert.equal(reply.ok, true);
    await h.worker.deactivate();
    assert.equal(fs.existsSync(mark), false);
    await until(() => fs.existsSync(mark) && fs.readFileSync(mark, "utf8") !== "");
    assert.equal(fs.readFileSync(mark, "utf8"), `start --workspace ${dir} --debug`);
  });

  test("중지 결과 봉투의 한글을 그대로 읽는다", async () => {
    const h = harness();
    const dir = await withScript(
      h,
      `console.error("진행 문구");
       console.log(JSON.stringify({ schemaVersion: 1, ok: false, command: "stop", error: { code: "STOP_TIMEOUT", message: "종료되지 않았습니다." } }));
       process.exitCode = 1;`,
    );
    const state = await h.running(dir);
    await h.start();
    await h.worker.request("runner.stop", { ...targetOf(state), from: "card" });
    await until(async () => (await h.snapshot()).notices.length > 0);
    assert.equal((await h.snapshot()).notices[0]?.message, "종료되지 않았습니다. (STOP_TIMEOUT)");
  });

  test("cliPath를 비우면 이 저장소의 실제 CLI를 찾는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.file("erp-gg", "bin", "orca-tomcat-runner.mjs");
    h.settings.cliPath = "";
    h.focused = h.addWorkspace(dir);
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    const cli = h.spawned[0]!.args[0]!;
    assert.equal(cli, path.resolve(import.meta.dirname, "..", "..", "bin", "orca-tomcat-runner.mjs"));
    assert.equal(fs.statSync(cli).isFile(), true);
  });
});

describe("상태 홈", () => {
  const FILTERED = { SystemRoot: "C:\\Windows", PATH: "" };

  test("OTR_HOME이 없는 호스트 환경에서는 기본 홈을 읽고 CLI에도 같은 절대 경로를 넘긴다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.env = FILTERED;
    h.otrHome = path.join(h.root, "home", ".orca-tomcat-runner");
    h.focused = h.addWorkspace(dir);
    h.writeState(h.state(dir));
    await h.start();
    assert.equal((await h.snapshot()).active.instance?.id, ID);
    await h.worker.request("runner.start", startOf(dir));
    const env = h.spawned[0]?.options.env as Record<string, string>;
    assert.equal(env.OTR_HOME, h.otrHome);
    assert.equal(env.USERPROFILE, path.join(h.root, "home"));
  });

  test("호스트의 OTR_HOME은 이름의 대소문자와 관계없이 따르고 절대 경로 하나로 넘긴다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.env = { ...FILTERED, Otr_Home: `${h.otrHome}${path.sep}` };
    h.focused = h.addWorkspace(dir);
    h.writeState(h.state(dir));
    await h.start();
    assert.equal((await h.snapshot()).active.instance?.id, ID);
    await h.worker.request("runner.start", startOf(dir));
    const env = h.spawned[0]?.options.env as Record<string, string>;
    const homes = Object.entries(env).filter(([name]) => name.toUpperCase() === "OTR_HOME");
    assert.deepEqual(homes, [["OTR_HOME", h.otrHome]]);
  });

  test("실제 자식 프로세스도 worker가 읽는 홈을 받는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.env = FILTERED;
    h.otrHome = path.join(h.root, "home", ".orca-tomcat-runner");
    h.focused = h.addWorkspace(dir);
    h.settings.nodePath = process.execPath;
    h.settings.cliPath = h.file("real", "orca-tomcat-runner.mjs");
    h.realSpawn = true;
    const state = h.state(dir);
    fs.writeFileSync(
      h.settings.cliPath,
      `import fs from "node:fs"; import path from "node:path";
       const dir = path.join(process.env.OTR_HOME, "instances", "${ID}");
       fs.mkdirSync(dir, { recursive: true });
       fs.writeFileSync(path.join(dir, "state.json"), ${JSON.stringify(JSON.stringify(state))});`,
    );
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    for (let wait = 0; wait < 250 && (await h.snapshot()).pending.length > 0; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal((await h.worker.request("runner.refresh")).active.instance?.id, ID);
  });
});

describe("목록 한도와 전송 예산", () => {
  const PANEL_EVENT_LIMIT = 256 * 1024;
  const SNAPSHOT_BUDGET = 200 * 1024;
  const TEXT_LIMIT = 16 * 1024;
  const idAt = (at: number) => at.toString(16).padStart(12, "0");
  const uuidAt = (at: number) => `00000000-0000-4000-8000-${idAt(at)}`;
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

  function fill(h: Harness, count: number, own: string | null, patch: Partial<InstanceState> = {}): void {
    for (let at = 0; at < count; at++) {
      const workspacePath = at === 0 && own !== null ? own : path.join(h.root, `deleted-${at}`);
      h.writeState(h.state(workspacePath, { id: idAt(at), instanceUuid: uuidAt(at), status: "failed", pid: process.pid, ...patch }));
    }
  }

  for (const withCard of [true, false]) {
    for (const count of [49, 50, 51]) {
      test(`활성 카드 ${withCard ? "있음" : "없음"}, 인스턴스 ${count}개에서 전체 수와 생략 수가 맞다`, async () => {
        const h = harness();
        const dir = h.erpWorktree("erp-gg");
        if (withCard) h.focused = h.addWorkspace(dir);
        fill(h, count, withCard ? dir : null);
        await h.start();
        const snapshot = await h.snapshot();
        assert.deepEqual(snapshot.totals, { instances: count, active: count });
        assert.equal(snapshot.instances.length, Math.min(count, 50));
        if (withCard) assert.equal(snapshot.instances[0]?.workspaceKey, workspaceKeyOf(dir));
        assert.equal(h.statusBar().at(-1)?.text, withCard ? `Tomcat 오류 (${count})` : `Tomcat (${count})`);
        assert.equal(await h.worker.command("refresh"), `Tomcat 실행 중 ${count}개`);
      });
    }
  }

  test("DB 200개짜리 인스턴스 50개도 이벤트 한도 안이고 목록 행에는 요약만 있다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    const db = Array.from({ length: 200 }, (_, at) => ({ name: `가짜DB${at}`, source: "context.xml" as const, target: "DEV ***:1521/dev" }));
    fill(h, 50, dir, { dbSummary: db });
    await h.start();
    const snapshot = await h.snapshot();
    assert.equal(snapshot.instances.length, 50);
    assert.ok(bytes(snapshot) <= PANEL_EVENT_LIMIT, String(bytes(snapshot)));
    assert.ok(h.worker.posts.every(({ payload }) => bytes(payload) <= PANEL_EVENT_LIMIT));
    assert.deepEqual(Object.keys(snapshot.instances[1]!).sort(), [
      "alive",
      "displayPath",
      "httpPort",
      "id",
      "instanceUuid",
      "openableUrl",
      "phase",
      "stateReadable",
      "status",
      "transitioning",
      "workspaceKey",
      "workspaceMissing",
      "workspaceName",
    ]);
    assert.match(snapshot.active.instance?.db ?? "", /^가짜DB0 · DEV .*외 \d+건$/);
  });

  async function drawn(snapshot: RunnerSnapshot) {
    const view = await mount(panel, {
      host: mockHost({ requests: { "runner.snapshot": snapshot, "runner.refresh": snapshot, "runner.visibility": null } }),
    });
    const items = (view.find({ type: "KeyValue" })?.props.items ?? []) as { label: string; value: string | number }[];
    const result = {
      warnings: [...view.warnings],
      errors: [...view.errors],
      facts: Object.fromEntries(items.map(({ label, value }) => [label, value])),
    };
    await view.unmount();
    return result;
  }

  test("한 상태의 DB가 650개이고 오류와 경로가 길어도 카드의 접속 정보가 모두 그려진다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    const db = Array.from({ length: 650 }, (_, at) => ({ name: `가짜DB${at}`, source: "context.xml" as const, target: "DEV ***:1521/dev" }));
    const long = "가\u0001\"\\".repeat(20_000);
    const base = h.state(dir);
    h.writeState({
      ...base,
      status: "failed",
      pid: process.pid,
      dbSummary: db,
      url: `http://127.0.0.1:18080/${long}`,
      logs: { ...base.logs, stdout: `${long}\\logs\\stdout.log` },
      lastError: { code: "INTERNAL", message: long },
    });
    await h.start();
    const snapshot = await h.snapshot();
    const own = snapshot.active.instance!;
    for (const text of [own.db, own.url, own.logPath]) assert.ok(text !== "" && text.length <= 1_024, String(text.length));
    assert.ok(Buffer.byteLength(own.lastError!.message, "utf8") <= TEXT_LIMIT);
    const omitted = Number(own.db.match(/외 (\d+)건$/)?.[1]);
    assert.equal(own.db.split(", ").length + omitted, 650);

    const { warnings, errors, facts } = await drawn(snapshot);
    assert.deepEqual(warnings, []);
    assert.deepEqual(errors, []);
    assert.match(String(facts.URL), /^http:\/\/127\.0\.0\.1:18080\//);
    assert.equal(facts.HTTP, 18080);
    assert.equal(facts.PID, process.pid);
    assert.match(String(facts.DB), /외 \d+건$/);
    assert.match(String(facts["로그"]), /stdout\.log$/);
  });

  test("호스트가 목록에서 뺀 긴 경로는 대상을 추측하지 않고, 실행 중인 인스턴스는 목록에서 조회하고 중지한다", async () => {
    const h = harness();
    const dir = h.erpWorktree(hangulPath(h, 1_630));
    assert.equal(dir.length, 1_630);
    assert.ok(Buffer.byteLength(dir, "utf8") > 4_096);
    h.addWorkspace(h.erpWorktree("erp-gg"));
    h.focused = h.addWorkspace(dir);
    const state = await h.running(dir);
    await h.start();

    const snapshot = await h.snapshot();
    assert.equal(snapshot.active.kind, "truncated");
    assert.equal(snapshot.active.workspaceKey, null);
    assert.equal(snapshot.active.instance, null);
    assert.deepEqual(snapshot.totals, { instances: 1, active: 1 });
    assert.equal(snapshot.invalidStates, 0);
    assert.equal(snapshot.instances[0]?.status, "running");
    assert.equal(snapshot.instances[0]?.workspaceMissing, false);
    assert.ok(bytes(snapshot) <= SNAPSHOT_BUDGET, String(bytes(snapshot)));
    const { warnings, errors } = await drawn(snapshot);
    assert.deepEqual(warnings, []);
    assert.deepEqual(errors, []);

    for (const command of ["startCurrent", "startDebugCurrent", "stopCurrent", "restartCurrent"]) {
      assert.match(String(await h.worker.command(command)), /로컬 ERP 워크트리/);
    }
    for (const reply of [
      await h.worker.request("runner.start", startOf(dir)),
      await h.worker.request("runner.restart", targetOf(state)),
      await h.worker.request("runner.sync", targetOf(state)),
    ]) {
      assert.equal(!reply.ok && reply.code, "STALE_TARGET");
    }
    assert.equal(h.spawned.length, 0);

    const { id, instanceUuid, workspaceKey } = snapshot.instances[0]!;
    const stopped = await h.worker.request("runner.stop", { workspaceKey, instanceId: id, instanceUuid, from: "list" });
    assert.equal(stopped.ok, true);
    assert.deepEqual(h.spawned.map(({ args }) => args.slice(1)), [["stop", "--id", ID, "--json"]]);
  });

  test("호스트 한도 안의 긴 한글 경로는 활성 카드에서 판정·조회·기동·중지가 모두 된다", async () => {
    const h = harness();
    const dir = h.erpWorktree(hangulPath(h, 700));
    assert.equal(dir.length, 700);
    assert.ok(Buffer.byteLength(dir, "utf8") >= 1_800);
    h.focused = h.addWorkspace(dir);
    h.writeState(h.state(dir, { status: "stopped" }));
    await h.start();

    const stopped = await h.snapshot();
    assert.equal(stopped.active.kind, "erp");
    assert.equal(stopped.active.workspacePath, dir);
    assert.equal(stopped.active.instance?.id, ID);
    assert.deepEqual(stopped.totals, { instances: 1, active: 0 });
    assert.equal(stopped.invalidStates, 0);
    const key = stopped.active.workspaceKey ?? "";
    assert.equal((await h.worker.request("runner.start", { workspaceKey: key, debug: false })).ok, true);
    assert.deepEqual(h.spawned[0]?.args.slice(1), ["start", "--workspace", dir]);
    h.spawned[0]!.child.emit("close", 0);

    await h.running(dir);
    const running = await settle(h);
    assert.equal(running.active.instance?.status, "running");
    const row = running.instances[0]!;
    const target = { workspaceKey: row.workspaceKey, instanceId: row.id, instanceUuid: row.instanceUuid };
    assert.equal((await h.worker.request("runner.stop", { ...target, from: "card" })).ok, true);
    h.spawned[1]!.child.emit("close", 0);
    await settle(h);
    assert.equal((await h.worker.request("runner.restart", target)).ok, true);
    assert.deepEqual(h.spawned[2]?.args.slice(1), ["restart", "--workspace", dir]);

    const snapshot = await h.snapshot();
    assert.ok(bytes(snapshot) <= SNAPSHOT_BUDGET, String(bytes(snapshot)));
    const { warnings, errors, facts } = await drawn(snapshot);
    assert.deepEqual(warnings, []);
    assert.deepEqual(errors, []);
    assert.equal(facts.PID, process.pid);
  });

  test("경로가 아주 긴 인스턴스가 많아도 모두 세고 50행을 예산 안에서 그린다", async () => {
    const h = harness();
    for (let at = 0; at < 60; at++) {
      const workspacePath = `C:\\fake\\${"긴".repeat(2_000)}-${at}`;
      h.writeState(h.state(workspacePath, { id: idAt(at), instanceUuid: uuidAt(at), status: "failed", pid: process.pid }));
    }
    await h.start();
    const snapshot = await h.snapshot();
    assert.deepEqual(snapshot.totals, { instances: 60, active: 60 });
    assert.equal(snapshot.invalidStates, 0);
    assert.equal(snapshot.instances.length, 50);
    assert.equal(new Set(snapshot.instances.map(({ workspaceKey }) => workspaceKey)).size, 50);
    assert.ok(bytes(snapshot) <= SNAPSHOT_BUDGET, String(bytes(snapshot)));
    assert.deepEqual((await drawn(snapshot)).warnings, []);
  });

  test("예산이 모자라면 행을 빼고 활성 카드는 남긴다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    fill(h, 50, dir);
    await h.start();
    const snapshot = await h.snapshot();
    assert.ok(snapshot.active.kind === "erp");
    const large = {
      ...snapshot,
      active: { ...snapshot.active, workspacePath: "긴".repeat(32_767) },
    };
    const rows = snapshot.instances.map((row) => ({ ...row, openableUrl: "x".repeat(4_096) }));
    const fitted = fitSnapshot(large, rows);
    assert.ok(bytes(fitted) <= SNAPSHOT_BUDGET, String(bytes(fitted)));
    assert.ok(fitted.instances.length > 0 && fitted.instances.length < 50);
    assert.equal(fitted.instances[0]?.workspaceKey, workspaceKeyOf(dir));
    assert.equal(fitted.active.instance?.id, snapshot.active.instance?.id);
  });

  test("기동 식별자가 UUID가 아닌 상태는 계약 위반으로 센다", async () => {
    const h = harness();
    h.writeState(h.state(path.join(h.root, "x"), { instanceUuid: "x".repeat(100_000) }));
    await h.start();
    const snapshot = await h.snapshot();
    assert.deepEqual(snapshot.instances, []);
    assert.equal(snapshot.invalidStates, 1);
  });

  test("게시에 실패하면 같은 내용이라도 다음 조회에서 다시 보낸다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    await h.start();
    await h.snapshot();
    const before = h.worker.posts.length;
    h.writeState(h.state(dir, { status: "failed" }));
    h.failingPosts = 1;
    await h.worker.request("runner.refresh");
    assert.equal(h.worker.posts.length, before);
    assert.equal(h.statusBar().at(-1)?.text, "Tomcat 오류");
    await h.worker.request("runner.refresh");
    assert.equal(h.worker.posts.length, before + 1);
    await h.worker.request("runner.refresh");
    assert.equal(h.worker.posts.length, before + 1);
  });
});

describe("명령 팔레트", () => {
  test("현재 워크트리에 기동·디버그 기동·재시작·중지를 실행한다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir, { name: "erp-gg" });
    await h.start();
    assert.equal(await h.worker.command("stopCurrent"), "이 워크트리에서 기동한 Tomcat이 없습니다.");
    assert.equal(await h.worker.command("startDebugCurrent"), "erp-gg: Tomcat 기동 요청을 보냈습니다.");
    assert.match(String(await h.worker.command("startCurrent")), /아직 끝나지 않았습니다/);
    h.spawned[0]!.child.emit("close", 0);
    await h.running(dir);
    await settle(h);
    await h.worker.command("restartCurrent");
    h.spawned[1]!.child.emit("close", 0);
    await settle(h);
    await h.worker.command("stopCurrent");
    assert.deepEqual(h.spawned.map(({ args }) => args.slice(1)), [
      ["start", "--workspace", dir, "--debug"],
      ["restart", "--workspace", dir],
      ["stop", "--id", ID, "--json"],
    ]);
  });

  test("ERP 워크트리가 아니면 아무것도 실행하지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir, { hostId: "runtime:fake" });
    await h.start();
    for (const command of ["startCurrent", "startDebugCurrent", "stopCurrent", "restartCurrent"]) {
      assert.match(String(await h.worker.command(command)), /로컬 ERP 워크트리/);
    }
    assert.equal(h.spawned.length, 0);
  });

  test("refresh는 실행 중 개수를 알리고 CLI를 띄우지 않는다", async () => {
    const h = harness();
    await h.running(h.erpWorktree("erp-gg"));
    await h.start();
    assert.equal(await h.worker.command("refresh"), "Tomcat 실행 중 1개");
    assert.equal(h.spawned.length, 0);
  });
});

describe("패널 열기", () => {
  const pluginList = (keys: [string, string][]) =>
    JSON.stringify({ ok: true, result: { plugins: keys.map(([pluginKey, status]) => ({ pluginKey, status })) } });

  test("orca plugin list로 자기 키를 찾아 runner 패널을 연다", async () => {
    const h = harness();
    const exe = h.file("Orca", "resources", "bin", "orca.exe");
    h.orcaAnswer = (args) => ({
      ok: true,
      stdout:
        args[1] === "list"
          ? pluginList([["local.bot-board", "running"], ["acme.tomcat-runner", "disabled"], ["local.tomcat-runner", "running"]])
          : "{}",
    });
    await h.start();
    assert.equal(await h.worker.command("openPanel"), "Tomcat 패널을 열었습니다.");
    assert.deepEqual(h.orcaCalls.map(({ file, args }) => [file, ...args]), [
      [exe, "plugin", "list", "--json"],
      [exe, "plugin", "open", "local.tomcat-runner", "--panel", "runner", "--json"],
    ]);
    assert.equal(h.orcaCalls[0]?.env.ELECTRON_RUN_AS_NODE, undefined);
  });

  test("다시 눌러도 닫지 않고 연다", async () => {
    const h = harness();
    h.file("Orca", "resources", "bin", "orca.exe");
    h.orcaAnswer = (args) => ({ ok: true, stdout: args[1] === "list" ? pluginList([["local.tomcat-runner", "running"]]) : "{}" });
    await h.start();
    await h.worker.command("openPanel");
    await h.worker.command("openPanel");
    assert.equal(h.orcaCalls.filter(({ args }) => args[1] === "open").length, 2);
    assert.deepEqual(h.host.callsOf("commands.run"), []);
    assert.deepEqual(h.worker.refusals, []);
  });

  test("기본 설치 폴더의 orca.exe도 찾고 .cmd는 쓰지 않는다", async () => {
    const h = harness();
    h.file("Orca", "resources", "bin", "orca.cmd");
    const exe = h.file("home", "AppData", "Local", "Programs", "orca", "resources", "bin", "orca.exe");
    await h.start();
    await h.worker.command("openPanel");
    assert.equal(h.orcaCalls[0]?.file, exe);
  });

  test("orca.exe가 없으면 아무것도 실행하지 않고 안내만 한다", async () => {
    const h = harness();
    await h.start();
    assert.match(String(await h.worker.command("openPanel")), /사이드바/);
    assert.deepEqual(h.orcaCalls, []);
  });

  test("열지 못하면 안내하고 다음에는 키를 다시 찾는다", async () => {
    const h = harness();
    h.file("Orca", "resources", "bin", "orca.exe");
    h.orcaAnswer = (args) => (args[1] === "list" ? { ok: true, stdout: pluginList([["local.tomcat-runner", "idle"]]) } : { ok: false, stdout: "" });
    await h.start();
    assert.match(String(await h.worker.command("openPanel")), /사이드바/);
    h.orcaAnswer = () => ({ ok: true, stdout: "not json" });
    assert.match(String(await h.worker.command("openPanel")), /사이드바/);
    assert.deepEqual(h.orcaCalls.map(({ args }) => args[1]), ["list", "open", "list"]);
  });
});
