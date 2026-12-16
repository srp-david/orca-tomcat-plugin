import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, describe, hostError, mockHost, mount, mountWorker, test, type MockHost, type TestWorker } from "orca/testing";
import { orcaArgs, runnerArgs } from "./adapter/allowlist.ts";
import { childEnv } from "./adapter/child-env.ts";
import { locateCli } from "./adapter/cli-locator.ts";
import { createRunnerClient } from "./adapter/runner-client.ts";
import { SUCCESS_NOTICE_SECONDS, createActions, type Actions } from "./actions.ts";
import { createMonitor, type Monitor } from "./monitor.ts";
import type { DoctorEnvironment, InstanceState, ToolKey, ToolPathCheck } from "./contract.ts";
import {
  CLI_MISMATCH,
  PROD_LIST_EMPTY_WARNING,
  openableUrlOf,
  type ActionReply,
  type ActiveWorkspace,
  type ProdArmed,
  type RemoveArmed,
  type RunnerSnapshot,
  type SettingsArmed,
  type SettingsReply,
} from "./protocol.ts";
import { maskDeep } from "./output-mask.ts";
import { NOTICE_IDS, isNoticeKey, noticeKey } from "./protocol.ts";
import { createSettingsStore } from "./settings-store.ts";
import { LEGACY_PASSWORDS_KEY, PROJECTS, passwordsKey, UNSUPPORTED_PROJECTS, type Project } from "./projects.ts";

const PASSWORDS_KEY = passwordsKey("erp-gg");
import { prodTargets, stripProdPasswords } from "./settings-format.ts";
import { buildExport, importBase } from "./settings-transfer.ts";

const codeOfReply = (reply: SettingsReply) => (reply.ok ? null : reply.code);
import { fitSnapshot } from "./budget.ts";
import * as panel from "./panel.tsx";
import { workspaceKeyOf } from "./workspace-key.ts";
import * as main from "./worker.ts";
import type { OrcaWorkerApi } from "orca/worker";
import type { JsonValue } from "orca";

const WORKTREE = "C:\\work\\fake\\erp-gg";

describe("allowlist", () => {
  test("변경 명령 네 가지를 정해진 인자 배열로만 바꾼다", () => {
    assert.deepEqual(runnerArgs({ kind: "start", workspacePath: WORKTREE, debug: false, prod: false, expectInstance: null }), {
      ok: true,
      args: ["start", "--workspace", WORKTREE, "--db-lists"],
    });
    assert.deepEqual(runnerArgs({ kind: "start", workspacePath: WORKTREE, debug: true, prod: false, expectInstance: null }), {
      ok: true,
      args: ["start", "--workspace", WORKTREE, "--debug", "--db-lists"],
    });
    assert.deepEqual(runnerArgs({ kind: "restart", workspacePath: WORKTREE, instanceUuid: UUID, prod: false }), {
      ok: true,
      args: ["restart", "--workspace", WORKTREE, "--db-lists", "--instance", UUID],
    });
    assert.deepEqual(runnerArgs({ kind: "sync", workspacePath: WORKTREE }), {
      ok: true,
      args: ["sync", "--workspace", WORKTREE, "--json", "--db-lists"],
    });
    assert.deepEqual(runnerArgs({ kind: "stop", instanceId: "0123456789ab" }), {
      ok: true,
      args: ["stop", "--id", "0123456789ab", "--json"],
    });
  });

  test("DB 사전 진단은 doctor --json 하나로만 바꾼다", () => {
    assert.deepEqual(runnerArgs({ kind: "doctor", workspacePath: WORKTREE }), {
      ok: true,
      args: ["doctor", "--workspace", WORKTREE, "--json", "--db-lists"],
    });
  });

  test("목록 밖의 명령·인자 형태는 실행하지 않는다", () => {
    const rejected: unknown[] = [
      { kind: "doctor" },
      { kind: "doctor", workspacePath: "erp-gg" },
      { kind: "doctor", workspacePath: WORKTREE, json: true },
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

const NO_PATHS = { tomcatHome: "", jdk8Home: "", gradleJdkHome: "", websquareHome: "" };
const EMPTY_RUNNER_PROJECT = { toolPaths: NO_PATHS, httpPortRange: "", prodDatabases: "" };

describe("runner-client doctor", () => {
  function client(paths: Record<ToolKey, string> = NO_PATHS, env: Record<string, string> = {}) {
    const clock = new FakeClock();
    // 기동·재시작·동기화는 일회용 패널 표 파일을 OTR_HOME에 만든다. 테스트마다 임시 폴더를 쓴다.
    const otrRoot = fs.mkdtempSync(path.join(os.tmpdir(), "otr-client-"));
    const children: { args: string[]; options: Record<string, unknown>; child: FakeChild }[] = [];
    const runner = createRunnerClient({
      locate: () => ({ ok: true, node: "C:\\fake\\node.exe", cli: "C:\\fake\\orca-tomcat-runner.mjs" }),
      spawn: (_file, args, options) => {
        const child = new FakeChild();
        children.push({ args: [...args], options: { ...options }, child });
        return child as never;
      },
      env,
      home: "C:\\fake\\home",
      otrRoot,
      settings: () => ({
        projects: {
          "erp-gg": { ...EMPTY_RUNNER_PROJECT, toolPaths: paths },
          "erp-ggfac": EMPTY_RUNNER_PROJECT,
          "erp-dcode": EMPTY_RUNNER_PROJECT,
        },
      }),
      clock,
    });
    return { clock, children, runner, otrRoot };
  }

  test("doctor는 stdout만 잇고 셸 없이 띄워 결과 문서를 돌려준다", async () => {
    const { clock, children, runner } = client();
    const launched = runner.launch({ kind: "doctor", workspacePath: WORKTREE }, "erp-gg");
    assert.ok(launched.ok);
    const [{ args, options, child }] = children as [(typeof children)[number]];
    assert.deepEqual(args.slice(1), ["doctor", "--workspace", WORKTREE, "--json", "--db-lists"]);
    assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.deepEqual(clock.delays(), [10_000]);
    child.stdout.emit("data", Buffer.from(JSON.stringify({})));
    child.emit("close", 0);
    assert.deepEqual(await launched.exit, { code: 0, stdout: "{}", spawnError: null, timedOut: false });
    assert.deepEqual(clock.delays(), []);
    assert.equal(child.killed, false);
  });

  test("플러그인 경로 설정을 OTR_* 자식 환경 변수로 넘기고, 비운 설정은 빈 값으로 Orca 환경의 같은 변수를 가린다", () => {
    const tomcat = WORKTREE.replace("erp-gg", "Tomcat 7.0");
    const { children, runner, otrRoot } = client(
      { ...NO_PATHS, tomcatHome: tomcat },
      { otr_jdk8_home: "C:\\leaked\\jdk8", OTR_WEBSQUARE_HOME: "C:\\leaked\\ws", OTR_HTTP_PORT_RANGE: "9000-9010", PATH: "" },
    );
    for (const command of [
      { kind: "doctor", workspacePath: WORKTREE },
      { kind: "start", workspacePath: WORKTREE, debug: false, prod: false, expectInstance: null },
      { kind: "restart", workspacePath: WORKTREE, instanceUuid: UUID, prod: false },
      { kind: "sync", workspacePath: WORKTREE },
      { kind: "stop", instanceId: ID },
    ] as const) {
      assert.ok(runner.launch(command, "erp-gg", null, true).ok, command.kind);
    }
    for (const { args, options } of children) {
      const env = options.env as Record<string, string>;
      // 기동·재시작·동기화에는 일회용 패널 표(64자리 16진수)가 붙고, 그 밖에는 빈 값이다.
      const ticketed = ["start", "restart", "sync"].includes(args[1]!);
      assert.match(env.OTR_PANEL_LAUNCH ?? "", ticketed ? /^[0-9a-f]{64}$/ : /^$/, args[1]);
      const tools = Object.fromEntries(
        Object.entries(env)
          .filter(([name]) => /^OTR_(?!HOME$)/i.test(name))
          .map(([name, value]) => [name, name === "OTR_PANEL_LAUNCH" ? "" : value]),
      );
      assert.deepEqual(
        tools,
        {
          OTR_TOMCAT_HOME: tomcat,
          OTR_JDK8_HOME: "",
          OTR_GRADLE_JDK_HOME: "",
          OTR_WEBSQUARE_HOME: "",
          OTR_HTTP_PORT_RANGE: "",
          OTR_PANEL_LAUNCH: "",
          OTR_PROD_DATABASES: "",
          OTR_PROD_FINGERPRINTS: "",
          OTR_SETTINGS_PROJECT: "erp-gg",
        },
        args[1],
      );
      assert.equal(env.OTR_HOME, otrRoot);
      assert.equal(options.shell, false);
    }
  });

  test("패널에서 누른 기동·재시작·동기화마다 새 일회용 패널 표를 만들어 값은 자식 환경에만, 해시 이름 파일은 OTR_HOME에 두고 끝나면 지운다(팔레트 실행에는 없다)", async () => {
    const { children, runner, otrRoot } = client();
    const dir = path.join(otrRoot, "panel-launches");
    const commands = [
      { kind: "start", workspacePath: WORKTREE, debug: false, prod: false, expectInstance: null },
      { kind: "restart", workspacePath: WORKTREE, instanceUuid: UUID, prod: false },
      { kind: "sync", workspacePath: WORKTREE },
      { kind: "doctor", workspacePath: WORKTREE },
      { kind: "stop", instanceId: ID },
    ] as const;
    const exits = commands.map((command) => {
      const launched = runner.launch(command, "erp-gg", null, true);
      assert.ok(launched.ok, command.kind);
      return launched.exit;
    });
    // 패널 실행이 아니면(팔레트) 표를 만들지 않는다.
    const palette = runner.launch(commands[0], "erp-gg");
    assert.ok(palette.ok);
    assert.equal((children.at(-1)!.options.env as Record<string, string>).OTR_PANEL_LAUNCH, "");
    exits.push(palette.exit);
    const values = children.slice(0, 3).map(({ options }) => (options.env as Record<string, string>).OTR_PANEL_LAUNCH!);
    assert.equal(new Set(values).size, 3, "실행마다 다른 값이다");
    const hashes = values.map((value) => createHash("sha256").update(value).digest("hex"));
    assert.deepEqual(fs.readdirSync(dir).sort(), [...hashes].sort(), "파일 이름은 값의 해시뿐이고 값은 파일에 없다");
    for (const file of fs.readdirSync(dir)) assert.equal(fs.readFileSync(path.join(dir, file), "utf8"), "");
    for (const { child } of children) child.emit("close", 0);
    await Promise.all(exits);
    assert.deepEqual(fs.readdirSync(dir), [], "CLI가 쓰지 않은 표도 자식이 끝나면 지운다");
  });

  test("doctor가 10초 안에 끝나지 않으면 그 자식만 끝내고 타임아웃으로 답한다", async () => {
    const { clock, children, runner } = client();
    const slow = runner.launch({ kind: "doctor", workspacePath: WORKTREE }, "erp-gg");
    const start = runner.launch({ kind: "start", workspacePath: WORKTREE, debug: false, prod: false, expectInstance: null }, "erp-gg");
    assert.ok(slow.ok && start.ok);
    clock.advance(9_999);
    assert.equal(children[0]!.child.killed, false);
    clock.advance(1);
    assert.deepEqual(await slow.exit, { code: null, stdout: null, spawnError: null, timedOut: true });
    assert.deepEqual(children.map(({ child }) => child.killed), [true, false]);
    children[0]!.child.emit("close", null);
    assert.deepEqual(clock.delays(), []);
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
  readonly commandRuns: SpawnCall[] = [];
  readonly doctorRuns: SpawnCall[] = [];
  readonly orcaCalls: { file: string; args: readonly string[]; env: Record<string, string> }[] = [];
  orcaAnswer: (args: readonly string[]) => { ok: boolean; stdout: string } = () => ({ ok: false, stdout: "" });
  rows: Row[] = [];
  truncated = false;
  focused: string | null = null;
  settings: Record<string, string | number> = {};
  storage: Record<string, string> = {};
  storageSets: string[] = [];
  /** Orca 암호화 보관함. secrets.protection 답과 쓰기 실패를 바꿀 수 있다. */
  secrets: Record<string, string> = {};
  protection: "os-keyring" | "unavailable" | "throws" = "os-keyring";
  failingSecretSets = 0;
  /** n번째(1부터) secrets.set·delete 호출만 실패시킨다. */
  failSecretWriteAt: number | null = null;
  secretWrites = 0;
  /** secrets.set이 끝나기 전에 부르는 갈고리(다른 화면이 그사이 설정을 바꾸는 경우 등) */
  beforeSecretSet: (() => Promise<void>) | null = null;
  /** secrets.set이 끝난 직후 한 번 부르는 갈고리(쓴 뒤 확인하기 전에 다른 쪽이 같은 키를 바꾸는 경우) */
  afterSecretSet: ((key: string) => void) | null = null;
  failingSettingSets = 0;
  failingSettingsGets = 0;
  /** 이 키의 settings.set은 실패시킨다(그 칸만 못 쓰는 경우) */
  failSettingKey: string | null = null;
  /** settings.set이 끝난 직후 한 번 부르는 갈고리(다른 화면이 그사이 다른 칸을 바꾸는 경우 등) */
  afterSettingSet: ((key: string) => Promise<void>) | null = null;
  failingSets = 0;
  host!: MockHost;
  worker!: TestWorker;
  orca!: OrcaWorkerApi;
  realSpawn = false;
  failingPosts = 0;
  contextFails = false;
  listFails = false;
  env: Record<string, string> | null = null;
  private servers: http.Server[] = [];
  private probeGate: Gate | null = null;
  private contextGate: Gate | null = null;
  private listGate: Gate | null = null;

  holdOneProbeAfter(passing: number): Gate {
    this.probeGate = new Gate(passing);
    return this.probeGate;
  }

  holdNextContext(): Gate {
    this.contextGate = new Gate(0);
    return this.contextGate;
  }

  holdNextList(): Gate {
    this.listGate = new Gate(0);
    return this.listGate;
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
        const doctor = args[1] === "doctor";
        if (this.realSpawn && !doctor) return spawn(file, args, options);
        const child = new FakeChild();
        (doctor ? this.doctorRuns : this.commandRuns).push({ file, args: [...args], options: { ...options }, child });
        return child as never;
      },
      runOrca: async (file, args, env) => {
        this.orcaCalls.push({ file, args, env });
        return this.orcaAnswer(args);
      },
    });
    this.host = mockHost({
      settings: this.settings,
      storage: this.storage,
      results: {
        "workspace.readContext": async () => {
          if (this.contextFails) throw new Error("readContext failed");
          await this.contextGate?.pass();
          return this.context();
        },
        "storage.get": ({ key }: { key: string }) => ({ value: this.storage[key] ?? null }),
        "secrets.protection": () => {
          if (this.protection === "throws") throw hostError("unknown_method", "old host");
          return { status: this.protection };
        },
        "secrets.get": ({ key }: { key: string }) => ({ value: this.secrets[key] ?? null }),
        "secrets.set": async ({ key, value }: { key: string; value: string }) => {
          this.secretWrites++;
          if (this.failingSecretSets-- > 0 || this.secretWrites === this.failSecretWriteAt) throw hostError("unavailable", "keyring refused");
          const hook = this.beforeSecretSet;
          this.beforeSecretSet = null;
          await hook?.();
          this.secrets[key] = value;
          const after = this.afterSecretSet;
          this.afterSecretSet = null;
          after?.(key);
          return { ok: true };
        },
        "secrets.delete": ({ key }: { key: string }) => {
          this.secretWrites++;
          if (this.secretWrites === this.failSecretWriteAt) throw hostError("unavailable", "keyring refused");
          delete this.secrets[key];
          return { ok: true };
        },
        "storage.set": ({ key, value }: { key: string; value: string }) => {
          this.storageSets.push(value);
          if (this.failingSets-- > 0) throw hostError("unavailable", "storage refused");
          this.storage[key] = value;
          return { ok: true };
        },
        "workspace.list": async () => {
          if (this.listFails) throw new Error("list failed");
          const rows = this.list();
          await this.listGate?.pass();
          return rows;
        },
      },
    });
    const failable: typeof main = {
      ...main,
      default: (orca) => {
        this.orca = orca;
        return main.default({
          ...orca,
          settings: {
            get: ((key?: string) => {
              if (this.failingSettingsGets > 0) {
                this.failingSettingsGets--;
                return Promise.reject(hostError("unavailable", "settings read refused"));
              }
              return key === undefined ? orca.settings.get() : orca.settings.get(key);
            }) as typeof orca.settings.get,
            set: async (key: string, value: JsonValue) => {
              if (this.failingSettingSets-- > 0 || key === this.failSettingKey) throw hostError("action_failed", "settings refused");
              await orca.settings.set(key, value);
              const hook = this.afterSettingSet;
              if (hook !== null) {
                this.afterSettingSet = null;
                await hook(key);
              }
            },
            onDidChange: (listener) => orca.settings.onDidChange(listener),
          },
          panels: {
            ...orca.panels,
            post: (event: string, payload: unknown, options?: { panel?: string }) => {
              if (this.failingPosts-- > 0) throw new Error("post refused");
              orca.panels.post(event as "runner.changed", payload as RunnerSnapshot, options);
            },
          } as typeof orca.panels,
        });
      },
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

  test("erp-ggfac와 erp-dcode는 모두 erp로 알아보고, 일반 폴더는 non-erp다", async () => {
    const h = harness();
    const plain = path.join(h.root, "plain");
    fs.mkdirSync(plain);
    h.addWorkspace(h.erpWorktree("fac", "erp-ggfac"), { id: "fac" });
    h.addWorkspace(h.erpWorktree("dcode", "erp-dcode"), { id: "dcode" });
    h.addWorkspace(plain, { id: "plain" });
    await h.start();
    const kinds: Record<string, [string, string | null]> = {};
    for (const id of ["fac", "dcode", "plain"]) {
      await h.focus(id);
      const { active } = await h.snapshot();
      kinds[id] = [active.kind, active.erpType];
      assert.equal(active.instance, null);
    }
    assert.deepEqual(kinds, { fac: ["erp", "erp-ggfac"], dcode: ["erp", "erp-dcode"], plain: ["non-erp", null] });
    const snapshot = await h.snapshot();
    assert.deepEqual(
      snapshot.workspaces.map(({ erpType, displayName }) => [erpType, displayName]),
      [
        ["erp-dcode", "dcode"],
        ["erp-ggfac", "fac"],
      ],
      "선택기에는 지원하는 프로젝트의 작업트리를 모두 싣는다",
    );
    assert.deepEqual(snapshot.unsupportedWorkspaces, [], "erp-dcode는 더 이상 미지원 목록에 들어가지 않는다");
    await h.focus("dcode");
    assert.equal(await h.worker.command("startCurrent"), "dcode: Tomcat 기동 요청을 보냈습니다.");
    const env = h.commandRuns.at(-1)!.options.env as Record<string, string>;
    assert.equal(env.OTR_SETTINGS_PROJECT, "erp-dcode");
    assert.deepEqual(UNSUPPORTED_PROJECTS, {}, "현재 미지원 ERP 프로젝트 목록은 비어 있다");
  });

  test("runCurrent는 later 워크트리일 때 특정 프로젝트를 하드코딩하지 않고 현재 지원 프로젝트 목록을 안내한다", async () => {
    const actions = createActions({
      client: {} as never,
      refreshStates: async () => ({}) as RunnerSnapshot,
      refreshWorkspaceAndStates: async () =>
        ({
          active: {
            kind: "later",
            workspacePath: "C:\\work\\fake\\future",
            workspaceKey: null,
            displayName: "future",
            branch: "main",
            erpType: null,
            instance: null,
          },
        }) as RunnerSnapshot,
      inspectOnDisk: async () => ({}) as never,
      find: () => null,
      sizeOf: () => null,
      sizeUnknownOf: () => false,
      workspaceOf: () => null,
      takeTicket: () => ({ reconfirm: async () => true }) as never,
      selectWorkspace: async () => null,
      now: () => 0,
      prodStartEnv: async () => ({ ok: false, code: "NO", message: "no" }),
      announceProd: () => undefined,
      announceRemove: () => undefined,
    });
    assert.equal(
      await actions.runCurrent("start"),
      "future: 이 프로젝트는 아직 지원하지 않습니다(다음 단계). 지금은 erp-gg, erp-ggfac, erp-dcode만 기동합니다.",
    );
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

describe("로컬 ERP 작업트리 선택", () => {
  function botChat(h: Harness) {
    const bots = path.join(h.root, "Bots");
    fs.mkdirSync(bots);
    const main = h.erpWorktree("erp-main");
    const feat = h.erpWorktree(path.join("Bots", "erp-feat"));
    const ids = {
      bots: h.addWorkspace(bots, { kind: "folder", hostId: null, name: "Bots", branch: null }),
      main: h.addWorkspace(main, { name: "erp-gg", branch: "main" }),
      feat: h.addWorkspace(feat, { name: "erp-gg", branch: "feat/sr-333" }),
    };
    h.addWorkspace(main, { id: "ssh", hostId: "ssh:fake", name: "erp-gg", branch: "remote" });
    h.addWorkspace(`${main.toUpperCase()}\\`, { id: "again", name: "erp-gg", branch: "main" });
    h.addWorkspace(h.erpWorktree("other-erp", "erp-unknown"), { id: "other-erp" });
    h.focused = ids.bots;
    return { main, feat, ids };
  }

  const remembered = (h: Harness) => h.storage.selectedWorkspaceKey;

  test("봇 채팅에 있어도 로컬 erp-gg 작업트리만 모아 실행 중인 것을 먼저 고른다", async () => {
    const h = harness();
    const { main, feat } = botChat(h);
    const state = await h.running(feat);
    await h.start();
    const snapshot = await h.snapshot();
    assert.equal(snapshot.active.kind, "non-erp");
    assert.deepEqual(
      snapshot.workspaces.map(({ workspaceKey, label, running, httpPort }) => ({ workspaceKey, label, running, httpPort })),
      [
        {
          workspaceKey: workspaceKeyOf(feat),
          label: `erp-gg · feat/sr-333 [실행 중 :${state.ports.http}]`,
          running: true,
          httpPort: state.ports.http,
        },
        { workspaceKey: workspaceKeyOf(main), label: "erp-gg · main", running: false, httpPort: null },
      ],
    );
    assert.equal(snapshot.workspacesTotal, 2);
    assert.equal(snapshot.workspacesTruncated, false);
    assert.equal(snapshot.selected?.workspaceKey, workspaceKeyOf(feat));
    assert.equal(snapshot.selected?.branch, "feat/sr-333");
    assert.equal(snapshot.selected?.instance?.status, "running");
    assert.equal(snapshot.instances[0]?.workspaceKey, workspaceKeyOf(feat));
    assert.equal(remembered(h), undefined);
    assert.deepEqual(h.worker.refusals, []);
  });

  test("실행 중끼리는 활성 워크트리, 기억한 작업트리, 이름·브랜치 순으로 늘어선다", async () => {
    const h = harness();
    const dirs = ["erp-a", "erp-b", "erp-c", "erp-d"].map((name) => h.erpWorktree(name));
    const ids = dirs.map((dir, at) => h.addWorkspace(dir, { name: "erp-gg", branch: `feat/${"abcd"[at]}` }));
    for (const [at, dir] of dirs.entries()) {
      await h.running(dir, { id: `${at}`.repeat(12), instanceUuid: `00000000-0000-4000-8000-00000000000${at}` });
    }
    h.focused = ids[3]!;
    await h.start();
    const chosen = await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(dirs[2]!) });
    assert.ok(!("ok" in chosen));
    assert.equal(chosen.active.workspaceKey, workspaceKeyOf(dirs[3]!));
    assert.deepEqual(chosen.workspaces.map(({ branch }) => branch), ["feat/d", "feat/c", "feat/a", "feat/b"]);
  });

  test("이름이 길어도 main과 기능 브랜치가 선택기 라벨에서 갈린다", async () => {
    const h = harness();
    const long = "긴".repeat(255);
    const main = h.erpWorktree("erp-main");
    const feat = h.erpWorktree("erp-feat");
    h.addWorkspace(main, { name: long, branch: "main" });
    h.addWorkspace(feat, { name: long, branch: "feat/demo" });
    await h.running(feat);
    await h.start();
    const labels = (await h.snapshot()).workspaces.map(({ label }) => label);
    assert.equal(labels.length, 2);
    assert.match(labels[0]!, / · feat\/demo \[실행 중 :\d+\]$/);
    assert.match(labels[1]!, / · main$/);
    for (const label of labels) assert.ok(Buffer.byteLength(label, "utf8") <= 256, label);
  });

  test("인스턴스가 있는 작업트리를 골라도 selected에 작업트리 경로 원문과 폴더 이름이 없다", async () => {
    const h = harness();
    const { main, feat } = botChat(h);
    await h.running(feat);
    await h.start();
    const { workspaces, selected, instances } = await h.snapshot();
    assert.equal(selected?.workspaceKey, workspaceKeyOf(feat));
    assert.equal(selected?.instance?.status, "running");
    const sent = JSON.stringify({ workspaces, selected }).toLowerCase();
    for (const dir of [main, feat]) {
      assert.equal(sent.includes(JSON.stringify(dir.toLowerCase()).slice(1, -1)), false, dir);
      assert.equal(sent.includes(path.basename(dir).toLowerCase()), false, dir);
    }
    assert.equal(instances[0]?.displayPath.toLowerCase(), feat.toLowerCase());
  });

  test("선택기 옵션과 selected에는 작업트리 경로 원문을 싣지 않는다", async () => {
    const h = harness();
    const { main, feat } = botChat(h);
    await h.start();
    const { workspaces, selected } = await h.snapshot();
    assert.equal(selected?.instance, null);
    const sent = JSON.stringify({ workspaces, selected }).toLowerCase();
    for (const dir of [main, feat]) {
      assert.equal(sent.includes(JSON.stringify(dir.toLowerCase()).slice(1, -1)), false, dir);
      assert.equal(sent.includes(path.basename(dir).toLowerCase()), false, dir);
    }
  });

  test("기억한 작업트리를 복원하고, 목록에서 사라지면 실행 중인 것과 첫 작업트리로 넘어간다", async () => {
    const h = harness();
    const { main, feat, ids } = botChat(h);
    h.storage.selectedWorkspaceKey = workspaceKeyOf(main);
    await h.running(feat);
    await h.start();
    assert.equal((await h.snapshot()).selected?.workspaceKey, workspaceKeyOf(main));
    h.rows = h.rows.filter(({ id }) => id !== ids.main && id !== "again");
    assert.equal((await h.worker.request("runner.refresh")).selected?.workspaceKey, workspaceKeyOf(feat));
    assert.equal(remembered(h), workspaceKeyOf(main));
    await h.closeServers();
    h.writeState(h.state(feat, { status: "stopped" }));
    h.rows.push({ id: "z", kind: "worktree", name: "erp-gg", path: h.erpWorktree("erp-z"), branch: "zeta", hostId: "local" });
    h.rows = h.rows.filter(({ id }) => id !== ids.feat);
    const fallback = await h.worker.request("runner.refresh");
    assert.equal(fallback.selected?.branch, "zeta");
  });

  test("기억한 작업트리가 잠시 없어 다른 것을 골랐어도 다시 열리면 기억한 것으로 돌아간다", async () => {
    const h = harness();
    const { main, feat, ids } = botChat(h);
    h.storage.selectedWorkspaceKey = workspaceKeyOf(main);
    const away = h.rows.filter(({ id }) => id === ids.main || id === "again");
    h.rows = h.rows.filter((row) => !away.includes(row));
    await h.start();
    assert.equal((await h.snapshot()).selected?.workspaceKey, workspaceKeyOf(feat));
    h.rows.push(...away);
    const back = await h.worker.request("runner.refresh");
    assert.equal(back.active.kind, "non-erp");
    assert.equal(back.selected?.workspaceKey, workspaceKeyOf(main));
    assert.equal(remembered(h), workspaceKeyOf(main));
  });

  test("기억이 없어 중지된 작업트리를 임시로 골랐다면 실행 중인 작업트리가 생길 때 그쪽으로 옮긴다", async () => {
    const h = harness();
    const { main, feat, ids } = botChat(h);
    const featRow = h.rows.find(({ id }) => id === ids.feat)!;
    h.rows = h.rows.filter((row) => row !== featRow);
    await h.start();
    assert.equal((await h.snapshot()).selected?.workspaceKey, workspaceKeyOf(main));
    h.rows.push(featRow);
    h.writeState(h.state(feat, { status: "starting", phase: "building", pid: process.pid }));
    const moved = await h.worker.request("runner.refresh");
    assert.deepEqual(moved.workspaces.map(({ workspaceKey, running }) => [workspaceKey, running]), [
      [workspaceKeyOf(feat), true],
      [workspaceKeyOf(main), false],
    ]);
    assert.equal(moved.selected?.workspaceKey, workspaceKeyOf(feat));
    assert.equal(remembered(h), undefined);
  });

  test("기억이 없으면 실행 중인 작업트리가 여럿일 때 목록 순서상 첫 실행 중 작업트리를 고른다", async () => {
    const h = harness();
    const bots = path.join(h.root, "Bots");
    fs.mkdirSync(bots);
    h.focused = h.addWorkspace(bots, { kind: "folder", hostId: null, name: "Bots", branch: null });
    const a = h.erpWorktree("erp-a");
    const b = h.erpWorktree("erp-b");
    h.addWorkspace(b, { name: "erp-gg", branch: "feat/b" });
    h.writeState(h.state(a, { id: "aaaaaaaaaaaa", status: "starting", phase: "building", pid: process.pid }));
    h.writeState(h.state(b, { id: "bbbbbbbbbbbb", status: "starting", phase: "building", pid: process.pid, instanceUuid: OTHER_UUID }));
    await h.start();
    assert.equal((await h.snapshot()).selected?.workspaceKey, workspaceKeyOf(b));
    h.addWorkspace(a, { name: "erp-gg", branch: "feat/a" });
    const both = await h.worker.request("runner.refresh");
    assert.deepEqual(both.workspaces.map(({ workspaceKey }) => workspaceKey), [workspaceKeyOf(a), workspaceKeyOf(b)]);
    assert.equal(both.selected?.workspaceKey, workspaceKeyOf(a));
    await settle(h);
    assert.deepEqual(h.storageSets, []);
  });

  test("로컬 ERP 탭으로 옮기면 그 작업트리를 고르고 기억하며, 비-ERP로 옮겨도 선택은 남는다", async () => {
    const h = harness();
    const { main, feat, ids } = botChat(h);
    await h.running(feat);
    await h.start();
    await h.focus(ids.main);
    let snapshot = await h.snapshot();
    assert.equal(snapshot.active.kind, "erp");
    assert.equal(snapshot.selected?.workspaceKey, workspaceKeyOf(main));
    assert.equal(remembered(h), workspaceKeyOf(main));
    assert.equal((h.worker.posts.at(-1)?.payload as RunnerSnapshot).selected?.workspaceKey, workspaceKeyOf(main));
    await h.focus(ids.bots);
    snapshot = await h.snapshot();
    assert.equal(snapshot.active.kind, "non-erp");
    assert.equal(snapshot.selected?.workspaceKey, workspaceKeyOf(main));
    await h.focus("ssh");
    assert.equal((await h.snapshot()).selected?.workspaceKey, workspaceKeyOf(main));
    assert.equal(snapshot.workspaces[0]?.workspaceKey, workspaceKeyOf(feat));
  });

  test("처음 활성 워크트리가 로컬 ERP면 그것을 고르고 기억한다", async () => {
    const h = harness();
    const { main, ids } = botChat(h);
    h.storage.selectedWorkspaceKey = "f".repeat(64);
    h.focused = ids.main;
    await h.start();
    assert.equal((await h.snapshot()).selected?.workspaceKey, workspaceKeyOf(main));
    await settle(h);
    assert.equal(remembered(h), workspaceKeyOf(main));
    assert.match(String(remembered(h)), /^[0-9a-f]{64}$/);
  });

  test("목록 응답을 기다리는 동안 ERP 탭으로 옮긴 이벤트는 늦게 온 앞 조회에 묻히지 않는다", async () => {
    const h = harness();
    const { main, feat, ids } = botChat(h);
    await h.start();
    assert.equal((await h.snapshot()).selected?.workspaceKey, workspaceKeyOf(feat));
    const gate = h.holdNextList();
    const refreshed = h.worker.request("runner.refresh");
    await gate.held.promise;
    const moved = h.focus(ids.main);
    gate.release();
    await refreshed;
    await moved;
    const snapshot = await h.snapshot();
    assert.equal(snapshot.active.kind, "erp");
    assert.equal(snapshot.selected?.workspaceKey, workspaceKeyOf(main));
    assert.equal(remembered(h), workspaceKeyOf(main));
  });

  test("포커스를 읽지 못해도 로컬 ERP 목록은 모아 고르고, 목록을 읽지 못하면 그 사실을 알린다", async () => {
    const h = harness();
    const { feat } = botChat(h);
    h.contextFails = true;
    await h.start();
    let snapshot = await h.snapshot();
    assert.equal(snapshot.active.kind, "none");
    assert.equal(snapshot.workspacesTotal, 2);
    assert.equal(snapshot.selected?.workspaceKey, workspaceKeyOf(feat));
    assert.equal(snapshot.workspacesError, null);
    h.contextFails = false;
    h.listFails = true;
    snapshot = await h.worker.request("runner.refresh");
    assert.match(snapshot.workspacesError ?? "", /작업공간 목록을 읽지 못했습니다/);
    assert.equal(snapshot.selected, null);
    h.listFails = false;
    snapshot = await h.worker.request("runner.refresh");
    assert.equal(snapshot.workspacesError, null);
    assert.equal(snapshot.selected?.workspaceKey, workspaceKeyOf(feat));
  });

  test("ERP 탭으로 옮길 때 목록 조회가 실패해도 복구 뒤 그 탭을 고르고 앞 카드 명령은 거절한다", async () => {
    const h = harness();
    const { main, feat, ids } = botChat(h);
    h.storage.selectedWorkspaceKey = workspaceKeyOf(main);
    await h.start();
    assert.equal((await h.snapshot()).selected?.workspaceKey, workspaceKeyOf(main));
    h.listFails = true;
    await h.focus(ids.feat);
    assert.match((await h.snapshot()).workspacesError ?? "", /목록을 읽지 못했습니다/);
    h.listFails = false;
    const recovered = await h.worker.request("runner.refresh");
    assert.equal(recovered.active.workspaceKey, workspaceKeyOf(feat));
    assert.equal(recovered.selected?.workspaceKey, workspaceKeyOf(feat));
    await settle(h);
    assert.equal(remembered(h), workspaceKeyOf(feat));
    const stale = await h.worker.request("runner.start", startOf(main));
    assert.equal(!stale.ok && stale.code, "STALE_TARGET");
    assert.equal(h.commandRuns.length, 0);
  });

  test("runner.selectWorkspace는 지금 목록에 있는 키만 골라 기억하고 새 상태를 민다", async () => {
    const h = harness();
    const { main, feat } = botChat(h);
    await h.running(feat);
    await h.start();
    const request = h.worker.request as (name: string, input: unknown) => Promise<ActionReply | RunnerSnapshot>;
    for (const input of [null, "x", { workspaceKey: 1 }, { workspaceKey: "not-a-key" }]) {
      const reply = await request("runner.selectWorkspace", input);
      assert.equal("ok" in reply && !reply.ok && reply.code, "INVALID_INPUT", JSON.stringify(input));
    }
    for (const workspaceKey of ["f".repeat(64), workspaceKeyOf(path.join(h.root, "dcode"))]) {
      const reply = await request("runner.selectWorkspace", { workspaceKey });
      assert.equal("ok" in reply && !reply.ok && reply.code, "WORKSPACE_NOT_FOUND");
    }
    assert.equal(remembered(h), undefined);
    const chosen = await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(main) });
    assert.ok(!("ok" in chosen));
    assert.equal(chosen.selected?.workspaceKey, workspaceKeyOf(main));
    assert.equal(chosen.selected?.instance, null);
    assert.equal(remembered(h), workspaceKeyOf(main));
    assert.equal((h.worker.posts.at(-1)?.payload as RunnerSnapshot).selected?.workspaceKey, workspaceKeyOf(main));
    assert.equal((await h.worker.request("runner.refresh")).selected?.workspaceKey, workspaceKeyOf(main));
  });

  test("봇 채팅에서 고른 작업트리를 카드로 기동·동기화·재시작·중지한다", async () => {
    const h = harness();
    const { main, feat } = botChat(h);
    const state = await h.running(feat);
    await h.start();
    assert.equal((await h.worker.request("runner.start", startOf(main))).ok, false);
    await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(main) });
    assert.equal((await h.worker.request("runner.start", startOf(main, true))).ok, true);
    h.commandRuns[0]!.child.emit("close", 0);
    await settle(h);
    const card = targetOf(state);
    const outcome = (reply: ActionReply) => (reply.ok ? "ok" : reply.code);
    assert.equal(outcome(await h.worker.request("runner.sync", card)), "STALE_TARGET");
    await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(feat) });
    assert.equal(outcome(await h.worker.request("runner.sync", card)), "ok");
    h.commandRuns[1]!.child.emit("close", 0);
    await settle(h);
    assert.equal(outcome(await h.worker.request("runner.restart", card)), "ok");
    h.commandRuns[2]!.child.emit("close", 0);
    await settle(h);
    assert.equal(outcome(await h.worker.request("runner.stop", { ...card, from: "card" })), "ok");
    assert.deepEqual(h.commandRuns.map(({ args }) => args.slice(1)), [
      ["start", "--workspace", main, "--debug", "--db-lists"],
      ["sync", "--workspace", feat, "--json", "--db-lists"],
      ["restart", "--workspace", feat, "--db-lists", "--instance", state.instanceUuid],
      ["stop", "--id", ID, "--json"],
    ]);
    assert.equal((await h.snapshot()).active.kind, "non-erp");
  });

  for (const kind of ["stop", "restart", "sync"] as const) {
    test(`확인을 기다리는 동안 선택을 바꾸면 카드의 ${kind}는 STALE_TARGET이다`, async () => {
      const h = harness();
      const { main, feat } = botChat(h);
      const state = await h.running(feat);
      await h.start();
      await h.snapshot();
      const gate = h.holdOneProbeAfter(1);
      const reply =
        kind === "stop"
          ? h.worker.request("runner.stop", { ...targetOf(state), from: "card" })
          : h.worker.request(kind === "restart" ? "runner.restart" : "runner.sync", targetOf(state));
      await gate.held.promise;
      await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(main) });
      gate.release();
      const settled = await reply;
      assert.equal(!settled.ok && settled.code, "STALE_TARGET");
      assert.equal(h.commandRuns.length, 0);
    });
  }

  test("갔다가 같은 작업트리로 다시 골라도 그 사이에 누른 카드 명령은 실행하지 않는다", async () => {
    const h = harness();
    const { main, feat } = botChat(h);
    const state = await h.running(feat);
    await h.start();
    await h.snapshot();
    const gate = h.holdOneProbeAfter(1);
    const reply = h.worker.request("runner.sync", targetOf(state));
    await gate.held.promise;
    await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(main) });
    await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(feat) });
    gate.release();
    const settled = await reply;
    assert.equal(!settled.ok && settled.code, "STALE_TARGET");
    assert.equal(h.commandRuns.length, 0);
  });

  test("팔레트 명령은 봇 채팅에서 패널 선택을 안내하고, ERP 탭에서는 패널 선택이 아닌 활성 워크트리에 실행한다", async () => {
    const h = harness();
    const { main, feat, ids } = botChat(h);
    await h.running(feat);
    await h.start();
    for (const command of ["startCurrent", "startDebugCurrent", "stopCurrent", "restartCurrent"]) {
      assert.match(String(await h.worker.command(command)), /Tomcat 패널에서 작업트리를 선택해 실행하세요/);
    }
    assert.equal(h.commandRuns.length, 0);
    await h.focus(ids.main);
    await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(feat) });
    assert.equal(await h.worker.command("stopCurrent"), "이 워크트리에서 기동한 Tomcat이 없습니다.");
    assert.match(String(await h.worker.command("startCurrent")), /요청을 보냈습니다/);
    assert.deepEqual(h.commandRuns.map(({ args }) => args.slice(1)), [["start", "--workspace", main, "--db-lists"]]);
    assert.equal((h.commandRuns[0]!.options.env as Record<string, string>).OTR_PANEL_LAUNCH, "", "팔레트 실행에는 패널 표가 없다");
    assert.equal((await h.snapshot()).selected?.workspaceKey, workspaceKeyOf(feat));
  });

  test("기억에 한 번 실패한 작업트리를 다시 고르면 다시 저장한다", async () => {
    const h = harness();
    const { main } = botChat(h);
    await h.start();
    h.failingSets = 1;
    const select = () => h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(main) });
    const first = await select();
    assert.ok(!("ok" in first));
    await settle(h);
    assert.equal(remembered(h), undefined);
    assert.ok(h.worker.logs.some((line) => /기억하지 못했습니다/.test(line)));
    await select();
    await settle(h);
    assert.equal(remembered(h), workspaceKeyOf(main));
    assert.deepEqual(h.storageSets, [workspaceKeyOf(main), workspaceKeyOf(main)]);
    await select();
    await settle(h);
    assert.equal(h.storageSets.length, 2);
  });

  test("로컬 ERP 작업트리가 없으면 선택이 없고, 잘린 목록에서도 잡힌 작업트리는 고를 수 있다", async () => {
    const h = harness();
    const plain = path.join(h.root, "plain");
    fs.mkdirSync(plain);
    h.focused = h.addWorkspace(plain);
    h.addWorkspace(h.erpWorktree("erp-gg"), { id: "remote", hostId: "runtime:fake" });
    await h.start();
    let snapshot = await h.snapshot();
    assert.deepEqual([snapshot.selected, snapshot.workspaces, snapshot.workspacesTotal], [null, [], 0]);
    const dir = h.erpWorktree("erp-local");
    h.addWorkspace(dir);
    h.truncated = true;
    snapshot = await h.worker.request("runner.refresh");
    assert.equal(snapshot.workspacesTruncated, true);
    assert.equal(snapshot.selected?.workspaceKey, workspaceKeyOf(dir));
  });
});

