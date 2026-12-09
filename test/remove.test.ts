import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { isEnvelope, type Envelope, type InstanceState } from "../plugin/src/contract.ts";
import { measureDir, measureInstance } from "../plugin/src/state-reader.ts";
import { remove, REMOVE_WAIT_PROGRESS } from "../src/commands.ts";
import { OtrError } from "../src/errors.ts";
import { acquireLock, instancePaths } from "../src/state.ts";

const root = path.resolve(import.meta.dirname, "..");
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "otr-remove-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));

const UUID = "00000000-0000-4000-8000-000000000001";
const OTHER_UUID = "00000000-0000-4000-8000-000000000002";
const ID = "0123456789ab";
const OTHER_ID = "ba9876543210";
let homes = 0;

function write(file: string, content = ""): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function junction(link: string, target: string): void {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, "junction");
}

function stateOf(home: string, id: string, workspacePath: string, patch: Partial<InstanceState> = {}): InstanceState {
  const { dir, stdoutLog, stderrLog, buildLog, logs } = instancePaths(home, id);
  return {
    schemaVersion: 1,
    id,
    instanceUuid: UUID,
    erpType: "erp-gg",
    workspacePath,
    instanceDir: dir,
    status: "stopped",
    phase: "idle",
    pid: null,
    processCreatedAt: null,
    ports: { http: 18080, shutdown: 18500, jdwp: null },
    url: "http://127.0.0.1:18080/hypertexERP/",
    sessionCookieName: `JSESSIONID_${id}`,
    dbSummary: [{ name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" }],
    webReady: false,
    dbConnectivity: "unverified",
    logs: { stdout: stdoutLog, stderr: stderrLog, catalina: path.join(logs, "catalina.log"), build: buildLog },
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastError: null,
    ...patch,
  };
}

/** 인스턴스 폴더를 배포본처럼 채운다. 작업트리는 만들지 않는다(삭제된 작업트리). */
function seed(home: string, id: string, patch: Partial<InstanceState> = {}): InstanceState {
  const state = stateOf(home, id, path.join(tmp, `gone-${id}-${homes}`), patch);
  const { dir, stateFile, app, conf } = instancePaths(home, id);
  write(path.join(app, "WEB-INF", "web.xml"), "<web-app/>");
  write(path.join(app, "index.jsp"), "x".repeat(4096));
  write(path.join(conf, "Catalina", "localhost", "hypertexERP.xml"), "<Context/>");
  write(path.join(dir, "logs", "stdout.log"), "log");
  write(stateFile, JSON.stringify(state));
  return state;
}

function newHome(): string {
  const home = path.join(tmp, `home-${++homes}`);
  write(path.join(home, "config.json"), "{}");
  write(path.join(home, "allowed-dev-databases.json"), "[]");
  return home;
}

async function cli(home: string, ...args: string[]): Promise<{ code: number; envelope: Envelope; stderr: string }> {
  const inherited = Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "OTR_HOME");
  const child = spawn(process.execPath, [path.join(root, "bin", "orca-tomcat-runner.mjs"), ...args, "--json"], {
    env: { ...Object.fromEntries(inherited), OTR_HOME: home },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const [code] = await once(child, "close");
  const envelope: unknown = JSON.parse(stdout);
  assert.ok(isEnvelope(envelope), stdout);
  return { code: code as number, envelope, stderr };
}

async function refused(home: string, code: string, ...args: string[]): Promise<void> {
  const result = await cli(home, "remove", ...args);
  assert.equal(result.code, 1, JSON.stringify(result.envelope));
  assert.ok(!result.envelope.ok && result.envelope.error.code === code, JSON.stringify(result.envelope));
}

const listing = (dir: string) => fs.readdirSync(dir).sort();

test("작업트리가 없고 중지된 인스턴스는 그 폴더만 지우고 다른 인스턴스와 OTR_HOME의 다른 파일은 남긴다", async () => {
  const home = newHome();
  seed(home, ID);
  const other = seed(home, OTHER_ID, { workspacePath: path.join(tmp, "other-gone") });
  const before = listing(home);

  const { code, envelope } = await cli(home, "remove", "--id", ID, "--instance", UUID);
  assert.equal(code, 0);
  assert.ok(envelope.ok && envelope.command === "remove");
  assert.deepEqual(envelope.data, { id: ID, instanceUuid: UUID, instanceDir: instancePaths(home, ID).dir });

  assert.equal(fs.existsSync(instancePaths(home, ID).dir), false);
  assert.deepEqual(listing(path.join(home, "instances")), [OTHER_ID], "옮겨 둔 폴더도 남지 않는다");
  assert.deepEqual(listing(home), before);
  assert.equal(fs.readFileSync(path.join(home, "config.json"), "utf8"), "{}");
  assert.deepEqual(JSON.parse(fs.readFileSync(instancePaths(home, OTHER_ID).stateFile, "utf8")), other);
  assert.equal(fs.readFileSync(path.join(instancePaths(home, OTHER_ID).app, "index.jsp"), "utf8"), "x".repeat(4096));
});

test("운영 DB로 떴던 기록도 조건이 맞으면 지우고, 폴더 안의 접속 설정도 함께 사라진다", async () => {
  const home = newHome();
  seed(home, ID, { dbMode: "prod", status: "failed" });
  const { code } = await cli(home, "remove", "--id", ID);
  assert.equal(code, 0);
  assert.equal(fs.existsSync(instancePaths(home, ID).dir), false);
});

test("작업트리 폴더가 남아 있으면 WORKSPACE_PRESENT로 지우지 않는다", async () => {
  const home = newHome();
  const workspace = path.join(tmp, `present-${homes}`);
  fs.mkdirSync(workspace, { recursive: true });
  seed(home, ID, { workspacePath: workspace });
  await refused(home, "WORKSPACE_PRESENT", "--id", ID);
  // 상대 경로처럼 확인할 수 없는 기록도 남아 있는 것으로 본다.
  seed(home, OTHER_ID, { workspacePath: "relative\\erp" });
  await refused(home, "WORKSPACE_PRESENT", "--id", OTHER_ID);
  assert.ok(fs.existsSync(path.join(instancePaths(home, ID).app, "index.jsp")));
  assert.ok(fs.existsSync(path.join(instancePaths(home, OTHER_ID).app, "index.jsp")));
});

test("확인한 기록과 UUID가 다르거나 기록이 없으면 지우지 않는다", async () => {
  const home = newHome();
  seed(home, ID, { instanceUuid: OTHER_UUID });
  await refused(home, "INSTANCE_CHANGED", "--id", ID, "--instance", UUID);
  assert.ok(fs.existsSync(instancePaths(home, ID).stateFile));
  await refused(home, "INSTANCE_NOT_FOUND", "--id", OTHER_ID);
  fs.mkdirSync(instancePaths(home, OTHER_ID).dir, { recursive: true });
  await refused(home, "INSTANCE_NOT_FOUND", "--id", OTHER_ID);
  assert.ok(fs.existsSync(instancePaths(home, OTHER_ID).dir), "state.json이 없는 폴더는 남긴다");
});

test("잘못된 인자는 INVALID_ARGUMENT다", async () => {
  const home = newHome();
  for (const args of [[], ["--id", "../../x"], ["--workspace", tmp], ["--id", ID, "--instance", "none"], ["--id", ID, "--force"]]) {
    const result = await cli(home, "remove", ...args);
    assert.equal(result.code, 2, args.join(" "));
    assert.ok(!result.envelope.ok && result.envelope.error.code === "INVALID_ARGUMENT");
  }
});

test(
  "이 인스턴스의 JVM이 살아 있으면 ALREADY_RUNNING으로 지우지 않는다",
  { skip: process.platform !== "win32" },
  async () => {
    const home = newHome();
    const { dir, launchFile } = instancePaths(home, ID);
    const jvm = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "--", `-Dcatalina.base=${dir}`, `-Dotr.instance=${UUID}`]);
    try {
      await once(jvm, "spawn");
      seed(home, ID, { status: "running", phase: "ready", pid: jvm.pid!, webReady: true });
      write(launchFile, JSON.stringify({ javaExe: process.execPath, contextXml: null }));
      await refused(home, "ALREADY_RUNNING", "--id", ID);
      assert.ok(fs.existsSync(path.join(instancePaths(home, ID).app, "index.jsp")));
      assert.equal(jvm.exitCode, null, "실행 중인 프로세스는 건드리지 않는다");
    } finally {
      jvm.kill();
    }
  },
);

test(
  "PID가 기록되지 않았거나 확인 불가로 남은 기록이라도 이 기동의 JVM이 떠 있으면 지우지 않는다",
  { skip: process.platform !== "win32" },
  async () => {
    const home = newHome();
    const { dir } = instancePaths(home, ID);
    // PID 없는 기록은 이름이 java.exe인 프로세스에서 이 기동의 -Dotr.instance를 찾으므로, node를 java.exe라는 이름으로 띄운다.
    const java = path.join(tmp, `jdk-${homes}`, "java.exe");
    fs.mkdirSync(path.dirname(java), { recursive: true });
    try {
      fs.linkSync(process.execPath, java);
    } catch {
      fs.copyFileSync(process.execPath, java);
    }
    const jvm = spawn(java, ["-e", "setInterval(()=>{},1000)", "--", `-Dcatalina.base=${dir}`, `-Dotr.instance=${UUID}`]);
    try {
      await once(jvm, "spawn");
      for (const patch of [
        { status: "unknown", phase: "launching", lastError: { code: "OWNERSHIP_UNKNOWN", message: "fake" } },
        { status: "starting", phase: "launching" },
        { status: "stopped", phase: "idle" },
      ] as const) {
        seed(home, ID, { ...patch, pid: null });
        await refused(home, "ALREADY_RUNNING", "--id", ID, "--instance", UUID);
        assert.ok(fs.existsSync(path.join(instancePaths(home, ID).app, "index.jsp")), patch.status);
      }
    } finally {
      jvm.kill();
      await once(jvm, "close");
    }
    const { code } = await cli(home, "remove", "--id", ID, "--instance", UUID);
    assert.equal(code, 0, "JVM이 끝나면 같은 기록을 지운다");
  },
);

test("같은 인스턴스의 정리가 겹치면 하나만 지우고 빈 폴더를 다시 만들지 않는다", async () => {
  const home = newHome();
  seed(home, ID);
  const release = acquireLock(instancePaths(home, ID).lockFile);
  const runtime = { home, dbHosts: [], progress: () => undefined };
  const both = Promise.allSettled([remove(runtime, { id: ID, expectInstance: UUID }), remove(runtime, { id: ID, expectInstance: UUID })]);
  setTimeout(release, 150);
  const results = await both;
  const outcomes = results.map((result) => (result.status === "fulfilled" ? "ok" : (result.reason as OtrError).code)).sort();
  assert.deepEqual(outcomes, ["INSTANCE_NOT_FOUND", "ok"]);
  assert.equal(fs.existsSync(instancePaths(home, ID).dir), false);
  assert.deepEqual(listing(path.join(home, "instances")), []);
});

test(
  "폴더를 옮기려고 다시 시도하는 사이 작업트리가 다시 생기면 지우지 않는다",
  { skip: process.platform !== "win32" },
  async () => {
    const home = newHome();
    const state = seed(home, ID);
    const log = path.join(instancePaths(home, ID).dir, "logs", "stdout.log");
    const holder = spawn("powershell.exe", [
      "-NoProfile",
      "-Command",
      `$f=[System.IO.File]::Open('${log}','Open','Read','None'); Write-Output ready; Start-Sleep -Seconds 30`,
    ]);
    try {
      await once(holder.stdout, "data");
      const inherited = Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "OTR_HOME");
      const child = spawn(process.execPath, [path.join(root, "bin", "orca-tomcat-runner.mjs"), "remove", "--id", ID, "--json"], {
        env: { ...Object.fromEntries(inherited), OTR_HOME: home },
      });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk: Buffer) => {
        // 폴더를 옮기기 시작한 뒤(열린 파일 때문에 다시 시도하는 동안) 작업트리를 되살린다.
        if (chunk.toString().includes("인스턴스 폴더 삭제")) fs.mkdirSync(state.workspacePath, { recursive: true });
      });
      const [code] = await once(child, "close");
      const envelope = JSON.parse(stdout) as Envelope;
      assert.equal(code, 1);
      assert.ok(!envelope.ok && envelope.error.code === "WORKSPACE_PRESENT", stdout);
      assert.ok(fs.existsSync(path.join(instancePaths(home, ID).app, "index.jsp")));
      assert.deepEqual(listing(path.join(home, "instances")), [ID]);
    } finally {
      holder.kill();
      await once(holder, "close");
    }
  },
);

