import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { isEnvelope, isInstanceState, type Envelope, type Failure, type Success } from "../plugin/src/contract.ts";
import { workspaceId } from "../src/detector.ts";
import { acquireLock, instancePaths, readState } from "../src/state.ts";

const root = path.resolve(import.meta.dirname, "..");
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "otr-cli-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const DEV_HOST = "192.0.2.10";
const DEV_DNS_HOST = "dev-db.fake.example";
const PROD_HOST = "198.51.100.20";
const SECRETS = [DEV_HOST, DEV_DNS_HOST, PROD_HOST, "fake-password", "fake-user", "jdbc:"];

function write(file: string, content = ""): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function contextXml(host: string, sid: string): string {
  return `<Context><Resource name="HYPERTEXERP" auth="Container" type="javax.sql.DataSource" driverClassName="oracle.jdbc.OracleDriver" url="jdbc:oracle:thin:@${host}:1521:${sid}" username="fake-user" password="fake-password"/></Context>`;
}

const home = path.join(tmp, "home");
function fakeErp(name: string, context: string | null = contextXml(DEV_HOST, "DEV")): string {
  const dir = path.join(tmp, name);
  const webapp = path.join(dir, "src", "main", "webapp");
  write(path.join(dir, "settings.gradle"), "rootProject.name = 'erp-gg'\n");
  write(path.join(dir, "gradle/wrapper/gradle-wrapper.jar"));
  write(path.join(webapp, "WEB-INF/web.xml"), "<web-app/>");
  write(path.join(webapp, "index.jsp"), "v1");
  write(
    path.join(webapp, "WEB-INF/config/sfw_conf.xml"),
    `<config><ws_connections><conn id="HYPERTEXERP" default="true"/></ws_connections></config>`,
  );
  if (context !== null) write(path.join(webapp, "META-INF/context.xml"), context);
  return dir;
}

before(() => {
  const tools = path.join(tmp, "tools");
  for (const file of ["tomcat/bin/bootstrap.jar", "tomcat/bin/tomcat-juli.jar", "jdk8/bin/java.exe", "jdk17/bin/java.exe"]) {
    write(path.join(tools, file));
  }
  write(path.join(tools, "websquare/config/websquare.xml"), `<w><baseDir value="x"/></w>`);
  write(
    path.join(home, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      tomcatHome: path.join(tools, "tomcat"),
      jdk8Home: path.join(tools, "jdk8"),
      gradleJdkHome: path.join(tools, "jdk17"),
      websquareHome: path.join(tools, "websquare"),
      allowedDevDatabases: [
        { name: "fake", type: "oracle", host: DEV_HOST, port: 1521, sid: "dev" },
        { name: "fake-dns", type: "oracle", host: DEV_DNS_HOST, port: 1521, sid: "dev" },
      ],
    }),
  );
});

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return cliIn(home, ...args);
}