describe("DB 사전 진단", () => {
  const doctors = (h: Harness) => h.doctorRuns;
  const preflight = async (h: Harness) => (await h.snapshot()).selected?.dbPreflight;
  const doctorOk = (dir: string) =>
    JSON.stringify({
      schemaVersion: 1,
      ok: true,
      command: "doctor",
      data: {
        id: ID,
        workspacePath: dir,
        erpType: "erp-gg",
        checks: [],
        dbSummary: [{ name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" }],
        dbConnectivity: "unverified",
        environment: environment(),
      },
      warnings: [],
    });
  const doctorFailed = (code: string, message: string, details?: Record<string, unknown>) =>
    JSON.stringify({ schemaVersion: 1, ok: false, command: "doctor", error: { code, message, ...(details ? { details } : {}) } });

  function environment(patch: Partial<DoctorEnvironment> = {}): DoctorEnvironment {
    const tool = (key: ToolKey, folder: string) => ({
      key,
      path: `C:\\tools\\${folder}`,
      source: "setting" as const,
      ok: true,
      detail: "플러그인 설정",
      candidates: [],
    });
    return {
      paths: [tool("tomcatHome", "tomcat"), tool("jdk8Home", "jdk8"), tool("gradleJdkHome", "jdk17"), tool("websquareHome", "ws")],
      ignoredDevLists: [],
      prodCount: null,
      prodFingerprints: 1,
      ...patch,
    };
  }

  function answer(h: Harness, at: number, stdout: string): Promise<RunnerSnapshot> {
    const { child } = doctors(h)[at]!;
    child.stdout.emit("data", Buffer.from(stdout));
    child.emit("close", 0);
    return settle(h);
  }

  async function shown(h: Harness, visible = true): Promise<void> {
    await h.worker.request("runner.visibility", { visible });
    await h.snapshot();
  }

  function oneErp(h: Harness): string {
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    return dir;
  }

  test("worker가 직접 내보내는 패널·상태바·로그는 설정의 호스트·운영 계정을 가리고, 가린 정상 요약은 그대로 보인다", async () => {
    const h = harness();
    const dir = oneErp(h);
    // 개발 호스트가 dev, 개발 목록 이름에 운영 계정명(CLI의 일반 doctor는 모른다)이 들어 있다.
    h.settings["erp-gg.devDatabases"] = "acctprod-dept=dev:1521:dev";
    h.settings["erp-gg.prodDatabases"] = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|acctprod|fake\tzzsecret";
    // 상태 파일의 지난 오류(일반 패턴이 공백에서 끊는 비밀번호, 탭이 끼고 길이 제한에 걸리는 문장)와 비표준 표시 URL에도 운영 값이 있다.
    h.writeState(
      h.state(dir, {
        status: "failed",
        pid: null,
        url: "http://acctprod.example:1/x",
        lastError: { code: "CONTEXT_FAILED", message: `password=fake\tzzsecret ${"x".repeat(2030)}\tacctprod` },
      }),
    );
    await h.start();
    await shown(h);
    const env = environment();
    const reply = JSON.parse(doctorOk(dir)) as { data: { environment: unknown; dbSummary: unknown } };
    reply.data.environment = env;
    reply.data.dbSummary = [{ name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/***" }];
    const ready = await answer(h, 0, JSON.stringify(reply));

    const outputs = JSON.stringify([h.worker.posts, h.statusBar(), h.worker.logs]).toLowerCase();
    assert.equal(outputs.includes("acctp"), false, "운영 계정명(잘린 일부 포함)이 패널·상태바·로그에 남지 않는다");
    assert.equal(outputs.includes("zzsecret"), false, "일반 패턴보다 먼저 등록 비밀번호 전체를 가린다");
    assert.deepEqual(ready.selected?.dbPreflight, {
      status: "dev_ready",
      label: "개발 DB",
      title: "개발 DB로 기동할 수 있습니다",
      detail: "개발 DB(운영 목록에 없음): HYPERTEXERP",
      code: null,
      fix: null,
      warnings: [],
    });
    const posted = h.worker.posts.at(-1)?.payload as RunnerSnapshot;
    assert.equal(posted.selected?.dbPreflight.label, "개발 DB", "호스트가 dev여도 고정 라벨은 남는다");
  });

  test("팀 파일에 호스트가 더해지면 다음 정기 갱신에서 이전 진단의 이름·SID를 쓰지 않고 다시 진단한다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    await shown(h);
    const target = { name: "newhost01-dept", target: "DEV ***:1521/newhost01x" };
    const reply = JSON.parse(doctorOk(dir)) as { data: { environment: unknown; dbSummary: unknown } };
    reply.data.dbSummary = [{ ...target, source: "context.xml" }];
    reply.data.environment = environment();
    const ready = await answer(h, 0, JSON.stringify(reply));
    assert.equal(ready.selected?.dbPreflight.detail, "개발 DB(운영 목록에 없음): newhost01-dept", "진단 당시에는 일반 이름이다");

    fs.mkdirSync(h.otrHome, { recursive: true });
    fs.writeFileSync(
      path.join(h.otrHome, "allowed-dev-databases.json"),
      JSON.stringify({ schemaVersion: 1, allowedDevDatabases: [{ name: "n", type: "oracle", host: "newhost01", port: 1521, sid: "x" }] }),
    );
    const before = doctors(h).length;
    h.clock.advance(10_000);
    const polled = await h.snapshot();
    const shownNow = JSON.stringify([polled, h.worker.posts.at(-1)?.payload]).toLowerCase();
    assert.equal(shownNow.includes("newhost01"), false, "첫 정기 갱신의 스냅샷과 게시 이벤트에 이전 이름·SID가 없다");
    assert.equal(doctors(h).length, before + 1, "보이는 패널은 다시 진단한다");
    const again = await answer(h, before, JSON.stringify(reply));
    assert.equal(again.selected?.dbPreflight.detail, "개발 DB(운영 목록에 없음): (이름 숨김)", "이름은 칸째 가린다");
  });

  test("팀 파일 호스트 추가 뒤 폴링 간격 변경이 먼저 가림 목록을 읽어도, 수동 새로고침 없이 다시 진단해 새 결과를 보인다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    await shown(h);
    const target = { name: "newhost02-dept", target: "DEV ***:1521/dev" };
    const reply = JSON.parse(doctorOk(dir)) as { data: { dbSummary: unknown } };
    reply.data.dbSummary = [{ ...target, source: "context.xml" }];
    await answer(h, 0, JSON.stringify(reply));

    fs.mkdirSync(h.otrHome, { recursive: true });
    fs.writeFileSync(
      path.join(h.otrHome, "allowed-dev-databases.json"),
      JSON.stringify({ schemaVersion: 1, allowedDevDatabases: [{ name: "n", type: "oracle", host: "newhost02", port: 1521, sid: "x" }] }),
    );
    await h.orca.settings.set("pollIntervalSeconds", 20);
    await settle(h);
    assert.equal(doctors(h).length, 2, "설정 경로가 목록 변경을 먼저 읽어도 doctor를 다시 부른다");
    await answer(h, 1, JSON.stringify(reply));
    h.clock.advance(20_000);
    const polled = await h.snapshot();
    assert.equal(polled.selected?.dbPreflight.detail, "개발 DB(운영 목록에 없음): (이름 숨김)", "정기 갱신 뒤에도 새 진단이 보인다(checking에 머물지 않음)");
    assert.equal(doctors(h).length, 2, "목록이 그대로면 정기 갱신은 다시 진단하지 않는다");
  });

  test("snapshot 요청 응답은 가리고 전송량을 맞춘 이벤트와 같은 내용이고 다시 가리지 않는다", async () => {
    const h = harness();
    const dir = oneErp(h);
    // 별표 자체가 등록값이면, 다시 가릴 때마다 결과가 늘어난다.
    h.settings["erp-gg.prodDatabases"] = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-user|**";
    h.writeState(h.state(dir, { status: "failed", pid: null, lastError: { code: "CONTEXT_FAILED", message: "rejected **" } }));
    await h.start();
    await shown(h);
    const { updatedAt: _replied, ...replied } = await h.snapshot();
    const { updatedAt: _posted, ...posted } = h.worker.posts.at(-1)?.payload as RunnerSnapshot;
    assert.deepEqual(replied, posted);
    assert.equal(replied.selected?.instance?.lastError?.message, "rejected ***");
  });

  test("패널이 보일 때만 고른 작업트리를 doctor --json으로 진단하고 폴링에서는 다시 띄우지 않는다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    assert.equal(doctors(h).length, 0);
    assert.equal((await preflight(h))?.status, "checking");
    await shown(h);
    assert.equal(doctors(h).length, 1);
    const { args, options } = doctors(h)[0]!;
    assert.deepEqual(args.slice(1), ["doctor", "--workspace", dir, "--json", "--db-lists"]);
    assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
    assert.equal(options.shell, false);
    assert.deepEqual(await preflight(h), { status: "checking", label: "DB 확인 중…", title: "", detail: "", code: null, fix: null, warnings: [] });

    const ready = await answer(h, 0, doctorOk(dir));
    assert.deepEqual(ready.selected?.dbPreflight, {
      status: "dev_ready",
      label: "개발 DB",
      title: "개발 DB로 기동할 수 있습니다",
      detail: "개발 DB(운영 목록에 없음): HYPERTEXERP",
      code: null,
      fix: null,
      warnings: [PROD_LIST_EMPTY_WARNING],
    }, "어느 프로젝트에도 운영 접속이 없으면 운영 DB 차단을 할 수 없다고 경고한다");
    assert.equal((h.worker.posts.at(-1)?.payload as RunnerSnapshot).selected?.dbPreflight.status, "dev_ready");
    for (let tick = 0; tick < 3; tick++) {
      h.clock.advance(10_000);
      await h.snapshot();
    }
    await shown(h, false);
    await shown(h, true);
    await h.worker.command("refresh");
    assert.equal(doctors(h).length, 1);
    assert.equal((await preflight(h))?.status, "dev_ready");
  });

  test("가시성 통지를 받지 못했어도 패널에서 새로고침하거나 고르면 진단하고, 폴링·팔레트 새로고침은 진단하지 않는다", async () => {
    const h = harness();
    const a = h.erpWorktree("erp-a");
    const b = h.erpWorktree("erp-b");
    h.focused = h.addWorkspace(a);
    h.addWorkspace(b);
    await h.start();
    h.clock.advance(60_000);
    await h.worker.command("refresh");
    assert.equal(doctors(h).length, 0);
    await h.worker.request("runner.refresh");
    assert.equal(doctors(h).length, 1);
    const ready = await answer(h, 0, doctorOk(a));
    assert.equal(ready.selected?.dbPreflight.status, "dev_ready");
    await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(b) });
    assert.deepEqual(doctors(h).map(({ args }) => args[3]), [a, b]);
  });

  test("이미 고른 작업트리를 패널에서 다시 고르면 가시성 통지 없이도 진단하고, 지문이 같으면 다시 띄우지 않는다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    const key = workspaceKeyOf(dir);
    assert.equal(doctors(h).length, 0);
    await h.worker.request("runner.selectWorkspace", { workspaceKey: key });
    assert.equal(doctors(h).length, 1);
    await answer(h, 0, doctorOk(dir));
    await h.worker.request("runner.selectWorkspace", { workspaceKey: key });
    assert.equal(doctors(h).length, 1);
    assert.equal((await preflight(h))?.status, "dev_ready");
  });

  test("진단 파일 지문이 바뀌거나 새로고침하면 다시 진단하고, 진단 중에는 겹쳐 띄우지 않는다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    await shown(h);
    await answer(h, 0, doctorOk(dir));

    for (const file of [
      ["src", "main", "webapp", "META-INF", "context.xml"],
      ["src", "main", "webapp", "WEB-INF", "config", "sfw_conf.xml"],
    ]) {
      fs.mkdirSync(path.join(dir, ...file.slice(0, -1)), { recursive: true });
      fs.writeFileSync(path.join(dir, ...file), "<Context/>");
    }
    await shown(h, false);
    await shown(h, true);
    assert.equal(doctors(h).length, 2);
    await answer(h, 1, doctorOk(dir));
    fs.mkdirSync(h.otrHome, { recursive: true });
    fs.writeFileSync(path.join(h.otrHome, "config.json"), "{}");
    await shown(h, false);
    await shown(h, true);
    assert.equal(doctors(h).length, 3);
    await answer(h, 2, doctorOk(dir));

    const webXml = path.join(dir, "src", "main", "webapp", "WEB-INF", "web.xml");
    const nextTime = new Date(Date.now() + 60_000);
    fs.writeFileSync(webXml, "<web-app/>");
    fs.utimesSync(webXml, nextTime, nextTime);
    await shown(h, false);
    await shown(h, true);
    assert.equal(doctors(h).length, 4, "WEB-INF/web.xml이 바뀌면 사전 진단 캐시를 무효화한다");
    await answer(h, 3, doctorOk(dir));

    await h.worker.request("runner.refresh");
    assert.equal(doctors(h).length, 5);
    assert.equal((await preflight(h))?.status, "checking");
    await h.worker.request("runner.refresh");
    await shown(h, false);
    await shown(h, true);
    assert.equal(doctors(h).length, 5);
    await answer(h, 4, doctorOk(dir));
    assert.equal(doctors(h).length, 6);
    await answer(h, 5, doctorOk(dir));
    assert.equal((await preflight(h))?.status, "dev_ready");
    assert.equal(doctors(h).length, 6);
  });

  test("doctor 실패 코드를 배지로 바꾸고 접속 정보를 가린다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    await shown(h);
    const leaky = "jdbc:oracle:thin:@db.example:1521/orcl password=fake-secret 198.51.100.7 에서 막힘";
    const cases: [string, string, string][] = [
      [doctorFailed("PROD_DB_BLOCKED", leaky), "prod_blocked", "운영 DB 차단 예정"],
      [doctorFailed("CONTEXT_XML_MISSING", "context.xml이 없습니다."), "context_missing", "context.xml 없음"],
      [doctorFailed("CONFIG_MISSING", "config.json이 없습니다."), "config_issue", "설정 확인 필요"],
      [doctorFailed("CONFIG_INVALID", "x"), "config_issue", "설정 확인 필요"],
      [doctorFailed("SFW_CONF_MISSING", "x"), "config_issue", "설정 확인 필요"],
      [doctorFailed("XML_REJECTED", "x"), "config_issue", "설정 확인 필요"],
      [doctorFailed("URL_UNRECOGNIZED", "x"), "config_issue", "설정 확인 필요"],
      [doctorFailed("DEFAULT_JNDI_MISSING", "x"), "config_issue", "설정 확인 필요"],
      [doctorFailed("INTERNAL", "x"), "unknown", "사전 진단 불가"],
      ["not json", "unknown", "사전 진단 불가"],
      [envelope("sync", { id: ID, instanceDir: "C:\\x", copied: 0, skipped: 0, removed: 0 }), "unknown", "사전 진단 불가"],
    ];
    for (const [at, [stdout, status, label]] of cases.entries()) {
      if (at > 0) await h.worker.request("runner.refresh");
      const { selected } = await answer(h, at, stdout);
      assert.equal(selected?.dbPreflight.status, status, stdout);
      assert.equal(selected?.dbPreflight.label, label, stdout);
      assert.ok(selected!.dbPreflight.detail.length <= 1_024);
      assert.equal(/fake-secret|198\.51\.100\.7|db\.example/.test(selected!.dbPreflight.detail), false);
    }
    await h.worker.request("runner.refresh");
    const long = doctorFailed("CONFIG_INVALID", "긴".repeat(5_000));
    const { selected } = await answer(h, cases.length, long);
    assert.ok(Buffer.byteLength(selected!.dbPreflight.detail, "utf8") <= 1_024);
  });

  test("배지 detail에는 오류 원문 대신 코드별 고정 안내와 허용 형식의 DB 요약만 싣는다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    await shown(h);
    const token = "ab".repeat(32);
    const host = "db-host.example.invalid";
    const leaked = new RegExp(`${token}|${host.replaceAll(".", "\\.")}|UnknownHostException`);
    const failures = ["PROD_DB_BLOCKED", "CONTEXT_XML_MISSING", "CONFIG_MISSING", "CONFIG_INVALID", "SFW_CONF_MISSING", "XML_REJECTED", "URL_UNRECOGNIZED", "DEFAULT_JNDI_MISSING", "INTERNAL"];
    for (const [at, code] of failures.entries()) {
      if (at > 0) await h.worker.request("runner.refresh");
      const message = `java.net.UnknownHostException: ${host} shutdown=${token}`;
      const { selected } = await answer(h, at, doctorFailed(code, message));
      assert.equal(leaked.test(selected!.dbPreflight.detail), false, code);
      assert.ok(selected!.dbPreflight.detail.length > 0, code);
    }
    await h.worker.request("runner.refresh");
    const summary = JSON.parse(doctorOk(dir));
    summary.data.dbSummary = [
      { name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" },
      { name: "SUB", source: "sfw_conf.xml", target: `${host}:1521/orcl` },
      { name: token, source: "context.xml", target: "DEV ***:1521/dev" },
    ];
    const { selected } = await answer(h, failures.length, JSON.stringify(summary));
    assert.equal(selected?.dbPreflight.status, "dev_ready");
    assert.equal(leaked.test(selected!.dbPreflight.detail), false);
    assert.match(selected!.dbPreflight.detail, /^개발 DB\(운영 목록에 없음\): HYPERTEXERP, \(이름 숨김\) · 판정 불가\(개발로 봄\): sfw_conf\.xml의 SUB$/);

    await h.worker.request("runner.refresh");
    doctors(h)[failures.length + 1]!.child.emit("error", new Error(`spawn ${host} ${token}`));
    const spawnFailed = await settle(h);
    assert.equal(spawnFailed.selected?.dbPreflight.status, "unknown");
    assert.equal(leaked.test(spawnFailed.selected!.dbPreflight.detail), false);
  });

  test("성공 요약의 SID 자리에 든 hex 토큰·도메인·CLI 문법 밖 문자는 배지에 싣지 않는다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    await shown(h);
    const token = "ef".repeat(32);
    const summary = JSON.parse(doctorOk(dir));
    summary.data.dbSummary = [
      { name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" },
      { name: "TOKEN", source: "context.xml", target: `DEV ***:1521/${token}` },
      { name: "DOMAIN", source: "sfw_conf.xml", target: "DEV ***:1521/db.example.invalid" },
      { name: "DASH", source: "sfw_conf.xml", target: "DEV ***:1521/dev-1" },
      { name: "ALLOWED", source: "sfw_conf.xml", target: "DEV ***:1521/dev_2$#" },
    ];
    const { selected } = await answer(h, 0, JSON.stringify(summary));
    const detail = selected!.dbPreflight.detail;
    assert.equal(new RegExp(`${token}|db\.example\.invalid|dev-1`).test(detail), false, detail);
    assert.equal(
      detail,
      "개발 DB(운영 목록에 없음): HYPERTEXERP, ALLOWED · 판정 불가(개발로 봄): context.xml의 TOKEN, sfw_conf.xml의 DOMAIN, sfw_conf.xml의 DASH",
    );
  });

  const reportOf = (snapshot: RunnerSnapshot) => {
    const environment = snapshot.selected?.environment;
    assert.ok(environment, "환경 점검이 실려야 한다");
    return environment;
  };

  test("doctor의 경로 점검을 고른 작업트리 카드에 읽기 전용 글로 싣는다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    await shown(h);
    assert.equal((await h.snapshot()).selected?.environment, null, "진단 중에는 싣지 않는다");
    const ready = await answer(h, 0, doctorOk(dir));
    assert.deepEqual(ready.selected?.environment, {
      paths: [
        { label: "Tomcat 7 홈", value: "C:\\tools\\tomcat · 플러그인 설정", ok: true },
        { label: "JDK 8 홈", value: "C:\\tools\\jdk8 · 플러그인 설정", ok: true },
        { label: "JDK 17 홈 (Gradle)", value: "C:\\tools\\jdk17 · 플러그인 설정", ok: true },
        { label: "WebSquare 홈", value: "C:\\tools\\ws · 플러그인 설정", ok: true },
      ],
    });
  });

  test("호환 표시를 모르는 이전 CLI가 doctor를 거절하면 CLI 버전 확인 배지를 보이고 팀 파일이 없다고 단정하지 않는다", async () => {
    const h = harness();
    oneErp(h);
    await h.start();
    await shown(h);
    const refused = doctorFailed("INVALID_ARGUMENT", "doctor에서 쓸 수 없는 인자입니다: --db-lists");
    const { selected } = await answer(h, 0, refused);
    assert.equal(selected?.dbPreflight.status, "cli_mismatch");
    assert.equal(selected?.dbPreflight.label, "CLI 버전 확인 필요");
    assert.match(selected?.dbPreflight.detail ?? "", /cliPath/);
    assert.doesNotMatch(selected?.dbPreflight.detail ?? "", /이 없습니다/);
    assert.equal(selected?.environment, null);
  });

  test("경로를 정하지 못한 사정은 CLI 문구 대신 출처·후보로 만든 글로 보인다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    await shown(h);
    const [tomcat, jdk8, jdk17, websquare] = environment().paths;
    const leak = "db-host.example.invalid";
    const output = JSON.parse(doctorOk(dir));
    output.data.environment = environment({
      paths: [
        { ...tomcat!, path: null, source: "none", ok: false, detail: leak, candidates: ["C:\\PF\\Tomcat 7.0", "C:\\PF\\Tomcat 7.0.109"] },
        { ...jdk8!, path: "relative", source: "config.json", ok: false, detail: leak },
        { ...jdk17!, path: null, source: "config.json", ok: false, detail: leak },
        { ...websquare!, path: "C:\\ws\\gone", source: "none", ok: false, detail: leak, origin: "run-config", problem: "folder-missing" },
      ],
    });
    const snapshot = await answer(h, 0, JSON.stringify(output));
    assert.equal(snapshot.selected?.dbPreflight.status, "config_issue", "경로를 못 정하면 기동 전 안내로 알린다");
    assert.equal(snapshot.selected?.dbPreflight.fix, "settings");
    assert.equal(
      snapshot.selected?.dbPreflight.detail,
      "[erp-gg] Tomcat 7 홈, JDK 8 홈, JDK 17 홈 (Gradle), WebSquare 홈 경로를 정하지 못해 기동하면 CLI가 막습니다. 설정 탭에서 erp-gg의 경로를 절대 경로로 입력하고 저장하세요. DB 접속: 개발 DB(운영 목록에 없음): HYPERTEXERP",
    );
    const items = reportOf(snapshot).paths;
    assert.deepEqual(items.map(({ ok }) => ok), [false, false, false, false]);
    assert.deepEqual(items.map(({ value }) => value), [
      "자동 탐지 후보 2개라 고르지 않았습니다: C:\\PF\\Tomcat 7.0, C:\\PF\\Tomcat 7.0.109",
      "config.json 값을 쓸 수 없습니다(절대 경로가 아니거나 필수 파일이 없음): relative",
      "config.json에서 경로를 읽지 못했습니다(문자열이 아니거나 파일이 깨짐)",
      "자동 탐지 실패: .run/WEB.run.xml의 값(C:\\ws\\gone): 폴더가 없습니다",
    ]);
    assert.deepEqual(items.map(({ auto }) => auto), [
      "자동 탐지 후보 2개라 고르지 않았습니다: C:\\PF\\Tomcat 7.0, C:\\PF\\Tomcat 7.0.109. 절대 경로를 입력하세요",
      undefined,
      undefined,
      "자동 탐지 실패: .run/WEB.run.xml의 값(C:\\ws\\gone): 폴더가 없습니다. 절대 경로를 입력하세요",
    ], "설정·config.json 값을 쓰면 자동 탐지 결과를 싣지 않는다");
    assert.equal(JSON.stringify(snapshot.selected).includes(leak), false);

    await h.worker.request("runner.refresh");
    output.data.environment = environment({
      paths: [tomcat!, jdk8!, { ...jdk17!, path: null, source: "none", ok: false, detail: leak, candidates: ["C:\\jdks\\openjdk-17"] }, websquare!],
    });
    const single = await answer(h, 1, JSON.stringify(output));
    assert.equal(
      reportOf(single).paths[2]!.value,
      "자동 탐지 후보의 release에서 버전을 확인하지 못해 고르지 않았습니다: C:\\jdks\\openjdk-17",
      "후보 하나는 여럿과 다른 사유다",
    );
  });

  test("WebSquare 홈 자동 탐지는 출처와 함께 보이고, 실패하면 이유와 입력 안내를 싣는다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    await shown(h);
    const [tomcat, jdk8, jdk17, websquare] = environment().paths;
    const output = JSON.parse(doctorOk(dir));
    output.data.environment = environment({
      paths: [tomcat!, jdk8!, jdk17!, { ...websquare!, path: "C:\\example\\websquare_home", source: "detected", ok: true, origin: "run-config" }],
    });
    const found = reportOf(await answer(h, 0, JSON.stringify(output))).paths[3]!;
    assert.deepEqual(found, {
      label: "WebSquare 홈",
      value: "C:\\example\\websquare_home · 자동 탐지(.run/WEB.run.xml)",
      ok: true,
      auto: "자동 탐지: C:\\example\\websquare_home (출처: .run/WEB.run.xml)",
    });
    const cases: [Partial<ToolPathCheck>, string][] = [
      [{ path: null, problem: "no-run-config" }, "자동 탐지 실패: .run/WEB.run.xml이 없고 WEBSQUARE_HOME 환경 변수도 없습니다"],
      [{ path: null, problem: "no-property" }, "자동 탐지 실패: .run/WEB.run.xml에 -DWEBSQUARE_HOME이 없고 WEBSQUARE_HOME 환경 변수도 없습니다"],
      [{ path: "$MODULE_DIR$\\ws", origin: "run-config", problem: "unresolved-macro" }, "자동 탐지 실패: .run/WEB.run.xml의 값($MODULE_DIR$\\ws): 풀 수 없는 IntelliJ 매크로가 있습니다"],
      [{ path: "C:\\example\\other", origin: "env", problem: "marker-missing" }, "자동 탐지 실패: WEBSQUARE_HOME 환경 변수의 값(C:\\example\\other): config\\websquare.xml이 없어 WebSquare 홈이 아닙니다"],
      [
        { path: null, origin: "run-config", problem: "ambiguous", candidates: ["C:\\example\\a", "C:\\example\\b"] },
        "자동 탐지 실패: .run/WEB.run.xml의 -DWEBSQUARE_HOME 값이 여러 개라 고르지 않았습니다: C:\\example\\a, C:\\example\\b",
      ],
    ];
    for (const [at, [patch, text]] of cases.entries()) {
      await h.worker.request("runner.refresh");
      output.data.environment = environment({ paths: [tomcat!, jdk8!, jdk17!, { ...websquare!, source: "none", ok: false, detail: "x", ...patch }] });
      const failed = reportOf(await answer(h, at + 1, JSON.stringify(output))).paths[3]!;
      assert.deepEqual([failed.value, failed.auto, failed.ok], [text, `${text}. 절대 경로를 입력하세요`, false], text);
    }
  });

  test("DB 판정이 실패해도 error.details의 점검을 싣고, 모양이 틀리거나 없으면 싣지 않는다", async () => {
    const h = harness();
    oneErp(h);
    await h.start();
    await shown(h);
    const leftover = environment({ ignoredDevLists: ["allowed-dev-databases.json"], prodFingerprints: 0 });
    const failed = await answer(h, 0, doctorFailed("PROD_DB_BLOCKED", "x", { environment: leftover, contextResources: ["HYPERTEXERP"] }));
    assert.equal(failed.selected?.dbPreflight.status, "prod_blocked");
    assert.equal(reportOf(failed).paths.length, 4);

    await h.worker.request("runner.refresh");
    const malformed = await answer(h, 1, doctorFailed("PROD_DB_BLOCKED", "x", { environment: { paths: [] } }));
    assert.equal(malformed.selected?.environment, null);
    await h.worker.request("runner.refresh");
    const bare = await answer(h, 2, doctorFailed("PROD_DB_BLOCKED", "x"));
    assert.equal(bare.selected?.environment, null);
  });

  test("남은 예전 개발 DB 허용 목록 파일은 패널에 넘기지 않는다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    await shown(h);
    const output = JSON.parse(doctorOk(dir));
    output.data.environment = environment({ ignoredDevLists: ["allowed-dev-databases.json", "config.json"] });
    assert.equal("ignored" in reportOf(await answer(h, 0, JSON.stringify(output))), false);
  });

  test("경로 설정을 바꾸면 새 값으로 doctor를 다시 띄운다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    await shown(h);
    assert.equal(doctors(h).length, 1);
    const tomcatOf = (at: number) => (doctors(h)[at]!.options.env as Record<string, string>).OTR_TOMCAT_HOME;
    assert.equal(tomcatOf(0), "");
    await answer(h, 0, doctorOk(dir));
    await h.orca.settings.set("erp-gg.tomcatHome", "  C:\\tools\\tomcat7  ");
    await settle(h);
    assert.equal(doctors(h).length, 2);
    assert.equal(tomcatOf(1), "C:\\tools\\tomcat7");
    await h.orca.settings.set("pollIntervalSeconds", 20);
    await settle(h);
    assert.equal(doctors(h).length, 2, "경로가 아닌 설정은 다시 진단하지 않는다");
  });

  test("doctor가 10초 안에 끝나지 않거나 CLI가 없으면 사전 진단 불가다", async () => {
    const h = harness();
    oneErp(h);
    await h.start();
    await shown(h);
    h.clock.advance(10_000);
    const late = await settle(h);
    assert.equal(doctors(h)[0]!.child.killed, true);
    assert.equal(late.selected?.dbPreflight.status, "unknown");
    assert.match(late.selected?.dbPreflight.detail ?? "", /10초/);

    const missing = harness();
    missing.settings.cliPath = "D:\\missing\\orca-tomcat-runner.mjs";
    oneErp(missing);
    await missing.start();
    await shown(missing);
    const snapshot = await settle(missing);
    assert.equal(doctors(missing).length, 0);
    assert.equal(snapshot.selected?.dbPreflight.status, "unknown");
    assert.match(snapshot.selected?.dbPreflight.detail ?? "", /CLI/);
  });

  test("A→B→A로 돌아오면 처음 A의 늦은 결과는 버리고 지금 선택용으로 한 번만 다시 진단한다", async () => {
    const h = harness();
    const a = h.erpWorktree("erp-a");
    const b = h.erpWorktree("erp-b");
    h.focused = h.addWorkspace(a);
    h.addWorkspace(b);
    await h.start();
    await shown(h);
    await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(b) });
    await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(a) });
    assert.deepEqual(doctors(h).map(({ args }) => args[3]), [a, b]);
    const late = await answer(h, 0, doctorFailed("PROD_DB_BLOCKED", "운영"));
    assert.equal(late.selected?.workspaceKey, workspaceKeyOf(a));
    assert.equal(late.selected?.dbPreflight.status, "checking");
    assert.deepEqual(doctors(h).map(({ args }) => args[3]), [a, b, a]);
    const fresh = await answer(h, 2, doctorOk(a));
    assert.equal(fresh.selected?.dbPreflight.status, "dev_ready");
    assert.equal(doctors(h).length, 3);
  });

  test("숨긴 동안 탭 이동으로 A→B→A가 되면 처음 A의 늦은 결과는 버리고 다시 열 때 한 번만 다시 진단한다", async () => {
    const h = harness();
    const a = h.erpWorktree("erp-a");
    const b = h.erpWorktree("erp-b");
    const idA = h.addWorkspace(a);
    const idB = h.addWorkspace(b);
    h.focused = idA;
    await h.start();
    await shown(h);
    assert.deepEqual(doctors(h).map(({ args }) => args[3]), [a]);
    await shown(h, false);
    await h.focus(idB);
    assert.equal((await h.snapshot()).selected?.workspaceKey, workspaceKeyOf(b));
    await h.focus(idA);
    assert.equal((await h.snapshot()).selected?.workspaceKey, workspaceKeyOf(a));
    assert.equal(doctors(h).length, 1);
    await shown(h, true);
    const late = await answer(h, 0, doctorFailed("PROD_DB_BLOCKED", "운영"));
    assert.equal(late.selected?.workspaceKey, workspaceKeyOf(a));
    assert.equal(late.selected?.dbPreflight.status, "checking");
    assert.deepEqual(doctors(h).map(({ args }) => args[3]), [a, a]);
    const fresh = await answer(h, 1, doctorOk(a));
    assert.equal(fresh.selected?.dbPreflight.status, "dev_ready");
    assert.equal(doctors(h).length, 2);
  });

  test("앞 선택 세대에서 건 재확인 예약은 숨긴 동안 doctor를 띄우지 않고, 다시 열 때 한 번 진단한다", async () => {
    const h = harness();
    const a = h.erpWorktree("erp-a");
    const b = h.erpWorktree("erp-b");
    const idA = h.addWorkspace(a);
    const idB = h.addWorkspace(b);
    h.focused = idA;
    await h.start();
    await shown(h);
    await h.worker.request("runner.refresh");
    assert.equal(doctors(h).length, 1);
    await shown(h, false);
    await h.focus(idB);
    await h.focus(idA);
    const late = await answer(h, 0, doctorFailed("PROD_DB_BLOCKED", "운영"));
    assert.equal(doctors(h).length, 1);
    assert.equal(late.selected?.workspaceKey, workspaceKeyOf(a));
    assert.equal(late.selected?.dbPreflight.status, "checking");
    await shown(h, true);
    assert.equal(doctors(h).length, 2);
    const fresh = await answer(h, 1, doctorOk(a));
    assert.equal(fresh.selected?.dbPreflight.status, "dev_ready");
    assert.equal(doctors(h).length, 2);
  });

  test("선택을 바꾸면 앞 작업트리의 늦은 진단 결과는 버리고 새 작업트리를 진단한다", async () => {
    const h = harness();
    const a = h.erpWorktree("erp-a");
    const b = h.erpWorktree("erp-b");
    h.focused = h.addWorkspace(a);
    h.addWorkspace(b);
    await h.start();
    await shown(h);
    assert.equal(doctors(h).length, 1);
    await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(b) });
    assert.deepEqual(doctors(h).map(({ args }) => args[3]), [a, b]);
    let snapshot = await answer(h, 0, doctorFailed("PROD_DB_BLOCKED", "운영"));
    assert.equal(snapshot.selected?.workspaceKey, workspaceKeyOf(b));
    assert.equal(snapshot.selected?.dbPreflight.status, "checking");
    snapshot = await answer(h, 1, doctorOk(b));
    assert.equal(snapshot.selected?.dbPreflight.status, "dev_ready");
    await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(a) });
    assert.equal(doctors(h).length, 3);
    assert.equal((await preflight(h))?.status, "checking");
    await h.worker.request("runner.selectWorkspace", { workspaceKey: workspaceKeyOf(b) });
    assert.equal(doctors(h).length, 3);
    assert.equal((await preflight(h))?.status, "dev_ready");
  });

  test("오류 코드마다 무엇이·어디서 틀렸고 어떻게 고치는지를 구조로만 만들고, CLI 문구와 운영 값은 싣지 않는다", async () => {
    const h = harness();
    const dir = oneErp(h);
    h.settings["erp-gg.prodDatabases"] = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|acctprod";
    await h.start();
    await shown(h);
    const leak = "jdbc:sqlserver://mssql.fake.example:1433;user=sa;password=fake-mssql-pass";
    const cases: [string, Record<string, unknown> | undefined, string, string, RegExp, string | null][] = [
      ["CONFIG_MISSING", { kind: "paths", key: "websquareHome" }, "config_issue", "실행 경로를 찾지 못했습니다", /\[erp-gg\] WebSquare 홈 경로가 비어 있고 자동 탐지하지 못했습니다. 설정 탭에서 erp-gg의 WebSquare 홈에/, "settings"],
      ["CONFIG_MISSING", { kind: "prod" }, "config_issue", "운영 DB 접속이 없습니다", /\[erp-gg\] 운영 DB 접속이 비어 있어 실행하지 않았습니다\. 설정 탭에서 프로젝트를 고르고 운영 DB 접속을 입력하세요/, "settings"],
      ["CONFIG_INVALID", { kind: "prod", line: 3 }, "config_issue", "erp-gg 운영 DB 접속 형식이 올바르지 않습니다", /운영 DB 접속 3번째 줄의 형식이 JNDI이름=host:port:SID\|계정이 아닙니다/, "settings"],
      ["CONFIG_INVALID", { kind: "config", file: "config.json", key: "jdk8Home" }, "config_issue", "config.json이 올바르지 않습니다", /config\.json의 jdk8Home이\(가\) 올바르지 않습니다/, "settings"],
      ["CONFIG_INVALID", { kind: "fingerprints" }, "config_issue", "운영 DB 지문을 확인하지 못했습니다", /프로젝트마다 운영 DB 접속을 확인하세요/, "settings"],
      [
        "URL_UNRECOGNIZED",
        { violations: [{ code: "URL_UNRECOGNIZED", name: "MSSQL_TEST", source: "context.xml", reason: leak }] },
        "config_issue",
        "운영으로 바꿀 접속을 확인할 수 없습니다",
        /작업트리 context\.xml의 MSSQL_TEST이\(가\) url·username·password만 쓰는 Oracle host:port:SID 정의가 아니어서 운영으로 바꾸지 않았습니다/,
        "workspace",
      ],
      [
        "PROD_DB_BLOCKED",
        { violations: [{ code: "PROD_DB_BLOCKED", name: "PROD-DB-ALIAS", source: "context.xml", reason: leak }, { code: "PROD_DB_BLOCKED", name: "acctprod_DS", source: "context.xml", reason: "x" }] },
        "prod_blocked",
        "운영 DB 접속과 같은 DB가 있어 기동을 막습니다",
        /작업트리 context\.xml의 PROD-DB-ALIAS, context\.xml의 \(이름 숨김\)이\(가\) 운영 DB 접속\(모든 프로젝트의 운영 접속\)과 같은 DB를 가리킵니다/,
        "workspace",
      ],
      ["MIXED_DB_BLOCKED", { dev: 1, prod: 1 }, "unknown", "기동 전 점검이 실패했습니다", /새로고침해 다시 점검하세요/, null],
      ["DEFAULT_JNDI_MISSING", undefined, "config_issue", "기본 JNDI 설정이 빠져 있습니다", /보통 HYPERTEXERP/, "workspace"],
      ["CONTEXT_XML_MISSING", { path: "C:\\x" }, "context_missing", "context.xml 파일이 없습니다", /context\.xml\.example을 참고해/, "workspace"],
      [
        "RENDER_FAILED",
        { file: "WEB-INF/web.xml", items: ["FrameworkFilter.config", leak] },
        "config_issue",
        "인스턴스 경로 치환 대상을 확인하세요",
        /^\[erp-gg\] 작업트리 WEB-INF\/web\.xml.*FrameworkFilter의 config/,
        "workspace",
      ],
      [
        "RENDER_FAILED",
        { file: "WEB-INF/config/sfw_conf.xml", missing: ["WORK_DIR", leak], duplicated: ["SERVER_DIR"] },
        "config_issue",
        "인스턴스 경로 치환 대상을 확인하세요",
        /^\[erp-gg\] 작업트리 WEB-INF\/config\/sfw_conf\.xml.*누락: WORK_DIR.*중복: SERVER_DIR/,
        "workspace",
      ],
      [
        "RENDER_FAILED",
        { file: `C:\\secret\\${leak}`, items: [leak], missing: ["BAD_VAR"] },
        "config_issue",
        "인스턴스 경로 치환 대상을 확인하세요",
        /^\[erp-gg\] 작업트리 설정 파일에서 인스턴스 경로로 치환할 대상을/,
        "workspace",
      ],
      ["UNSUPPORTED_YET", { detected: "erp-gg" }, "cli_mismatch", "설정의 CLI가 erp-gg을(를) 지원하지 않습니다", /최신 CLI로 바꾸세요/, "cli"],
      ["REGISTRY_BUSY", undefined, "unknown", "기동 전 점검이 실패했습니다", /새로고침해 다시 점검하세요/, null],
    ];
    for (const [at, [code, details, status, title, detail, fix]] of cases.entries()) {
      if (at > 0) await h.worker.request("runner.refresh");
      const { selected } = await answer(h, at, doctorFailed(code, leak, details));
      const got = selected!.dbPreflight;
      assert.deepEqual([got.status, got.title, got.code, got.fix], [status, title, code, fix], code);
      assert.match(got.detail, detail, code);
      assert.equal(/mssql\.fake\.example|fake-mssql-pass|acctprod|prod-db\.fake\.example|jdbc:/.test(JSON.stringify(got)), false, `${code}: 가림`);
    }
  });

  test("doctor가 성공해도 보조 JNDI Resource가 없으면 기동을 막지 않는 DB 설정 경고로 보인다", async () => {
    const h = harness();
    const dir = oneErp(h);
    await h.start();
    await shown(h);
    const output = JSON.parse(doctorOk(dir));
    output.data.dbSummary = [
      { name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" },
      { name: "MSSQL_TEST", source: "sfw_conf.xml", target: "DEV 판정 불가" },
      { name: "***", source: "sfw_conf.xml", target: "DEV 판정 불가" },
    ];
    output.data.dbNotices = [
      { code: "SECONDARY_JNDI_MISSING", name: "FACTORY" },
      { code: "SECONDARY_JNDI_MISSING", name: "a".repeat(40) + "f".repeat(40) },
      { code: "DB_UNVERIFIED", name: "MSSQL_TEST" },
      { code: "DB_UNVERIFIED", name: "MSSQL_TEST", source: "sfw_conf.xml" },
      { code: "DB_UNVERIFIED", name: "***", source: "sfw_conf.xml" },
    ];
    const { selected } = await answer(h, 0, JSON.stringify(output));
    assert.equal(selected?.dbPreflight.status, "dev_ready");
    assert.equal(
      selected?.dbPreflight.detail,
      "개발 DB(운영 목록에 없음): HYPERTEXERP · 판정 불가(개발로 봄): sfw_conf.xml의 MSSQL_TEST, sfw_conf.xml의 (이름 숨김)",
    );
    assert.deepEqual(selected?.dbPreflight.warnings, [
      PROD_LIST_EMPTY_WARNING,
      "보조 JNDI FACTORY의 Resource가 작업트리 context.xml에 없습니다. 그 연결을 쓰는 화면은 오류가 날 수 있습니다.",
      "보조 JNDI (이름 숨김)의 Resource가 작업트리 context.xml에 없습니다. 그 연결을 쓰는 화면은 오류가 날 수 있습니다.",
      "MSSQL_TEST의 접속 형식을 판정할 수 없어 운영 DB 접속과 같은지 확인하지 못했습니다. 개발 DB로 보고 띄웁니다. 운영 DB가 아닌지 작업트리 DB 설정을 확인하세요.",
      "sfw_conf.xml의 MSSQL_TEST은(는) 접속 형식을 판정할 수 없어 운영 DB 접속과 같은지 확인하지 못했습니다. 개발 DB로 보고 띄웁니다. 운영 DB가 아닌지 작업트리 DB 설정을 확인하세요.",
      "sfw_conf.xml의 (이름 숨김)은(는) 접속 형식을 판정할 수 없어 운영 DB 접속과 같은지 확인하지 못했습니다. 개발 DB로 보고 띄웁니다. 운영 DB가 아닌지 작업트리 DB 설정을 확인하세요.",
    ]);
    // 어느 프로젝트에든 운영 접속이 생기면 운영 목록 경고는 사라진다.
    await h.orca.settings.set("erp-ggfac.prodDatabases", "HYPERTEXERP=prod3-db.fake.example:1521:PROD3|fake-w");
    await settle(h);
    await answer(h, 1, JSON.stringify(output));
    assert.equal((await preflight(h))?.warnings.includes(PROD_LIST_EMPTY_WARNING), false);
  });

  test("erp-ggfac 작업트리의 판정 안내도 그 프로젝트를 앞에 두고 개발 DB 허용 목록이나 팀 파일을 안내하지 않는다", async () => {
    const h = harness();
    const fac = h.erpWorktree("fac", "erp-ggfac");
    h.focused = h.addWorkspace(fac);
    await h.start();
    await shown(h);
    const { selected } = await answer(h, 0, doctorFailed("PROD_DB_BLOCKED", "x", { violations: [{ code: "PROD_DB_BLOCKED", name: "CONTROL", source: "context.xml", reason: "x" }] }));
    assert.equal(selected?.erpType, "erp-ggfac");
    assert.match(selected?.dbPreflight.detail ?? "", /^\[erp-ggfac\] 작업트리 context\.xml의 CONTROL이\(가\) 운영 DB 접속/);
    assert.doesNotMatch(selected?.dbPreflight.detail ?? "", /allowed-dev-databases|허용 목록/);
  });

  test("이전 CLI가 erp-dcode를 UNSUPPORTED_YET으로 거절하면 cli_mismatch와 최신 CLI 안내를 보인다", async () => {
    const h = harness();
    const dcode = h.erpWorktree("dcode", "erp-dcode");
    h.focused = h.addWorkspace(dcode);
    await h.start();
    await shown(h);
    const { selected } = await answer(h, 0, doctorFailed("UNSUPPORTED_YET", "erp-dcode는 아직 지원하지 않습니다", { detected: "erp-dcode" }));
    assert.equal(selected?.erpType, "erp-dcode");
    const got = selected!.dbPreflight;
    assert.deepEqual([got.status, got.title, got.code, got.fix], ["cli_mismatch", "설정의 CLI가 erp-dcode을(를) 지원하지 않습니다", "UNSUPPORTED_YET", "cli"]);
    assert.match(got.detail, /^\[erp-dcode\] 설정의 CLI가 이 프로젝트를 모르는 이전 버전입니다.*최신 CLI로 바꾸세요/);
  });

  test("CLI가 단일 레이블 MSSQL 호스트를 ***로 가린 doctor 응답은 db-preview 요약과 경고 모두 (이름 숨김)으로 보인다", async () => {
    const h = harness();
    const dcode = h.erpWorktree("dcode", "erp-dcode");
    h.focused = h.addWorkspace(dcode);
    await h.start();
    await shown(h);
    const output = JSON.parse(doctorOk(dcode, "erp-dcode"));
    output.data.dbSummary = [
      { name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" },
      { name: "***", source: "sfw_conf.xml", target: "DEV 판정 불가" },
    ];
    output.data.dbNotices = [{ code: "DB_UNVERIFIED", name: "***", source: "sfw_conf.xml" }];
    const { selected } = await answer(h, 0, JSON.stringify(output));
    assert.equal(selected?.dbPreflight.detail, "개발 DB(운영 목록에 없음): HYPERTEXERP · 판정 불가(개발로 봄): sfw_conf.xml의 (이름 숨김)");
    assert.ok(
      selected?.dbPreflight.warnings.includes(
        "sfw_conf.xml의 (이름 숨김)은(는) 접속 형식을 판정할 수 없어 운영 DB 접속과 같은지 확인하지 못했습니다. 개발 DB로 보고 띄웁니다. 운영 DB가 아닌지 작업트리 DB 설정을 확인하세요.",
      ),
    );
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
    const message = `failed jdbc:oracle:thin:@db.example:1521:x ${["password", "=fake-pw"].join("")} at 192.0.2.7 UnknownHostException: db-host.example.invalid ${"cd".repeat(32)}`;
    h.focused = h.addWorkspace(dir);
    h.writeState(h.state(dir, { status: "failed", lastError: { code: "JNDI_FAILED", message } }));
    await h.start();
    const view = (await h.snapshot()).active.instance;
    assert.equal(view?.lastError?.message, "failed jdbc:*** password=*** at *** UnknownHostException: *** ***");
    assert.equal(view?.db, "개발 DB(운영 목록에 없음): HYPERTEXERP");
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
    assert.equal(h.commandRuns.length, 0);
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
    assert.equal(h.commandRuns.length, 1);
    const { file, args, options, child } = h.commandRuns[0]!;
    assert.equal(file, h.settings.nodePath);
    assert.deepEqual(args, [h.settings.cliPath, "start", "--workspace", dir, "--db-lists"]);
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
    h.commandRuns[0]!.child.emit("close", 0);
    const done = await settle(h);
    assert.deepEqual(done.pending, []);
    assert.deepEqual(done.notices.map(({ kind, tone, message }) => [kind, tone, message]), [["start", "success", "기동했습니다."]]);
    assert.equal(done.active.instance?.status, "running");
    assert.equal(h.clock.delays().includes(1_000), false);
    assert.equal(h.commandRuns.length, 1);
  });

  test("CLI가 state.json을 남기지 못하고 실패하면 터미널 안내 대신 doctor를 다시 돌려 원인을 카드에 보인다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    const before = h.doctorRuns.length;
    h.commandRuns[0]!.child.emit("close", 1);
    const [notice] = (await settle(h)).notices;
    assert.equal(notice?.tone, "danger");
    assert.equal(notice?.message.includes("orca-tomcat-runner doctor"), false, "패널 사용자에게 터미널 명령을 요구하지 않는다");
    assert.match(notice?.message ?? "", /기록 전에 멈춤.*점검을 다시 돌려 원인을 카드 위쪽에/);
    assert.equal(h.statusBar().at(-1)?.text, "Tomcat 오류");
    assert.equal(h.doctorRuns.length, before + 1, "실패 뒤 doctor를 한 번 다시 돌린다");
    const blocked = JSON.stringify({
      schemaVersion: 1,
      ok: false,
      command: "doctor",
      error: {
        code: "PROD_DB_BLOCKED",
        message: "막음",
        details: { violations: [{ code: "PROD_DB_BLOCKED", name: "HYPERTEXERP", source: "context.xml", reason: "x" }] },
      },
    });
    const { child } = h.doctorRuns.at(-1)!;
    child.stdout.emit("data", Buffer.from(blocked));
    child.emit("close", 1);
    const { selected } = await settle(h);
    assert.equal(selected?.dbPreflight.status, "prod_blocked");
    assert.match(selected?.dbPreflight.detail ?? "", /\[erp-gg\] 작업트리 context\.xml의 HYPERTEXERP이\(가\) 운영 DB 접속\(모든 프로젝트의 운영 접속\)과 같은 DB를 가리킵니다/);
  });

  test("기동 실패 안내에는 긴 작업트리 경로를 싣지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree(hangulPath(h, 574));
    assert.equal(dir.length, 574);
    assert.ok(Buffer.byteLength(dir, "utf8") > 1_024);
    h.focused = h.addWorkspace(dir);
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    h.commandRuns[0]!.child.emit("close", 1);
    const [notice] = (await settle(h)).notices;
    assert.equal(notice?.tone, "danger");
    assert.equal(/--workspace|…|긴/.test(notice?.message ?? ""), false, "안내에 작업트리 경로를 싣지 않는다");
  });

  test("실패가 state.json에 남았으면 자세한 이유는 마지막 오류에 두고, 안내는 실패만 알린다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    h.writeState(
      h.state(dir, { instanceUuid: OTHER_UUID, status: "failed", phase: "building", lastError: { code: "BUILD_FAILED", message: "빌드 실패" } }),
    );
    h.commandRuns[0]!.child.emit("close", 1);
    const snapshot = await settle(h);
    assert.deepEqual(
      snapshot.notices.map(({ tone, message }) => [tone, message]),
      [["danger", "기동하지 못했습니다(종료 코드 1). 이유는 카드의 마지막 오류를 확인하세요."]],
    );
    assert.equal(snapshot.active.instance?.lastError?.code, "BUILD_FAILED");
  });

  test("이전 CLI가 호환 표시를 거절해 기동·재시작이 종료 코드 2로 끝나면 CLI 경로를 확인하라고 알린다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    h.commandRuns[0]!.child.emit("close", 2);
    const snapshot = await settle(h);
    assert.deepEqual(snapshot.notices.map(({ tone, message }) => [tone, message]), [["danger", CLI_MISMATCH]]);
  });

  test("이전 CLI가 동기화를 INVALID_ARGUMENT로 거절하면 같은 안내를 보이고 원문은 싣지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    const state = await h.running(dir);
    await h.start();
    await h.worker.request("runner.sync", targetOf(state));
    const refused = JSON.stringify({
      schemaVersion: 1,
      ok: false,
      command: "sync",
      error: { code: "INVALID_ARGUMENT", message: "sync에서 쓸 수 없는 인자입니다: --db-lists" },
    });
    h.commandRuns[0]!.child.stdout.emit("data", Buffer.from(refused));
    h.commandRuns[0]!.child.emit("close", 2);
    const { notices } = await settle(h);
    assert.deepEqual(notices.map(({ tone, message }) => [tone, message]), [["danger", CLI_MISMATCH]]);
  });

  test("node를 띄우지 못하면 진행 중으로 남기지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    await h.start();
    await h.worker.request("runner.start", startOf(dir));
    h.commandRuns[0]!.child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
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
    assert.deepEqual(h.commandRuns[0]?.args.slice(1), ["start", "--workspace", dir, "--debug", "--db-lists"]);
    await h.focus("other");
    const state = await h.running(other, { id: "aaaaaaaaaaaa" });
    const reply = await h.worker.request("runner.restart", targetOf(state));
    assert.equal(reply.ok, true);
    assert.deepEqual(h.commandRuns[1]?.args.slice(1), ["restart", "--workspace", other, "--db-lists", "--instance", state.instanceUuid]);
    assert.equal(h.commandRuns[1]?.options.stdio, "ignore");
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
    assert.equal(h.commandRuns.length, 1);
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
    assert.equal(h.commandRuns.length, 0);
  });

  test("CLI를 찾지 못하면 실행하지 않고 이유를 답한다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.settings.cliPath = "D:\\missing\\orca-tomcat-runner.mjs";
    h.focused = h.addWorkspace(dir);
    await h.start();
    const reply = await h.worker.request("runner.start", startOf(dir));
    assert.equal(!reply.ok && reply.code, "CLI_NOT_FOUND");
    assert.equal(h.commandRuns.length, 0);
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
    assert.equal(h.commandRuns.length, 0);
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
    assert.equal(h.commandRuns.length, 0);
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
    assert.equal(h.commandRuns.length, 0);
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
    assert.equal(h.commandRuns.length, 0);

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
    assert.equal(h.commandRuns.length, 0);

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

interface ReconfirmHookRig {
  monitor: Monitor;
  actions: Actions;
  afterReconfirm: (() => void) | null;
  prod: string;
  announced: ProdArmed[];
  removeAnnounced: { armed: RemoveArmed; panelId: string }[];
}

function wireWithReconfirmHook(
  h: Harness,
  storage: { remembered: string | null; remember(workspaceKey: string): Promise<void> } = {
    remembered: null,
    remember: async () => undefined,
  },
): ReconfirmHookRig {
  const host = {
    has: () => false,
    call: async (method: string) => (method === "workspace.readContext" ? h.context() : h.list()),
  } as unknown as OrcaWorkerApi["host"];
  const client = createRunnerClient({
    locate: () => ({ ok: true, node: "C:\fake\node.exe", cli: "C:\fake\orca-tomcat-runner.mjs" }),
    spawn: (file, args, options) => {
      const child = new FakeChild();
      h.commandRuns.push({ file, args: [...args], options: { ...options }, child });
      return child as never;
    },
    env: {},
    home: path.join(h.root, "home"),
    otrRoot: h.otrHome,
    settings: () => ({
      projects: { "erp-gg": EMPTY_RUNNER_PROJECT, "erp-ggfac": EMPTY_RUNNER_PROJECT, "erp-dcode": EMPTY_RUNNER_PROJECT },
    }),
    clock: h.clock,
  });
  const wired = { afterReconfirm: null, prod: "", announced: [] as ProdArmed[], removeAnnounced: [] } as unknown as ReconfirmHookRig;
  wired.actions = createActions({
    client,
    refreshStates: () => wired.monitor.refreshStates(),
    refreshWorkspaceAndStates: () => wired.monitor.refreshWorkspaceAndStates(),
    inspectOnDisk: (id) => wired.monitor.inspectOnDisk(id),
    find: (workspaceKey) => wired.monitor.find(workspaceKey),
    sizeOf: (view) => wired.monitor.sizeOf(view),
    sizeUnknownOf: (view) => wired.monitor.sizeUnknownOf(view),
    workspaceOf: (scope) => wired.monitor.workspaceOf(scope),
    takeTicket: (scope) => {
      const ticket = wired.monitor.takeTicket(scope);
      return {
        async reconfirm() {
          const confirmed = await ticket.reconfirm();
          wired.afterReconfirm?.();
          return confirmed;
        },
      };
    },
    selectWorkspace: (workspaceKey) => wired.monitor.selectWorkspace(workspaceKey),
    now: () => h.clock.now(),
    prodDatabases: () => wired.prod,
    announceProd: (armed) => void wired.announced.push(armed),
    announceRemove: (armed, panelId) => void wired.removeAnnounced.push({ armed, panelId }),
  });
  wired.monitor = createMonitor({
    host,
    clock: h.clock,
    otrRoot: h.otrHome,
    pollSeconds: () => 10,
    cliError: () => null,
    activity: wired.actions.activity,
    publish: () => undefined,
    log: () => undefined,
    remembered: storage.remembered,
    remember: (workspaceKey) => storage.remember(workspaceKey),
    prodAllowlist: () => null,
    preflightOf: () => ({ status: "checking", label: "DB 확인 중…", title: "", detail: "", code: null, fix: null, warnings: [] }),
    environmentOf: () => null,
    diagnose: () => undefined,
    selectionChanged: () => undefined,
  });
  return wired;
}

describe("선택 기억 저장 순서", () => {
  test("저장 중에 앞서 저장된 작업트리로 되돌리면 저장값도 마지막 선택으로 수렴한다", async () => {
    const h = harness();
    const bots = path.join(h.root, "Bots");
    fs.mkdirSync(bots);
    h.focused = h.addWorkspace(bots, { kind: "folder", hostId: null, name: "Bots", branch: null });
    const a = workspaceKeyOf(h.erpWorktree("erp-a"));
    const b = workspaceKeyOf(h.erpWorktree("erp-b"));
    h.addWorkspace(path.join(h.root, "erp-a"));
    h.addWorkspace(path.join(h.root, "erp-b"));
    let stored = a;
    const writes: string[] = [];
    const firstWrite = Promise.withResolvers<void>();
    const wired = wireWithReconfirmHook(h, {
      remembered: a,
      async remember(workspaceKey) {
        writes.push(workspaceKey);
        if (writes.length === 1) await firstWrite.promise;
        stored = workspaceKey;
      },
    });
    await wired.monitor.refreshWorkspaceAndStates();
    assert.equal((await wired.monitor.selectWorkspace(b))?.selected?.workspaceKey, b);
    assert.deepEqual(writes, [b]);
    assert.equal((await wired.monitor.selectWorkspace(a))?.selected?.workspaceKey, a);
    firstWrite.resolve();
    for (let wait = 0; wait < 20 && writes.length < 2; wait++) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes, [b, a]);
    assert.equal(stored, a);
    wired.monitor.dispose();
  });
});

test("운영 확인 뒤 실행 직전에 설정의 운영 목록을 지우면 실행하지 않는다", async () => {
  const h = harness();
  const dir = h.erpWorktree("erp-gg");
  h.focused = h.addWorkspace(dir);
  const wired = wireWithReconfirmHook(h);
  wired.prod = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-prod-user|fake-prod-pass";
  await wired.monitor.refreshWorkspaceAndStates();
  const armed = await wired.actions.armProd({ requestId: "r1", workspaceKey: workspaceKeyOf(dir), kind: "start" });
  assert.ok(armed.ok, JSON.stringify(armed));
  wired.afterReconfirm = () => {
    wired.prod = "";
  };
  const reply = await wired.actions.start({ ...startOf(dir), prodToken: wired.announced[0]!.token });
  assert.equal(reply.ok ? null : reply.code, "PROD_LIST_CHANGED");
  assert.equal(h.commandRuns.length, 0);
  wired.monitor.dispose();
});

describe("마지막 포커스 확인 직후의 전환", () => {
  async function prepared(running: boolean) {
    const h = harness();
    const dirA = h.erpWorktree("erp-a");
    const a = h.addWorkspace(dirA);
    const b = h.addWorkspace(h.erpWorktree("erp-b"));
    h.focused = a;
    const state = running ? await h.running(dirA) : null;
    const wired = wireWithReconfirmHook(h);
    await wired.monitor.refreshWorkspaceAndStates();
    wired.afterReconfirm = () => {
      wired.afterReconfirm = null;
      h.focused = b;
      wired.monitor.noteFocus(b);
    };
    return { h, dirA, state, wired };
  }
  const outcome = (reply: ActionReply) => (reply.ok ? "ok" : reply.code);

  test("카드 기동은 마지막 readContext 응답 뒤 실행 직전에 포커스가 옮겨지면 실행하지 않는다", async () => {
    const { h, dirA, wired } = await prepared(false);
    assert.equal(outcome(await wired.actions.start(startOf(dirA))), "STALE_TARGET");
    assert.equal(h.commandRuns.length, 0);
    wired.monitor.dispose();
  });

  test("카드 동기화도 같은 틈의 포커스 전환을 실행 직전에 알아챈다", async () => {
    const { h, state, wired } = await prepared(true);
    assert.equal(outcome(await wired.actions.sync(targetOf(state!))), "STALE_TARGET");
    assert.equal(h.commandRuns.length, 0);
    wired.monitor.dispose();
  });

  for (const kind of ["start", "stop"] as const) {
    test(`팔레트 ${kind}도 같은 틈의 포커스 전환을 실행 직전에 알아챈다`, async () => {
      const { h, wired } = await prepared(kind === "stop");
      assert.match(await wired.actions.runCurrent(kind), /대상이 바뀌어 실행하지 않았습니다/);
      assert.equal(h.commandRuns.length, 0);
      wired.monitor.dispose();
    });
  }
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
      assert.equal(h.commandRuns.length, 0);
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
      assert.equal(h.commandRuns.length, 0);
    });

    test(`카드의 ${kind}는 이벤트가 아직 오지 않은 전환도 실행 직전에 알아챈다`, async () => {
      const { h, state, b } = await twoWorktrees();
      const gate = h.holdOneProbeAfter(1);
      const reply = send(h, kind, state);
      await gate.held.promise;
      h.focused = b;
      gate.release();
      assert.equal(outcome(await reply), "STALE_TARGET");
      assert.equal(h.commandRuns.length, 0);
    });

    test(`카드의 ${kind}는 같은 워크트리의 터미널만 바뀌면 그대로 실행한다`, async () => {
      const { h, state, a } = await twoWorktrees();
      const gate = h.holdOneProbeAfter(1);
      const reply = send(h, kind, state);
      await gate.held.promise;
      await h.focus(a);
      gate.release();
      assert.equal(outcome(await reply), "ok");
      assert.equal(h.commandRuns.length, 1);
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
    assert.equal(h.commandRuns.length, 0);
  });

  test("목록에서 지정한 중지는 포커스를 옮겨도 그 인스턴스를 멈춘다", async () => {
    const { h, state, b } = await twoWorktrees();
    const gate = h.holdOneProbeAfter(1);
    const reply = h.worker.request("runner.stop", { ...targetOf(state), from: "list" });
    await gate.held.promise;
    await h.focus(b);
    gate.release();
    assert.equal(outcome(await reply), "ok");
    assert.deepEqual(h.commandRuns[0]?.args.slice(1), ["stop", "--id", ID, "--json"]);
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
    assert.equal(h.commandRuns.length, 0);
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
      assert.equal(h.commandRuns.length, 0);
    });

    test(`${command}는 다른 워크트리에 갔다가 돌아와도 실행하지 않는다`, async () => {
      const { h, a, b, gate, message } = await pressed(command, instances);
      const moved = [h.focus(b), h.focus(a)];
      gate.release();
      assert.match(String(await message), /대상이 바뀌어 실행하지 않았습니다/);
      await Promise.all(moved);
      assert.equal(h.commandRuns.length, 0);
    });

    test(`${command}는 이벤트가 아직 오지 않은 전환도 알아챈다`, async () => {
      const { h, b, gate, message } = await pressed(command, instances);
      h.focused = b;
      gate.release();
      assert.match(String(await message), /대상이 바뀌어 실행하지 않았습니다/);
      assert.equal(h.commandRuns.length, 0);
    });

    test(`${command}는 포커스를 아직 모를 때 누른 뒤 옮겨도 실행하지 않는다`, async () => {
      const { h, b, gate, message } = await pressed(command, instances, true);
      const moved = h.focus(b);
      gate.release();
      assert.match(String(await message), /대상이 바뀌어 실행하지 않았습니다/);
      await moved;
      assert.equal(h.commandRuns.length, 0);
    });

    test(`${command}는 같은 워크트리의 터미널만 바뀌면 그대로 실행한다`, async () => {
      const { h, a, gate, message } = await pressed(command, instances);
      const moved = h.focus(a);
      gate.release();
      assert.match(String(await message), /요청을 보냈습니다/);
      await moved;
      assert.equal(h.commandRuns.length, 1);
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
    assert.equal(h.commandRuns.length, 0);

    const reply = await h.worker.request("runner.stop", { ...targetOf(state), from: "list" });
    assert.equal(reply.ok, true);
    const { args, options } = h.commandRuns[0]!;
    assert.deepEqual(args.slice(1), ["stop", "--id", ID, "--json"]);
    assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
    assert.equal(options.shell, false);
    assert.equal(options.detached, true);

    h.writeState({ ...state, status: "stopped", phase: "idle", pid: null, webReady: false });
    h.commandRuns[0]!.child.stdout.emit("data", Buffer.from(envelope("stop", { ...state, status: "stopped", pid: null })));
    h.commandRuns[0]!.child.emit("close", 0);
    const done = await settle(h);
    assert.deepEqual(done.pending, []);
    assert.deepEqual(done.notices.map(({ kind, tone, message }) => [kind, tone, message]), [["stop", "success", "중지했습니다."]]);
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
    h.commandRuns[0]!.child.stdout.emit("data", bytes.subarray(0, 90));
    h.commandRuns[0]!.child.stdout.emit("data", bytes.subarray(90));
    h.commandRuns[0]!.child.emit("close", 1);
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
    assert.deepEqual(h.commandRuns[0]?.args.slice(1), ["sync", "--workspace", dir, "--json", "--db-lists"]);
    const data = { id: ID, instanceDir: state.instanceDir, copied: 3, skipped: 10, removed: 1 };
    h.commandRuns[0]!.child.stdout.emit("data", Buffer.from(envelope("sync", data)));
    h.commandRuns[0]!.child.emit("close", 0);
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
    h.commandRuns[0]!.child.stdout.emit("data", Buffer.from(envelope("sync", null).slice(1)));
    h.commandRuns[0]!.child.emit("close", 0);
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
    assert.deepEqual(h.commandRuns.map(({ child }) => child.killed), [false, false]);
    assert.equal(h.commandRuns.length, 2);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.otrHome, "instances", "aaaaaaaaaaaa", "state.json"), "utf8")).status, "running");
    const calls = h.host.calls.length;
    h.commandRuns[0]!.child.emit("close", 0);
    h.commandRuns[1]!.child.emit("close", 0);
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
    assert.equal(fs.readFileSync(mark, "utf8"), `start --workspace ${dir} --debug --db-lists`);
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
    const cli = h.commandRuns[0]!.args[0]!;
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
    const env = h.commandRuns[0]?.options.env as Record<string, string>;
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
    const env = h.commandRuns[0]?.options.env as Record<string, string>;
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
      "cleanupCandidate",
      "displayPath",
      "erpType",
      "httpPort",
      "id",
      "instanceUuid",
      "openableUrl",
      "phase",
      "prodDatabase",
      "sizeBytes",
      "sizeUnknown",
      "stateReadable",
      "status",
      "transitioning",
      "workspaceKey",
      "workspaceMissing",
      "workspaceName",
    ]);
    assert.match(snapshot.active.instance?.db ?? "", /^개발 DB\(운영 목록에 없음\): 가짜DB0, .*외 \d+건$/);
  });

  async function drawn(snapshot: RunnerSnapshot) {
    const view = await mount(panel, {
      host: mockHost({ requests: { "runner.snapshot": snapshot, "runner.refresh": snapshot, "runner.visibility": null } }),
    });
    const url = view.find({ type: "Code" })?.text;
    if (view.find({ type: "Collapsible", label: "자세히" }) !== null) await view.toggle({ type: "Collapsible", label: "자세히" });
    const items = (view.find({ type: "KeyValue", label: "접속 정보" })?.props.items ?? []) as { label: string; value: string | number }[];
    // 목록 행과 설정 탭도 그려 본다(탭마다 따로 그린다).
    await view.select({ type: "Tabs" }, "instances");
    await view.select({ type: "Tabs" }, "settings");
    const result = {
      warnings: [...view.warnings],
      errors: [...view.errors],
      facts: { URL: url, ...Object.fromEntries(items.map(({ label, value }) => [label, value])) } as Record<string, unknown>,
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
    assert.equal(h.commandRuns.length, 0);

    const { id, instanceUuid, workspaceKey } = snapshot.instances[0]!;
    const stopped = await h.worker.request("runner.stop", { workspaceKey, instanceId: id, instanceUuid, from: "list" });
    assert.equal(stopped.ok, true);
    assert.deepEqual(h.commandRuns.map(({ args }) => args.slice(1)), [["stop", "--id", ID, "--json"]]);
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
    assert.deepEqual(h.commandRuns[0]?.args.slice(1), ["start", "--workspace", dir, "--db-lists"]);
    h.commandRuns[0]!.child.emit("close", 0);

    await h.running(dir);
    const running = await settle(h);
    assert.equal(running.active.instance?.status, "running");
    const row = running.instances[0]!;
    const target = { workspaceKey: row.workspaceKey, instanceId: row.id, instanceUuid: row.instanceUuid };
    assert.equal((await h.worker.request("runner.stop", { ...target, from: "card" })).ok, true);
    h.commandRuns[1]!.child.emit("close", 0);
    await settle(h);
    assert.equal((await h.worker.request("runner.restart", target)).ok, true);
    assert.deepEqual(h.commandRuns[2]?.args.slice(1), ["restart", "--workspace", dir, "--db-lists", "--instance", row.instanceUuid]);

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

  test("로컬 ERP 작업트리 60개는 선택기에 50개만 싣되 고른 것은 빼지 않고 이름을 한도 안으로 줄인다", async () => {
    const h = harness();
    const dirs = Array.from({ length: 60 }, (_, at) => h.erpWorktree(`erp-${String(at).padStart(2, "0")}`));
    for (const dir of dirs) h.addWorkspace(dir, { name: "긴".repeat(400), branch: `feat/${"가".repeat(400)}` });
    h.storage.selectedWorkspaceKey = workspaceKeyOf(dirs[59]!);
    const plain = path.join(h.root, "Bots");
    fs.mkdirSync(plain);
    h.focused = h.addWorkspace(plain);
    await h.start();
    const snapshot = await h.snapshot();
    assert.equal(snapshot.workspacesTotal, 60);
    assert.equal(snapshot.workspaces.length, 50);
    assert.equal(snapshot.selected?.workspaceKey, workspaceKeyOf(dirs[59]!));
    assert.ok(snapshot.workspaces.some(({ workspaceKey }) => workspaceKey === workspaceKeyOf(dirs[59]!)));
    for (const option of snapshot.workspaces) {
      assert.ok(Buffer.byteLength(option.label, "utf8") <= 256, option.label);
      assert.ok(option.label.length <= 1_024);
    }
    assert.ok(Buffer.byteLength(snapshot.selected?.displayName ?? "", "utf8") <= 256);
    assert.ok(bytes(snapshot) <= SNAPSHOT_BUDGET, String(bytes(snapshot)));

    const options = dirs.map((dir, at) => ({
      workspaceKey: workspaceKeyOf(dir),
      label: `erp-gg · feat/${at}`,
      displayName: "erp-gg",
      branch: `feat/${at}`,
      running: true,
      httpPort: 18_000 + at,
    }));
    const last = { ...snapshot.selected!, workspaceKey: options[59]!.workspaceKey };
    const fitted = fitSnapshot({ ...snapshot, workspaces: options, selected: last }, snapshot.instances);
    assert.equal(fitted.workspaces.length, 50);
    assert.equal(fitted.workspaces.at(-1)?.workspaceKey, options[59]!.workspaceKey);
    assert.deepEqual(fitted.workspaces.slice(0, 49), options.slice(0, 49));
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
    h.commandRuns[0]!.child.emit("close", 0);
    await h.running(dir);
    await settle(h);
    await h.worker.command("restartCurrent");
    h.commandRuns[1]!.child.emit("close", 0);
    await settle(h);
    await h.worker.command("stopCurrent");
    assert.deepEqual(h.commandRuns.map(({ args }) => args.slice(1)), [
      ["start", "--workspace", dir, "--debug", "--db-lists"],
      ["restart", "--workspace", dir, "--db-lists", "--instance", UUID],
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
    assert.equal(h.commandRuns.length, 0);
  });

  test("refresh는 실행 중 개수를 알리고 CLI를 띄우지 않는다", async () => {
    const h = harness();
    await h.running(h.erpWorktree("erp-gg"));
    await h.start();
    assert.equal(await h.worker.command("refresh"), "Tomcat 실행 중 1개");
    assert.equal(h.commandRuns.length, 0);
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

describe("운영 DB 조회 모드", () => {
  const PROD = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-prod-user|fake-prod-pass";
  const envOf = (run: SpawnCall) => run.options.env as Record<string, string>;
  /** 확인 토큰은 요청 응답이 아니라 열린 패널로 보낸 runner.prodArmed에만 있다. */
  const announced = (h: Harness) =>
    h.worker.posts.filter(({ event }) => event === "runner.prodArmed").map(({ payload }) => payload as ProdArmed);
  async function arm(h: Harness, request: { workspaceKey: string; kind: "start" | "restart"; instanceUuid?: string }): Promise<string> {
    const before = announced(h).length;
    const requestId = `r${before}`;
    const reply = await h.worker.request("runner.armProd", { requestId, ...request });
    assert.ok(reply.ok, JSON.stringify(reply));
    assert.equal(JSON.stringify(reply).includes("token"), false, "요청 응답에는 확인 토큰을 싣지 않는다");
    const posted = announced(h).slice(before);
    assert.equal(posted.length, 1);
    assert.deepEqual(
      [posted[0]!.requestId, posted[0]!.workspaceKey, posted[0]!.kind, posted[0]!.instanceUuid],
      [requestId, request.workspaceKey, request.kind, request.instanceUuid ?? null],
    );
    return posted[0]!.token;
  }
  const fingerprintOf = (host: string, port: number, sid: string) =>
    createHash("sha256").update(`${host.toLowerCase()}:${port}:${sid.toLowerCase()}`).digest("hex");

  function prodHarness(prodDatabases = PROD): { h: Harness; dir: string } {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    h.settings["erp-gg.prodDatabases"] = prodDatabases;
    h.settings["erp-gg.devDatabases"] = "dev=dev-db.fake.example:1521:dev";
    return { h, dir };
  }

  test("allowlist는 prod일 때만 start·restart에 --allow-prod를 붙이고 다른 명령에는 받지 않는다", () => {
    assert.deepEqual(runnerArgs({ kind: "start", workspacePath: WORKTREE, debug: false, prod: true, expectInstance: null }), {
      ok: true,
      args: ["start", "--workspace", WORKTREE, "--db-lists", "--allow-prod"],
    });
    assert.deepEqual(runnerArgs({ kind: "restart", workspacePath: WORKTREE, instanceUuid: UUID, prod: true }), {
      ok: true,
      args: ["restart", "--workspace", WORKTREE, "--db-lists", "--instance", UUID, "--allow-prod"],
    });
    for (const bad of [
      { kind: "start", workspacePath: WORKTREE, debug: false, prod: "yes" },
      { kind: "restart", workspacePath: WORKTREE },
      { kind: "sync", workspacePath: WORKTREE, prod: true },
      { kind: "doctor", workspacePath: WORKTREE, prod: true },
      { kind: "stop", instanceId: ID, prod: true },
    ]) {
      assert.equal(runnerArgs(bad as never).ok, false, JSON.stringify(bad));
    }
  });

  test("패널 스냅샷에는 운영 목록을 호스트 없이 건수와 가린 요약으로만 싣는다", async () => {
    const { h } = prodHarness(`${PROD}\n# 주석\nFACTORY=prod-db2.fake.example:1522:PROD2|fake-u|fake-p`);
    await h.start();
    const { prodAllowlist: { "erp-gg": prodAllowlist } } = await h.snapshot();
    assert.deepEqual(prodAllowlist, {
      count: 2,
      entries: ["HYPERTEXERP PROD ***:1521/prod1", "FACTORY PROD ***:1522/prod2"],
      error: null,
    });
    assert.equal(JSON.stringify(await h.snapshot()).includes("fake.example"), false);
    assert.equal(JSON.stringify(await h.snapshot()).includes("fake-prod-pass"), false, "계정·비밀번호는 패널에 싣지 않는다");
    h.settings["erp-gg.prodDatabases"] = "";
    await h.orca.settings.set("erp-gg.prodDatabases", "broken line");
    assert.deepEqual((await settle(h)).prodAllowlist["erp-gg"], { count: 0, entries: [], error: "1번째 줄의 형식이 JNDI이름=host:port:SID|계정이 아닙니다." });
  });

  test("일반 기동·doctor에는 운영 목록을 빈 값으로 가리고, 확인 없이 prodToken을 보내면 거절한다", async () => {
    const { h, dir } = prodHarness();
    await h.start();
    await h.worker.request("runner.visibility", { visible: true });
    await h.snapshot();
    assert.equal(envOf(h.doctorRuns[0]!).OTR_PROD_DATABASES, "");
    assert.equal(envOf(h.doctorRuns[0]!).OTR_DEV_DATABASES, undefined, "남은 예전 개발 DB 목록은 CLI에 넘기지 않는다");

    const forged = await h.worker.request("runner.start", { ...startOf(dir), prodToken: "made-up" });
    assert.deepEqual(forged.ok ? null : forged.code, "PROD_UNCONFIRMED");
    assert.equal(h.commandRuns.length, 0);

    assert.ok((await h.worker.request("runner.start", startOf(dir))).ok);
    assert.equal(h.commandRuns[0]!.args.includes("--allow-prod"), false);
    assert.equal(envOf(h.commandRuns[0]!).OTR_PROD_DATABASES, "");
    assert.match(envOf(h.commandRuns[0]!).OTR_PANEL_LAUNCH ?? "", /^[0-9a-f]{64}$/, "패널 기동에는 패널 표가 붙는다");
  });

  test("운영 확인은 사전 진단이 본 context.xml Resource 가운데 운영 접속에 이름이 없는 것을 개발 DB 그대로로 보이고, 0건 일치는 만들지 않는다", async () => {
    const { h, dir } = prodHarness();
    await h.start();
    await h.worker.request("runner.visibility", { visible: true });
    await h.snapshot();
    const doctor = (resources: string[]) =>
      JSON.stringify({
        schemaVersion: 1,
        ok: true,
        command: "doctor",
        data: {
          id: "0123456789ab",
          workspacePath: dir,
          erpType: "erp-gg",
          checks: [],
          dbSummary: resources.map((name) => ({ name, source: "context.xml", target: "DEV ***:1521/dev" })),
          dbConnectivity: "unverified",
          environment: {
            paths: (["tomcatHome", "jdk8Home", "gradleJdkHome", "websquareHome"] as const).map((key) => ({ key, path: "C:\\t", source: "setting", ok: true, detail: "d", candidates: [] })),
            ignoredDevLists: [],
            prodCount: null,
            prodFingerprints: 1,
          },
          contextResources: resources,
        },
      });
    const answerDoctor = async (resources: string[]) => {
      const run = h.doctorRuns.at(-1)!;
      run.child.stdout.emit("data", Buffer.from(doctor(resources)));
      run.child.emit("close", 0);
      await h.snapshot();
    };
    await answerDoctor(["HYPERTEXERP", "FACTORY"]);
    await arm(h, { workspaceKey: workspaceKeyOf(dir), kind: "start" });
    assert.deepEqual([announced(h)[0]!.targets, announced(h)[0]!.kept], [["HYPERTEXERP PROD ***:1521/prod1"], ["FACTORY: 개발 DB 그대로"]]);

    await h.worker.request("runner.refresh");
    await answerDoctor(["FACTORY"]);
    const none = await h.worker.request("runner.armProd", { requestId: "none", workspaceKey: workspaceKeyOf(dir), kind: "start" });
    assert.equal(none.ok ? null : (none as ActionReply & { code: string }).code, "PROD_NO_MATCH", "운영으로 바뀌는 것이 없으면 확인을 만들지 않는다");
    assert.equal(announced(h).length, 1);
  });

  test("운영 확인 화면은 context.xml에 있는 운영 접속만 바꿀 대상으로 보이고, 쓰지 않는 운영 접속 이름은 가려서 보인다", async () => {
    const { h, dir } = prodHarness(`${PROD}\nFAKEBLINK=prod-b.fake.example:1521:PRODB|fakeb|fake-b-pass`);
    await h.start();
    await h.worker.request("runner.visibility", { visible: true });
    await h.snapshot();
    const doctor = (resources: string[]) =>
      JSON.stringify({
        schemaVersion: 1,
        ok: true,
        command: "doctor",
        data: {
          id: "0123456789ab",
          workspacePath: dir,
          erpType: "erp-gg",
          checks: [],
          dbSummary: resources.map((name) => ({ name, source: "context.xml", target: "DEV ***:1521/dev" })),
          dbConnectivity: "unverified",
          environment: {
            paths: (["tomcatHome", "jdk8Home", "gradleJdkHome", "websquareHome"] as const).map((key) => ({ key, path: "C:\\t", source: "setting", ok: true, detail: "d", candidates: [] })),
            ignoredDevLists: [],
            prodCount: null,
            prodFingerprints: 1,
          },
          contextResources: resources,
        },
      });
    const answerDoctor = async (resources: string[]) => {
      const run = h.doctorRuns.at(-1)!;
      run.child.stdout.emit("data", Buffer.from(doctor(resources)));
      run.child.emit("close", 0);
      await h.snapshot();
    };
    await answerDoctor(["HYPERTEXERP"]);
    const reply = await h.worker.request("runner.armProd", { requestId: "b", workspaceKey: workspaceKeyOf(dir), kind: "start" });
    assert.ok(reply.ok, JSON.stringify(reply));
    const [armed] = announced(h);
    assert.deepEqual(armed!.targets, ["HYPERTEXERP PROD ***:1521/prod1"], "context.xml에 없는 운영 접속은 바꿀 대상이 아니다");
    assert.deepEqual(armed!.kept, ["(이름 숨김): context.xml에 없어 쓰지 않음"], "계정이 든 이름은 가린다");
    assert.deepEqual([(reply as { targets: string[] }).targets, (reply as { kept: string[] }).kept], [armed!.targets, armed!.kept]);
    assert.ok(!JSON.stringify([armed, reply]).toLowerCase().includes("fakeb"));
  });

  test("확인한 한 번의 start에만 운영 목록과 --allow-prod를 붙이고, 확인은 다시 쓸 수 없다", async () => {
    const { h, dir } = prodHarness();
    await h.start();
    const token = await arm(h, { workspaceKey: workspaceKeyOf(dir), kind: "start" });
    assert.deepEqual([announced(h)[0]!.targets, announced(h)[0]!.expiresInSeconds], [["HYPERTEXERP PROD ***:1521/prod1"], 60]);
    const reply = await h.worker.request("runner.start", { ...startOf(dir, true), prodToken: token });
    assert.ok(reply.ok, JSON.stringify(reply));
    const run = h.commandRuns[0]!;
    assert.deepEqual(
      run.args.slice(1),
      ["start", "--workspace", dir, "--db-lists", "--instance", "none", "--allow-prod"],
      "운영 기동은 디버그를 켜지 않고, 확인 때 기록이 없었다는 것을 CLI에 넘긴다",
    );
    assert.equal(envOf(run).OTR_PROD_DATABASES, PROD);
    run.child.emit("close", 1);
    await settle(h);

    const reused = await h.worker.request("runner.start", { ...startOf(dir), prodToken: token });
    assert.equal(reused.ok ? null : reused.code, "PROD_UNCONFIRMED");
    assert.equal(h.commandRuns.length, 1);
  });

  test("운영 비밀번호의 끝 공백까지 확인한 그대로 CLI에 넘긴다", async () => {
    const { h, dir } = prodHarness(PROD + " ");
    await h.start();
    const token = await arm(h, { workspaceKey: workspaceKeyOf(dir), kind: "start" });
    assert.ok((await h.worker.request("runner.start", { ...startOf(dir), prodToken: token })).ok);
    assert.equal(envOf(h.commandRuns[0]!).OTR_PROD_DATABASES, PROD + " ");
  });

  test("운영 확인은 60초가 지나면 쓸 수 없다", async () => {
    const { h, dir } = prodHarness();
    await h.start();
    const token = await arm(h, { workspaceKey: workspaceKeyOf(dir), kind: "start" });
    h.clock.advance(60_001);
    const late = await h.worker.request("runner.start", { ...startOf(dir), prodToken: token });
    assert.equal(late.ok ? null : late.code, "PROD_UNCONFIRMED");
    assert.equal(h.commandRuns.length, 0);
  });

  test("운영 목록이 비었거나 틀리면 운영 확인을 만들지 않는다", async () => {
    for (const [prodDatabases, code] of [["", "PROD_LIST_EMPTY"], ["x=1", "PROD_LIST_INVALID"]] as const) {
      const { h, dir } = prodHarness(prodDatabases);
      await h.start();
      const armed = await h.worker.request("runner.armProd", { requestId: "r1", workspaceKey: workspaceKeyOf(dir), kind: "start" });
      assert.equal(armed.ok ? null : armed.code, code);
      assert.deepEqual(announced(h), []);
    }
    const many = Array.from({ length: 21 }, (_, index) => `p${index}=prod-db.fake.example:1521:PROD${index}|u|p`).join("\n");
    const { h, dir } = prodHarness(many);
    await h.start();
    const tooMany = await h.worker.request("runner.armProd", { requestId: "r1", workspaceKey: workspaceKeyOf(dir), kind: "start" });
    assert.equal(tooMany.ok ? null : tooMany.code, "PROD_LIST_TOO_LONG", "확인 화면에 다 보이지 않는 목록은 확인을 만들지 않는다");
  });

  test("운영 기동 확인은 요청 식별자가 있어야 만들고, 확인한 뒤 다른 기동이 끼면 쓸 수 없다", async () => {
    const { h, dir } = prodHarness();
    const stopped = h.state(dir, { status: "stopped", phase: "idle", pid: null });
    h.writeState(stopped);
    await h.start();
    const missing = await h.worker.request("runner.armProd", { workspaceKey: workspaceKeyOf(dir), kind: "start" } as never);
    assert.equal(missing.ok ? null : missing.code, "INVALID_INPUT");
    const token = await arm(h, { workspaceKey: workspaceKeyOf(dir), kind: "start" });
    h.writeState({ ...stopped, instanceUuid: OTHER_UUID });
    await settle(h);
    const reply = await h.worker.request("runner.start", { ...startOf(dir), prodToken: token });
    assert.equal(reply.ok ? null : reply.code, "PROD_UNCONFIRMED");
    assert.equal(h.commandRuns.length, 0);
  });

  test("worker는 설정을 읽을 때마다 OTR_HOME에 운영 지문 파일을 맞추고 원문은 쓰지 않는다", async () => {
    const { h } = prodHarness();
    await h.start();
    const file = path.join(h.otrHome, "prod-fingerprints.json");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
      schemaVersion: 1,
      prodFingerprints: [fingerprintOf("prod-db.fake.example", 1521, "PROD1")],
      invalid: false,
    });
    assert.equal(fs.readFileSync(file, "utf8").includes("fake.example"), false);
    h.settings["erp-gg.prodDatabases"] = "broken line";
    await h.orca.settings.set("erp-gg.prodDatabases", h.settings["erp-gg.prodDatabases"]);
    await settle(h);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { schemaVersion: 1, prodFingerprints: [], invalid: true });
    h.settings["erp-gg.prodDatabases"] = "";
    await h.orca.settings.set("erp-gg.prodDatabases", "");
    await settle(h);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { schemaVersion: 1, prodFingerprints: [], invalid: false });
  });

  test("운영 목록 요약은 다른 항목의 호스트를 담은 이름과 호스트와 같은 SID도 가린다", async () => {
    const { h } = prodHarness("proddb2bak=prod-db.fake.example:1521:PROD1|fake-u|fake-p\nb=proddb2:1521:PRODDB2|fake-u|fake-p");
    await h.start();
    assert.deepEqual((await h.snapshot()).prodAllowlist["erp-gg"]?.entries, ["(이름 숨김) PROD ***:1521/prod1", "b PROD ***:1521/***"]);
  });

  test("확인한 뒤 운영 목록이 바뀌면 실행하지 않는다", async () => {
    const { h, dir } = prodHarness();
    await h.start();
    const token = await arm(h, { workspaceKey: workspaceKeyOf(dir), kind: "start" });
    h.settings["erp-gg.prodDatabases"] = "FACTORY=prod-db3.fake.example:1521:PROD3|fake-u|fake-p";
    await h.orca.settings.set("erp-gg.prodDatabases", h.settings["erp-gg.prodDatabases"]);
    await settle(h);
    const reply = await h.worker.request("runner.start", { ...startOf(dir), prodToken: token });
    assert.equal(reply.ok ? null : reply.code, "PROD_LIST_CHANGED");
    assert.equal(h.commandRuns.length, 0);
  });

  test("모든 DB 정책 명령에 운영 지문을 넘기고, 운영 목록이 틀리면 DB 접속을 바꾸는 명령은 보내지 않는다", async () => {
    const { h, dir } = prodHarness(`${PROD}\nFACTORY=DEV-DB.fake.example:1521:DEV|fake-u|fake-p`);
    await h.start();
    await h.worker.request("runner.visibility", { visible: true });
    await h.snapshot();
    const expected = [fingerprintOf("prod-db.fake.example", 1521, "PROD1"), fingerprintOf("dev-db.fake.example", 1521, "dev")].join(",");
    assert.equal(envOf(h.doctorRuns[0]!).OTR_PROD_FINGERPRINTS, expected);
    assert.ok((await h.worker.request("runner.start", startOf(dir))).ok);
    assert.equal(envOf(h.commandRuns[0]!).OTR_PROD_FINGERPRINTS, expected);
    assert.equal(envOf(h.commandRuns[0]!).OTR_PROD_DATABASES, "", "지문은 넘기되 운영 목록 원문은 넘기지 않는다");
    h.commandRuns[0]!.child.emit("close", 1);
    await settle(h);

    h.settings["erp-gg.prodDatabases"] = "broken line";
    await h.orca.settings.set("erp-gg.prodDatabases", h.settings["erp-gg.prodDatabases"]);
    await settle(h);
    const refused = await h.worker.request("runner.start", startOf(dir));
    assert.equal(refused.ok ? null : refused.code, "PROD_LIST_INVALID");
    assert.equal(h.commandRuns.length, 1);
  });

  test("운영 목록의 이름이 호스트를 담으면 이름째 가린다", async () => {
    const { h } = prodHarness("proddb7x=proddb7:1521:PROD1|fake-u|fake-p");
    await h.start();
    const { prodAllowlist: { "erp-gg": prodAllowlist } } = await h.snapshot();
    assert.deepEqual(prodAllowlist?.entries, ["(이름 숨김) PROD ***:1521/prod1"]);
  });

  test("운영 확인 목록은 개발 설정에만 있는 호스트가 이름·SID에 들어 있어도 칸째 숨기고, 정규 URL은 hypertexERP 그대로 둔다", async () => {
    const { h, dir } = prodHarness(
      "HYPERTEXERP=prod-db.fake.example:1521:erponly1x|fake-user|fake-pass\nerponly1-dept=prod-db.fake.example:1521:PROD1|fake-user|fake-pass",
    );
    // erp는 개발 설정에만 있는 호스트다. 정규 URL(hypertexERP)의 ERP는 다른 단어라 가리지 않는다(owner 결정).
    h.settings["erp-gg.devDatabases"] = "dev=erponly1:1521:dev\nalias=erp:1521:dev";
    const state = h.state(dir, { status: "failed", pid: null });
    h.writeState({ ...state, url: `http://127.0.0.1:${state.ports.http}/hypertexERP/` });
    await h.start();
    await h.worker.request("runner.visibility", { visible: true });
    const snapshot = await h.snapshot();
    // 이름 칸은 구조화 데이터라 알려진 호스트(erp)가 글자 일부로 들어 있어도 칸째 숨긴다. 모드·포트는 남는다.
    assert.deepEqual(snapshot.prodAllowlist["erp-gg"]?.entries, ["(이름 숨김) PROD ***:1521/***", "(이름 숨김) PROD ***:1521/prod1"]);
    assert.equal(snapshot.selected?.instance?.url, `http://127.0.0.1:${state.ports.http}/hypertexERP/`);
    await arm(h, { workspaceKey: workspaceKeyOf(dir), kind: "start" });
    const shownToPanel = JSON.stringify([h.worker.posts, snapshot]).toLowerCase();
    assert.equal(shownToPanel.includes("erponly1"), false, "스냅샷·확인 응답·확인 이벤트 어디에도 개발 호스트가 없다");
  });

  test("지문 파일을 쓰지 못한 동안은 DB 정책 명령을 보내지 않는다", async () => {
    const { h, dir } = prodHarness();
    fs.mkdirSync(path.dirname(h.otrHome), { recursive: true });
    fs.writeFileSync(h.otrHome, "폴더가 아니라 파일이라 지문 파일을 쓸 수 없다");
    await h.start();
    const refused = await h.worker.request("runner.start", startOf(dir));
    assert.equal(refused.ok ? null : refused.code, "PROD_FINGERPRINTS_UNPUBLISHED");
    assert.equal(h.commandRuns.length, 0);
    assert.equal(h.doctorRuns.length, 0);

    // 권한이 돌아오면 설정을 다시 저장하지 않아도 다음 재시도에서 지문을 쓴다.
    fs.rmSync(h.otrHome);
    h.clock.advance(30_000);
    assert.ok(fs.existsSync(path.join(h.otrHome, "prod-fingerprints.json")), "재시도로 지문을 게시한다");
    assert.equal(fs.existsSync(path.join(h.otrHome, "prod-fingerprints.pending")), false);
    const doctorsBefore = h.doctorRuns.length;
    await h.snapshot();
    assert.equal(h.doctorRuns.length, doctorsBefore, "닫힌 패널 때문에 doctor를 돌리지 않는다");
    await h.worker.request("runner.visibility", { visible: true });
    await h.snapshot();
    assert.ok(h.doctorRuns.length > doctorsBefore, "패널을 열면 쓰기 오류로 끝난 사전 진단을 다시 돌린다");
    const retried = await h.worker.request("runner.start", startOf(dir));
    assert.notEqual(retried.ok ? null : retried.code, "PROD_FINGERPRINTS_UNPUBLISHED");
  });

  test("패널이 보이는 동안 지문 재게시가 성공하면 사전 진단을 바로 다시 돌린다", async () => {
    const { h } = prodHarness();
    fs.mkdirSync(path.dirname(h.otrHome), { recursive: true });
    fs.writeFileSync(h.otrHome, "폴더가 아니라 파일이라 지문 파일을 쓸 수 없다");
    await h.start();
    await h.worker.request("runner.visibility", { visible: true });
    await h.snapshot();
    const doctorsBefore = h.doctorRuns.length;
    fs.rmSync(h.otrHome);
    h.clock.advance(30_000);
    await h.snapshot();
    assert.ok(h.doctorRuns.length > doctorsBefore, "보이는 패널은 바로 다시 진단한다");
  });

  test("JVM이 없는 운영 기록은 중지로 기록만 정리할 수 있다", async () => {
    const { h, dir } = prodHarness();
    const state = h.state(dir, { status: "failed", phase: "ready", pid: null, dbMode: "prod" });
    h.writeState(state);
    await h.start();
    assert.ok((await h.worker.request("runner.stop", { ...targetOf(state), from: "card" })).ok);
    assert.deepEqual(h.commandRuns[0]!.args.slice(1), ["stop", "--id", ID, "--json"]);
  });

  test("운영 인스턴스는 동기화·확인 없는 재시작을 막고, 확인한 재시작과 중지는 보낸다", async () => {
    const { h, dir } = prodHarness();
    const state = await h.running(dir, { dbMode: "prod", dbSummary: [{ name: "HYPERTEXERP", source: "context.xml", target: "PROD ***:1521/prod1" }] });
    await h.start();
    const snapshot = await h.snapshot();
    assert.equal(snapshot.selected?.instance?.prodDatabase, true);
    assert.equal(snapshot.instances[0]?.prodDatabase, true);
    assert.deepEqual([h.statusBar().at(-1)?.text.endsWith("운영 DB"), h.statusBar().at(-1)?.tone], [true, "danger"]);

    const synced = await h.worker.request("runner.sync", targetOf(state));
    const restarted = await h.worker.request("runner.restart", targetOf(state));
    assert.deepEqual([synced.ok ? null : synced.code, restarted.ok ? null : restarted.code], ["PROD_INSTANCE", "PROD_INSTANCE"]);
    assert.match(await h.worker.command("restartCurrent") as string, /운영 DB로 뜬 인스턴스입니다/);
    assert.equal(h.commandRuns.length, 0);

    const token = await arm(h, { workspaceKey: workspaceKeyOf(dir), kind: "restart", instanceUuid: state.instanceUuid });
    assert.ok((await h.worker.request("runner.restart", { ...targetOf(state), prodToken: token })).ok);
    assert.deepEqual(h.commandRuns[0]!.args.slice(1), ["restart", "--workspace", dir, "--db-lists", "--instance", state.instanceUuid, "--allow-prod"]);
    assert.equal(envOf(h.commandRuns[0]!).OTR_PROD_DATABASES, PROD);
    h.commandRuns[0]!.child.emit("close", 0);
    await settle(h);

    assert.ok((await h.worker.request("runner.stop", { ...targetOf(state), from: "card" })).ok);
    assert.deepEqual(h.commandRuns[1]!.args.slice(1), ["stop", "--id", ID, "--json"]);
    assert.equal(envOf(h.commandRuns[1]!).OTR_PROD_DATABASES, "");
  });

  test("운영 재시작 확인은 개발 인스턴스나 다른 기동에는 만들지 않는다", async () => {
    const { h, dir } = prodHarness();
    const state = await h.running(dir);
    await h.start();
    const forDev = await h.worker.request("runner.armProd", { requestId: "r1", workspaceKey: workspaceKeyOf(dir), kind: "restart", instanceUuid: state.instanceUuid });
    const forRunning = await h.worker.request("runner.armProd", { requestId: "r1", workspaceKey: workspaceKeyOf(dir), kind: "start" });
    assert.deepEqual([forDev.ok, forRunning.ok], [false, false]);
    assert.deepEqual(announced(h), []);
  });
});

describe("삭제된 작업트리 인스턴스 정리", () => {
  const GONE = "aaaaaaaaaaaa";
  const GONE_UUID = "00000000-0000-4000-8000-00000000000a";
  const removeArmed = (h: Harness) =>
    h.worker.posts.filter(({ event }) => event === "runner.removeArmed").map(({ payload }) => payload as RemoveArmed);
  const goneTarget = (h: Harness) => ({ workspaceKey: workspaceKeyOf(path.join(h.root, "gone")), instanceId: GONE, instanceUuid: GONE_UUID });

  /** 작업트리가 지워지고 중지된 인스턴스. 폴더에 크기를 아는 파일을 둔다. */
  function seedGone(h: Harness, patch: Partial<InstanceState> = {}): InstanceState {
    const state = h.writeState(h.state(path.join(h.root, "gone"), { id: GONE, instanceUuid: GONE_UUID, ...patch }));
    fs.writeFileSync(h.file("otr", "instances", GONE, "app", "a.bin"), Buffer.alloc(1_000));
    fs.writeFileSync(h.file("otr", "instances", GONE, "logs", "stdout.log"), Buffer.alloc(500));
    return state;
  }

  async function measured(h: Harness): Promise<RunnerSnapshot> {
    for (let wait = 0; wait < 250; wait++) {
      const snapshot = await h.snapshot();
      if (snapshot.cleanup.measuring === 0) return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return assert.fail("용량을 다 재지 못했다");
  }

  async function armRemove(h: Harness, requestId = `r${removeArmed(h).length}`): Promise<string> {
    const before = removeArmed(h).length;
    const reply = await h.worker.request("runner.armRemove", { requestId, ...goneTarget(h) }, { panel: "runner" });
    assert.ok(reply.ok, JSON.stringify(reply));
    assert.equal(JSON.stringify(reply).includes("token"), false, "요청 응답에는 확인 토큰을 싣지 않는다");
    const posted = removeArmed(h).slice(before);
    assert.equal(posted.length, 1);
    assert.equal(posted[0]!.requestId, requestId);
    const post = h.worker.posts.filter(({ event }) => event === "runner.removeArmed").at(-1);
    assert.equal(post?.panel, "test-panel", "확인 토큰은 요청한 패널 하나에만 보낸다");
    return posted[0]!.token;
  }

  const codeOf = (reply: ActionReply) => (reply.ok ? "accepted" : reply.code);

  test("작업트리가 없고 중지된 인스턴스만 정리 대상이고, 그 폴더 용량을 재어 합계와 함께 싣는다", async () => {
    const h = harness();
    const state = seedGone(h);
    await h.running(path.join(h.root, "gone-running"), { id: "bbbbbbbbbbbb", instanceUuid: OTHER_UUID });
    const present = h.erpWorktree("present");
    h.writeState(h.state(present, { id: "cccccccccccc", instanceUuid: "00000000-0000-4000-8000-00000000000c" }));
    h.writeState(h.state(path.join(h.root, "gone-unknown"), { id: "dddddddddddd", instanceUuid: "00000000-0000-4000-8000-00000000000d", status: "unknown" }));
    await h.start();

    const snapshot = await measured(h);
    const flags = Object.fromEntries(snapshot.instances.map((row) => [row.id, [row.cleanupCandidate, row.sizeBytes]]));
    const stateBytes = fs.statSync(path.join(h.otrHome, "instances", GONE, "state.json")).size;
    assert.deepEqual(flags, {
      [GONE]: [true, stateBytes + 1_500],
      bbbbbbbbbbbb: [false, null],
      cccccccccccc: [false, null],
      dddddddddddd: [false, null],
    });
    assert.deepEqual(snapshot.cleanup, { count: 1, bytes: stateBytes + 1_500, measuring: 0, unknown: 0 });
    assert.equal(state.workspacePath, path.join(h.root, "gone"));
  });

  test("정리는 패널에 보낸 확인 토큰이 있는 한 번의 요청에만 CLI remove를 부른다", async () => {
    const h = harness();
    seedGone(h);
    await h.start();
    await measured(h);
    const target = goneTarget(h);

    assert.equal(codeOf(await h.worker.request("runner.remove", { ...target, removeToken: "guess" })), "REMOVE_UNCONFIRMED");
    assert.equal(codeOf(await h.worker.request("runner.remove", target as never)), "REMOVE_UNCONFIRMED");
    const wrong = await armRemove(h);
    assert.equal(codeOf(await h.worker.request("runner.remove", { ...target, removeToken: `${wrong}x` })), "REMOVE_UNCONFIRMED");
    assert.equal(codeOf(await h.worker.request("runner.remove", { ...target, removeToken: wrong })), "REMOVE_UNCONFIRMED", "틀린 시도 뒤에는 그 확인도 쓸 수 없다");
    assert.equal(h.commandRuns.length, 0);

    const token = await armRemove(h);
    const [armed] = removeArmed(h).slice(-1);
    assert.deepEqual(
      [armed!.workspaceName, armed!.sizeBytes !== null, armed!.sizeUnknown, armed!.prodDatabase, armed!.expiresInSeconds],
      ["gone", true, false, false, 60],
    );
    assert.equal(codeOf(await h.worker.request("runner.remove", { ...target, removeToken: token })), "accepted");
    assert.equal(codeOf(await h.worker.request("runner.remove", { ...target, removeToken: token })), "REMOVE_UNCONFIRMED", "확인은 한 번만 쓴다");
    assert.equal(h.commandRuns.length, 1);
    const { args, options, child } = h.commandRuns[0]!;
    assert.deepEqual(args.slice(1), ["remove", "--id", GONE, "--instance", GONE_UUID, "--json"]);
    assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
    assert.equal(options.shell, false);
    assert.deepEqual((await settle(h)).pending.map(({ kind }) => kind), ["remove"]);

    fs.rmSync(path.join(h.otrHome, "instances", GONE), { recursive: true });
    const data = { id: GONE, instanceUuid: GONE_UUID, instanceDir: path.join(h.otrHome, "instances", GONE) };
    child.stdout.emit("data", Buffer.from(JSON.stringify({ schemaVersion: 1, ok: true, command: "remove", data })));
    child.emit("close", 0);
    const done = await settle(h);
    assert.deepEqual(done.pending, []);
    assert.deepEqual(done.instances, []);
    assert.deepEqual(done.cleanup, { count: 0, bytes: 0, measuring: 0, unknown: 0 });
    assert.equal(done.notices[0]?.tone, "success");
    assert.match(done.notices[0]?.message ?? "", /^gone\([\d.]+ MB\) 인스턴스 폴더를 지웠습니다\.$/);
    h.clock.advance(10_000);
    await settle(h);
    assert.deepEqual((await h.snapshot()).notices, [], "정리 성공 안내는 10초 뒤 사라진다");
  });

  test("정리 대상이 아니면 확인을 만들지 않고, 확인한 뒤 바뀌거나 시간이 지나면 CLI를 부르지 않는다", async () => {
    const h = harness();
    const running = await h.running(path.join(h.root, "gone"), { id: GONE, instanceUuid: GONE_UUID });
    await h.start();
    const target = goneTarget(h);
    assert.equal(codeOf(await h.worker.request("runner.armRemove", { requestId: "r", ...target })), "NOT_CLEANABLE");
    assert.equal(codeOf(await h.worker.request("runner.armRemove", { requestId: "bad id!", ...target })), "INVALID_INPUT");

    h.writeState({ ...running, status: "stopped", phase: "idle", pid: null, webReady: false });
    await h.closeServers();
    const reappeared = await armRemove(h);
    fs.mkdirSync(path.join(h.root, "gone"));
    assert.equal(codeOf(await h.worker.request("runner.remove", { ...target, removeToken: reappeared })), "NOT_CLEANABLE");
    fs.rmSync(path.join(h.root, "gone"), { recursive: true });

    const restarted = await armRemove(h);
    h.writeState({ ...running, instanceUuid: OTHER_UUID, status: "stopped", phase: "idle", pid: null });
    assert.equal(codeOf(await h.worker.request("runner.remove", { ...target, removeToken: restarted })), "STALE_TARGET");
    h.writeState({ ...running, status: "stopped", phase: "idle", pid: null });

    const expired = await armRemove(h);
    h.clock.advance(60_001);
    assert.equal(codeOf(await h.worker.request("runner.remove", { ...target, removeToken: expired })), "REMOVE_UNCONFIRMED");
    assert.equal(h.commandRuns.length, 0);
    assert.deepEqual(removeArmed(h).map(({ requestId }) => requestId), ["r0", "r1", "r2"]);
  });

  test("운영 DB로 떴던 기록도 정리 대상이고 확인에 그 사실을 싣는다", async () => {
    const h = harness();
    seedGone(h, { dbMode: "prod", status: "failed" });
    await h.start();
    assert.equal((await measured(h)).instances[0]?.cleanupCandidate, true);
    await armRemove(h);
    assert.equal(removeArmed(h)[0]?.prodDatabase, true);
  });

  test("CLI가 거절한 이유를 알리고, 정리를 모르는 이전 CLI면 CLI 경로를 바꾸라고 알린다", async () => {
    const h = harness();
    seedGone(h);
    await h.start();
    await measured(h);
    const target = goneTarget(h);
    const failures = [
      [{ code: "WORKSPACE_PRESENT", message: "작업트리 폴더가 남아 있거나 확인하지 못해 지우지 않았습니다." }, /작업트리 폴더가 남아 있거나.*\(WORKSPACE_PRESENT\)$/],
      [{ code: "INVALID_ARGUMENT", message: "명령은 doctor, start, stop, restart, status, sync 중 하나여야 합니다." }, /인스턴스 정리\(remove\)를 모르는 이전 버전/],
    ] as const;
    for (const [at, [error, expected]] of failures.entries()) {
      const token = await armRemove(h);
      assert.ok((await h.worker.request("runner.remove", { ...target, removeToken: token })).ok);
      const { child } = h.commandRuns[at]!;
      child.stdout.emit("data", Buffer.from(JSON.stringify({ schemaVersion: 1, ok: false, command: at === 0 ? "remove" : null, error })));
      child.emit("close", at === 0 ? 1 : 2);
      const done = await settle(h);
      assert.equal(done.notices[0]?.tone, "danger");
      assert.match(done.notices[0]?.message ?? "", expected);
      assert.equal(done.instances[0]?.cleanupCandidate, true, "지우지 못했으면 정리 대상으로 남는다");
    }
  });

  test("한 패널이 받은 정리 확인은 다른 패널의 요청에 쓸 수 없다", async () => {
    const h = harness();
    seedGone(h);
    const wired = wireWithReconfirmHook(h);
    await wired.monitor.refreshWorkspaceAndStates();
    const target = goneTarget(h);
    assert.ok((await wired.actions.armRemove({ requestId: "r1", ...target }, "panel-a")).ok);
    assert.deepEqual(wired.removeAnnounced.map(({ panelId }) => panelId), ["panel-a"]);
    const { token } = wired.removeAnnounced[0]!.armed;
    assert.equal(codeOf(await wired.actions.remove({ ...target, removeToken: token }, "panel-b")), "REMOVE_UNCONFIRMED");
    assert.equal(codeOf(await wired.actions.remove({ ...target, removeToken: token }, "panel-a")), "REMOVE_UNCONFIRMED", "다른 패널이 쓰려 한 확인은 버린다");
    await wired.actions.armRemove({ requestId: "r2", ...target }, "panel-a");
    const second = wired.removeAnnounced[1]!.armed.token;
    assert.equal(codeOf(await wired.actions.remove({ ...target, removeToken: second }, "panel-a")), "accepted");
    assert.deepEqual(h.commandRuns.map(({ args }) => args[1]), ["remove"]);
    wired.monitor.dispose();
  });

  test("allowlist는 remove를 id와 UUID로만 만들고 다른 모양은 받지 않는다", () => {
    assert.deepEqual(runnerArgs({ kind: "remove", instanceId: GONE, instanceUuid: GONE_UUID }), {
      ok: true,
      args: ["remove", "--id", GONE, "--instance", GONE_UUID, "--json"],
    });
    for (const bad of [
      { kind: "remove", instanceId: GONE },
      { kind: "remove", instanceId: "../x", instanceUuid: GONE_UUID },
      { kind: "remove", instanceId: GONE, instanceUuid: "none" },
      { kind: "remove", instanceId: GONE, instanceUuid: GONE_UUID, workspacePath: WORKTREE },
    ]) {
      assert.equal(runnerArgs(bad as never).ok, false, JSON.stringify(bad));
    }
  });
});

describe("설정 탭 저장과 운영 비밀번호 보관함", () => {
  const LEGACY = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-prod-user|fake-prod-pass";
  const STRIPPED = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-prod-user";
  const envOf = (run: SpawnCall) => run.options.env as Record<string, string>;
  const VALUES = {
    tomcatHome: "",
    jdk8Home: "",
    gradleJdkHome: "",
    websquareHome: "",
    prodDatabases: STRIPPED,
  };
  /** 더 이상 쓰지 않는 예전 개발 DB 허용 목록 값. 남아 있어도 저장·이전·CLI 전달 대상이 아니다. */
  const LEGACY_DEV = "dev=dev-db.fake.example:1521:dev";
  const PANEL = { panel: "runner" };

  function setup(prodDatabases: string): { h: Harness; dir: string } {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    h.settings["erp-gg.prodDatabases"] = prodDatabases;
    return { h, dir };
  }
  type Vault = Record<string, { target: string; password: string }>;
  const vault = (h: Harness): Vault | null => (h.secrets[PASSWORDS_KEY] === undefined ? null : JSON.parse(h.secrets[PASSWORDS_KEY]!));
  /** 보관함의 이름별 비밀번호(접속 대상은 뺀 것) */
  const stored = (h: Harness) => {
    const entries = vault(h);
    return entries === null ? null : Object.fromEntries(Object.entries(entries).map(([name, { password }]) => [name, password]));
  };
  /** 보관함에 비밀번호를 미리 둔다. 접속 대상은 주어진 운영 글(기본은 시작 설정)에서 정한다. */
  const seedVault = (h: Harness, passwords: Record<string, string>, prodText = String(h.settings["erp-gg.prodDatabases"] ?? "")) => {
    const targets = prodTargets(prodText);
    h.secrets[PASSWORDS_KEY] = JSON.stringify(
      Object.fromEntries(Object.entries(passwords).map(([name, password]) => [name, { target: targets.get(name) ?? "?", password }])),
    );
  };
  /** 칸 이름만 주면 erp-gg 칸이다. */
  const settingOf = async (h: Harness, key: string) => h.orca.settings.get(key.includes(".") ? key : `erp-gg.${key}`);
  const armProd = (h: Harness, dir: string) =>
    h.worker.request("runner.armProd", { requestId: "r1", workspaceKey: workspaceKeyOf(dir), kind: "start" });
  const announcedProd = (h: Harness) => h.worker.posts.filter(({ event }) => event === "runner.prodArmed");

  /** 설정 탭이 저장을 누른 것처럼 1단계를 보내고, 이 패널에 온 토큰으로 2단계를 보낸다. */
  /** 설정 탭이 고친 칸(values)만 보낸다. base는 그 칸을 고치기 시작할 때의 값이고, 없으면 지금 설정이다. */
  async function save(
    h: Harness,
    input: {
      values?: Partial<typeof VALUES>;
      passwords?: Record<string, string | null>;
      base?: Partial<typeof VALUES>;
      prodView?: string;
      project?: Project;
    },
  ): Promise<SettingsReply> {
    const project = input.project ?? "erp-gg";
    const current = await h.orca.settings.get();
    const valueOf = (key: string) => {
      const value = current[`${project}.${key}`];
      return typeof value === "string" ? value : "";
    };
    const changes = input.values ?? {};
    const prodView = stripProdPasswords(changes.prodDatabases ?? valueOf("prodDatabases"));
    const base = Object.fromEntries(
      Object.keys(changes).map((key) => [key, input.base?.[key as keyof typeof VALUES] ?? stripProdPasswords(valueOf(key))]),
    );
    const before = h.worker.posts.length;
    const armed = await h.worker.request("runner.armSettings", { requestId: "s1" }, PANEL);
    assert.ok(armed.ok, JSON.stringify(armed));
    assert.equal(JSON.stringify(armed).includes("token"), false, "요청 응답에는 저장 토큰을 싣지 않는다");
    const posted = h.worker.posts.slice(before).filter(({ event }) => event === "runner.settingsArmed");
    assert.equal(posted.length, 1);
    assert.ok(posted[0]!.panel, "저장 토큰은 요청한 패널에만 보낸다");
    const { requestId, token } = posted[0]!.payload as SettingsArmed;
    assert.equal(requestId, "s1");
    return h.worker.request(
      "runner.saveSettings",
      { token, project, changes, base, passwords: input.passwords ?? {}, prodView: input.prodView ?? prodView },
      PANEL,
    );
  }

  test("설정에 남은 예전 형식의 비밀번호는 처음 읽을 때 보관함으로 옮기고 설정에서 지운다", async () => {
    const { h, dir } = setup(`# 운영\n${LEGACY}`);
    await h.start();
    assert.deepEqual(stored(h), { HYPERTEXERP: "fake-prod-pass" });
    assert.equal(await settingOf(h, "prodDatabases"), `# 운영\n${STRIPPED}`, "주석은 두고 비밀번호 부분만 지운다");
    const snapshot = await h.snapshot();
    assert.deepEqual(snapshot.prodSecrets["erp-gg"], { protection: "os-keyring", saved: [true], blocked: null });
    assert.equal(JSON.stringify(snapshot).includes("fake-prod-pass"), false);
    assert.ok(h.worker.logs.some((line) => line.includes("암호화 보관함으로 옮기고")));
    assert.equal(JSON.stringify(h.worker.logs).includes("fake-prod-pass"), false);

    const armed = await armProd(h, dir);
    assert.ok(armed.ok, JSON.stringify(armed));
    const { token } = announcedProd(h)[0]!.payload as ProdArmed;
    assert.ok((await h.worker.request("runner.start", { ...startOf(dir), prodToken: token })).ok);
    assert.equal(envOf(h.commandRuns[0]!).OTR_PROD_DATABASES, LEGACY, "확인된 운영 기동에만 보관함의 비밀번호를 붙여 넘긴다");
  });

  test("보관함을 쓸 수 없으면 비밀번호를 옮기거나 저장하지 않고 운영 기동을 막으며 이유를 알린다", async () => {
    const { h, dir } = setup(LEGACY);
    h.protection = "unavailable";
    await h.start();
    assert.equal(stored(h), null, "보관함에 쓰지 않는다");
    const { prodSecrets: { "erp-gg": prodSecrets }, prodAllowlist: { "erp-gg": prodAllowlist } } = await h.snapshot();
    assert.equal(prodAllowlist?.count, 1);
    assert.equal(prodSecrets.protection, "unavailable");
    assert.match(prodSecrets.blocked?.message ?? "", /암호화 보관함\(OS 키링\)을 쓸 수 없어/);
    assert.match(prodSecrets.blocked?.message ?? "", /설정에 남은 운영 비밀번호는 쓰지 않으니/);
    assert.equal(prodSecrets.blocked?.cause, "migration", "설정에 남은 비밀번호를 보관함으로 옮기지 못한 이유는 비밀번호 입력으로 풀리지 않는다");
    const refused = await armProd(h, dir);
    assert.equal(refused.ok ? null : refused.code, "PROD_SECRET_BLOCKED");
    assert.deepEqual(announcedProd(h), []);
    assert.ok((await h.worker.request("runner.start", startOf(dir))).ok, "개발 기동은 막지 않는다");
    assert.equal(envOf(h.commandRuns[0]!).OTR_PROD_DATABASES, "");

    const reply = await save(h, { passwords: { HYPERTEXERP: "fake-new-pass" } });
    assert.equal(reply.ok ? null : reply.fields?.passwords?.includes("쓸 수 없어"), true);
    assert.equal(stored(h), null);
  });

  test("보관함 상태를 묻지 못하면 상태를 모른다고 보고 운영 기동을 막는다", async () => {
    const { h, dir } = setup(STRIPPED);
    h.protection = "throws";
    await h.start();
    const { prodSecrets: { "erp-gg": prodSecrets } } = await h.snapshot();
    assert.equal(prodSecrets.protection, "unknown");
    assert.match(prodSecrets.blocked?.message ?? "", /상태를 확인하지 못해/);
    assert.equal(prodSecrets.blocked?.cause, "vault");
    const refused = await armProd(h, dir);
    assert.equal(refused.ok ? null : refused.code, "PROD_SECRET_BLOCKED");
  });

  test("보관함으로 옮기지 못하면 설정의 비밀번호를 그대로 두고 운영 기동을 막는다", async () => {
    const { h, dir } = setup(LEGACY);
    h.failingSecretSets = 1;
    await h.start();
    assert.equal(await settingOf(h, "prodDatabases"), LEGACY);
    const { prodSecrets: { "erp-gg": prodSecrets } } = await h.snapshot();
    assert.match(prodSecrets.blocked?.message ?? "", /옮기지 못해 운영 DB로 기동하지 않습니다/);
    assert.equal(prodSecrets.blocked?.cause, "migration");
    const refused = await armProd(h, dir);
    assert.equal(refused.ok ? null : refused.code, "PROD_SECRET_BLOCKED");
    const snapshot = JSON.stringify(await h.snapshot());
    assert.equal(snapshot.includes("fake-prod-pass"), false, "옮기지 못한 비밀번호도 패널에 싣지 않는다");
  });

  test("비밀번호가 보관함에 없는 운영 접속이 있으면 운영 기동만 막고 지문으로 개발 기동은 계속 막아 준다", async () => {
    const { h, dir } = setup(STRIPPED);
    await h.start();
    const { prodSecrets: { "erp-gg": prodSecrets } } = await h.snapshot();
    assert.deepEqual(prodSecrets.saved, [false]);
    assert.match(prodSecrets.blocked?.message ?? "", /운영 접속 1건의 비밀번호가 보관함에 없어/);
    assert.equal(prodSecrets.blocked?.cause, "missing-passwords", "비밀번호 미등록만 사람이 입력해 풀 수 있는 이유다");
    const refused = await armProd(h, dir);
    assert.equal(refused.ok ? null : refused.code, "PROD_SECRET_BLOCKED");
    assert.ok((await h.worker.request("runner.start", startOf(dir))).ok);
    assert.equal(
      envOf(h.commandRuns[0]!).OTR_PROD_FINGERPRINTS,
      createHash("sha256").update("prod-db.fake.example:1521:prod1").digest("hex"),
    );
  });

  test("설정 탭 저장은 형식을 검사한 뒤 settings.set·secrets.set으로 저장하고 doctor를 다시 돌린다", async () => {
    const { h, dir } = setup(STRIPPED);
    await h.start();
    await h.worker.request("runner.visibility", { visible: true });
    await h.snapshot();
    h.doctorRuns[0]!.child.emit("close", 1);
    await settle(h);
    const doctorsBefore = h.doctorRuns.length;
    const tomcat = "C:\\fake\\tomcat7";
    const reply = await save(h, { values: { tomcatHome: ` ${tomcat} ` }, passwords: { HYPERTEXERP: "fake-new-pass " } });
    assert.deepEqual(reply, { ok: true });
    assert.equal(await settingOf(h, "tomcatHome"), tomcat, "경로는 앞뒤 공백을 지워 저장한다");
    assert.deepEqual(stored(h), { HYPERTEXERP: "fake-new-pass " }, "비밀번호는 끝 공백까지 그대로 보관한다");
    assert.equal(JSON.stringify(await h.orca.settings.get()).includes("fake-new-pass"), false, "설정에는 비밀번호가 없다");
    const snapshot = await h.snapshot();
    assert.deepEqual(snapshot.prodSecrets["erp-gg"], { protection: "os-keyring", saved: [true], blocked: null });
    assert.ok(h.doctorRuns.length > doctorsBefore, "저장 뒤 doctor로 다시 점검한다");
    const doctorEnv = envOf(h.doctorRuns.at(-1)!);
    assert.equal(doctorEnv.OTR_TOMCAT_HOME, tomcat);
    assert.equal(doctorEnv.OTR_PROD_DATABASES, "", "doctor에는 운영 목록 원문과 비밀번호를 넘기지 않는다");
    const shown = JSON.stringify([h.worker.posts, snapshot, h.worker.logs, h.statusBar()]);
    assert.equal(shown.includes("fake-new-pass"), false, "비밀번호는 패널·로그·상태바 어디에도 나가지 않는다");

    await armProd(h, dir);
    const { token } = announcedProd(h).at(-1)!.payload as ProdArmed;
    assert.ok((await h.worker.request("runner.start", { ...startOf(dir), prodToken: token })).ok);
    assert.equal(envOf(h.commandRuns[0]!).OTR_PROD_DATABASES, `${STRIPPED}|fake-new-pass `);
  });

  test("형식이 틀리면 아무것도 저장하지 않고 칸별로 몇 번째 줄인지 알린다", async () => {
    const { h } = setup(STRIPPED);
    seedVault(h, { HYPERTEXERP: "fake-prod-pass" });
    await h.start();
    const before = JSON.stringify([await h.orca.settings.get(), h.secrets]);
    const reply = await save(h, {
      values: {
        tomcatHome: "relative\\tomcat",
        prodDatabases: `${STRIPPED}\nFACTORY=prod-db2.fake.example:1522:PROD2|fake-u|fake-inline`,
      },
      passwords: { HYPERTEXERP: "fake-new-pass" },
    });
    assert.equal(reply.ok, false);
    if (reply.ok) return;
    assert.equal(reply.code, "SETTINGS_INVALID");
    assert.match(reply.fields?.tomcatHome ?? "", /Tomcat 7 홈: 절대 경로가 필요합니다/);
    assert.equal(reply.fields?.prodDatabases, "erp-gg 운영 DB 접속 2번째 줄: 비밀번호는 줄에 적지 말고 아래 비밀번호 칸에 입력하세요(주석 줄도 같습니다).");
    assert.equal(JSON.stringify(reply).includes("fake"), false, "오류에는 줄 내용(호스트·계정·비밀번호)을 싣지 않는다");
    assert.equal(JSON.stringify([await h.orca.settings.get(), h.secrets]), before, "설정과 보관함은 그대로다");

    const badProd = await save(h, { values: { prodDatabases: "HYPERTEXERP=prod-db.fake.example:1521" } });
    assert.equal(badProd.ok ? null : badProd.fields?.prodDatabases, "erp-gg 운영 DB 접속 1번째 줄의 형식이 JNDI이름=host:port:SID|계정이 아닙니다.");
    const unknownName = await save(h, { passwords: { FACTORY: "fake-x" } });
    assert.match(unknownName.ok ? "" : (unknownName.fields?.passwords ?? ""), /목록에 없는 JNDI 이름/);
    const multiline = await save(h, { passwords: { HYPERTEXERP: "a\nb" } });
    assert.match(multiline.ok ? "" : (multiline.fields?.passwords ?? ""), /줄바꿈/);
    assert.equal(JSON.stringify([await h.orca.settings.get(), h.secrets]), before);
  });

  test("저장 토큰 없이, 다른 패널에서, 다시 쓰거나 시간이 지나면 저장하지 않는다", async () => {
    const { h } = setup(STRIPPED);
    await h.start();
    const before = JSON.stringify([await h.orca.settings.get(), h.secrets]);
    const body = { project: "erp-gg", changes: { tomcatHome: "C:\\fake\\x" }, base: { tomcatHome: "" }, passwords: {}, prodView: STRIPPED };
    const forged = await h.worker.request("runner.saveSettings", { token: "made-up", ...body }, PANEL);
    assert.equal(forged.ok ? null : forged.code, "SETTINGS_UNCONFIRMED");

    const tokenOf = async () => {
      await h.worker.request("runner.armSettings", { requestId: "s1" }, PANEL);
      return (h.worker.posts.filter(({ event }) => event === "runner.settingsArmed").at(-1)!.payload as SettingsArmed).token;
    };
    // 테스트 도구는 패널 id가 하나라, 다른 패널의 요청은 저장 모듈에 패널 id를 직접 넘겨 본다.
    const announced: { armed: SettingsArmed; panelId: string }[] = [];
    const store = createSettingsStore({
      orca: h.orca,
      now: () => h.clock.now(),
      log: () => undefined,
      announce: (armed, panelId) => announced.push({ armed, panelId }),
      saved: async () => undefined,
    });
    store.arm({ requestId: "s9" }, "panel-a");
    assert.equal(announced[0]?.panelId, "panel-a");
    const otherPanel = await store.save({ token: announced[0]!.armed.token, ...body }, "panel-b");
    assert.equal(otherPanel.ok ? null : otherPanel.code, "SETTINGS_UNCONFIRMED");
    assert.equal(codeOfReply(await store.save({ token: announced[0]!.armed.token, ...body }, "panel-a")), "SETTINGS_UNCONFIRMED", "다른 패널이 쓰려 한 토큰은 버린다");

    const late = await tokenOf();
    h.clock.advance(60_001);
    const expired = await h.worker.request("runner.saveSettings", { token: late, ...body }, PANEL);
    assert.equal(expired.ok ? null : expired.code, "SETTINGS_UNCONFIRMED");
    assert.equal(JSON.stringify([await h.orca.settings.get(), h.secrets]), before);

    const once = await tokenOf();
    assert.deepEqual(await h.worker.request("runner.saveSettings", { token: once, ...body }, PANEL), { ok: true });
    const again = await h.worker.request("runner.saveSettings", { token: once, ...body }, PANEL);
    assert.equal(again.ok ? null : again.code, "SETTINGS_UNCONFIRMED");
  });

  test("비밀번호를 지우거나 목록에서 이름을 빼면 보관함에서도 지운다", async () => {
    const two = `${STRIPPED}\nFACTORY=prod-db2.fake.example:1522:PROD2|fake-u`;
    const { h } = setup(two);
    seedVault(h, { HYPERTEXERP: "fake-a", FACTORY: "fake-b" });
    await h.start();
    assert.deepEqual((await h.snapshot()).prodSecrets["erp-gg"].saved, [true, true]);
    assert.deepEqual(await save(h, { values: { prodDatabases: two }, passwords: { FACTORY: null } }), { ok: true });
    assert.deepEqual(stored(h), { HYPERTEXERP: "fake-a" });
    const { prodSecrets: { "erp-gg": prodSecrets } } = await h.snapshot();
    assert.deepEqual(prodSecrets.saved, [true, false]);
    assert.match(prodSecrets.blocked?.message ?? "", /1건/);
    assert.deepEqual(await save(h, { values: { prodDatabases: "" } }), { ok: true });
    assert.equal(stored(h), null, "운영 접속을 모두 지우면 보관함 항목도 지운다");
    assert.deepEqual((await h.snapshot()).prodSecrets["erp-gg"], { protection: "os-keyring", saved: [], blocked: null });
  });

  test("보관함에 쓰지 못하면 설정도 바꾸지 않는다", async () => {
    const { h } = setup(STRIPPED);
    await h.start();
    h.failingSecretSets = 1;
    const before = JSON.stringify(await h.orca.settings.get());
    const reply = await save(h, { values: { tomcatHome: "C:\\fake\\x" }, passwords: { HYPERTEXERP: "fake-new" } });
    assert.equal(reply.ok ? null : reply.code, "SECRET_WRITE_FAILED");
    assert.equal(JSON.stringify(await h.orca.settings.get()), before);
  });
  test("주석 처리한 예전 줄의 비밀번호도 설정에서 지우고, 그 줄을 운영 접속으로 살리지 않으며 가림에는 넣는다", async () => {
    const { h, dir } = setup(`# ${LEGACY.replace("fake-prod-pass", "fake-commented-pass")}\nFACTORY=prod-db2.fake.example:1522:PROD2|fake-u`);
    h.writeState(h.state(dir, { status: "failed", lastError: { code: "INTERNAL", message: "이전 오류 fake-commented-pass 끝" } }));
    await h.start();
    const setting = String(await settingOf(h, "prodDatabases"));
    assert.equal(setting.includes("fake-commented-pass"), false);
    assert.equal(setting.startsWith(`# ${STRIPPED}\n`), true, "주석은 남기고 비밀번호만 지운다");
    assert.equal(stored(h), null, "주석 줄의 비밀번호는 보관함으로 옮기지 않는다");
    const snapshot = await h.snapshot();
    assert.equal(snapshot.prodAllowlist["erp-gg"]?.count, 1);
    assert.equal(JSON.stringify(snapshot).includes("fake-commented-pass"), false);

    const reply = await save(h, { values: { prodDatabases: `# HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u|fake-x\n${STRIPPED}` } });
    assert.equal(reply.ok ? null : reply.fields?.prodDatabases, "erp-gg 운영 DB 접속 1번째 줄: 비밀번호는 줄에 적지 말고 아래 비밀번호 칸에 입력하세요(주석 줄도 같습니다).");
  });

  test("호스트·포트에 오타가 있는 예전 줄 주석도 비밀번호를 지우고 가리며, 새로 적으면 거절한다", async () => {
    const typo = "# HYPERTEXERP=prod db.fake.example:15x21:PROD1|fake-u|fake-typo-pass";
    const { h, dir } = setup(`${typo}\n# 설명 | 메모 | 참고\n${STRIPPED}`);
    h.writeState(h.state(dir, { status: "failed", lastError: { code: "INTERNAL", message: "이전 오류 fake-typo-pass 끝" } }));
    await h.start();
    const setting = String(await settingOf(h, "prodDatabases"));
    assert.equal(setting, `# HYPERTEXERP=prod db.fake.example:15x21:PROD1|fake-u\n# 설명 | 메모 | 참고\n${STRIPPED}`);
    assert.equal(stored(h), null, "주석 줄의 비밀번호는 보관함으로 옮기지 않는다");
    assert.equal(JSON.stringify(await h.snapshot()).includes("fake-typo-pass"), false);

    const reply = await save(h, { values: { prodDatabases: `${STRIPPED}\n#HYPERTEXERP = prod-db:1521x:P1|fake-u|fake-y` } });
    assert.equal(reply.ok ? null : reply.fields?.prodDatabases, "erp-gg 운영 DB 접속 2번째 줄: 비밀번호는 줄에 적지 말고 아래 비밀번호 칸에 입력하세요(주석 줄도 같습니다).");
  });

  test("운영 설정 한 줄이 틀려도 다른 줄의 보관함 비밀번호와 계정은 출력에서 가린다", async () => {
    const { h, dir } = setup(`${STRIPPED}\nbroken line|fake-broken-user`);
    seedVault(h, { HYPERTEXERP: "fake-vault-pass" });
    h.writeState(
      h.state(dir, { status: "failed", lastError: { code: "INTERNAL", message: "오류 fake-vault-pass · fake-prod-user · fake-broken-user" } }),
    );
    await h.start();
    const snapshot = await h.snapshot();
    assert.ok(snapshot.prodAllowlist["erp-gg"]?.error, "형식 오류다");
    const shown = JSON.stringify([snapshot, h.worker.posts, h.worker.logs, h.statusBar()]);
    for (const secret of ["fake-vault-pass", "fake-prod-user", "fake-broken-user"]) assert.equal(shown.includes(secret), false, secret);
  });

  test("보관함은 바뀌고 설정 쓰기가 실패하면 보관함을 되돌리고, 되돌리지 못해도 새 비밀번호를 옛 접속에 붙이지 않는다", async () => {
    const { h, dir } = setup(STRIPPED);
    seedVault(h, { HYPERTEXERP: "fake-old-pass" });
    await h.start();
    const moved = "HYPERTEXERP=prod-db9.fake.example:1521:PROD9|fake-prod-user";
    h.failingSettingSets = 1;
    const reply = await save(h, { values: { prodDatabases: moved }, passwords: { HYPERTEXERP: "fake-new-pass" } });
    assert.equal(reply.ok ? null : reply.code, "SETTINGS_WRITE_FAILED");
    assert.deepEqual(stored(h), { HYPERTEXERP: "fake-old-pass" }, "옛 접속 대상에 새 비밀번호가 붙지 않게 되돌린다");
    assert.equal(await settingOf(h, "prodDatabases"), STRIPPED);
    assert.equal((await h.snapshot()).prodSecrets["erp-gg"].blocked, null);

    h.failingSettingSets = 1;
    h.failSecretWriteAt = h.secretWrites + 2;
    const broken = await save(h, { values: { prodDatabases: moved }, passwords: { HYPERTEXERP: "fake-new-pass" } });
    assert.equal(broken.ok ? null : broken.code, "SETTINGS_WRITE_FAILED");
    const { prodSecrets: { "erp-gg": prodSecrets } } = await h.snapshot();
    assert.match(prodSecrets.blocked?.message ?? "", /운영 접속 1건의 비밀번호가 보관함에 없어/, "새 비밀번호는 새 접속 대상에 묶여 옛 접속에는 없다");
    assert.equal(await settingOf(h, "prodDatabases"), STRIPPED);
    const refused = await armProd(h, dir);
    assert.equal(refused.ok ? null : refused.code, "PROD_SECRET_BLOCKED");

    h.failSecretWriteAt = null;
    assert.deepEqual(await save(h, { values: { prodDatabases: moved }, passwords: { HYPERTEXERP: "fake-new-pass" } }), { ok: true });
    assert.equal((await h.snapshot()).prodSecrets["erp-gg"].blocked, null, "다시 저장하면 풀린다");
  });

  test("고친 칸만 저장하고, 고치는 동안 다른 화면에서 바뀐 칸은 덮어쓰지 않고 알린다", async () => {
    const { h } = setup(STRIPPED);
    await h.start();
    await h.orca.settings.set("erp-gg.jdk8Home", "C:\\fake\\jdk8-other");
    assert.deepEqual(await save(h, { values: { tomcatHome: "C:\\fake\\tomcat" } }), { ok: true });
    assert.equal(await settingOf(h, "jdk8Home"), "C:\\fake\\jdk8-other", "고치지 않은 칸은 다른 화면의 값을 그대로 둔다");

    await h.orca.settings.set("erp-gg.tomcatHome", "C:\\fake\\tomcat-other");
    const conflict = await save(h, { values: { tomcatHome: "C:\\fake\\tomcat-mine" }, base: { tomcatHome: "C:\\fake\\tomcat" } });
    assert.equal(conflict.ok ? null : conflict.code, "SETTINGS_CONFLICT");
    assert.match(conflict.ok ? "" : (conflict.fields?.tomcatHome ?? ""), /다른 화면에서 erp-gg Tomcat 7 홈이\(가\) 바뀌었습니다/);
    assert.equal(await settingOf(h, "tomcatHome"), "C:\\fake\\tomcat-other");
  });

  test("보관함에 쓰는 사이 다른 화면이 운영 접속을 바꾸면 옛 글로 덮어쓰지 않고 새 글로 다시 옮긴다", async () => {
    const { h } = setup(LEGACY);
    const other = "FACTORY=prod-db2.fake.example:1522:PROD2|fake-u2|fake-other-pass";
    h.beforeSecretSet = async () => {
      await h.orca.settings.set("erp-gg.prodDatabases", other);
    };
    await h.start();
    await settle(h);
    assert.equal(await settingOf(h, "prodDatabases"), "FACTORY=prod-db2.fake.example:1522:PROD2|fake-u2");
    assert.deepEqual(stored(h), { FACTORY: "fake-other-pass" }, "새 글의 비밀번호를 옮기고 목록에서 빠진 이름은 지운다");
  });

  test("예전 비밀번호를 옮기지 못한 동안 다른 칸은 저장되지만 운영 접속 칸은 덮어쓰지 않는다", async () => {
    const { h } = setup(LEGACY);
    h.failingSecretSets = 100;
    await h.start();
    assert.deepEqual(await save(h, { values: { tomcatHome: "C:\\fake\\tomcat" } }), { ok: true });
    assert.equal(await settingOf(h, "prodDatabases"), LEGACY, "옮길 원본을 잃지 않는다");
    const refused = await save(h, { values: { prodDatabases: STRIPPED } });
    assert.match(refused.ok ? "" : (refused.fields?.prodDatabases ?? ""), /아직 옮기지 못한 운영 비밀번호/);
    assert.equal(await settingOf(h, "prodDatabases"), LEGACY);
  });

  test("Orca 설정 화면에서 지운 접속의 비밀번호도 보관함에서 지워, 같은 이름을 다시 넣어도 되살아나지 않는다", async () => {
    const { h } = setup(STRIPPED);
    seedVault(h, { HYPERTEXERP: "fake-old-pass" });
    await h.start();
    await h.orca.settings.set("erp-gg.prodDatabases", "");
    await settle(h);
    assert.equal(stored(h), null);
    await h.orca.settings.set("erp-gg.prodDatabases", "HYPERTEXERP=prod-db7.fake.example:1521:PROD7|fake-u");
    assert.deepEqual((await settle(h)).prodSecrets["erp-gg"].saved, [false]);

    await h.orca.settings.set("erp-gg.prodDatabases", "broken line");
    await settle(h);
    seedVault(h, { HYPERTEXERP: "fake-kept" });
    await h.orca.settings.set("erp-gg.prodDatabases", "still broken");
    await settle(h);
    assert.deepEqual(stored(h), { HYPERTEXERP: "fake-kept" }, "형식이 틀린 목록은 삭제로 보지 않는다");
  });

  test("CLI 운영 줄에 담을 수 없는 비밀번호는 저장하지 않고, 보관함에 있어도 개발 명령의 지문을 깨지 않는다", async () => {
    const { h, dir } = setup(STRIPPED);
    await h.start();
    for (const bad of ["a\u2028b", "a\u2029b", "a\rb", "a\u0000b"]) {
      const reply = await save(h, { passwords: { HYPERTEXERP: bad } });
      assert.match(reply.ok ? "" : (reply.fields?.passwords ?? ""), /줄바꿈이나 NUL/, JSON.stringify(bad));
    }
    seedVault(h, { HYPERTEXERP: "fake\u2028pass" });
    await h.orca.settings.set("erp-gg.devDatabases", "dev=dev-db.fake.example:1521:dev2");
    const { prodSecrets: { "erp-gg": prodSecrets } } = await settle(h);
    assert.deepEqual(prodSecrets.saved, [false], "쓸 수 없는 보관값은 없는 것으로 본다");
    assert.ok((await h.worker.request("runner.start", startOf(dir))).ok, "지문이 깨지지 않아 개발 기동은 된다");
    assert.notEqual(envOf(h.commandRuns[0]!).OTR_PROD_FINGERPRINTS, "");
  });

  test("같은 JNDI 이름이 두 번 있으면 두 줄 번호를 알린다", async () => {
    const { h } = setup(STRIPPED);
    await h.start();
    const reply = await save(h, { values: { prodDatabases: `${STRIPPED}\n# 주석\n${STRIPPED}` } });
    assert.equal(reply.ok ? null : reply.fields?.prodDatabases, "erp-gg 운영 DB 접속 1번째 줄과 3번째 줄에 같은 JNDI 이름이 있습니다.");
  });

  test("저장 토큰은 패널마다 가장 최근 것 하나만 쓸 수 있다", async () => {
    const { h } = setup(STRIPPED);
    await h.start();
    const announced: SettingsArmed[] = [];
    const store = createSettingsStore({
      orca: h.orca,
      now: () => h.clock.now(),
      log: () => undefined,
      announce: (armed) => announced.push(armed),
      saved: async () => undefined,
    });
    store.arm({ requestId: "s1" }, "panel-a");
    store.arm({ requestId: "s2" }, "panel-a");
    const body = { project: "erp-gg", changes: {}, base: {}, passwords: {}, prodView: STRIPPED };
    assert.equal(codeOfReply(await store.save({ token: announced[0]!.token, ...body }, "panel-a")), "SETTINGS_UNCONFIRMED");
    assert.deepEqual(await store.save({ token: announced[1]!.token, ...body }, "panel-a"), { ok: true });
  });
  test("보관함에서 바꾸거나 지운 예전 비밀번호도 남은 기록에서 계속 가린다", async () => {
    const { h, dir } = setup(STRIPPED);
    seedVault(h, { HYPERTEXERP: "fake-old-vault" });
    h.writeState(h.state(dir, { status: "failed", lastError: { code: "INTERNAL", message: "이전 오류 fake-old-vault 끝" } }));
    await h.start();
    assert.deepEqual(await save(h, { passwords: { HYPERTEXERP: "fake-new-vault" } }), { ok: true });
    assert.deepEqual(await save(h, { passwords: { HYPERTEXERP: null } }), { ok: true });
    const shown = JSON.stringify([await h.snapshot(), h.worker.posts, h.worker.logs, h.statusBar()]);
    for (const secret of ["fake-old-vault", "fake-new-vault"]) assert.equal(shown.includes(secret), false, secret);
  });

  test("보관함 값은 접속 대상에 묶여, 같은 이름이라도 대상이 바뀐 줄에는 붙지 않는다", async () => {
    const { h, dir } = setup(STRIPPED);
    seedVault(h, { HYPERTEXERP: "fake-a-pass" });
    await h.start();
    assert.deepEqual((await h.snapshot()).prodSecrets["erp-gg"].saved, [true]);
    // 다른 화면이 같은 이름을 다른 호스트로 바꿨다.
    await h.orca.settings.set("erp-gg.prodDatabases", "HYPERTEXERP=prod-db8.fake.example:1521:PROD8|fake-prod-user");
    const { prodSecrets: { "erp-gg": prodSecrets } } = await settle(h);
    assert.deepEqual(prodSecrets.saved, [false]);
    assert.match(prodSecrets.blocked?.message ?? "", /운영 접속 1건의 비밀번호가 보관함에 없어/);
    assert.equal(prodSecrets.blocked?.cause, "missing-passwords", "비밀번호 미등록만 사람이 입력해 풀 수 있는 이유다");
    assert.equal(stored(h), null, "대상이 바뀐 이름의 예전 비밀번호는 지운다");
    const refused = await armProd(h, dir);
    assert.equal(refused.ok ? null : refused.code, "PROD_SECRET_BLOCKED");
  });

  test("비밀번호를 입력하는 동안 다른 화면이 운영 접속을 바꿨으면 비밀번호를 저장하지 않는다", async () => {
    const { h } = setup(STRIPPED);
    await h.start();
    await h.orca.settings.set("erp-gg.prodDatabases", "HYPERTEXERP=prod-db8.fake.example:1521:PROD8|fake-prod-user");
    await settle(h);
    const reply = await save(h, { passwords: { HYPERTEXERP: "fake-for-a" }, prodView: STRIPPED });
    assert.equal(reply.ok ? null : reply.code, "SETTINGS_CONFLICT");
    assert.match(reply.ok ? "" : (reply.fields?.passwords ?? ""), /운영 DB 접속이 바뀌었습니다/);
    assert.equal(stored(h), null);
  });

  test("보관함에 쓰는 사이 다른 화면이 운영 접속을 바꾸면 덮어쓰지 않고 보관함을 되돌린다", async () => {
    const { h } = setup(STRIPPED);
    seedVault(h, { HYPERTEXERP: "fake-old-pass" });
    await h.start();
    const other = "HYPERTEXERP=prod-db8.fake.example:1521:PROD8|fake-prod-user";
    h.beforeSecretSet = async () => {
      await h.orca.settings.set("erp-gg.prodDatabases", other);
    };
    const reply = await save(h, {
      values: { prodDatabases: "HYPERTEXERP=prod-db9.fake.example:1521:PROD9|fake-prod-user" },
      passwords: { HYPERTEXERP: "fake-new-pass" },
    });
    assert.equal(reply.ok ? null : reply.code, "SETTINGS_CONFLICT");
    assert.equal(await settingOf(h, "prodDatabases"), other, "다른 화면의 값을 지키고");
    assert.equal(JSON.stringify(vault(h)).includes("fake-new-pass"), false, "새 비밀번호는 남기지 않는다");
  });

  test("이전 중 같은 이름이 다른 대상으로 바뀌면 옮긴 비밀번호를 새 대상에 붙이지 않는다", async () => {
    const { h } = setup(LEGACY);
    const moved = "HYPERTEXERP=prod-db8.fake.example:1521:PROD8|fake-prod-user";
    h.beforeSecretSet = async () => {
      await h.orca.settings.set("erp-gg.prodDatabases", moved);
    };
    await h.start();
    const { prodSecrets: { "erp-gg": prodSecrets } } = await settle(h);
    assert.equal(await settingOf(h, "prodDatabases"), moved);
    assert.deepEqual(prodSecrets.saved, [false]);
    assert.match(prodSecrets.blocked?.message ?? "", /운영 접속 1건의 비밀번호가 보관함에 없어/);
    assert.equal(prodSecrets.blocked?.cause, "missing-passwords", "비밀번호 미등록만 사람이 입력해 풀 수 있는 이유다");
  });

  test("로드 때 보관함 정리가 실패해도 같은 이름을 다른 대상으로 다시 넣으면 예전 비밀번호를 쓰지 않는다", async () => {
    const { h } = setup(STRIPPED);
    seedVault(h, { HYPERTEXERP: "fake-old-pass" });
    await h.start();
    h.failSecretWriteAt = h.secretWrites + 1;
    await h.orca.settings.set("erp-gg.prodDatabases", "");
    await settle(h);
    assert.deepEqual(stored(h), { HYPERTEXERP: "fake-old-pass" }, "지우기는 실패했다");
    h.failSecretWriteAt = null;
    h.failingSecretSets = 100;
    await h.orca.settings.set("erp-gg.prodDatabases", "HYPERTEXERP=prod-db8.fake.example:1521:PROD8|fake-prod-user");
    assert.deepEqual((await settle(h)).prodSecrets["erp-gg"].saved, [false]);
  });

  test("운영 목록 한 줄이 틀려도 비밀번호 하나를 저장할 때 다른 이름의 보관값을 지우지 않는다", async () => {
    const three = `${STRIPPED}\nFACTORY=prod-db2.fake.example:1522:PROD2|fake-u\nbroken line`;
    const { h } = setup(three);
    seedVault(h, { FACTORY: "fake-b" }, three);
    await h.start();
    assert.deepEqual(await save(h, { passwords: { HYPERTEXERP: "fake-a" } }), { ok: true });
    assert.deepEqual(stored(h), { FACTORY: "fake-b", HYPERTEXERP: "fake-a" });
  });

  test("예전 비밀번호를 옮기지 못한 동안에는 비밀번호 변경도 저장하지 않는다", async () => {
    const { h } = setup(LEGACY);
    h.failingSecretSets = 100;
    await h.start();
    const reply = await save(h, { passwords: { HYPERTEXERP: "fake-new" } });
    assert.match(reply.ok ? "" : (reply.fields?.passwords ?? ""), /아직 옮기지 못한 운영 비밀번호/);
  });

  test("보통 설명 주석은 그대로 두고, 예전 운영 줄 모양의 주석만 비밀번호를 지운다", async () => {
    const notes = "# 설명 | 메모 | 참고\n# mode=manual | retry=2 | timeout=30";
    const typo = "# HYPER TEXERP=prod-db.fake.example=1521:PROD1|fake-u";
    const text = `${notes}\n# ${LEGACY}\n${typo}|fake-eq-pass\n${STRIPPED}`;
    const { h } = setup(text);
    await h.start();
    assert.equal(await settingOf(h, "prodDatabases"), `${notes}\n# ${STRIPPED}\n${typo}\n${STRIPPED}`);
    const reply = await save(h, { values: { prodDatabases: `${STRIPPED}\n${typo}|fake-y` } });
    assert.equal(reply.ok ? null : reply.fields?.prodDatabases, "erp-gg 운영 DB 접속 2번째 줄: 비밀번호는 줄에 적지 말고 아래 비밀번호 칸에 입력하세요(주석 줄도 같습니다).");
    assert.deepEqual(await save(h, { values: { prodDatabases: `# 설명 | 메모 | 참고\n${STRIPPED}` } }), { ok: true });
  });

  describe("여러 프로젝트", () => {
    const FAC_PROD = "HYPERTEXERP=prod-fac.fake.example:1521:PROD3|fake-fac-user";
    const DCODE_PROD = "HYPERTEXERP=prod-dcode.fake.example:1521:PROD4|fake-dcode-user";
    const fingerprint = (host: string, port: number, sid: string) =>
      createHash("sha256").update(`${host.toLowerCase()}:${port}:${sid.toLowerCase()}`).digest("hex");
    const vaultOf = (h: Harness, project: Project) => {
      const raw = h.secrets[passwordsKey(project)];
      return raw === undefined ? null : (JSON.parse(raw) as Record<string, { target: string; password: string }>);
    };
    const seed = (h: Harness, project: Project, prodText: string, passwords: Record<string, string>) => {
      const targets = prodTargets(prodText);
      h.secrets[passwordsKey(project)] = JSON.stringify(
        Object.fromEntries(Object.entries(passwords).map(([name, password]) => [name, { target: targets.get(name)!, password }])),
      );
    };
    async function prodStart(h: Harness, dir: string): Promise<ActionReply> {
      const before = announcedProd(h).length;
      const armed = await h.worker.request("runner.armProd", { requestId: `m${before}`, workspaceKey: workspaceKeyOf(dir), kind: "start" });
      if (!armed.ok) return armed as ActionReply;
      const { token } = announcedProd(h).at(-1)!.payload as ProdArmed;
      return h.worker.request("runner.start", { ...startOf(dir), prodToken: token });
    }

    test("erp-ggfac 칸과 보관함 키에만 저장하고 erp-gg 설정·보관값은 그대로 둔다", async () => {
      const { h } = setup(STRIPPED);
      seedVault(h, { HYPERTEXERP: "fake-gg-pass" });
      h.settings["erp-ggfac.prodDatabases"] = FAC_PROD;
      await h.start();
      const ggBefore = vaultOf(h, "erp-gg");
      const legacy = await save(h, { project: "erp-ggfac", values: { devDatabases: "fac=dev-db.fake.example:1521:dev" } });
      assert.equal(legacy.ok ? null : legacy.code, "INVALID_INPUT", "개발 DB 허용 목록 칸은 더 이상 저장하지 않는다");
      const reply = await save(h, { project: "erp-ggfac", values: { tomcatHome: "C:\\fac\\tomcat" }, passwords: { HYPERTEXERP: "fake-fac-pass" } });
      assert.deepEqual(reply, { ok: true });
      assert.equal(await settingOf(h, "erp-ggfac.tomcatHome"), "C:\\fac\\tomcat");
      assert.equal(await settingOf(h, "prodDatabases"), STRIPPED);
      assert.deepEqual(vaultOf(h, "erp-gg"), ggBefore, "erp-gg 보관함 키는 건드리지 않는다");
      assert.deepEqual(vaultOf(h, "erp-ggfac"), { HYPERTEXERP: { target: prodTargets(FAC_PROD).get("HYPERTEXERP"), password: "fake-fac-pass" } });
      const { prodSecrets } = await settle(h);
      assert.deepEqual([prodSecrets["erp-gg"].saved, prodSecrets["erp-ggfac"].saved], [[true], [true]]);

      assert.deepEqual(await save(h, { project: "erp-ggfac", passwords: { HYPERTEXERP: null } }), { ok: true });
      assert.equal(vaultOf(h, "erp-ggfac"), null, "erp-ggfac 비밀번호를 지워도");
      assert.deepEqual(vaultOf(h, "erp-gg"), ggBefore, "같은 JNDI 이름의 erp-gg 비밀번호는 남는다");
      assert.equal(JSON.stringify([await settle(h), h.worker.logs]).includes("fake-fac-pass"), false);
    });

    test("erp-ggfac 작업트리에는 그 프로젝트의 경로·운영 접속만 CLI에 넘기고(예전 개발 목록은 넘기지 않음) 지문은 모든 프로젝트의 합집합을 넘긴다", async () => {
      const h = harness();
      const gg = h.erpWorktree("gg");
      const fac = h.erpWorktree("fac", "erp-ggfac");
      h.addWorkspace(gg);
      h.focused = h.addWorkspace(fac);
      const GG_PROD = "HYPERTEXERP=prod-gg.fake.example:1521:PROD1|fake-gg-user";
      Object.assign(h.settings, {
        "erp-gg.tomcatHome": "C:\\gg\\tomcat",
        "erp-gg.devDatabases": "gg=dev-gg.fake.example:1521:dev",
        "erp-gg.prodDatabases": GG_PROD,
        "erp-ggfac.tomcatHome": "C:\\fac\\tomcat",
        "erp-ggfac.devDatabases": "fac=dev-fac.fake.example:1521:dev",
        "erp-ggfac.prodDatabases": FAC_PROD,
      });
      seed(h, "erp-gg", GG_PROD, { HYPERTEXERP: "fake-gg-pass" });
      seed(h, "erp-ggfac", FAC_PROD, { HYPERTEXERP: "fake-fac-pass" });
      await h.start();
      await h.worker.request("runner.visibility", { visible: true }, PANEL);
      await settle(h);
      const union = [fingerprint("prod-gg.fake.example", 1521, "PROD1"), fingerprint("prod-fac.fake.example", 1521, "PROD3")];
      const doctorEnv = envOf(h.doctorRuns.at(-1)!);
      assert.equal(doctorEnv.OTR_SETTINGS_PROJECT, "erp-ggfac");
      assert.equal(doctorEnv.OTR_TOMCAT_HOME, "C:\\fac\\tomcat");
      assert.equal(doctorEnv.OTR_DEV_DATABASES, undefined);
      assert.equal(doctorEnv.OTR_PROD_DATABASES, "");
      assert.deepEqual(doctorEnv.OTR_PROD_FINGERPRINTS!.split(",").sort(), [...union].sort());
      const published = JSON.parse(fs.readFileSync(path.join(h.otrHome, "prod-fingerprints.json"), "utf8"));
      assert.deepEqual([published.invalid, [...published.prodFingerprints].sort()], [false, [...union].sort()]);

      assert.ok((await prodStart(h, fac)).ok);
      const prodEnv = envOf(h.commandRuns.at(-1)!);
      assert.equal(prodEnv.OTR_PROD_DATABASES, `${FAC_PROD}|fake-fac-pass`, "확인된 운영 기동에는 그 프로젝트 운영 접속·비밀번호만 넘긴다");
      assert.equal(prodEnv.OTR_SETTINGS_PROJECT, "erp-ggfac");
      assert.equal(JSON.stringify(prodEnv).includes("fake-gg-pass"), false);
      assert.equal(JSON.stringify(prodEnv).includes("prod-gg.fake.example"), false);
      assert.equal(JSON.stringify(prodEnv).includes("dev-gg.fake.example"), false);
    });

    test("erp-dcode 칸과 보관함 키(prodPasswords.erp-dcode)만 저장·정리하고 erp-gg·erp-ggfac 설정과 보관값은 그대로 둔다", async () => {
      const { h } = setup(STRIPPED);
      seedVault(h, { HYPERTEXERP: "fake-gg-pass" });
      h.settings["erp-ggfac.prodDatabases"] = FAC_PROD;
      seed(h, "erp-ggfac", FAC_PROD, { HYPERTEXERP: "fake-fac-pass" });
      h.settings["erp-dcode.prodDatabases"] = DCODE_PROD;
      await h.start();
      const ggBefore = vaultOf(h, "erp-gg");
      const facBefore = vaultOf(h, "erp-ggfac");

      const saved = await save(h, {
        project: "erp-dcode",
        values: { tomcatHome: "C:\\dcode\\tomcat", websquareHome: "C:\\dcode\\ws" },
        passwords: { HYPERTEXERP: "fake-dcode-pass" },
      });
      assert.deepEqual(saved, { ok: true });
      assert.equal(await settingOf(h, "erp-dcode.tomcatHome"), "C:\\dcode\\tomcat");
      assert.equal(await settingOf(h, "erp-dcode.websquareHome"), "C:\\dcode\\ws");
      assert.deepEqual(vaultOf(h, "erp-dcode"), {
        HYPERTEXERP: { target: prodTargets(DCODE_PROD).get("HYPERTEXERP"), password: "fake-dcode-pass" },
      });
      assert.deepEqual(vaultOf(h, "erp-gg"), ggBefore, "erp-gg 보관함 키는 건드리지 않는다");
      assert.deepEqual(vaultOf(h, "erp-ggfac"), facBefore, "erp-ggfac 보관함 키는 건드리지 않는다");
      const { prodSecrets } = await settle(h);
      assert.deepEqual([prodSecrets["erp-gg"].saved, prodSecrets["erp-ggfac"].saved, prodSecrets["erp-dcode"].saved], [[true], [true], [true]]);

      const movedDcode = "HYPERTEXERP=prod-dcode-new.fake.example:1521:PROD4|fake-dcode-user";
      assert.deepEqual(await save(h, { project: "erp-dcode", values: { prodDatabases: movedDcode } }), { ok: true });
      assert.equal(vaultOf(h, "erp-dcode"), null, "대상이 바뀐 erp-dcode 비밀번호는 정리된다");
      assert.deepEqual(vaultOf(h, "erp-gg"), ggBefore, "erp-dcode 정리로 erp-gg 보관함이 지워지지 않는다");
      assert.deepEqual(vaultOf(h, "erp-ggfac"), facBefore, "erp-dcode 정리로 erp-ggfac 보관함이 지워지지 않는다");
      assert.equal(JSON.stringify([await settle(h), h.worker.logs]).includes("fake-dcode-pass"), false);
    });

    test("erp-dcode 운영 DB도 prod-fingerprints.json과 OTR_PROD_FINGERPRINTS 합집합에 포함되고 erp-dcode 기동에는 그 프로젝트 설정만 넘긴다", async () => {
      const h = harness();
      const gg = h.erpWorktree("gg");
      const fac = h.erpWorktree("fac", "erp-ggfac");
      const dcode = h.erpWorktree("dcode", "erp-dcode");
      h.addWorkspace(gg);
      h.addWorkspace(fac);
      h.focused = h.addWorkspace(dcode);
      const GG_PROD = "HYPERTEXERP=prod-gg.fake.example:1521:PROD1|fake-gg-user";
      Object.assign(h.settings, {
        "erp-gg.tomcatHome": "C:\\gg\\tomcat",
        "erp-gg.prodDatabases": GG_PROD,
        "erp-ggfac.tomcatHome": "C:\\fac\\tomcat",
        "erp-ggfac.prodDatabases": FAC_PROD,
        "erp-dcode.tomcatHome": "C:\\dcode\\tomcat",
        "erp-dcode.prodDatabases": DCODE_PROD,
      });
      seed(h, "erp-gg", GG_PROD, { HYPERTEXERP: "fake-gg-pass" });
      seed(h, "erp-ggfac", FAC_PROD, { HYPERTEXERP: "fake-fac-pass" });
      seed(h, "erp-dcode", DCODE_PROD, { HYPERTEXERP: "fake-dcode-pass" });
      await h.start();
      await h.worker.request("runner.visibility", { visible: true }, PANEL);
      await settle(h);
      const union = [
        fingerprint("prod-gg.fake.example", 1521, "PROD1"),
        fingerprint("prod-fac.fake.example", 1521, "PROD3"),
        fingerprint("prod-dcode.fake.example", 1521, "PROD4"),
      ];
      const doctorEnv = envOf(h.doctorRuns.at(-1)!);
      assert.equal(doctorEnv.OTR_SETTINGS_PROJECT, "erp-dcode");
      assert.equal(doctorEnv.OTR_TOMCAT_HOME, "C:\\dcode\\tomcat");
      assert.equal(doctorEnv.OTR_PROD_DATABASES, "");
      assert.deepEqual(doctorEnv.OTR_PROD_FINGERPRINTS!.split(",").sort(), [...union].sort());
      const published = JSON.parse(fs.readFileSync(path.join(h.otrHome, "prod-fingerprints.json"), "utf8"));
      assert.deepEqual([published.invalid, [...published.prodFingerprints].sort()], [false, [...union].sort()]);

      assert.ok((await prodStart(h, dcode)).ok);
      const prodEnv = envOf(h.commandRuns.at(-1)!);
      assert.equal(prodEnv.OTR_SETTINGS_PROJECT, "erp-dcode");
      assert.equal(prodEnv.OTR_PROD_DATABASES, `${DCODE_PROD}|fake-dcode-pass`);
      assert.deepEqual(prodEnv.OTR_PROD_FINGERPRINTS!.split(",").sort(), [...union].sort());
      assert.equal(JSON.stringify(prodEnv).includes("fake-gg-pass"), false);
      assert.equal(JSON.stringify(prodEnv).includes("fake-fac-pass"), false);
      assert.equal(JSON.stringify(prodEnv).includes("prod-gg.fake.example"), false);
      assert.equal(JSON.stringify(prodEnv).includes("prod-fac.fake.example"), false);
    });

    test("한 프로젝트의 운영 접속 형식이 틀리면 지문을 만들 수 없어 모든 프로젝트의 DB 정책 명령을 막고 그 프로젝트를 알린다", async () => {
      const { h, dir } = setup(STRIPPED);
      h.settings["erp-ggfac.prodDatabases"] = "broken line";
      await h.start();
      const published = JSON.parse(fs.readFileSync(path.join(h.otrHome, "prod-fingerprints.json"), "utf8"));
      assert.equal(published.invalid, true);
      const reply = await h.worker.request("runner.start", startOf(dir));
      assert.equal(reply.ok ? null : reply.code, "PROD_LIST_INVALID");
      assert.match(reply.ok ? "" : reply.message, /erp-ggfac의 운영 DB 접속 형식이 틀려/);
    });

    test("예전 전역 설정과 보관함 키는 처음 읽을 때 erp-gg 몫으로 옮긴 뒤 옛 값을 지우고, 다시 입력하지 않아도 운영 기동에 쓴다", async () => {
      const h = harness();
      const dir = h.erpWorktree("erp-gg");
      h.focused = h.addWorkspace(dir);
      Object.assign(h.settings, { tomcatHome: "C:\\old\\tomcat", devDatabases: LEGACY_DEV, prodDatabases: STRIPPED });
      h.secrets[LEGACY_PASSWORDS_KEY] = JSON.stringify({ HYPERTEXERP: { target: prodTargets(STRIPPED).get("HYPERTEXERP"), password: "fake-old-pass" } });
      await h.start();
      for (const key of ["tomcatHome", "prodDatabases"]) {
        assert.equal(await h.orca.settings.get(key), "", `예전 칸 ${key}는 비운다`);
      }
      assert.equal(await h.orca.settings.get("devDatabases"), "", "예전 개발 DB 칸은 erp-gg로 옮기지 않고 비운다");
      assert.deepEqual(h.worker.refusals, [], "매니페스트에 선언하지 않은 예전 칸도 거절 없이 읽고 비운다");
      assert.equal((await settingOf(h, "erp-gg.devDatabases")) ?? "", "");
      assert.equal(await settingOf(h, "tomcatHome"), "C:\\old\\tomcat");
      assert.equal(await settingOf(h, "prodDatabases"), STRIPPED);
      assert.equal((await settingOf(h, "erp-ggfac.prodDatabases")) ?? "", "", "다른 프로젝트로는 옮기지 않는다");
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], undefined, "옮긴 뒤 예전 보관함 키를 지운다");
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-old-pass" });
      assert.equal(h.secrets[passwordsKey("erp-gg")]!.includes("copied"), false, "이전을 마치면 복사본 표시를 걷어 낸다");
      assert.equal(h.storage.legacyVaultMigrated, "done", "이전을 마쳤다는 기록을 남긴다");
      const snapshot = await settle(h);
      assert.deepEqual(snapshot.prodSecrets["erp-gg"], { protection: "os-keyring", saved: [true], blocked: null });
      assert.deepEqual(snapshot.legacy, { pending: [], conflicts: [], error: null });
      assert.ok((await prodStart(h, dir)).ok);
      assert.equal(envOf(h.commandRuns.at(-1)!).OTR_PROD_DATABASES, `${STRIPPED}|fake-old-pass`);
      assert.equal(envOf(h.commandRuns.at(-1)!).OTR_TOMCAT_HOME, "C:\\old\\tomcat");
      assert.equal(JSON.stringify(h.worker.logs).includes("fake-old-pass"), false);
    });

    test("예전 보관함 키를 옮기지 못하면 지우지 않고 erp-gg 운영 기동·비밀번호 저장을 막으며, 다음에 읽을 때 다시 옮긴다", async () => {
      const h = harness();
      const dir = h.erpWorktree("erp-gg");
      h.focused = h.addWorkspace(dir);
      Object.assign(h.settings, { "erp-gg.prodDatabases": STRIPPED, "erp-ggfac.prodDatabases": FAC_PROD });
      seed(h, "erp-ggfac", FAC_PROD, { HYPERTEXERP: "fake-fac-pass" });
      const legacy = JSON.stringify({ HYPERTEXERP: { target: prodTargets(STRIPPED).get("HYPERTEXERP"), password: "fake-old-pass" } });
      h.secrets[LEGACY_PASSWORDS_KEY] = legacy;
      h.failSecretWriteAt = 1;
      await h.start();
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], legacy, "복사를 확인하지 못했으면 예전 키를 지우지 않는다");
      assert.equal(vaultOf(h, "erp-gg"), null);
      const blocked = await settle(h);
      assert.match(blocked.prodSecrets["erp-gg"].blocked?.message ?? "", /옮기지 못해 erp-gg 운영 DB로 기동하지 않습니다.*다시 입력하지 않아도 됩니다/);
      assert.equal(blocked.prodSecrets["erp-gg"].blocked?.cause, "migration", "보관함 이전 실패는 비밀번호를 다시 입력해도 풀리지 않는다");
      assert.equal(blocked.prodSecrets["erp-ggfac"].blocked, null, "다른 프로젝트의 운영 기동은 막지 않는다");
      assert.match(blocked.legacy.error ?? "", /옮기지 못해/);
      const refused = await prodStart(h, dir);
      assert.equal(refused.ok ? null : refused.code, "PROD_SECRET_BLOCKED");
      const save1 = await save(h, { passwords: { HYPERTEXERP: "fake-new" } });
      assert.match(save1.ok ? "" : (save1.fields?.passwords ?? ""), /예전 보관함의 erp-gg 운영 비밀번호를 아직 옮기지 못해/);

      await h.orca.settings.set("pollIntervalSeconds", 15);
      const recovered = await settle(h);
      assert.equal(recovered.prodSecrets["erp-gg"].blocked, null);
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], undefined);
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-old-pass" }, "다시 입력하지 않아도 이어서 쓴다");
      assert.deepEqual(recovered.legacy, { pending: [], conflicts: [], error: null });
    });

    test("erp-gg 보관함 키에 이미 값이 있으면 예전 키의 다른 이름만 더하고 같은 이름은 새 값을 둔다", async () => {
      const LINES = `${STRIPPED}\nFACTORY=prod-db2.fake.example:1522:PROD2|fake-u2`;
      const { h } = setup(LINES);
      seedVault(h, { HYPERTEXERP: "fake-new-pass" }, LINES);
      const targets = prodTargets(LINES);
      h.secrets[LEGACY_PASSWORDS_KEY] = JSON.stringify({
        HYPERTEXERP: { target: targets.get("HYPERTEXERP"), password: "fake-stale-pass" },
        FACTORY: { target: targets.get("FACTORY"), password: "fake-factory-pass" },
      });
      await h.start();
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-new-pass", FACTORY: "fake-factory-pass" });
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], undefined);
    });

    const LEGACY_PROD = "MAIN=prod-legacy.fake.example:1521:DEMO|fake-legacy-user";
    const publishedOf = (h: Harness) => JSON.parse(fs.readFileSync(path.join(h.otrHome, "prod-fingerprints.json"), "utf8"));

    test("예전 운영 접속 칸이 erp-gg 칸과 달라 남아 있어도 그 운영 DB를 지문 합집합에 넣어 다른 프로젝트의 개발 실행에서 막는다", async () => {
      const h = harness();
      const fac = h.erpWorktree("fac", "erp-ggfac");
      h.focused = h.addWorkspace(fac);
      Object.assign(h.settings, {
        prodDatabases: LEGACY_PROD,
        "erp-gg.prodDatabases": "MAIN=prod-other.fake.example:1521:OTHER|fake-legacy-user",
        "erp-ggfac.devDatabases": "MAIN=prod-legacy.fake.example:1521:DEMO",
      });
      await h.start();
      await h.worker.request("runner.visibility", { visible: true }, PANEL);
      const snapshot = await settle(h);
      assert.deepEqual(snapshot.legacy.conflicts, ["prodDatabases"]);
      const legacyPrint = fingerprint("prod-legacy.fake.example", 1521, "DEMO");
      assert.ok(publishedOf(h).prodFingerprints.includes(legacyPrint), "지문 파일에 예전 운영 DB를 넣는다");
      const doctorEnv = envOf(h.doctorRuns.at(-1)!);
      assert.equal(doctorEnv.OTR_SETTINGS_PROJECT, "erp-ggfac");
      assert.ok(doctorEnv.OTR_PROD_FINGERPRINTS!.split(",").includes(legacyPrint), "CLI 지문에도 넣는다");
      assert.equal(doctorEnv.OTR_PROD_DATABASES, "", "운영 목록으로는 넘기지 않는다");
      assert.equal(JSON.stringify([snapshot, h.worker.logs]).includes("prod-legacy.fake.example"), false, "호스트는 화면·로그에서 가린다");
    });

    test("294-1 경로 칸 충돌은 erp-gg 칸을 비우고 저장해 풀어도 저장된 운영 비밀번호가 그대로다", async () => {
      const { h } = setup(STRIPPED);
      seedVault(h, { HYPERTEXERP: "fake-gg-pass" });
      Object.assign(h.settings, { tomcatHome: "C:\\old\\tomcat", "erp-gg.tomcatHome": "C:\\new\\tomcat" });
      await h.start();
      assert.deepEqual((await settle(h)).legacy.conflicts, ["tomcatHome"]);
      assert.deepEqual(await save(h, { values: { tomcatHome: "" } }), { ok: true });
      await settle(h);
      assert.equal(await h.orca.settings.get("erp-gg.tomcatHome"), "C:\\old\\tomcat", "예전 값을 erp-gg 칸으로 옮긴다");
      assert.equal(await h.orca.settings.get("tomcatHome"), "");
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-gg-pass" }, "운영 비밀번호는 그대로다");
    });

    test("예전 칸이 erp-gg 칸과 충돌하면 설정 탭에서 erp-gg 칸을 비우고 저장해 예전 값을 옮기고 예전 칸을 비울 수 있다(선언하지 않은 칸)", async () => {
      const h = harness();
      const dir = h.erpWorktree("gg");
      h.focused = h.addWorkspace(dir);
      Object.assign(h.settings, { prodDatabases: LEGACY_PROD, "erp-gg.prodDatabases": STRIPPED });
      await h.start();
      assert.deepEqual((await settle(h)).legacy.conflicts, ["prodDatabases"]);
      assert.ok(publishedOf(h).prodFingerprints.includes(fingerprint("prod-legacy.fake.example", 1521, "DEMO")), "충돌한 동안에도 예전 운영 접속을 지문에 넣는다");
      assert.deepEqual(await save(h, { values: { prodDatabases: "" } }), { ok: true });
      await settle(h);
      assert.equal(await h.orca.settings.get("erp-gg.prodDatabases"), stripProdPasswords(LEGACY_PROD), "예전 값을 erp-gg 칸으로 옮긴다");
      assert.equal(await h.orca.settings.get("prodDatabases"), "", "예전 칸은 비운다");
      assert.deepEqual((await settle(h)).legacy, { pending: [], conflicts: [], error: null });
      assert.deepEqual(h.worker.refusals, []);
    });

    test("예전 운영 접속 칸을 옮기지 못한 동안에도 지문에 넣고, 형식이 틀리면 모든 DB 정책 명령을 막고 예전 칸을 고칠 곳으로 알린다", async () => {
      const h = harness();
      const dir = h.erpWorktree("gg");
      h.focused = h.addWorkspace(dir);
      Object.assign(h.settings, { prodDatabases: LEGACY_PROD, "erp-gg.devDatabases": LEGACY_DEV });
      h.failSettingKey = "erp-gg.prodDatabases";
      await h.start();
      const pending = await settle(h);
      assert.deepEqual(pending.legacy.pending, ["prodDatabases"]);
      assert.ok(publishedOf(h).prodFingerprints.includes(fingerprint("prod-legacy.fake.example", 1521, "DEMO")));

      h.failSettingKey = null;
      await h.orca.settings.set("erp-gg.prodDatabases", STRIPPED);
      await settle(h);
      await h.orca.settings.set("prodDatabases", "broken line");
      await settle(h);
      assert.equal(publishedOf(h).invalid, true);
      const reply = await h.worker.request("runner.start", startOf(dir));
      assert.equal(reply.ok ? null : reply.code, "PROD_LIST_INVALID");
      assert.match(reply.ok ? "" : reply.message, /예전 운영 DB 접속 칸\(prodDatabases\)의 운영 DB 접속 형식이 틀려.*예전 값을 erp-gg로 가져오려면 설정 탭에서 erp-gg 운영 DB 접속을 비우고 저장한 뒤 고치세요\. 운영 DB 접속 칸을 비우면 erp-gg의 저장된 운영 비밀번호가 지워지므로 다시 입력해야 합니다/);
    });

    test("예전 운영 접속 칸을 옮기지 못하면 예전 보관함 키도 옮기지 않고 정리하지 않아, 다음에 읽을 때 다시 입력 없이 이어진다", async () => {
      const h = harness();
      const dir = h.erpWorktree("gg");
      h.focused = h.addWorkspace(dir);
      Object.assign(h.settings, { prodDatabases: STRIPPED, "erp-gg.devDatabases": LEGACY_DEV });
      const legacy = JSON.stringify({ HYPERTEXERP: { target: prodTargets(STRIPPED).get("HYPERTEXERP"), password: "fake-old-pass" } });
      h.secrets[LEGACY_PASSWORDS_KEY] = legacy;
      h.failSettingKey = "erp-gg.prodDatabases";
      await h.start();
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], legacy, "운영 접속 칸을 옮기기 전에는 예전 보관함 키를 둔다");
      assert.equal(vaultOf(h, "erp-gg"), null);
      const blocked = await settle(h);
      assert.notEqual(blocked.prodSecrets["erp-gg"].blocked, null, "그동안 erp-gg 운영 기동은 막는다");

      h.failSettingKey = null;
      await h.orca.settings.set("pollIntervalSeconds", 15);
      const recovered = await settle(h);
      assert.equal(await h.orca.settings.get("prodDatabases"), "");
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], undefined);
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-old-pass" }, "다시 입력하지 않아도 이어서 쓴다");
      assert.deepEqual(recovered.prodSecrets["erp-gg"], { protection: "os-keyring", saved: [true], blocked: null });
      assert.deepEqual(recovered.legacy, { pending: [], conflicts: [], error: null });
    });

    test("예전 운영 접속 칸이 erp-gg 칸과 충돌하는 동안에는 예전 보관함 키를 옮기거나 정리하지 않고 erp-gg 비밀번호 저장을 막는다", async () => {
      const { h } = setup(STRIPPED);
      seedVault(h, { HYPERTEXERP: "fake-gg-pass" });
      h.settings.prodDatabases = LEGACY_PROD;
      const legacy = JSON.stringify({ MAIN: { target: prodTargets(LEGACY_PROD).get("MAIN"), password: "fake-legacy-pass" } });
      h.secrets[LEGACY_PASSWORDS_KEY] = legacy;
      await h.start();
      const snapshot = await settle(h);
      assert.deepEqual(snapshot.legacy.conflicts, ["prodDatabases"]);
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], legacy, "충돌이 풀릴 때까지 예전 보관함 키를 둔다");
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-gg-pass" }, "erp-gg 보관함 키도 그대로다");
      const refused = await save(h, { passwords: { HYPERTEXERP: "fake-new" } });
      assert.match(refused.ok ? "" : (refused.fields?.passwords ?? ""), /예전 보관함의 erp-gg 운영 비밀번호를 아직 옮기지 못해/);

      await h.orca.settings.set("prodDatabases", "");
      const resolved = await settle(h);
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], undefined, "충돌이 풀리면 옮긴다");
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-gg-pass" }, "erp-gg 운영 접속에 없는 예전 이름은 정리한다");
      assert.equal(resolved.prodSecrets["erp-gg"].blocked, null);
    });

    test("예전 칸을 복사하는 사이 다른 화면이 예전 칸을 바꾸면 지우지 않고 바뀐 값으로 다시 옮긴다", async () => {
      const h = harness();
      h.focused = h.addWorkspace(h.erpWorktree("gg"));
      Object.assign(h.settings, { tomcatHome: "C:\\fake-tools\\old" });
      h.afterSettingSet = async (key) => {
        assert.equal(key, "erp-gg.tomcatHome");
        await h.orca.settings.set("tomcatHome", "C:\\fake-tools\\new");
      };
      await h.start();
      const snapshot = await settle(h);
      assert.equal(await settingOf(h, "erp-gg.tomcatHome"), "C:\\fake-tools\\new", "바뀐 값을 옮긴다");
      assert.equal(await h.orca.settings.get("tomcatHome"), "");
      assert.deepEqual(snapshot.legacy, { pending: [], conflicts: [], error: null });
    });

    test("예전 보관함 키를 옮기는 사이 예전 키가 바뀌면 지우지 않고 바뀐 비밀번호로 다시 옮긴다", async () => {
      const { h } = setup(STRIPPED);
      const target = prodTargets(STRIPPED).get("HYPERTEXERP");
      h.secrets[LEGACY_PASSWORDS_KEY] = JSON.stringify({ HYPERTEXERP: { target, password: "fake-old-pass" } });
      h.beforeSecretSet = async () => {
        h.secrets[LEGACY_PASSWORDS_KEY] = JSON.stringify({ HYPERTEXERP: { target, password: "fake-newer-pass" } });
      };
      await h.start();
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], undefined);
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-newer-pass" }, "바뀐 비밀번호를 쓴다");
      assert.equal((await settle(h)).prodSecrets["erp-gg"].blocked, null);
    });

    test("예전 보관함 키를 쓴 직후 다른 쪽이 erp-gg 키에 저장하면 되돌리지 않고 그 값을 두며, 다음에 읽을 때 예전 키만 지운다", async () => {
      const { h } = setup(STRIPPED);
      const target = prodTargets(STRIPPED).get("HYPERTEXERP")!;
      h.secrets[LEGACY_PASSWORDS_KEY] = JSON.stringify({ HYPERTEXERP: { target, password: "fake-old-pass" } });
      h.afterSecretSet = (key) => {
        assert.equal(key, passwordsKey("erp-gg"));
        h.secrets[key] = JSON.stringify({ HYPERTEXERP: { target, password: "fake-newer-pass" } });
      };
      await h.start();
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-newer-pass" }, "확인이 어긋나도 새 키를 되돌리지 않는다");
      assert.notEqual(h.secrets[LEGACY_PASSWORDS_KEY], undefined, "확인하지 못했으면 예전 키를 둔다");
      assert.match((await settle(h)).prodSecrets["erp-gg"].blocked?.message ?? "", /옮기지 못해/);

      await h.orca.settings.set("pollIntervalSeconds", 15);
      const recovered = await settle(h);
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], undefined);
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-newer-pass" }, "사람이 저장한 새 값을 예전 값으로 덮지 않는다");
      assert.equal(recovered.prodSecrets["erp-gg"].blocked, null);
    });

    test("이전하는 사이 예전 키에서 지운 비밀번호는 복사본에서도 지워 운영 기동에 쓰지 않는다", async () => {
      const { h } = setup(STRIPPED);
      const target = prodTargets(STRIPPED).get("HYPERTEXERP")!;
      h.secrets[LEGACY_PASSWORDS_KEY] = JSON.stringify({ HYPERTEXERP: { target, password: "fake-old-pass" } });
      h.afterSecretSet = (key) => {
        assert.equal(key, passwordsKey("erp-gg"));
        h.secrets[LEGACY_PASSWORDS_KEY] = "{}";
      };
      await h.start();
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], undefined);
      assert.deepEqual(stored(h) ?? {}, {}, "지운 비밀번호를 되살리지 않는다");
      assert.match((await settle(h)).prodSecrets["erp-gg"].blocked?.message ?? "", /비밀번호가 보관함에 없어/);
    });

    test("끝나지 않은 이전의 복사본이 예전 키에 없으면 다시 읽을 때 지우고, 사람이 저장한 값은 둔다", async () => {
      const LINES = `${STRIPPED}\nFACTORY=prod-db2.fake.example:1522:PROD2|fake-u2`;
      const { h } = setup(LINES);
      const targets = prodTargets(LINES);
      h.secrets[passwordsKey("erp-gg")] = JSON.stringify({
        HYPERTEXERP: { target: targets.get("HYPERTEXERP"), password: "fake-removed-copy", copied: true },
        FACTORY: { target: targets.get("FACTORY"), password: "fake-typed-pass" },
      });
      h.secrets[LEGACY_PASSWORDS_KEY] = "{}";
      await h.start();
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], undefined);
      assert.deepEqual(stored(h), { FACTORY: "fake-typed-pass" });
      assert.deepEqual((await settle(h)).prodSecrets["erp-gg"].saved, [false, true]);
    });

    test("이전하는 사이 예전 키 자체가 지워지면 복사본을 지우고 이전을 마친다", async () => {
      const { h } = setup(STRIPPED);
      const target = prodTargets(STRIPPED).get("HYPERTEXERP")!;
      h.secrets[LEGACY_PASSWORDS_KEY] = JSON.stringify({ HYPERTEXERP: { target, password: "fake-old-pass" } });
      h.afterSecretSet = (key) => {
        assert.equal(key, passwordsKey("erp-gg"));
        delete h.secrets[LEGACY_PASSWORDS_KEY];
      };
      await h.start();
      assert.deepEqual(stored(h) ?? {}, {}, "지운 비밀번호를 되살리지 않는다");
      assert.equal(h.storage.legacyVaultMigrated, "done");
      assert.match((await settle(h)).prodSecrets["erp-gg"].blocked?.message ?? "", /비밀번호가 보관함에 없어/);
    });

    test("이전 기록 없이 예전 키가 사라지고 복사본만 남았으면 다시 읽을 때 복사본을 지우고, 사람이 저장한 값은 둔다", async () => {
      const LINES = `${STRIPPED}\nFACTORY=prod-db2.fake.example:1522:PROD2|fake-u2`;
      const { h } = setup(LINES);
      const targets = prodTargets(LINES);
      h.secrets[passwordsKey("erp-gg")] = JSON.stringify({
        HYPERTEXERP: { target: targets.get("HYPERTEXERP"), password: "fake-orphan-copy", copied: true },
        FACTORY: { target: targets.get("FACTORY"), password: "fake-typed-pass" },
      });
      await h.start();
      assert.deepEqual(stored(h), { FACTORY: "fake-typed-pass" });
      assert.equal(h.storage.legacyVaultMigrated, "done");
    });

    test("이전 기록이 있으면 예전 키가 다시 생겨도 옮기지 않아, 표시가 남은 완료 항목을 지우거나 덮지 않는다", async () => {
      const LINES = `${STRIPPED}\nFACTORY=prod-db2.fake.example:1522:PROD2|fake-u2`;
      const { h } = setup(LINES);
      const targets = prodTargets(LINES);
      h.storage.legacyVaultMigrated = "done";
      h.secrets[passwordsKey("erp-gg")] = JSON.stringify({ HYPERTEXERP: { target: targets.get("HYPERTEXERP"), password: "fake-migrated-pass", copied: true } });
      const reappeared = JSON.stringify({
        HYPERTEXERP: { target: targets.get("HYPERTEXERP"), password: "fake-stale-old-plugin" },
        FACTORY: { target: targets.get("FACTORY"), password: "fake-other-old-plugin" },
      });
      h.secrets[LEGACY_PASSWORDS_KEY] = reappeared;
      await h.start();
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-migrated-pass" }, "완료 항목을 그대로 둔다");
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], reappeared, "다시 생긴 예전 키는 건드리지 않는다");
      const snapshot = await settle(h);
      assert.deepEqual(snapshot.prodSecrets["erp-gg"].saved, [true, false]);
      assert.deepEqual(snapshot.legacy, { pending: [], conflicts: [], error: null });
    });

    test("지난 이전이 남긴 복사본은 예전 키의 최신 값으로 바꾸고, 사람이 저장한 값은 그대로 둔다", async () => {
      const LINES = `${STRIPPED}\nFACTORY=prod-db2.fake.example:1522:PROD2|fake-u2`;
      const { h } = setup(LINES);
      const targets = prodTargets(LINES);
      h.secrets[passwordsKey("erp-gg")] = JSON.stringify({
        HYPERTEXERP: { target: targets.get("HYPERTEXERP"), password: "fake-stale-copy", copied: true },
        FACTORY: { target: targets.get("FACTORY"), password: "fake-typed-pass" },
      });
      h.secrets[LEGACY_PASSWORDS_KEY] = JSON.stringify({
        HYPERTEXERP: { target: targets.get("HYPERTEXERP"), password: "fake-latest-pass" },
        FACTORY: { target: targets.get("FACTORY"), password: "fake-old-factory" },
      });
      await h.start();
      assert.equal(h.secrets[LEGACY_PASSWORDS_KEY], undefined);
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-latest-pass", FACTORY: "fake-typed-pass" });
      assert.deepEqual((await settle(h)).prodSecrets["erp-gg"], { protection: "os-keyring", saved: [true, true], blocked: null });
    });

    test("예전 칸과 erp-gg 칸의 값이 다르면 옮기지 않고 erp-gg 칸을 쓰며, 운영 접속이 다르면 erp-gg 운영 기동을 막는다", async () => {
      const { h, dir } = setup(STRIPPED);
      seedVault(h, { HYPERTEXERP: "fake-gg-pass" });
      Object.assign(h.settings, { "erp-gg.tomcatHome": "C:\\new\\tomcat", tomcatHome: "C:\\old\\tomcat", prodDatabases: "HYPERTEXERP=other.fake.example:1521:X|fake-x" });
      await h.start();
      const snapshot = await settle(h);
      assert.deepEqual(snapshot.legacy.conflicts.toSorted(), ["prodDatabases", "tomcatHome"]);
      assert.equal(await h.orca.settings.get("tomcatHome"), "C:\\old\\tomcat", "충돌한 예전 칸은 지우지 않는다");
      assert.match(snapshot.prodSecrets["erp-gg"].blocked?.message ?? "", /예전 운영 DB 접속 칸\(prodDatabases\)에 erp-gg 운영 접속과 다른 값이 남아/);
      assert.equal(snapshot.prodSecrets["erp-gg"].blocked?.cause, "migration");
      assert.equal(JSON.stringify(snapshot).includes("other.fake.example"), false, "예전 칸의 값은 패널에 싣지 않는다");
      await h.worker.request("runner.start", startOf(dir));
      assert.equal(envOf(h.commandRuns.at(-1)!).OTR_TOMCAT_HOME, "C:\\new\\tomcat", "erp-gg 칸 값을 쓴다");
    });
  });

  describe("설정 가져오기 저장", () => {
    const GG = `${STRIPPED}\nFACTORY=prod-db2.fake.example:1522:PROD2|fake-u2\nOLD=old-db.fake.example:1521:OLD|fake-o`;
    const FAC = "CONTROL=prod-fac.fake.example:1521:PROD3|fake-f";
    const item = (name: string, host: string, port: number, sid: string, username: string) => ({ name, host, port, sid, username });
    const fileOf = (projects: Record<string, unknown>) => JSON.stringify({ format: "orca-tomcat-runner.settings", version: 1, projects });
    const GG_FILE = fileOf({
      "erp-gg": {
        prodDatabases: [
          item("HYPERTEXERP", "prod-db.fake.example", 1521, "PROD1", "fake-prod-user"),
          item("FACTORY", "moved-db.fake.example", 1522, "PROD2", "fake-u2"),
          item("NEW", "new-db.fake.example", 1521, "NEW1", "fake-n"),
        ],
      },
    });
    const GG_IMPORTED = [
      STRIPPED,
      "FACTORY=moved-db.fake.example:1522:PROD2|fake-u2",
      "NEW=new-db.fake.example:1521:NEW1|fake-n",
    ].join("\n");
    const fingerprint = (target: string) => createHash("sha256").update(target).digest("hex");
    const facVault = (h: Harness) => h.secrets[passwordsKey("erp-ggfac")];

    function importSetup(): Harness {
      const { h } = setup(GG);
      h.settings["erp-gg.tomcatHome"] = "C:\\fake\\tomcat";
      h.settings["erp-ggfac.prodDatabases"] = FAC;
      h.settings["erp-ggfac.jdk8Home"] = "C:\\fake\\jdk8";
      seedVault(h, { HYPERTEXERP: "fake-a", FACTORY: "fake-b", OLD: "fake-c" });
      h.secrets[passwordsKey("erp-ggfac")] = JSON.stringify({ CONTROL: { target: prodTargets(FAC).get("CONTROL"), password: "fake-f-pass" } });
      return h;
    }

    async function tokenOf(h: Harness, requestId = "i1"): Promise<string> {
      await h.worker.request("runner.armSettings", { requestId }, PANEL);
      const posted = h.worker.posts.filter(({ event }) => event === "runner.settingsArmed").at(-1)!;
      assert.ok(posted.panel, "저장 토큰은 요청한 패널에만 보낸다");
      return (posted.payload as SettingsArmed).token;
    }

    const baseOf = (project: string, text: string) => {
      const made = importBase(project as Project, text);
      return made.ok ? made.base : "";
    };

    async function basesOf(h: Harness, projects: readonly string[], base: Record<string, string> = {}) {
      const current = await h.orca.settings.get();
      return Object.fromEntries(projects.map((project) => [project, base[project] ?? baseOf(project, String(current[`${project}.prodDatabases`] ?? ""))]));
    }

    async function importFile(h: Harness, text: string, projects: readonly string[], base: Record<string, string> = {}): Promise<SettingsReply> {
      const token = await tokenOf(h);
      return h.worker.request("runner.importSettings", { token, text, base: await basesOf(h, projects, base) }, PANEL);
    }

    const everything = async (h: Harness) => JSON.stringify([await h.orca.settings.get(), h.secrets, h.storage]);

    test("파일에 있는 프로젝트의 운영 접속만 파일 목록으로 바꾸고, 대상이 같은 이름의 비밀번호만 남기며 경로·다른 프로젝트는 그대로 둔다", async () => {
      const h = importSetup();
      await h.start();
      const reply = await importFile(h, GG_FILE, ["erp-gg"]);
      assert.deepEqual(reply, { ok: true });
      assert.equal(await settingOf(h, "prodDatabases"), GG_IMPORTED, "목록 전체를 파일의 목록으로 바꾼다");
      assert.deepEqual(stored(h), { HYPERTEXERP: "fake-a" }, "바뀌거나 지워진 이름의 비밀번호는 지운다");
      assert.equal(await settingOf(h, "tomcatHome"), "C:\\fake\\tomcat", "경로는 바꾸지 않는다");
      assert.equal(await settingOf(h, "erp-ggfac.prodDatabases"), FAC, "파일에 없는 프로젝트는 그대로다");
      assert.equal(await settingOf(h, "erp-ggfac.jdk8Home"), "C:\\fake\\jdk8");
      assert.equal(JSON.parse(facVault(h)!).CONTROL.password, "fake-f-pass", "다른 프로젝트 보관함도 그대로다");
      const { prodSecrets } = await settle(h);
      assert.deepEqual(prodSecrets["erp-gg"].saved, [true, false, false], "비밀번호가 없는 운영 접속은 없음으로 보인다");
      assert.match(prodSecrets["erp-gg"].blocked?.message ?? "", /운영 접속 2건의 비밀번호가 보관함에 없어/);
    });

    test("가져온 뒤 운영 지문 파일은 가져온 접속을 넣은 모든 프로젝트의 합집합이다", async () => {
      const h = importSetup();
      await h.start();
      assert.deepEqual(await importFile(h, GG_FILE, ["erp-gg"]), { ok: true });
      const written = JSON.parse(fs.readFileSync(path.join(h.otrHome, "prod-fingerprints.json"), "utf8"));
      assert.deepEqual(written.invalid, false);
      assert.deepEqual(
        written.prodFingerprints.toSorted(),
        ["prod-db.fake.example:1521:prod1", "moved-db.fake.example:1522:prod2", "new-db.fake.example:1521:new1", "prod-fac.fake.example:1521:prod3"].map(fingerprint).toSorted(),
      );
    });

    test("저장 토큰이 없거나, 다른 패널의 것이거나, 지났거나, 이미 쓴 토큰이면 가져오지 않는다", async () => {
      const h = importSetup();
      await h.start();
      const before = await everything(h);
      const body = { text: GG_FILE, base: await basesOf(h, ["erp-gg"]) };
      const forged = await h.worker.request("runner.importSettings", { token: "made-up", ...body }, PANEL);
      assert.equal(codeOfReply(forged), "SETTINGS_UNCONFIRMED");
      assert.equal(codeOfReply(await h.worker.request("runner.importSettings", body as never, PANEL)), "SETTINGS_UNCONFIRMED");

      const announced: SettingsArmed[] = [];
      const store = createSettingsStore({ orca: h.orca, now: () => h.clock.now(), log: () => undefined, announce: (armed) => announced.push(armed), saved: async () => undefined });
      store.arm({ requestId: "i9" }, "panel-a");
      assert.equal(codeOfReply(await store.importSettings({ token: announced[0]!.token, ...body }, "panel-b")), "SETTINGS_UNCONFIRMED");
      assert.equal(codeOfReply(await store.importSettings({ token: announced[0]!.token, ...body }, "panel-a")), "SETTINGS_UNCONFIRMED", "다른 패널이 쓰려 한 토큰은 버린다");

      const late = await tokenOf(h);
      h.clock.advance(60_001);
      assert.equal(codeOfReply(await h.worker.request("runner.importSettings", { token: late, ...body }, PANEL)), "SETTINGS_UNCONFIRMED");
      assert.equal(await everything(h), before, "아무것도 바꾸지 않는다");

      const once = await tokenOf(h);
      assert.deepEqual(await h.worker.request("runner.importSettings", { token: once, ...body }, PANEL), { ok: true });
      assert.equal(codeOfReply(await h.worker.request("runner.importSettings", { token: once, ...body }, PANEL)), "SETTINGS_UNCONFIRMED");
    });

    test("worker는 패널이 보낸 원문을 같은 검사로 다시 보고, 틀리면 값 없이 이유만 알리며 아무것도 남기지 않는다", async () => {
      const h = importSetup();
      await h.start();
      const before = await everything(h);
      const withPassword = fileOf({ "erp-gg": { prodDatabases: [{ ...item("HYPERTEXERP", "prod-db.fake.example", 1521, "PROD1", "fake-prod-user"), password: "fake-file-pass" }] } });
      const reply = await importFile(h, withPassword, ["erp-gg"]);
      assert.equal(codeOfReply(reply), "SETTINGS_INVALID");
      assert.match(reply.ok ? "" : reply.message, /비밀번호처럼 보이는 필드\(password\).*각자 설정 탭에서 입력하세요/);
      const shown = JSON.stringify([reply, h.worker.logs, h.worker.posts, h.storage, await h.orca.settings.get(), h.secrets]);
      assert.equal(shown.includes("fake-file-pass"), false, "거절한 값은 응답·로그·저장소·설정 어디에도 없다");
      assert.equal(await everything(h), before);
      assert.equal(codeOfReply(await importFile(h, "not json", ["erp-gg"])), "SETTINGS_INVALID");
    });

    test("미리보기 뒤 다른 화면에서 운영 접속이 바뀌었으면 어느 프로젝트도 저장하지 않는다", async () => {
      const h = importSetup();
      await h.start();
      const both = fileOf({ ...JSON.parse(GG_FILE).projects, "erp-ggfac": { prodDatabases: [item("CONTROL", "prod-fac.fake.example", 1521, "PROD3", "fake-f")] } });
      const base = await basesOf(h, ["erp-gg", "erp-ggfac"]);
      await h.orca.settings.set("erp-ggfac.prodDatabases", `${FAC}\nEXTRA=extra.fake.example:1521:X|fake-x`);
      await settle(h);
      const before = await everything(h);
      const token = await tokenOf(h);
      const reply = await h.worker.request("runner.importSettings", { token, text: both, base }, PANEL);
      assert.equal(codeOfReply(reply), "SETTINGS_CONFLICT");
      assert.match(reply.ok ? "" : reply.message, /erp-ggfac 운영 DB 접속이 바뀌어 아무것도 저장하지 않았습니다/);
      assert.equal(await everything(h), before, "앞 프로젝트(erp-gg)도 저장하지 않는다");
    });

    test("여러 프로젝트 가운데 하나가 예전 비밀번호 이전을 기다리면 아무것도 저장하지 않는다", async () => {
      const h = importSetup();
      h.settings["erp-ggfac.prodDatabases"] = `${FAC}|fake-legacy-f`;
      h.failingSecretSets = 1;
      await h.start();
      assert.equal(await settingOf(h, "erp-ggfac.prodDatabases"), `${FAC}|fake-legacy-f`, "옮기지 못한 채다");
      const before = await everything(h);
      const both = fileOf({ ...JSON.parse(GG_FILE).projects, "erp-ggfac": { prodDatabases: [item("CONTROL", "prod-fac.fake.example", 1521, "PROD3", "fake-f")] } });
      const reply = await importFile(h, both, ["erp-gg", "erp-ggfac"]);
      assert.equal(codeOfReply(reply), "SETTINGS_INVALID");
      assert.match(reply.ok ? "" : reply.message, /erp-ggfac.*옮기지 못한 운영 비밀번호/);
      assert.equal(JSON.stringify(reply).includes("fake-legacy-f"), false);
      assert.equal(await everything(h), before);
    });

    test("쓰는 도중 실패하면 일부 저장됐을 수 있다는 것과 어느 프로젝트인지 알린다", async () => {
      const h = importSetup();
      await h.start();
      h.failSettingKey = "erp-ggfac.prodDatabases";
      const both = fileOf({ ...JSON.parse(GG_FILE).projects, "erp-ggfac": { prodDatabases: [item("CONTROL", "moved-fac.fake.example", 1521, "PROD3", "fake-f")] } });
      const reply = await importFile(h, both, ["erp-gg", "erp-ggfac"]);
      assert.equal(codeOfReply(reply), "SETTINGS_WRITE_FAILED");
      assert.match(reply.ok ? "" : reply.message, /erp-gg 운영 DB 접속은 저장했고 erp-ggfac에서 멈췄습니다.*일부 저장됐을 수 있으니/);
      assert.equal(await settingOf(h, "prodDatabases"), GG_IMPORTED);
      assert.equal(await settingOf(h, "erp-ggfac.prodDatabases"), FAC);
    });

    test("288-1 미리보기 기준은 주석 줄을 뺀 항목 글이라, 주석 줄이 든 설정도 그 기준으로 저장하고 원문 기준은 받지 않는다", async () => {
      const h = importSetup();
      h.settings["erp-gg.prodDatabases"] = `# 메모 fake-memo-marker | 담당\n${GG}`;
      await h.start();
      const stale = await importFile(h, GG_FILE, ["erp-gg"], { "erp-gg": `# 메모 fake-memo-marker | 담당\n${GG}` });
      assert.equal(codeOfReply(stale), "SETTINGS_CONFLICT", "주석 줄이 든 원문은 기준이 아니다");
      assert.deepEqual(await importFile(h, GG_FILE, ["erp-gg"]), { ok: true });
      assert.equal(await settingOf(h, "prodDatabases"), GG_IMPORTED);
    });

    test("288-2 지금 운영 접속에 형식이 틀린 줄이 있으면 지워질 비밀번호를 정할 수 없어 저장하지 않는다", async () => {
      const h = importSetup();
      h.settings["erp-gg.prodDatabases"] = `${GG}\nbroken line`;
      await h.start();
      const before = await everything(h);
      const token = await tokenOf(h);
      const reply = await h.worker.request("runner.importSettings", { token, text: GG_FILE, base: { "erp-gg": baseOf("erp-gg", GG) } }, PANEL);
      assert.equal(codeOfReply(reply), "SETTINGS_INVALID");
      assert.match(reply.ok ? "" : reply.message, /erp-gg 운영 DB 접속 4번째 줄의 형식이 .*설정 탭에서 먼저 고친 뒤/);
      assert.equal(await everything(h), before, "보관함 비밀번호 3개가 그대로다");
    });

    test("288-3 예전 전역 운영 접속 이전이 충돌 중이면 erp-gg가 든 가져오기는 어느 프로젝트도 저장하지 않는다", async () => {
      const h = importSetup();
      h.settings.prodDatabases = "MAIN=prod-legacy.fake.example:1521:DEMO|fake-legacy-user";
      await h.start();
      assert.deepEqual((await settle(h)).legacy.conflicts, ["prodDatabases"]);
      const before = await everything(h);
      const both = fileOf({ ...JSON.parse(GG_FILE).projects, "erp-ggfac": { prodDatabases: [item("CONTROL", "moved-fac.fake.example", 1521, "PROD3", "fake-f")] } });
      const reply = await importFile(h, both, ["erp-gg", "erp-ggfac"]);
      assert.equal(codeOfReply(reply), "SETTINGS_INVALID");
      assert.match(reply.ok ? "" : reply.message, /예전 설정을 erp-gg로 옮기는 일이 끝나지 않아 아무것도 저장하지 않았습니다.*설정 탭 위쪽 안내/);
      assert.equal(await everything(h), before);
      assert.deepEqual(await importFile(h, fileOf({ "erp-ggfac": JSON.parse(both).projects["erp-ggfac"] }), ["erp-ggfac"]), { ok: true }, "erp-gg가 없는 가져오기는 된다");
    });

    test("288-3 예전 보관함 키 이전이 끝나지 않았으면 erp-gg가 든 가져오기를 저장하지 않는다", async () => {
      const h = importSetup();
      h.secrets[LEGACY_PASSWORDS_KEY] = JSON.stringify({ EXTRA: { target: "extra.fake.example:1521:x|fake-x", password: "fake-old-pass" } });
      h.failingSecretSets = 100;
      await h.start();
      assert.match((await settle(h)).legacy.error ?? "", /옮기지 못해/);
      const before = await everything(h);
      const reply = await importFile(h, GG_FILE, ["erp-gg"]);
      assert.match(reply.ok ? "" : reply.message, /예전 설정을 erp-gg로 옮기는 일이 끝나지 않아/);
      assert.equal(await everything(h), before);
    });

    test("288-8 두 번째 프로젝트를 쓰기 전 설정 읽기가 실패해도 일부 저장 안내를 돌려주고 설정을 다시 읽는다", async () => {
      const h = importSetup();
      await h.start();
      h.afterSettingSet = async (key) => {
        if (key === "erp-gg.prodDatabases") h.failingSettingsGets = 1;
      };
      const both = fileOf({ ...JSON.parse(GG_FILE).projects, "erp-ggfac": { prodDatabases: [item("CONTROL", "moved-fac.fake.example", 1521, "PROD3", "fake-f")] } });
      const reply = await importFile(h, both, ["erp-gg", "erp-ggfac"]);
      assert.equal(codeOfReply(reply), "SETTINGS_WRITE_FAILED");
      assert.match(reply.ok ? "" : reply.message, /erp-gg 운영 DB 접속은 저장했고 erp-ggfac에서 멈췄습니다.*일부 저장됐을 수 있으니/);
      assert.equal(await settingOf(h, "prodDatabases"), GG_IMPORTED);
      assert.equal(await settingOf(h, "erp-ggfac.prodDatabases"), FAC);
      assert.deepEqual((await h.snapshot()).prodSecrets["erp-gg"].saved, [true, false, false], "저장 뒤 설정을 다시 읽었다");
    });

    test("288-8 첫 프로젝트를 쓴 뒤 설정 읽기가 계속 실패해도 어느 프로젝트를 저장했는지 든 응답을 받는다", async () => {
      const h = importSetup();
      await h.start();
      h.afterSettingSet = async (key) => {
        if (key === "erp-gg.prodDatabases") h.failingSettingsGets = Number.POSITIVE_INFINITY;
      };
      const both = fileOf({ ...JSON.parse(GG_FILE).projects, "erp-ggfac": { prodDatabases: [item("CONTROL", "moved-fac.fake.example", 1521, "PROD3", "fake-f")] } });
      const reply = await importFile(h, both, ["erp-gg", "erp-ggfac"]);
      h.failingSettingsGets = 0;
      assert.equal(codeOfReply(reply), "SETTINGS_WRITE_FAILED");
      assert.match(reply.ok ? "" : reply.message, /erp-gg 운영 DB 접속은 저장했고 erp-ggfac에서 멈췄습니다.*설정을 다시 읽지 못했으니 설정 탭에서 확인하세요\.$/);
      assert.equal(await settingOf(h, "prodDatabases"), GG_IMPORTED);
      assert.equal(await settingOf(h, "erp-ggfac.prodDatabases"), FAC);
    });

    test("쓰기는 모두 성공하고 그 뒤 설정 읽기가 실패하면 성공으로 답하지 않고, 저장한 프로젝트와 운영 지문이 바뀌지 않았을 수 있다고 알린다", async () => {
      const h = importSetup();
      await h.start();
      const failAfterLastWrite = async (key: string) => {
        if (key === "erp-ggfac.prodDatabases") h.failingSettingsGets = Number.POSITIVE_INFINITY;
        else h.afterSettingSet = failAfterLastWrite;
      };
      h.afterSettingSet = failAfterLastWrite;
      const both = fileOf({ ...JSON.parse(GG_FILE).projects, "erp-ggfac": { prodDatabases: [item("CONTROL", "moved-fac.fake.example", 1521, "PROD3", "fake-f")] } });
      const reply = await importFile(h, both, ["erp-gg", "erp-ggfac"]);
      h.failingSettingsGets = 0;
      assert.equal(reply.ok, false);
      assert.equal(codeOfReply(reply), "SETTINGS_RELOAD_FAILED");
      assert.match(reply.ok ? "" : reply.message, /^erp-gg, erp-ggfac 운영 DB 접속은 저장했지만 설정을 다시 읽지 못해 운영 DB 차단 기준\(운영 지문\)이 아직 바뀌지 않았을 수 있습니다\..*Orca를 다시 시작/);
      assert.equal(await settingOf(h, "prodDatabases"), GG_IMPORTED);
      assert.notEqual(await settingOf(h, "erp-ggfac.prodDatabases"), FAC);
    });

    test("왕복: 내보낸 내용을 그대로 가져오면 운영 접속 항목과 보관함 비밀번호가 그대로다", async () => {
      const h = importSetup();
      const DCODE = "HYPERTEXERP=prod-dcode.fake.example:1521:PROD4|fake-d";
      h.settings["erp-dcode.prodDatabases"] = DCODE;
      h.secrets[passwordsKey("erp-dcode")] = JSON.stringify({ HYPERTEXERP: { target: prodTargets(DCODE).get("HYPERTEXERP"), password: "fake-d-pass" } });
      await h.start();
      const current = await h.orca.settings.get();
      const { json } = buildExport({
        "erp-gg": String(current["erp-gg.prodDatabases"]),
        "erp-ggfac": String(current["erp-ggfac.prodDatabases"]),
        "erp-dcode": String(current["erp-dcode.prodDatabases"]),
      });
      const vaultBefore = JSON.stringify(h.secrets);
      assert.deepEqual(await importFile(h, json ?? "", ["erp-gg", "erp-ggfac", "erp-dcode"]), { ok: true });
      assert.equal(await settingOf(h, "prodDatabases"), GG);
      assert.equal(await settingOf(h, "erp-ggfac.prodDatabases"), FAC);
      assert.equal(await settingOf(h, "erp-dcode.prodDatabases"), DCODE);
      assert.equal(JSON.stringify(h.secrets), vaultBefore);
    });

    test("erp-dcode 설정 가져오기는 erp-dcode 칸·보관함·운영 지문만 갱신하고 erp-gg·erp-ggfac는 그대로 둔다", async () => {
      const h = importSetup();
      const dcodeBefore = "HYPERTEXERP=prod-dcode.fake.example:1521:PROD4|fake-d\nOLD=old-dcode.fake.example:1521:OLD|fake-o";
      h.settings["erp-dcode.prodDatabases"] = dcodeBefore;
      h.settings["erp-dcode.tomcatHome"] = "C:\\fake\\dcode-tomcat";
      h.secrets[passwordsKey("erp-dcode")] = JSON.stringify({
        HYPERTEXERP: { target: prodTargets(dcodeBefore).get("HYPERTEXERP"), password: "fake-d-keep" },
        OLD: { target: prodTargets(dcodeBefore).get("OLD"), password: "fake-d-drop" },
      });
      await h.start();
      const dcodeFile = fileOf({
        "erp-dcode": {
          prodDatabases: [
            item("HYPERTEXERP", "prod-dcode.fake.example", 1521, "PROD4", "fake-d"),
            item("EXTRA", "extra-dcode.fake.example", 1522, "PROD5", "fake-e"),
          ],
        },
      });
      assert.deepEqual(await importFile(h, dcodeFile, ["erp-dcode"]), { ok: true });
      assert.equal(
        await settingOf(h, "erp-dcode.prodDatabases"),
        "HYPERTEXERP=prod-dcode.fake.example:1521:PROD4|fake-d\nEXTRA=extra-dcode.fake.example:1522:PROD5|fake-e",
      );
      assert.equal(await settingOf(h, "erp-dcode.tomcatHome"), "C:\\fake\\dcode-tomcat", "경로는 그대로다");
      assert.deepEqual(
        Object.keys(JSON.parse(h.secrets[passwordsKey("erp-dcode")]!)),
        ["HYPERTEXERP"],
        "erp-dcode에서 지워진 항목의 비밀번호만 정리한다",
      );
      assert.equal(await settingOf(h, "prodDatabases"), GG, "erp-gg는 그대로다");
      assert.equal(await settingOf(h, "erp-ggfac.prodDatabases"), FAC, "erp-ggfac는 그대로다");
      const written = JSON.parse(fs.readFileSync(path.join(h.otrHome, "prod-fingerprints.json"), "utf8"));
      assert.equal(written.invalid, false);
      assert.ok(written.prodFingerprints.includes(fingerprint("extra-dcode.fake.example:1522:prod5")));
    });
  });
});