test("기록된 PID가 다른 프로그램의 것이면 이 인스턴스의 JVM은 끝난 것으로 보고 지운다", { skip: process.platform !== "win32" }, async () => {
  const home = newHome();
  const other = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"]);
  try {
    await once(other, "spawn");
    seed(home, ID, { status: "stale", pid: other.pid! });
    write(instancePaths(home, ID).launchFile, JSON.stringify({ javaExe: process.execPath, contextXml: null }));
    const { code } = await cli(home, "remove", "--id", ID);
    assert.equal(code, 0);
    assert.equal(other.exitCode, null);
  } finally {
    other.kill();
  }
});

test("OTR_HOME·instances·인스턴스 폴더가 정션이면 밖을 지우지 않고 UNSAFE_PATH다", async () => {
  const real = newHome();
  seed(real, ID);
  const marker = path.join(instancePaths(real, ID).app, "index.jsp");

  const linkedHome = path.join(tmp, `linked-home-${homes}`);
  junction(linkedHome, real);
  await refused(linkedHome, "UNSAFE_PATH", "--id", ID);

  const linkedInstances = newHome();
  junction(path.join(linkedInstances, "instances"), path.join(real, "instances"));
  await refused(linkedInstances, "UNSAFE_PATH", "--id", ID);

  const linkedInstance = newHome();
  junction(instancePaths(linkedInstance, ID).dir, instancePaths(real, ID).dir);
  await refused(linkedInstance, "UNSAFE_PATH", "--id", ID);

  assert.ok(fs.existsSync(marker), "링크가 가리키는 밖의 폴더는 그대로다");
  assert.ok(fs.existsSync(instancePaths(linkedInstance, ID).dir), "링크도 지우지 않는다");
  assert.equal(fs.existsSync(path.join(instancePaths(linkedInstance, ID).dir, "instance.lock")), false, "밖에 잠금도 쓰지 않는다");
});