async function cliIn(otrHome: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [path.join(root, "bin", "orca-tomcat-runner.mjs"), ...args], {
    env: { ...process.env, OTR_HOME: otrHome },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const [code] = await once(child, "close");
  for (const secret of SECRETS) assert.ok(!(stdout + stderr).includes(secret), `${args[0]} 출력에 ${secret}`);
  return { code: code as number, stdout, stderr };
}

async function json(...args: string[]): Promise<{ code: number; envelope: Envelope }> {
  const { code, stdout } = await cli(...args, "--json");
  const envelope: unknown = JSON.parse(stdout);
  assert.ok(isEnvelope(envelope), stdout);
  assert.equal(envelope.ok, code === 0);
  return { code, envelope };
}

async function failure(code: string, ...args: string[]): Promise<Failure> {
  const { envelope } = await json(...args);
  assert.ok(!envelope.ok, "실패해야 한다");
  assert.equal(envelope.error.code, code);
  return envelope;
}

async function success<C extends Success["command"]>(command: C, ...args: string[]): Promise<Success<C>> {
  const { envelope } = await json(command, ...args);
  assert.ok(envelope.ok, JSON.stringify(envelope));
  return envelope as Success<C>;
}

const instanceDirs = () =>
  fs.existsSync(path.join(home, "instances")) ? fs.readdirSync(path.join(home, "instances")) : [];

test("doctor는 DEV 판정을 마스킹해 돌려준다", async () => {
  const { data } = await success("doctor", "--workspace", fakeErp("doctor"));
  assert.equal(data.erpType, "erp-gg");
  assert.deepEqual(data.dbSummary, [{ name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" }]);
  assert.equal(data.dbConnectivity, "unverified");
  assert.ok(data.checks.every((check) => check.ok));
});

test("설정된 DNS 호스트가 오류와 경로에 들어와도 stdout·stderr에 남지 않는다", async () => {
  const missing = path.join(tmp, `${DEV_DNS_HOST}.xml`);
  const workspace = fakeErp("dns", contextXml(DEV_DNS_HOST, "dev"));
  const { data } = await success("doctor", "--workspace", workspace);
  assert.deepEqual(data.dbSummary.map((entry) => entry.target), ["DEV ***:1521/dev"]);
  for (const format of [[], ["--json"]]) {
    const { code, stdout, stderr } = await cli("start", "--workspace", workspace, "--context-xml", missing, ...format);
    assert.equal(code, 1);
    assert.match(stdout + stderr, /\*\*\*\.xml/);
  }
});

test("ERP가 아닌 워크트리는 UNSUPPORTED_WORKSPACE다", async () => {
  const envelope = await failure("UNSUPPORTED_WORKSPACE", "doctor", "--workspace", root);
  assert.equal(envelope.command, "doctor");
});

test("context.xml이 없으면 doctor와 start가 CONTEXT_XML_MISSING이다", async () => {
  const workspace = fakeErp("no-context", null);
  await failure("CONTEXT_XML_MISSING", "doctor", "--workspace", workspace);
  await failure("CONTEXT_XML_MISSING", "start", "--workspace", workspace);
  await failure("CONTEXT_XML_MISSING", "start", "--workspace", workspace, "--context-xml", path.join(tmp, "none.xml"));
});

test("운영 DB면 아무것도 만들기 전에 막는다", async () => {
  const workspace = fakeErp("prod");
  const prod = path.join(tmp, "prod-context.xml");
  write(prod, contextXml(PROD_HOST, "prod1"));
  const before = instanceDirs();
  await failure("PROD_DB_BLOCKED", "start", "--workspace", workspace, "--context-xml", prod);
  assert.deepEqual(instanceDirs(), before);
  write(path.join(workspace, "src/main/webapp/META-INF/context.xml"), contextXml(PROD_HOST, "prod1"));
  await failure("PROD_DB_BLOCKED", "doctor", "--workspace", workspace);
  await failure("PROD_DB_BLOCKED", "restart", "--workspace", workspace);
});

test("운영 DB를 허용하는 옵션은 없다", async () => {
  await failure("INVALID_ARGUMENT", "start", "--workspace", fakeErp("no-bypass"), "--allow-prod-db");
});

test("잘못된 인자는 INVALID_ARGUMENT와 종료 코드 2다", async () => {
  for (const args of [
    ["deploy"],
    ["start", "--port", "abc"],
    ["start", "--port", "70000"],
    ["start", "--timeout", "0"],
    ["start", "--port"],
    ["start", "extra"],
    ["stop", "--id", "../../x"],
    ["status", "--port", "18080"],
  ]) {
    const { code, envelope } = await json(...args);
    assert.equal(code, 2, args.join(" "));
    assert.equal(!envelope.ok && envelope.error.code, "INVALID_ARGUMENT");
  }
});

test("--json이 아니면 stdout에 사람이 읽을 결과를, 실패는 stderr에 낸다", async () => {
  const ok = await cli("doctor", "--workspace", fakeErp("human"));
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /DEV \*\*\*:1521\/dev/);
  const bad = await cli("doctor", "--workspace", root);
  assert.equal(bad.code, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /UNSUPPORTED_WORKSPACE/);
  assert.match((await cli("--help")).stdout, /start/);
});

test("기동한 적 없는 워크트리의 status는 stopped, stop과 sync는 INSTANCE_NOT_FOUND다", async () => {
  const workspace = fakeErp("never");
  const { data } = await success("status", "--workspace", workspace);
  assert.deepEqual(data, { id: workspaceId(workspace), status: "stopped", instance: null });
  await failure("INSTANCE_NOT_FOUND", "stop", "--workspace", workspace);
  await failure("INSTANCE_NOT_FOUND", "stop", "--id", "0123456789ab");
  await failure("INSTANCE_NOT_FOUND", "sync", "--workspace", workspace);
});

test("빌드를 시작하지 못하면 failed 상태와 오류를 남긴다", async () => {
  const workspace = fakeErp("build-fail");
  await failure("BUILD_FAILED", "start", "--workspace", workspace);
  const state = readState(home, workspaceId(workspace));
  assert.ok(isInstanceState(state));
  assert.deepEqual(
    [state.status, state.phase, state.pid, state.lastError?.code],
    ["failed", "building", null, "BUILD_FAILED"],
  );
  assert.equal(state.sessionCookieName, `JSESSIONID_${workspaceId(workspace)}`);
  const all = await success("status", "--all");
  assert.ok("instances" in all.data && all.data.instances.some((instance) => instance.id === state.id));
  const stopped = await success("stop", "--workspace", workspace);
  assert.equal(stopped.data.status, "stopped");
});

test("지정 포트가 점유돼 있으면 빌드 전에 PORT_CONFLICT이고 기존 서버는 그대로다", async () => {
  const server = net.createServer().listen(0, "127.0.0.1").unref();
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  const workspace = fakeErp("conflict");
  await failure("PORT_CONFLICT", "start", "--workspace", workspace, "--port", String(port));
  assert.equal(fs.existsSync(instancePaths(home, workspaceId(workspace)).buildLog), false);
  assert.equal(server.listening, true);
  server.close();
});

test("같은 워크트리를 다른 명령이 처리 중이면 INSTANCE_BUSY다", async () => {
  const workspace = fakeErp("busy");
  const release = acquireLock(instancePaths(home, workspaceId(workspace)).lockFile);
  await failure("INSTANCE_BUSY", "start", "--workspace", workspace);
  await failure("INSTANCE_BUSY", "restart", "--workspace", workspace);
  release();
});

test("sync는 바뀐 화면만 옮기고 sfw_conf.xml이 운영을 가리키면 옮기지 않는다", async () => {
  const workspace = fakeErp("sync");
  await failure("BUILD_FAILED", "start", "--workspace", workspace);
  const { app } = instancePaths(home, workspaceId(workspace));
  const first = await success("sync", "--workspace", workspace);
  assert.ok(first.data.copied > 0);
  assert.equal(fs.readFileSync(path.join(app, "index.jsp"), "utf8"), "v1");
  assert.equal(fs.existsSync(path.join(app, "META-INF/context.xml")), false);
  write(path.join(workspace, "src/main/webapp/index.jsp"), "v2 changed");
  const second = await success("sync", "--workspace", workspace);
  assert.equal(second.data.copied, 1);
  const deployedConf = path.join(app, "WEB-INF/config/sfw_conf.xml");
  const safeConf = fs.readFileSync(deployedConf, "utf8");
  const { atime, mtime } = fs.statSync(path.join(workspace, "src/main/webapp/WEB-INF/config/sfw_conf.xml"));
  write(deployedConf, safeConf.replace("HYPERTEXERP", "TAMPEREDERP"));
  fs.utimesSync(deployedConf, atime, mtime);
  await success("sync", "--workspace", workspace);
  assert.equal(fs.readFileSync(deployedConf, "utf8"), safeConf);

  write(path.join(workspace, "src/main/webapp/index.jsp"), "v3");
  write(
    path.join(workspace, "src/main/webapp/WEB-INF/config/sfw_conf.xml"),
    `<config><ud_connections><conn id="X" url="jdbc:oracle:thin:@${PROD_HOST}:1521:prod1"/></ud_connections></config>`,
  );
  await failure("PROD_DB_BLOCKED", "sync", "--workspace", workspace);
  assert.equal(fs.readFileSync(path.join(app, "index.jsp"), "utf8"), "v2 changed");
  assert.equal(fs.readFileSync(deployedConf, "utf8"), safeConf);
});

test(
  "기록된 PID가 다른 프로세스면 status는 stale이고 stop은 그 프로세스를 건드리지 않는다",
  { skip: process.platform !== "win32" },
  async () => {
    const workspace = fakeErp("reused");
    await failure("BUILD_FAILED", "start", "--workspace", workspace);
    const other = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"]);
    try {
      const { stateFile } = instancePaths(home, workspaceId(workspace));
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      fs.writeFileSync(stateFile, JSON.stringify({ ...state, status: "running", pid: other.pid }));
      const status = await success("status", "--workspace", workspace);
      assert.equal("status" in status.data && status.data.status, "stale");
      const rejected = await failure("OWNERSHIP_MISMATCH", "stop", "--workspace", workspace, "--force");
      assert.equal(rejected.error.details?.status, "stale");
      assert.equal(other.exitCode, null);
      assert.equal(readState(home, workspaceId(workspace))?.status, "stale");
    } finally {
      other.kill();
    }
  },
);

function homeWithHosts(name: string, hosts: string[]): string {
  const dir = path.join(tmp, name);
  const config = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
  const extra = hosts.map((host) => ({ name: "fake", type: "oracle", host, port: 1521, sid: "dev" }));
  config.allowedDevDatabases.push(...extra);
  write(path.join(dir, "config.json"), JSON.stringify(config));
  return dir;
}

test("DB 호스트가 명령 이름과 같아도 --json 봉투는 v1 계약을 지킨다", async () => {
  const statusHome = homeWithHosts("home-status", ["status"]);
  const status = await cliIn(statusHome, "status", "--workspace", root, "--json");
  const doctor = await cliIn(statusHome, "doctor", "--workspace", root, "--json");
  assert.equal(status.code, 0);
  assert.equal(doctor.code, 1);
  for (const [command, { stdout }] of [["status", status], ["doctor", doctor]] as const) {
    const envelope: unknown = JSON.parse(stdout);
    assert.equal(isEnvelope(envelope), true, stdout);
    assert.equal((envelope as Envelope).command, command);
  }
});

test("state.json의 자유 문자열에 호스트가 섞여 있어도 status 출력에는 남지 않는다", async () => {
  const workspace = fakeErp("tampered-state");
  await failure("BUILD_FAILED", "start", "--workspace", workspace);
  const { stateFile } = instancePaths(home, workspaceId(workspace));
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  state.url = `http://${DEV_DNS_HOST}/`;
  state.dbSummary[0].target = `DEV ${DEV_DNS_HOST}:1521/dev`;
  state.lastError.message = `cannot reach ${DEV_DNS_HOST}`;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const { data } = await success("status", "--workspace", workspace);
  assert.ok("instance" in data && data.instance !== null);
  assert.equal(data.instance.url, "http://***/");
  assert.equal(data.instance.dbSummary[0]!.target, "DEV ***:1521/dev");
});

test("DB 호스트가 계약 상수와 겹쳐도 고정 필드는 그대로고 자유 문구만 가린다", async () => {
  const constants = [
    ...["doctor", "start", "stop", "restart", "status", "sync"],
    ...["starting", "running", "degraded", "failed", "stopped", "stale", "unknown", "idle", "building", "ready"],
    ...["erp-gg", "unverified", "context.xml", "sfw_conf.xml", "workspace", "config", "db-guard"],
    ...["BUILD_FAILED", "UNSUPPORTED_WORKSPACE", "INVALID_ARGUMENT", "INSTANCE_NOT_FOUND"],
  ];
  const otrHome = homeWithHosts("home-constants", constants);
  const workspace = fakeErp("constants");
  const run = async (command: string, ...args: string[]) => {
    const { stdout } = await cliIn(otrHome, command, ...args, "--json");
    const envelope: unknown = JSON.parse(stdout);
    assert.equal(isEnvelope(envelope), true, stdout);
    assert.equal((envelope as Envelope).command, command);
    return envelope as Envelope;
  };
  const doctor = await run("doctor", "--workspace", workspace);
  assert.ok(doctor.ok && "checks" in doctor.data);
  assert.deepEqual(doctor.data.checks.map((check) => check.name), ["workspace", "config", "context.xml", "db-guard"]);
  assert.deepEqual(doctor.data.dbSummary, [{ name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" }]);

  const started = await run("start", "--workspace", workspace);
  assert.equal(!started.ok && started.error.code, "BUILD_FAILED");
  const status = await run("status", "--workspace", workspace);
  assert.ok(status.ok && "instance" in status.data && status.data.instance !== null);
  const { instance } = status.data;
  assert.deepEqual(
    [status.data.status, instance.status, instance.phase, instance.erpType, instance.lastError?.code, instance.dbConnectivity],
    ["failed", "failed", "building", "erp-gg", "BUILD_FAILED", "unverified"],
  );
  assert.deepEqual(instance.dbSummary, doctor.data.dbSummary);
  const all = await run("status", "--all");
  assert.ok(all.ok && "instances" in all.data && all.data.instances[0]!.status === "failed");
  await run("sync", "--workspace", workspace);
  await run("stop", "--workspace", workspace);
  const missing = await run("stop", "--id", "0123456789ab");
  assert.equal(!missing.ok && missing.error.code, "INSTANCE_NOT_FOUND");

  const argument = await cliIn(otrHome, "doctor", "--workspace=x", "--unverified", "--json");
  const rejected = JSON.parse(argument.stdout);
  assert.equal(rejected.error.code, "INVALID_ARGUMENT");
  assert.match(rejected.error.message, /\*\*\*/);
});

function tree(dir: string): Record<string, string> {
  const entries = fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).toSorted();
  return Object.fromEntries(
    entries.map((rel) => {
      const stat = fs.lstatSync(path.join(dir, rel));
      return [rel, stat.isFile() ? fs.readFileSync(path.join(dir, rel), "utf8") : "dir"];
    }),
  );
}

test("OTR_HOME·instances·인스턴스 폴더가 정션이면 밖에 아무것도 쓰지 않고 거부한다", async () => {
  const workspace = fakeErp("linked");
  const id = workspaceId(workspace);
  for (const linked of [".", "instances", path.join("instances", id)]) {
    for (const seeded of [false, true]) {
      const label = `${linked} seeded=${seeded}`;
      const otrHome = path.join(tmp, `linked-home-${linked.length}-${seeded}`);
      fs.cpSync(homeWithHosts(`plain-${linked.length}-${seeded}`, []), otrHome, { recursive: true });
      if (seeded) await cliIn(otrHome, "start", "--workspace", workspace, "--json");
      const target = path.join(otrHome, linked);
      const outside = path.join(tmp, `outside-${linked.length}-${seeded}`);
      if (fs.existsSync(target)) fs.renameSync(target, outside);
      else fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, "keep.txt"), "outside");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(outside, target, "junction");

      const before = { outside: tree(outside), home: linked === "." ? {} : tree(otrHome) };
      const commands = seeded ? ["start", "stop", "restart", "sync"] : ["start", "restart", "sync"];
      for (const command of commands) {
        const { stdout, code } = await cliIn(otrHome, command, "--workspace", workspace, "--json");
        const envelope = JSON.parse(stdout);
        assert.equal(code, 1, `${label} ${command}`);
        assert.equal(envelope.error.code, "STAGING_FAILED", `${label} ${command}`);
        const now = { outside: tree(outside), home: linked === "." ? {} : tree(otrHome) };
        assert.deepEqual(now, before, `${label} ${command}`);
      }
      fs.rmSync(target);
    }
  }
});

test("logs가 정션이거나 빌드 로그가 링크여도 걷어 내고 밖에 쓰지 않는다", async () => {
  const workspace = fakeErp("linked-logs");
  await failure("BUILD_FAILED", "start", "--workspace", workspace);
  const paths = instancePaths(home, workspaceId(workspace));
  for (const link of [paths.logs, paths.buildLog]) {
    const outside = fs.mkdtempSync(path.join(tmp, "outside-logs-"));
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(outside, link, "junction");
    await failure("BUILD_FAILED", "start", "--workspace", workspace);
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), false);
  }
});

test("원본 webapp 루트가 정션이면 sync가 거부하고 배포본을 바꾸지 않는다", async () => {
  const workspace = fakeErp("linked-webapp");
  await failure("BUILD_FAILED", "start", "--workspace", workspace);
  await success("sync", "--workspace", workspace);
  const webapp = path.join(workspace, "src", "main", "webapp");
  const moved = path.join(tmp, "moved-webapp");
  fs.renameSync(webapp, moved);
  fs.symlinkSync(moved, webapp, "junction");
  write(path.join(moved, "index.jsp"), "changed outside");
  const { app } = instancePaths(home, workspaceId(workspace));
  const before = tree(app);
  await failure("STAGING_FAILED", "sync", "--workspace", workspace);
  assert.deepEqual(tree(app), before);
});