describe("예전 개발 DB 허용 목록 비우기와 다른 이전 실패가 함께 일어날 때", () => {
  test("예전 개발 목록 값은 비우고, 예전 보관함 키 이전 실패 안내와 erp-gg 운영 기동 차단은 그대로다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    const prod = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u";
    Object.assign(h.settings, { "erp-gg.prodDatabases": prod, "erp-gg.devDatabases": "dev=legacy-dev.fake.example:1521:dev" });
    h.secrets[LEGACY_PASSWORDS_KEY] = JSON.stringify({ HYPERTEXERP: { target: prodTargets(prod).get("HYPERTEXERP"), password: "fake-old-pass" } });
    h.failingSecretSets = 100;
    await h.start();
    await h.worker.request("runner.visibility", { visible: true }, { panel: { id: "panel-1" } });
    const snapshot = await settle(h);
    assert.equal(await h.orca.settings.get("erp-gg.devDatabases"), "", "개발 목록 값은 비운다");
    assert.match(snapshot.legacy.error ?? "", /옮기지 못해/, "예전 보관함 이전 실패를 알린다");
    assert.match(snapshot.prodSecrets["erp-gg"].blocked?.message ?? "", /옮기지 못해 erp-gg 운영 DB로 기동하지 않습니다/);
    assert.equal(h.secrets[LEGACY_PASSWORDS_KEY] !== undefined, true, "예전 키는 그대로 둔다");
  });
});