test("state.json의 인스턴스 폴더가 이 홈의 폴더와 다르면 UNSAFE_PATH로 지우지 않는다", async () => {
  const home = newHome();
  seed(home, ID, { instanceDir: path.join(tmp, "elsewhere", ID) });
  await refused(home, "UNSAFE_PATH", "--id", ID);
  assert.ok(fs.existsSync(instancePaths(home, ID).stateFile));
});

test("인스턴스 폴더 안의 정션은 따라 들어가지 않고 링크만 지운다", async () => {
  const home = newHome();
  seed(home, ID);
  const outside = path.join(tmp, `kept-${homes}`);
  write(path.join(outside, "keep.txt"), "keep");
  write(path.join(outside, "nested", "deep.txt"), "deep");
  junction(path.join(instancePaths(home, ID).app, "upload"), outside);
  junction(path.join(instancePaths(home, ID).dir, "logs", "nested", "link"), outside);
  const readOnly = path.join(instancePaths(home, ID).app, "readonly.txt");
  write(readOnly, "r");
  fs.chmodSync(readOnly, 0o444);

  const { code, envelope } = await cli(home, "remove", "--id", ID);
  assert.equal(code, 0, JSON.stringify(envelope));
  assert.equal(fs.existsSync(instancePaths(home, ID).dir), false);
  assert.deepEqual(listing(outside), ["keep.txt", "nested"]);
  assert.equal(fs.readFileSync(path.join(outside, "nested", "deep.txt"), "utf8"), "deep");
});

test(
  "다른 프로그램이 폴더 안의 파일을 열고 있으면 하나도 지우지 않고 REMOVE_FAILED다",
  { skip: process.platform !== "win32" },
  async () => {
    const home = newHome();
    seed(home, ID);
    const log = path.join(instancePaths(home, ID).dir, "logs", "stdout.log");
    // 이 테스트 프로세스의 cwd를 바꾸지 않도록, 파일을 열어 둔 자식 프로세스를 따로 둔다.
    const holder = spawn("powershell.exe", [
      "-NoProfile",
      "-Command",
      `$f=[System.IO.File]::Open('${log}','Open','Read','None'); Write-Output ready; Start-Sleep -Seconds 30`,
    ]);
    try {
      await once(holder.stdout, "data");
      await refused(home, "REMOVE_FAILED", "--id", ID);
      assert.ok(fs.existsSync(path.join(instancePaths(home, ID).app, "index.jsp")));
      assert.deepEqual(listing(path.join(home, "instances")), [ID]);
    } finally {
      holder.kill();
      await once(holder, "close");
    }
  },
);

test("확인 뒤 잠금을 기다리는 동안 다시 기동되면 잠금 안에서 알아채 지우지 않는다", async () => {
  const runtime = (home: string, onWait: () => void) => ({
    home,
    dbHosts: [],
    progress: (message: string) => {
      if (message === REMOVE_WAIT_PROGRESS) onWait();
    },
  });
  for (const [expectInstance, code] of [
    [UUID, "INSTANCE_CHANGED"],
    [null, "WORKSPACE_PRESENT"],
  ] as const) {
    const home = newHome();
    const state = seed(home, ID);
    const release = acquireLock(instancePaths(home, ID).lockFile);
    const restarted = () => {
      // 다른 명령이 잠금을 쥔 동안 같은 경로에 작업트리를 다시 만들고 새로 기동했다.
      fs.mkdirSync(state.workspacePath, { recursive: true });
      write(instancePaths(home, ID).stateFile, JSON.stringify({ ...state, instanceUuid: OTHER_UUID, status: "starting", phase: "building" }));
      release();
    };
    await assert.rejects(remove(runtime(home, restarted), { id: ID, expectInstance }), (error) => {
      assert.ok(error instanceof OtrError);
      assert.equal(error.code, code);
      return true;
    });
    assert.ok(fs.existsSync(path.join(instancePaths(home, ID).app, "index.jsp")));
  }
});