describe("명령 결과 안내", () => {
  const syncDone = async (h: Harness, state: InstanceState, ok: boolean) => {
    await h.worker.request("runner.sync", targetOf(state));
    const run = h.commandRuns.at(-1)!;
    const body = ok
      ? envelope("sync", { id: ID, instanceDir: state.instanceDir, copied: 1, skipped: 0, removed: 0 })
      : JSON.stringify({ schemaVersion: 1, ok: false, command: "sync", error: { code: "INSTANCE_BUSY", message: "다른 명령이 처리 중입니다." } });
    run.child.stdout.emit("data", Buffer.from(body));
    run.child.emit("close", ok ? 0 : 1);
    return settle(h);
  };
  async function running(): Promise<{ h: Harness; state: InstanceState }> {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    const state = await h.running(dir);
    await h.start();
    return { h, state };
  }

  test("성공 안내는 10초 뒤 저절로 사라지고 패널에 다시 게시한다", async () => {
    const { h, state } = await running();
    assert.equal((await syncDone(h, state, true)).notices[0]?.tone, "success");
    h.clock.advance(9_999);
    assert.equal((await h.snapshot()).notices.length, 1);
    const posted = h.worker.posts.length;
    h.clock.advance(1);
    await settle(h);
    assert.deepEqual((await h.snapshot()).notices, []);
    const last = h.worker.posts.slice(posted).filter(({ event }) => event === "runner.changed").at(-1);
    assert.deepEqual((last?.payload as RunnerSnapshot | undefined)?.notices, [], "열린 패널에서도 사라진다");
  });

  test("실패 안내는 시간이 지나도 남고 닫기로 지운다", async () => {
    const { h, state } = await running();
    const failed = (await syncDone(h, state, false)).notices[0]!;
    assert.equal(failed.tone, "danger");
    h.clock.advance(60_000);
    assert.equal((await settle(h)).notices.length, 1);
    const reply = await h.worker.request("runner.dismissNotice", { actionId: failed.actionId });
    assert.deepEqual("notices" in reply ? reply.notices : null, []);
    const gone = await h.worker.request("runner.dismissNotice", { actionId: failed.actionId });
    assert.equal("ok" in gone && !gone.ok ? gone.code : null, "NOT_FOUND");
  });

  test("새로고침과 패널 다시 열기는 성공·실패 안내를 모두 지우고, 일반 조회는 그대로 둔다", async () => {
    const { h, state } = await running();
    await syncDone(h, state, false);
    assert.equal((await h.snapshot()).notices.length, 1, "일반 조회는 지우지 않는다");
    assert.deepEqual((await h.worker.request("runner.refresh")).notices, []);
    await syncDone(h, state, true);
    assert.deepEqual((await h.worker.request("runner.snapshot", { opened: true })).notices, []);
  });

  test("기동·재시작·중지도 같은 규칙이다: 성공은 10초 뒤 사라지고, 실패는 남아 닫기·새로고침으로 지우며 마지막 오류는 그대로 둔다", async () => {
    const { h, state } = await running();
    const finish = async (code: number, stdout = "") => {
      const run = h.commandRuns.at(-1)!;
      if (stdout !== "") run.child.stdout.emit("data", Buffer.from(stdout));
      run.child.emit("close", code);
      return settle(h);
    };
    const summary = (notices: RunnerSnapshot["notices"]) => notices.map(({ kind, tone }) => [kind, tone]);

    assert.equal((await h.worker.request("runner.restart", targetOf(state))).ok, true);
    assert.deepEqual(summary((await finish(0)).notices), [["restart", "success"]]);
    h.clock.advance(SUCCESS_NOTICE_SECONDS * 1_000);
    assert.deepEqual((await settle(h)).notices, [], "재시작 성공 안내는 10초 뒤 사라진다");

    assert.equal((await h.worker.request("runner.stop", { ...targetOf(state), from: "card" })).ok, true);
    h.writeState({ ...state, status: "stopped", phase: "idle", pid: null, webReady: false });
    assert.deepEqual(summary((await finish(0, envelope("stop", { ...state, status: "stopped", pid: null }))).notices), [["stop", "success"]]);
    assert.deepEqual((await h.worker.request("runner.refresh")).notices, [], "새로고침은 성공 안내를 지운다");

    const dir = state.workspacePath;
    assert.equal((await h.worker.request("runner.start", startOf(dir))).ok, true);
    h.writeState(h.state(dir, { instanceUuid: OTHER_UUID, status: "failed", phase: "building", lastError: { code: "BUILD_FAILED", message: "빌드 실패" } }));
    const failed = (await finish(1)).notices[0]!;
    assert.deepEqual([failed.kind, failed.tone], ["start", "danger"]);
    h.clock.advance(60_000);
    const later = await settle(h);
    assert.equal(later.notices.length, 1, "실패 안내는 시간이 지나도 남는다");
    assert.equal(later.active.instance?.lastError?.code, "BUILD_FAILED");
    const dismissed = await h.worker.request("runner.dismissNotice", { actionId: failed.actionId });
    assert.deepEqual("notices" in dismissed ? dismissed.notices : null, []);
    assert.equal(
      "active" in dismissed ? dismissed.active.instance?.lastError?.code : null,
      "BUILD_FAILED",
      "닫아도 마지막 오류는 카드에 남는다",
    );

    assert.equal((await h.worker.request("runner.start", startOf(dir))).ok, true);
    h.writeState(h.state(dir, { instanceUuid: OTHER_UUID, status: "failed", phase: "building", lastError: { code: "BUILD_FAILED", message: "빌드 다시 실패" } }));
    assert.equal((await finish(1)).notices.length, 1);
    assert.deepEqual((await h.worker.request("runner.snapshot", { opened: true })).notices, [], "패널을 다시 열면 실패 안내도 지운다");
  });
});