test("--json이 아니면 지운 폴더를 사람이 읽을 글로 알린다", () => {
  const home = newHome();
  seed(home, ID);
  const inherited = Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "OTR_HOME");
  const stdout = execFileSync(process.execPath, [path.join(root, "bin", "orca-tomcat-runner.mjs"), "remove", "--id", ID], {
    env: { ...Object.fromEntries(inherited), OTR_HOME: home },
    encoding: "utf8",
  });
  assert.equal(stdout.trim(), `${instancePaths(home, ID).dir} 인스턴스 폴더를 지웠습니다.`);
});

test("패널이 재는 정리 대상 용량은 폴더 안의 정션을 따라가지 않는다", async () => {
  const home = newHome();
  seed(home, ID);
  const { dir } = instancePaths(home, ID);
  const before = await measureDir(dir, new AbortController().signal);
  const outside = path.join(tmp, `big-${homes}`);
  write(path.join(outside, "big.bin"), "x".repeat(50_000));
  junction(path.join(dir, "app", "upload"), outside);
  assert.equal(await measureDir(dir, new AbortController().signal), before);
  assert.ok(before !== null && before >= 4096);
  assert.equal(await measureDir(path.join(home, "instances", OTHER_ID), new AbortController().signal), null, "없는 폴더는 null이다");
});

test("패널은 OTR_HOME·instances·인스턴스 폴더가 정션이면 용량을 재지 않는다", async () => {
  const real = newHome();
  seed(real, ID);
  const signal = new AbortController().signal;
  assert.ok(((await measureInstance(real, ID, signal)) ?? 0) >= 4096);

  const linkedHome = path.join(tmp, `measure-linked-home-${homes}`);
  junction(linkedHome, real);
  const linkedInstances = newHome();
  junction(path.join(linkedInstances, "instances"), path.join(real, "instances"));
  const linkedInstance = newHome();
  junction(instancePaths(linkedInstance, ID).dir, instancePaths(real, ID).dir);
  for (const home of [linkedHome, linkedInstances, linkedInstance]) {
    assert.equal(await measureInstance(home, ID, signal), null, home);
  }
  assert.equal(await measureInstance(newHome(), ID, signal), null, "없는 폴더");
});