describe("예전 개발 DB 허용 목록 설정 비우기", () => {
  const DEV_KEYS = ["devDatabases", "erp-gg.devDatabases", "erp-ggfac.devDatabases", "erp-dcode.devDatabases"];
  const LEFTOVER = "dev=legacy-dev.fake.example:1521:dev";
  const envOf = (run: SpawnCall) => run.options.env as Record<string, string>;

  function leftoverHarness(): { h: Harness; dir: string } {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    h.settings["erp-gg.prodDatabases"] = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u";
    for (const key of DEV_KEYS) h.settings[key] = LEFTOVER;
    h.writeState(h.state(dir, { status: "failed", lastError: { code: "CONTEXT_FAILED", message: "connect legacy-dev.fake.example failed" } }));
    return { h, dir };
  }

  test("값이 남은 예전 개발 DB 허용 목록 설정은 설정을 읽을 때 화면 안내 없이 비우고, 비운 뒤에도 그 호스트는 출력에서 가린다", async () => {
    const { h } = leftoverHarness();
    await h.start();
    await h.worker.request("runner.visibility", { visible: true }, { panel: { id: "panel-1" } });
    const snapshot = await settle(h);
    for (const key of DEV_KEYS) assert.equal(await h.orca.settings.get(key), "", key);
    assert.equal("ignoredDevSettings" in snapshot.dbGuard, false, "설정 탭에 알리지 않는다");
    assert.ok(h.worker.logs.some((line) => line.includes("예전 개발 DB 허용 목록 설정")), "비운 것은 로그에만 남긴다");
    const shown = JSON.stringify([snapshot, h.worker.posts, h.worker.logs, h.statusBar()]);
    assert.equal(shown.includes("legacy-dev.fake.example"), false, "비운 값의 호스트도 계속 가린다");
    assert.match(JSON.stringify(snapshot.selected?.instance?.lastError), /connect .+ failed/);
  });

  test("비우지 못하면 로그만 남기고 기동·설정 읽기·저장은 그대로이며, 가림을 유지하고 다음에 읽을 때 다시 비운다", async () => {
    const { h, dir } = leftoverHarness();
    h.failSettingKey = "erp-gg.devDatabases";
    await h.start();
    await h.worker.request("runner.visibility", { visible: true }, { panel: { id: "panel-1" } });
    const snapshot = await settle(h);
    assert.equal(await h.orca.settings.get("erp-gg.devDatabases"), LEFTOVER, "비우지 못한 값은 남는다");
    assert.equal(await h.orca.settings.get("devDatabases"), "", "다른 키는 비운다");
    assert.ok(h.worker.logs.some((line) => /비우지 못했습니다/.test(line)));
    assert.equal(JSON.stringify([snapshot, h.worker.logs]).includes("legacy-dev.fake.example"), false, "남은 값의 호스트는 가린다");
    assert.equal(snapshot.legacy.error, null, "설정 탭에 문제로 알리지 않는다");
    assert.ok((await h.worker.request("runner.start", startOf(dir))).ok, "기동 판정에 영향이 없다");
    assert.equal(envOf(h.commandRuns.at(-1)!).OTR_PROD_FINGERPRINTS, createHash("sha256").update("prod-db.fake.example:1521:prod1").digest("hex"));

    h.failSettingKey = null;
    await h.orca.settings.set("pollIntervalSeconds", 15);
    await settle(h);
    assert.equal(await h.orca.settings.get("erp-gg.devDatabases"), "", "다음에 설정을 읽을 때 다시 비운다");
  });
});

describe("프로젝트별 HTTP 포트 대역 설정(OTR_HTTP_PORT_RANGE)", () => {
  const envOf = (run: SpawnCall) => run.options.env as Record<string, string>;

  async function saveViaPanel(
    h: Harness,
    project: "erp-gg" | "erp-ggfac" | "erp-dcode",
    changes: Record<string, string>,
    base: Record<string, string>,
  ) {
    const armed = await h.worker.request("runner.armSettings", { requestId: `req-${project}` }, { panel: { id: "panel-1" } });
    assert.equal(armed.ok, true);
    const token = h.worker.posts.filter(({ event }) => event === "runner.settingsArmed").at(-1)?.payload as { token: string };
    return h.worker.request(
      "runner.saveSettings",
      { token: token.token, project, changes, base, passwords: {}, prodView: "" },
      { panel: { id: "panel-1" } },
    );
  }

  function finishDoctorOk(h: Harness, dir: string): void {
    const { child } = h.doctorRuns.at(-1)!;
    child.stdout.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          ok: true,
          command: "doctor",
          data: {
            id: "0123456789ab",
            workspacePath: dir,
            erpType: "erp-gg",
            checks: [{ name: "workspace", ok: true, detail: "erp-gg" }],
            dbSummary: [{ name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" }],
            dbConnectivity: "unverified",
            environment: {
              paths: [
                { key: "tomcatHome", path: "C:\\fake\\tomcat", source: "detected", ok: true, detail: "", candidates: [] },
                { key: "jdk8Home", path: "C:\\fake\\jdk8", source: "detected", ok: true, detail: "", candidates: [] },
                { key: "gradleJdkHome", path: "C:\\fake\\jdk17", source: "detected", ok: true, detail: "", candidates: [] },
                { key: "websquareHome", path: "C:\\fake\\ws", source: "detected", ok: true, detail: "", candidates: [] },
              ],
              ignoredDevLists: [],
              prodCount: null,
              prodFingerprints: 1,
            },
          },
        }),
      ),
    );
    child.emit("close", 0);
  }

  test("저장한 프로젝트별 httpPortRange가 정규화돼 OTR_HTTP_PORT_RANGE로 전달되고 doctor 재진단이 돌며, 틀린 값은 저장을 차단한다", async () => {
    const h = harness();
    const ggDir = h.erpWorktree("erp-gg");
    const ggfacDir = h.erpWorktree("erp-ggfac");
    h.focused = h.addWorkspace(ggDir);
    h.addWorkspace(ggfacDir);
    h.settings["erp-gg.prodDatabases"] = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u";
    h.env = { ...h.env, OTR_HTTP_PORT_RANGE: "9999-10000" };
    await h.start();
    await h.worker.request("runner.visibility", { visible: true }, { panel: { id: "panel-1" } });
    await settle(h);
    assert.equal(envOf(h.doctorRuns.at(-1)!).OTR_HTTP_PORT_RANGE, "", "빈 설정은 부모 셸의 OTR_HTTP_PORT_RANGE를 빈 값으로 가린다");
    finishDoctorOk(h, ggDir);
    await settle(h);

    for (const [bad, pattern] of [
      ["0-100", /1024~65535/],
      ["1023-2000", /1024~65535/],
      ["70000", /1024~65535/],
      ["18100-18080", /시작 포트가 끝 포트보다 클 수 없습니다/],
      ["abc", /형식은 포트/],
      ["08082", /형식은 포트/],
      ["8082\n", /형식은 포트/],
      ["18500-18510", /shutdown 18500~18599/],
      ["15005-15010", /JDWP 15005~15104/],
    ] as const) {
      const refused = await saveViaPanel(h, "erp-gg", { httpPortRange: bad }, { httpPortRange: "" });
      assert.equal(refused.ok, false, bad);
      if (!refused.ok) {
        assert.equal(refused.code, "SETTINGS_INVALID", bad);
        assert.match(refused.fields?.httpPortRange ?? "", pattern, bad);
      }
      assert.equal(await h.orca.settings.get("erp-gg.httpPortRange"), undefined, `거절 뒤 설정 불변: ${bad}`);
    }

    const beforeDoctors = h.doctorRuns.length;
    const savedRange = await saveViaPanel(h, "erp-gg", { httpPortRange: " 8082 - 8090 " }, { httpPortRange: "" });
    assert.deepEqual(savedRange, { ok: true });
    await settle(h);
    assert.equal(await h.orca.settings.get("erp-gg.httpPortRange"), "8082-8090", "하이픈 앞뒤 공백을 정규화해 저장한다");
    assert.ok(h.doctorRuns.length > beforeDoctors, "httpPortRange 저장 뒤 doctor를 다시 실행한다");
    assert.equal(envOf(h.doctorRuns.at(-1)!).OTR_HTTP_PORT_RANGE, "8082-8090");
    finishDoctorOk(h, ggDir);
    await settle(h);

    assert.equal((await h.worker.request("runner.start", startOf(ggDir))).ok, true);
    assert.equal(envOf(h.commandRuns.at(-1)!).OTR_HTTP_PORT_RANGE, "8082-8090");
    assert.equal(envOf(h.commandRuns.at(-1)!).OTR_SETTINGS_PROJECT, "erp-gg");

    // 단일 포트 저장 및 다른 프로젝트와 겹치는 대역은 저장·기동을 허용하되 사전 진단에 portWarnings를 붙인다.
    const savedSingle = await saveViaPanel(h, "erp-gg", { httpPortRange: " 18115 " }, { httpPortRange: "8082-8090" });
    assert.deepEqual(savedSingle, { ok: true });
    finishDoctorOk(h, ggDir);
    const snapshot = await settle(h);
    assert.equal(await h.orca.settings.get("erp-gg.httpPortRange"), "18115");
    assert.match(snapshot.selected?.dbPreflight.portWarnings?.[0] ?? "", /erp-ggfac\(18110~18139\) 대역과 겹칩니다/);
  });

  test("Orca 설정에 개행이 붙은 httpPortRange가 들어오면 worker가 잘라내지 않고 CLI에 그대로 넘긴다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    h.settings["erp-gg.httpPortRange"] = "8082\n";
    await h.start();
    await h.worker.request("runner.visibility", { visible: true }, { panel: { id: "panel-1" } });
    await settle(h);
    assert.equal(envOf(h.doctorRuns.at(-1)!).OTR_HTTP_PORT_RANGE, "8082\n");
  });

  test("Orca 설정에 NUL이 포함된 httpPortRange가 있어도 stop은 막히지 않고 실제 CLI doctor는 CONFIG_INVALID(ports)로 판정한다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    h.settings["erp-gg.httpPortRange"] = "8082\u0000";
    h.writeState(h.state(dir, { status: "running", pid: process.pid }));
    await h.start();
    await h.worker.request("runner.visibility", { visible: true }, { panel: { id: "panel-1" } });
    await settle(h);
    assert.equal(envOf(h.doctorRuns.at(-1)!).OTR_HTTP_PORT_RANGE, "8082\uFFFD", "doctor에는 NUL을 비유효 치환문자로 바꿔 넘긴다");

    // 실제 Node 24 spawn으로 CLI doctor를 호출해도 ERR_INVALID_ARG_VALUE 없이 CONFIG_INVALID(kind=ports)가 반환된다.
    const realClient = createRunnerClient({
      locate: () => ({ ok: true, node: process.execPath, cli: path.resolve(import.meta.dirname, "../../bin/orca-tomcat-runner.mjs") }),
      spawn,
      env: process.env,
      home: h.root,
      otrRoot: h.otrHome,
      settings: () => ({
        projects: {
          "erp-gg": { ...EMPTY_RUNNER_PROJECT, httpPortRange: "8082\u0000" },
          "erp-ggfac": EMPTY_RUNNER_PROJECT,
          "erp-dcode": EMPTY_RUNNER_PROJECT,
        },
      }),
      clock: { setTimeout: (run, ms) => setTimeout(run, ms).unref(), clearTimeout: (t) => clearTimeout(t as NodeJS.Timeout) },
    });
    const docRun = realClient.launch({ kind: "doctor", workspacePath: dir }, "erp-gg");
    assert.equal(docRun.ok, true);
    if (docRun.ok) {
      const exit = await docRun.exit;
      assert.equal(exit.spawnError, null, "NUL 때문에 자식 실행이 실패하지 않는다");
      const envelope = JSON.parse(exit.stdout ?? "{}") as { ok: boolean; error?: { code?: string; details?: Record<string, unknown> } };
      assert.equal(envelope.ok, false);
      assert.equal(envelope.error?.code, "CONFIG_INVALID");
      assert.equal(envelope.error?.details?.kind, "ports");
      assert.equal(envelope.error?.details?.reason, "format");
    }

    // stop에는 빈 OTR_HTTP_PORT_RANGE를 넘겨 NUL 설정과 무관하게 중지가 차단되지 않는다.
    const stopReply = await h.worker.request("runner.stop", {
      workspaceKey: workspaceKeyOf(dir),
      instanceId: ID,
      instanceUuid: UUID,
      from: "card",
    });
    assert.equal(stopReply.ok, true);
    assert.equal(envOf(h.commandRuns.at(-1)!).OTR_HTTP_PORT_RANGE, "", "stop에는 빈 값을 넘겨 중지가 막히지 않는다");
  });

  test("doctor가 CONFIG_INVALID(kind=ports)로 실패하면 패널에 portIssue와 설정 열기 안내를 준다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    h.settings["erp-gg.httpPortRange"] = "18500-18510";
    await h.start();
    await h.worker.request("runner.visibility", { visible: true }, { panel: { id: "panel-1" } });
    await settle(h);
    const { child } = h.doctorRuns.at(-1)!;
    child.stdout.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          ok: false,
          command: "doctor",
          error: {
            code: "CONFIG_INVALID",
            message: "raw message",
            details: { kind: "ports", key: "httpPortRange", reason: "overlap_shutdown" },
          },
        }),
      ),
    );
    child.emit("close", 1);
    const snapshot = await settle(h);
    const preflight = snapshot.selected?.dbPreflight;
    assert.equal(preflight?.status, "config_issue");
    assert.equal(preflight?.code, "CONFIG_INVALID");
    assert.equal(preflight?.fix, "settings");
    assert.equal(preflight?.portIssue, true);
    assert.match(preflight?.title ?? "", /erp-gg HTTP 포트 대역 형식이 올바르지 않습니다/);
    assert.match(preflight?.detail ?? "", /shutdown 18500~18599/);
  });

  test("경로와 포트 대역을 함께 저장하는 사이 외부가 포트 대역을 바꾸면 덮어쓰지 않고 SETTINGS_CONFLICT를 돌려준다", async () => {
    const values: Record<string, JsonValue> = {
      "erp-gg.tomcatHome": "",
      "erp-gg.httpPortRange": "",
    };
    const armed: SettingsArmed[] = [];
    const store = createSettingsStore({
      orca: {
        settings: {
          get: async (key?: string) => (key === undefined ? { ...values } : values[key]),
          set: async (key: string, value: JsonValue) => {
            values[key] = value;
            if (key === "erp-gg.tomcatHome") values["erp-gg.httpPortRange"] = "8095";
          },
          onDidChange: () => ({ dispose() {} }),
        } as unknown as OrcaWorkerApi["settings"],
        secrets: {
          get: async () => null,
          set: async () => undefined,
          delete: async () => undefined,
        } as unknown as OrcaWorkerApi["secrets"],
        storage: {
          get: async () => undefined,
          set: async () => undefined,
          delete: async () => undefined,
        } as unknown as OrcaWorkerApi["storage"],
        host: {
          call: async () => ({ status: "os-keyring" }),
        } as unknown as OrcaWorkerApi["host"],
      },
      now: () => 1_000,
      log: () => undefined,
      announce: (ticket) => armed.push(ticket),
      saved: async () => undefined,
    });
    await store.load();
    store.arm({ requestId: "req-race" }, "panel-1");
    const reply = await store.save(
      {
        token: armed[0]!.token,
        project: "erp-gg",
        changes: { tomcatHome: "C:\\fake\\tomcat", httpPortRange: "8090" },
        base: { tomcatHome: "", httpPortRange: "" },
        passwords: {},
        prodView: "",
      },
      "panel-1",
    );
    assert.equal(reply.ok, false);
    if (!reply.ok) {
      assert.equal(reply.code, "SETTINGS_CONFLICT");
      assert.match(reply.fields?.httpPortRange ?? "", /HTTP 포트 대역/);
    }
    assert.equal(values["erp-gg.httpPortRange"], "8095", "외부가 바꾼 8095를 8090으로 덮어쓰지 않는다");
  });

  test("사용자 지정 포트(8082·19000·1024·65535)의 loopback URL은 openableUrlOf와 maskDeep(isRunnerUrl)이 정상 허용한다", () => {
    const mask = { hosts: ["8082", "19000", "erp"], secrets: ["8082", "19000"] };
    for (const port of [1024, 8082, 19000, 65535]) {
      const url = `http://127.0.0.1:${port}/hypertexERP/`;
      assert.equal(openableUrlOf(url, port), url, String(port));
      assert.equal(openableUrlOf(url, port + 1), null, `포트 불일치 거부: ${port}`);
      const masked = maskDeep({ httpPort: port, url, openableUrl: url, note: `port ${port}` }, mask);
      assert.equal(masked.url, url, `isRunnerUrl 유지: ${port}`);
      assert.equal(masked.openableUrl, url, `openableUrl 유지: ${port}`);
      assert.equal(masked.note.includes("8082"), false);
      assert.equal(masked.note.includes("19000"), false);
    }
  });

  test("공유 탭 가져오기(runner.importSettings)는 프로젝트별 httpPortRange를 건드리지 않는다", async () => {
    const h = harness();
    const dir = h.erpWorktree("erp-gg");
    h.focused = h.addWorkspace(dir);
    h.settings["erp-gg.httpPortRange"] = "8082-8090";
    await h.start();
    await settle(h);

    const armed = await h.worker.request("runner.armSettings", { requestId: "req-share" }, { panel: { id: "panel-1" } });
    assert.equal(armed.ok, true);
    const token = h.worker.posts.filter(({ event }) => event === "runner.settingsArmed").at(-1)?.payload as { token: string };
    const text = JSON.stringify({
      format: "orca-tomcat-runner.settings",
      version: 1,
      projects: {
        "erp-gg": {
          prodDatabases: [{ name: "HYPERTEXERP", host: "prod-db.fake.example", port: 1521, sid: "PROD1", username: "fake-u" }],
        },
      },
    });
    const reply = await h.worker.request("runner.importSettings", { token: token.token, text, base: { "erp-gg": "" } }, { panel: { id: "panel-1" } });
    assert.deepEqual(reply, { ok: true });
    assert.equal(await h.orca.settings.get("erp-gg.httpPortRange"), "8082-8090", "가져오기 뒤에도 httpPortRange는 보존된다");
  });
});