test("프로세스를 조회하지 못했거나 명령행을 읽지 못한 Java 프로세스가 있으면 PID 없는 기록도 지우지 않는다", async () => {
  const runtime = (home: string) => ({ home, dbHosts: [], progress: () => undefined });
  const hidden = { pid: 4321, executablePath: null, commandLine: null, createdAt: null };
  for (const snapshot of [null, { processes: [hidden], listeners: [] }]) {
    const home = newHome();
    seed(home, ID, { status: "unknown", pid: null });
    await assert.rejects(remove(runtime(home), { id: ID, expectInstance: UUID, takeSnapshot: async () => snapshot }), (error) => {
      assert.ok(error instanceof OtrError);
      assert.equal(error.code, "OWNERSHIP_UNKNOWN");
      return true;
    });
    assert.ok(fs.existsSync(path.join(instancePaths(home, ID).app, "index.jsp")));
  }
  const home = newHome();
  seed(home, ID, { status: "unknown", pid: null });
  const other = { pid: 4322, executablePath: "C:\\fake\\java.exe", commandLine: "java.exe -Dotr.instance=00000000-0000-4000-8000-0000000000ff", createdAt: null };
  await remove(runtime(home), { id: ID, expectInstance: UUID, takeSnapshot: async () => ({ processes: [other], listeners: [] }) });
  assert.equal(fs.existsSync(instancePaths(home, ID).dir), false, "다른 기동의 JVM만 있으면 지운다");
});

test("옮긴 직후 작업트리가 생겨 되돌렸으면 그 뒤 작업트리가 다시 사라져도 정리를 취소한다", async () => {
  const home = newHome();
  const state = seed(home, ID);
  const { dir } = instancePaths(home, ID);
  const nativeRename = fs.renameSync;
  let aside: string | null = null;
  fs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    nativeRename(from, to);
    if (from === dir) {
      aside = String(to);
      fs.mkdirSync(state.workspacePath, { recursive: true });
    } else if (from === aside && to === dir) {
      fs.rmSync(state.workspacePath, { recursive: true });
    }
  };
  try {
    await assert.rejects(remove({ home, dbHosts: [], progress: () => undefined }, { id: ID, expectInstance: UUID, takeSnapshot: async () => ({ processes: [], listeners: [] }) }), (error) => {
      assert.ok(error instanceof OtrError);
      assert.equal(error.code, "WORKSPACE_PRESENT");
      return true;
    });
  } finally {
    fs.renameSync = nativeRename;
  }
  assert.ok(aside !== null);
  assert.ok(fs.existsSync(path.join(instancePaths(home, ID).app, "index.jsp")), "제자리로 되돌린 폴더는 그대로다");
  assert.deepEqual(listing(path.join(home, "instances")), [ID]);
});

test("용량을 잴 때 하위 폴더나 파일을 읽지 못하면 일부 합계 대신 확인 불가(null)다", async () => {
  const home = newHome();
  seed(home, ID);
  const { dir, app } = instancePaths(home, ID);
  const signal = new AbortController().signal;
  const whole = await measureDir(dir, signal);
  const fail = (code: string) => Object.assign(new Error(code), { code });
  const nativeReaddir = fs.promises.readdir;
  const nativeLstat = fs.promises.lstat;
  const leaf = path.join(app, "index.jsp");
  try {
    for (const [target, code, expected] of [
      ["readdir", "EACCES", null],
      ["lstat", "EPERM", null],
      ["readdir", "ENOENT", "smaller"],
      ["lstat", "ENOENT", "smaller"],
    ] as const) {
      fs.promises.readdir = (async (p: fs.PathLike, ...rest: unknown[]) => {
        if (target === "readdir" && p === app) throw fail(code);
        return (nativeReaddir as (...args: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.promises.readdir;
      fs.promises.lstat = (async (p: fs.PathLike, ...rest: unknown[]) => {
        if (target === "lstat" && p === leaf) throw fail(code);
        return (nativeLstat as (...args: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.promises.lstat;
      const measured = await measureDir(dir, signal);
      if (expected === null) assert.equal(measured, null, `${target} ${code}`);
      else assert.ok(measured !== null && whole !== null && measured < whole, `${target} ${code}: 사라진 항목은 빼고 잰다`);
    }
  } finally {
    fs.promises.readdir = nativeReaddir;
    fs.promises.lstat = nativeLstat;
  }
});