describe("패널 경고·팁 숨김 기록(runner.hideNotices)", () => {
  test("NOTICE_IDS마다 프로젝트가 있을 때와 없을 때 만든 열쇠를 검사가 받고, 글이나 호스트를 붙인 열쇠는 거절한다", () => {
    for (const id of NOTICE_IDS) {
      assert.ok(isNoticeKey(noticeKey(id, undefined, "fake 안내 글")), id);
      for (const project of PROJECTS) assert.ok(isNoticeKey(noticeKey(id, project, "fake 안내 글")), `${id}:${project}`);
    }
    const jndi = "보조 JNDI CONTROL의 Resource가 작업트리 context.xml에 없습니다. 그 연결을 쓰는 화면은 오류가 날 수 있습니다.";
    assert.equal(noticeKey("dbWarnings", "erp-gg", jndi), "dbWarnings:erp-gg:e28a3697", "열쇠 값은 지금까지와 같다");
    assert.equal(noticeKey("workspacesTruncated", undefined, "작업공간 목록이 잘려 일부 작업트리가 빠졌을 수 있습니다."), "workspacesTruncated:d1b60bc9");
    for (const bad of [
      "dbWarnings:erp-gg:prod-db.fake.example",
      "dbWarnings:prod-db.fake.example:e28a3697",
      `dbWarnings:erp-gg:e28a3697:${jndi}`,
      `dbWarnings:erp-gg:${jndi}`,
      "dbWarnings:erp-gg:e28a3697 ",
      "host:erp-gg:e28a3697",
      "dbWarnings:erp-x:e28a3697",
      "dbWarnings:erp-gg:E28A3697",
      7,
      null,
    ]) {
      assert.equal(isNoticeKey(bad), false, String(bad));
    }
  });

  const key = (name: string, n: number, project = "erp-gg") => `${name}:${project}:${n.toString(16).padStart(8, "0")}`;
  const tips = (h: Harness) => (h.storage as Record<string, unknown>).settingsTips as Record<string, unknown> | undefined;
  const hide = (h: Harness, keys: unknown) => h.worker.request("runner.hideNotices", { keys } as never);

  test("동시에 온 두 요청의 열쇠를 모두 남긴다", async () => {
    const h = harness();
    await h.start();
    const replies = await Promise.all([hide(h, [key("dbWarnings", 1)]), hide(h, [key("dbWarnings", 2)])]);
    assert.deepEqual(replies, [{ ok: true }, { ok: true }]);
    assert.deepEqual(Object.keys(tips(h) ?? {}).sort(), [key("dbWarnings", 1), key("dbWarnings", 2)]);
    assert.ok(Object.values(tips(h) ?? {}).every((value) => typeof value === "number"), "열쇠와 숨긴 시각만 둔다");
  });

  test("예전 판의 팁 기억은 모양 그대로 두고 새 열쇠만 더한다", async () => {
    const h = harness();
    const legacy: Record<string, { firstSeen: number; dismissed?: true }> = {
      "sameValues:78f89636": { firstSeen: 1_000, dismissed: true },
      "transfer:da013406": { firstSeen: 2_000 },
    };
    (h.storage as Record<string, unknown>).settingsTips = legacy;
    await h.start();
    assert.deepEqual(await hide(h, ["prodPurpose:28606a9f"]), { ok: true });
    const after = tips(h)!;
    assert.deepEqual(after["sameValues:78f89636"], legacy["sameValues:78f89636"]);
    assert.deepEqual(after["transfer:da013406"], legacy["transfer:da013406"]);
    assert.equal(typeof after["prodPurpose:28606a9f"], "number");
  });

  test("기록은 200개까지만 두고, 넘으면 예전 판 기억까지 숨긴 시각 순으로 오래된 것부터 버린다", async () => {
    const h = harness();
    const old: Record<string, unknown> = Object.fromEntries(Array.from({ length: 199 }, (_, n) => [key("dbWarnings", n), 10_000 + n]));
    old["sameValues:78f89636"] = { firstSeen: 5_000, dismissed: true };
    old["transfer:da013406"] = { firstSeen: 20_000 };
    (h.storage as Record<string, unknown>).settingsTips = old;
    await h.start();
    await hide(h, [key("portWarnings", 1)]);
    const after = tips(h)!;
    assert.equal(Object.keys(after).length, 200);
    assert.equal(Object.hasOwn(after, "sameValues:78f89636"), false, "가장 오래 숨긴 예전 기억부터 버린다");
    assert.equal(Object.hasOwn(after, key("dbWarnings", 0)), false);
    assert.deepEqual(after["transfer:da013406"], { firstSeen: 20_000 });
    assert.equal(typeof after[key("portWarnings", 1)], "number");
  });

  test("안내 이름[:프로젝트]:해시 모양이 아닌 열쇠나 한도를 넘는 묶음은 거절하고 아무것도 쓰지 않는다", async () => {
    const h = harness();
    await h.start();
    const LIMIT = 50;
    for (const bad of [
      "dbWarnings",
      [],
      ["dbWarnings:erp-gg:prod-db.fake.example"],
      ["dbWarnings:erp-gg:ABCDEF12"],
      ["host:erp-gg:abcdef12"],
      ["dbWarnings:erp-x:abcdef12"],
      ["dbWarnings:erp-gg:abcdef12:fake-u"],
      [key("dbWarnings", 1), 7],
      Array.from({ length: LIMIT + 1 }, (_, n) => key("dbWarnings", n)),
    ]) {
      const reply = await hide(h, bad);
      assert.equal((reply as { ok: boolean }).ok, false, JSON.stringify(bad).slice(0, 80));
    }
    assert.equal(tips(h), undefined);
    assert.deepEqual(h.storageSets, []);
    assert.deepEqual(await hide(h, Array.from({ length: LIMIT }, (_, n) => key("dbWarnings", n))), { ok: true }, "한도만큼은 받는다");
  });

  test("저장에 실패한 요청은 실패로 답하고, 뒤 요청은 막지 않는다", async () => {
    const h = harness();
    await h.start();
    h.failingSets = 1;
    const [failed, next] = await Promise.all([hide(h, [key("dbWarnings", 1)]), hide(h, [key("dbWarnings", 2)])]);
    assert.equal((failed as { ok: boolean }).ok, false);
    assert.deepEqual(next, { ok: true });
    assert.deepEqual(Object.keys(tips(h) ?? {}), [key("dbWarnings", 2)]);
  });
});
