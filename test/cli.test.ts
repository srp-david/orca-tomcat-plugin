import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import {
  isDoctorEnvironment,
  isEnvelope,
  isInstanceState,
  type DoctorData,
  type Envelope,
  type ErpType,
  type Failure,
  type Success,
} from "../plugin/src/contract.ts";
import { environmentView } from "../plugin/src/environment-view.ts";
import { createHash, randomBytes } from "node:crypto";
import { databaseFingerprint } from "../src/config.ts";
import { analyzeLogs } from "../src/health.ts";
import { isPortFree } from "../src/ports.ts";
import { redact, redactEnvelope, setMaskedValues } from "../src/redact.ts";
import { workspaceId } from "../src/detector.ts";
import { acquireLock, instancePaths, readState, writeState } from "../src/state.ts";

const root = path.resolve(import.meta.dirname, "..");
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "otr-cli-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const DEV_HOST = "192.0.2.10";
const DEV_DNS_HOST = "dev-db.fake.example";
const PROD_HOST = "198.51.100.20";
const PROD_DNS_HOST = "prod-db.fake.example";
const SECRETS = [DEV_HOST, DEV_DNS_HOST, PROD_HOST, PROD_DNS_HOST, "fake-password", "fake-user", "jdbc:"];

function write(file: string, content = ""): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function contextXml(host: string, sid: string): string {
  return `<Context><Resource name="HYPERTEXERP" auth="Container" type="javax.sql.DataSource" driverClassName="oracle.jdbc.OracleDriver" url="jdbc:oracle:thin:@${host}:1521:${sid}" username="fake-user" password="fake-password"/></Context>`;
}

const home = path.join(tmp, "home");

/** 플러그인이 남긴 운영 지문(모든 프로젝트 운영 접속). 이 테스트들의 가짜 운영 DB다. */
const PROD_TARGETS = [
  { host: PROD_HOST, port: 1521, sid: "prod1" },
  { host: PROD_DNS_HOST, port: 1521, sid: "PROD1" },
];
function publishProd(otrHome: string, targets: { host: string; port: number; sid: string }[]): void {
  write(
    path.join(otrHome, "prod-fingerprints.json"),
    JSON.stringify({ schemaVersion: 1, prodFingerprints: targets.map((target) => databaseFingerprint(target)), invalid: false }),
  );
}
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
    }),
  );
  publishProd(home, PROD_TARGETS);
});

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return cliIn(home, ...args);
}

async function cliIn(otrHome: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return cliEnv(otrHome, {}, ...args);
}

async function cliEnv(
  otrHome: string,
  extra: Record<string, string>,
  ...args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  // Windows는 이름의 대소문자만 다른 변수 중 정렬상 앞선 것을 쓰므로 덮어쓸 이름은 먼저 지운다.
  // 개발 PC의 WEBSQUARE_HOME이 WebSquare 홈 자동 탐지에 섞이지 않게 물려주지 않는다.
  const replaced = new Set(["OTR_HOME", "WEBSQUARE_HOME", ...Object.keys(extra)].map((name) => name.toUpperCase()));
  const inherited = Object.entries(process.env).filter(([name]) => !replaced.has(name.toUpperCase()));
  const child = spawn(process.execPath, [path.join(root, "bin", "orca-tomcat-runner.mjs"), ...args], {
    env: { ...Object.fromEntries(inherited), OTR_HOME: otrHome, ...extra },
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

  // 지문 파일에 없고 이번 실행에 넘어온 운영 접속에만 있는 대상도 start·doctor처럼 막는다.
  const PROD_B_HOST = "prod-b.fake.example";
  write(
    path.join(workspace, "src/main/webapp/WEB-INF/config/sfw_conf.xml"),
    `<config><ud_connections><conn id="X" url="jdbc:oracle:thin:@${PROD_B_HOST}:1521:PRODB"/></ud_connections></config>`,
  );
  const onlyInSettings = await cliEnv(home, { OTR_PROD_DATABASES: `HYPERTEXERP=${PROD_B_HOST}:1521:PRODB|fake-b-user|${PROD_PASSWORD}` }, "sync", "--workspace", workspace, "--json");
  const envelope = JSON.parse(onlyInSettings.stdout) as Envelope;
  assert.equal(!envelope.ok && envelope.error.code, "PROD_DB_BLOCKED", onlyInSettings.stdout);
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
  // 쓰지 않는 예전 개발 목록이지만 그 호스트는 계속 가린다.
  config.allowedDevDatabases = hosts.map((host) => ({ name: "fake", type: "oracle", host, port: 1521, sid: "dev" }));
  write(path.join(dir, "config.json"), JSON.stringify(config));
  publishProd(dir, PROD_TARGETS);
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

test("state.json의 자유 문자열에 작업트리 DB 호스트가 섞여 있어도 status 출력에는 남지 않는다", async () => {
  const workspace = fakeErp("tampered-state", contextXml(DEV_DNS_HOST, "dev"));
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
    ...["tomcatHome", "jdk8Home", "gradleJdkHome", "websquareHome", "http-port-range", "prod-guard", "setting", "config.json", "detected", "none"],
    ...["allowed-dev-databases.json"],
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
  assert.deepEqual(
    doctor.data.checks.map((check) => check.name),
    ["workspace", "tomcatHome", "jdk8Home", "gradleJdkHome", "websquareHome", "http-port-range", "prod-guard", "context.xml", "db-guard"],
  );
  assert.deepEqual(
    doctor.data.environment.paths.map(({ key, source }) => [key, source]),
    [["tomcatHome", "config.json"], ["jdk8Home", "config.json"], ["gradleJdkHome", "config.json"], ["websquareHome", "config.json"]],
  );
  assert.deepEqual(doctor.data.environment.ignoredDevLists, ["config.json"]);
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

/**
 * 팀원 PC: config.json 없이 플러그인 설정(자식 환경 변수)과, 플러그인이 남긴 운영 지문(prod)만 있다.
 * allowlist는 예전에 팀이 나눠 준 개발 DB 허용 목록 파일이다. 남아 있어도 쓰지 않는다.
 */
function teamMachine(name: string, allowlist: unknown | null, prod = true): { otrHome: string; env: Record<string, string> } {
  const otrHome = path.join(tmp, name, "otr");
  fs.mkdirSync(otrHome, { recursive: true });
  if (allowlist !== null) write(path.join(otrHome, "allowed-dev-databases.json"), JSON.stringify(allowlist));
  if (prod) publishProd(otrHome, PROD_TARGETS);
  return { otrHome, env: {} };
}

/** worker가 실행마다 만드는 일회용 패널 표(값은 자식 환경에, 해시 이름 파일은 OTR_HOME에) */
function panelTicket(otrHome: string): Record<string, string> {
  const value = randomBytes(32).toString("hex");
  write(path.join(otrHome, "panel-launches", createHash("sha256").update(value).digest("hex")));
  return { OTR_PANEL_LAUNCH: value };
}

const tools = (name: string) => path.join(tmp, "tools", name);
const TOOL_SETTINGS = {
  OTR_TOMCAT_HOME: tools("tomcat"),
  OTR_JDK8_HOME: tools("jdk8"),
  OTR_GRADLE_JDK_HOME: tools("jdk17"),
  OTR_WEBSQUARE_HOME: tools("websquare"),
};
const TEAM_ALLOWLIST = {
  schemaVersion: 1,
  allowedDevDatabases: [
    { name: "fake", type: "oracle", host: DEV_HOST, port: 1521, sid: "DEV" },
    { name: "fake-dns", type: "oracle", host: DEV_DNS_HOST, port: 1521, sid: "dev" },
  ],
};

async function envelopeOf(otrHome: string, env: Record<string, string>, ...args: string[]): Promise<Envelope> {
  const { code, stdout } = await cliEnv(otrHome, env, ...args, "--json");
  const envelope: unknown = JSON.parse(stdout);
  assert.ok(isEnvelope(envelope), stdout);
  assert.equal(envelope.ok, code === 0);
  return envelope;
}

test("팀원 설정: config.json 없이 플러그인 설정 값으로 doctor가 경로 출처를 보이고, 남은 팀 허용 목록 파일은 doctor 경고로만 알린다", async () => {
  const { otrHome, env } = teamMachine("team-ok", TEAM_ALLOWLIST);
  const doctor = await envelopeOf(otrHome, { ...env, ...TOOL_SETTINGS }, "doctor", "--workspace", fakeErp("team-ok"));
  assert.ok(doctor.ok, JSON.stringify(doctor));
  const { environment, checks } = doctor.data as Required<DoctorData>;
  assert.deepEqual(
    environment.paths.map(({ key, path: value, source, ok }) => [key, value, source, ok]),
    [
      ["tomcatHome", tools("tomcat"), "setting", true],
      ["jdk8Home", tools("jdk8"), "setting", true],
      ["gradleJdkHome", tools("jdk17"), "setting", true],
      ["websquareHome", tools("websquare"), "setting", true],
    ],
  );
  assert.deepEqual([environment.ignoredDevLists, environment.prodFingerprints], [["allowed-dev-databases.json"], PROD_TARGETS.length]);
  assert.ok(checks.every((check) => check.ok));
  assert.ok(doctor.warnings?.some((warning) => warning.startsWith("allowed-dev-databases.json의 개발 DB 허용 목록은 더 이상 쓰지 않습니다")));
  assert.equal("ignored" in environmentView(environment), false, "패널에는 남은 파일 안내를 넘기지 않는다");
});

test("예전 개발 DB 허용 목록에 없는 DB도 운영 지문과 다르면 띄울 수 있다(목록은 무시)", async () => {
  const { otrHome, env } = teamMachine("team-both", {
    schemaVersion: 1,
    allowedDevDatabases: [{ name: "fake-dns", type: "oracle", host: DEV_DNS_HOST, port: 1521, sid: "dev" }],
  });
  const config = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
  write(path.join(otrHome, "config.json"), JSON.stringify({ ...config, allowedDevDatabases: TEAM_ALLOWLIST.allowedDevDatabases.slice(1) }));
  const notListed = await envelopeOf(otrHome, env, "doctor", "--workspace", fakeErp("team-both-ip"));
  assert.ok(notListed.ok, JSON.stringify(notListed));
  assert.deepEqual((notListed.data as Required<DoctorData>).environment.ignoredDevLists, ["allowed-dev-databases.json", "config.json"]);
  assert.deepEqual((notListed.data as DoctorData).dbSummary, [{ name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" }]);
});

test("경로가 틀리거나 정해지지 않으면 doctor는 플러그인 설정 안내를 보이고 start는 막는다", async () => {
  const { otrHome } = teamMachine("team-unresolved", TEAM_ALLOWLIST);
  const workspace = fakeErp("team-unresolved");
  const { OTR_WEBSQUARE_HOME: _websquare, ...rest } = TOOL_SETTINGS;
  const settings = { ...rest, OTR_TOMCAT_HOME: path.join(tmp, "tools", "missing-tomcat") };
  const doctor = await envelopeOf(otrHome, settings, "doctor", "--workspace", workspace);
  assert.ok(doctor.ok, JSON.stringify(doctor));
  const [tomcat, , , websquare] = (doctor.data as Required<DoctorData>).environment.paths;
  assert.deepEqual([tomcat!.source, tomcat!.ok, tomcat!.path], ["setting", false, settings.OTR_TOMCAT_HOME]);
  assert.match(tomcat!.detail, /플러그인 설정의 tomcatHome: bin[\/]bootstrap\.jar 파일을 찾을 수 없습니다/);
  assert.deepEqual([websquare!.source, websquare!.ok], ["none", false]);
  assert.match(websquare!.detail, /플러그인 설정에서 지정하세요/);
  assert.ok(doctor.warnings?.some((warning) => warning.startsWith("tomcatHome, websquareHome 경로를 정하지 못해")));
  assert.deepEqual(
    (doctor.data as DoctorData).checks.filter((check) => !check.ok).map((check) => check.name),
    ["tomcatHome", "websquareHome"],
  );

  const started = await envelopeOf(otrHome, settings, "start", "--workspace", workspace, "--no-build");
  assert.ok(!started.ok);
  assert.deepEqual([started.error.code, started.error.details?.key], ["CONFIG_INVALID", "tomcatHome"]);
  const unset = await envelopeOf(otrHome, rest, "start", "--workspace", workspace, "--no-build");
  assert.ok(!unset.ok);
  assert.deepEqual([unset.error.code, unset.error.details?.key], ["CONFIG_MISSING", "websquareHome"]);
  assert.equal(fs.existsSync(path.join(otrHome, "instances")), false);
});

test("WebSquare 홈 설정이 비어 있으면 doctor·start가 작업트리 .run/WEB.run.xml에서 같은 값을 탐지해 쓴다", async () => {
  const { otrHome } = teamMachine("team-ws-detect", TEAM_ALLOWLIST);
  const workspace = fakeErp("team-ws-detect");
  write(
    path.join(workspace, ".run", "WEB.run.xml"),
    `<component name="ProjectRunConfigurationManager"><configuration name="WEB"><option name="COMMON_VM_ARGUMENTS" value="-DWEBSQUARE_HOME=${tools("websquare")} -Dfile.encoding=UTF-8" /></configuration></component>`,
  );
  const { OTR_WEBSQUARE_HOME: _websquare, ...rest } = TOOL_SETTINGS;
  const doctor = await envelopeOf(otrHome, rest, "doctor", "--workspace", workspace);
  assert.ok(doctor.ok, JSON.stringify(doctor));
  const websquare = (doctor.data as Required<DoctorData>).environment.paths[3]!;
  assert.deepEqual([websquare.source, websquare.ok, websquare.path, websquare.origin], ["detected", true, tools("websquare"), "run-config"]);
  assert.deepEqual(
    (doctor.data as DoctorData).checks.find((check) => check.name === "websquareHome"),
    { name: "websquareHome", ok: true, detail: `${tools("websquare")} (자동 탐지)` },
  );

  // 운영 목록 없이 --allow-prod를 주면 start는 경로를 모두 정한 뒤에 멈춘다. WebSquare 홈 때문에 막히지 않았다는 뜻이다.
  const started = await envelopeOf(otrHome, rest, "start", "--workspace", workspace, "--no-build", "--allow-prod");
  assert.ok(!started.ok);
  assert.deepEqual([started.error.code, started.error.details?.kind], ["CONFIG_MISSING", "prod"], JSON.stringify(started.error));
  fs.rmSync(path.join(workspace, ".run"), { recursive: true });
  const unset = await envelopeOf(otrHome, rest, "start", "--workspace", workspace, "--no-build");
  assert.ok(!unset.ok);
  assert.deepEqual([unset.error.code, unset.error.details?.key], ["CONFIG_MISSING", "websquareHome"]);
  assert.match(unset.error.message, /\.run\/WEB\.run\.xml이 없고 WEBSQUARE_HOME 환경 변수도 없습니다/);
  assert.equal(fs.existsSync(path.join(otrHome, "instances")), false);
});

test("운영 지문이 하나도 없으면 doctor는 막지 않고 알리며, CLI 직접 start·sync는 막고 패널 표가 있는 실행만 띄운다", async () => {
  const { otrHome, env } = teamMachine("team-no-prod", null, false);
  const workspace = fakeErp("team-no-prod");
  const doctor = await envelopeOf(otrHome, { ...env, ...TOOL_SETTINGS }, "doctor", "--workspace", workspace);
  assert.ok(doctor.ok, JSON.stringify(doctor));
  const guard = (doctor.data as DoctorData).checks.find(({ name }) => name === "prod-guard");
  assert.deepEqual([guard?.ok, (doctor.data as DoctorData).environment.prodFingerprints], [false, 0]);
  assert.ok(doctor.warnings?.includes("운영 DB 접속이 비어 있어 운영 DB 차단을 할 수 없습니다. Tomcat 패널 설정 탭에 운영 DB 접속을 적으세요."));

  const direct = await envelopeOf(otrHome, { ...env, ...TOOL_SETTINGS }, "start", "--workspace", workspace);
  assert.ok(!direct.ok);
  assert.deepEqual([direct.error.code, direct.error.details?.kind], ["CONFIG_MISSING", "prod"]);
  assert.match(direct.error.message, /에이전트·CLI 직접 실행은 막았습니다.*패널 설정 탭/);
  assert.equal(fs.existsSync(path.join(otrHome, "instances")), false, "막히면 아무것도 만들지 않는다");
  const forged = await envelopeOf(otrHome, { ...TOOL_SETTINGS, OTR_PANEL_LAUNCH: "a".repeat(64) }, "start", "--workspace", workspace);
  assert.equal(!forged.ok && forged.error.code, "CONFIG_MISSING", "표 파일 없이 값만 흉내 내면 막는다");

  const ticket = panelTicket(otrHome);
  const panel = await envelopeOf(otrHome, { ...TOOL_SETTINGS, ...ticket }, "start", "--workspace", workspace);
  assert.equal(!panel.ok && panel.error.code, "BUILD_FAILED", "패널 실행은 경고하고 띄운다(빌드까지 갔다)");
  assert.deepEqual(fs.readdirSync(path.join(otrHome, "panel-launches")), [], "표는 한 번 쓰면 지운다");
  const replay = await envelopeOf(otrHome, { ...TOOL_SETTINGS, ...ticket }, "sync", "--workspace", workspace);
  assert.equal(!replay.ok && replay.error.code, "CONFIG_MISSING", "쓴 표를 다시 쓰면 막는다");
  const synced = await envelopeOf(otrHome, { ...TOOL_SETTINGS, ...panelTicket(otrHome) }, "sync", "--workspace", workspace);
  assert.ok(synced.ok, JSON.stringify(synced));
  assert.ok(synced.warnings?.some((warning) => warning.startsWith("운영 DB 접속이 비어 있어")));
});

test("config.json이 깨졌으면 doctor·start를 막되 doctor 실패에 읽을 수 있는 점검은 싣는다", async () => {
  const { otrHome } = teamMachine("team-broken-config", TEAM_ALLOWLIST);
  write(path.join(otrHome, "config.json"), `{ "schemaVersion": 1, "jdk8Home": "${DEV_DNS_HOST}"`);
  const workspace = fakeErp("team-broken-config");
  const { OTR_JDK8_HOME: _jdk8, ...rest } = TOOL_SETTINGS;
  const doctor = await envelopeOf(otrHome, rest, "doctor", "--workspace", workspace);
  assert.ok(!doctor.ok);
  assert.equal(doctor.error.code, "CONFIG_INVALID");
  const environment = doctor.error.details?.environment;
  assert.ok(isDoctorEnvironment(environment), JSON.stringify(doctor.error.details));
  assert.deepEqual(
    environment.paths.map(({ key, source, ok }) => [key, source, ok]),
    [["tomcatHome", "setting", true], ["jdk8Home", "config.json", false], ["gradleJdkHome", "setting", true], ["websquareHome", "setting", true]],
    "설정으로 준 경로는 보이고, config.json을 봐야 하는 경로는 탐지로 넘어가지 않는다",
  );
  assert.deepEqual(environment.ignoredDevLists, ["allowed-dev-databases.json"]);

  const started = await envelopeOf(otrHome, TOOL_SETTINGS, "start", "--workspace", workspace, "--no-build");
  assert.equal(!started.ok && started.error.code, "CONFIG_INVALID");
  assert.equal(fs.existsSync(path.join(otrHome, "instances")), false);
});

test("config.json의 경로 값이 null이면 자동 탐지로 넘어가지 않고 실패한다", async () => {
  const { otrHome } = teamMachine("team-null-path", TEAM_ALLOWLIST);
  write(path.join(otrHome, "config.json"), JSON.stringify({ schemaVersion: 1, jdk8Home: null }));
  const { OTR_JDK8_HOME: _jdk8, ...rest } = TOOL_SETTINGS;
  const doctor = await envelopeOf(otrHome, rest, "doctor", "--workspace", fakeErp("team-null-path"));
  assert.ok(doctor.ok, JSON.stringify(doctor));
  const jdk8 = (doctor.data as Required<DoctorData>).environment.paths[1]!;
  assert.deepEqual([jdk8.source, jdk8.ok, jdk8.path], ["config.json", false, null]);
});

test("플러그인의 호환 표시 --split-settings는 DB 정책을 쓰는 명령만 받고 결과를 바꾸지 않는다", async () => {
  const workspace = fakeErp("split-flag");
  const plain = await success("doctor", "--workspace", workspace);
  const flagged = await success("doctor", "--workspace", workspace, "--split-settings");
  assert.deepEqual(flagged.data, plain.data);
  await failure("INSTANCE_NOT_FOUND", "sync", "--workspace", workspace, "--split-settings");
  await failure("INVALID_ARGUMENT", "stop", "--workspace", workspace, "--split-settings");
  await failure("INVALID_ARGUMENT", "status", "--workspace", workspace, "--split-settings");
});

const PROD_USER = "fake-prod-user";
const PROD_PASSWORD = "fake-prod-Pa|ss=word";
const PROD_LINES = `HYPERTEXERP=${PROD_DNS_HOST}:1521:PROD1|${PROD_USER}|${PROD_PASSWORD}`;

test("예전 플러그인이 넘긴 개발 DB 목록 환경 변수는 형식이 틀려도 무시하고, 그 호스트는 출력에서 계속 가린다", async () => {
  const { otrHome } = teamMachine("dev-setting", null);
  const workspace = fakeErp("dev-setting", contextXml(DEV_DNS_HOST, "dev"));
  for (const legacy of [`# 개발 DB\nfake-setting=${DEV_DNS_HOST}:1521:dev\n`, `fake=${DEV_DNS_HOST}:1521`, `${DEV_DNS_HOST}/1521/dev`]) {
    const doctor = await envelopeOf(otrHome, { ...TOOL_SETTINGS, OTR_DEV_DATABASES: legacy }, "doctor", "--workspace", workspace);
    assert.ok(doctor.ok, JSON.stringify(doctor));
    assert.deepEqual((doctor.data as DoctorData).dbSummary, [{ name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" }]);
  }
});

test("운영 접속은 플러그인의 운영 목록과 --allow-prod가 모두 있어야 하고, 파일의 운영 성격 항목은 근거가 되지 않는다", async () => {
  const { otrHome } = teamMachine("prod-gate", TEAM_ALLOWLIST);
  const allowedProd = [{ name: "prod", type: "oracle", host: PROD_DNS_HOST, port: 1521, sid: "PROD1" }];
  write(path.join(otrHome, "config.json"), JSON.stringify({ schemaVersion: 1, allowedProdDatabases: allowedProd, prodDatabases: allowedProd }));
  write(path.join(otrHome, "allowed-dev-databases.json"), JSON.stringify({ ...TEAM_ALLOWLIST, allowedProdDatabases: allowedProd }));
  const workspace = fakeErp("prod-gate", contextXml(PROD_DNS_HOST, "PROD1"));
  const run = (env: Record<string, string>, ...flags: string[]) =>
    envelopeOf(otrHome, { ...TOOL_SETTINGS, ...env }, "start", "--workspace", workspace, ...flags);

  const listOnly = await run({ OTR_PROD_DATABASES: PROD_LINES });
  assert.equal(!listOnly.ok && listOnly.error.code, "PROD_DB_BLOCKED");
  const flagOnly = await run({}, "--allow-prod");
  assert.equal(!flagOnly.ok && flagOnly.error.code, "CONFIG_MISSING");
  assert.equal(fs.existsSync(path.join(otrHome, "instances")), false, "막히면 아무것도 만들지 않는다");

});

test("운영 기동은 작업트리의 개발용 context.xml에 설정의 운영 접속 정보를 채워 쓰고, 작업트리 파일과 출력에는 운영 값이 남지 않는다", async () => {
  const { otrHome } = teamMachine("prod-from-settings", TEAM_ALLOWLIST);
  const workspace = fakeErp("prod-from-settings");
  const contextFile = path.join(workspace, "src", "main", "webapp", "META-INF", "context.xml");
  const original = fs.readFileSync(contextFile, "utf8");
  const run = (...flags: string[]) =>
    envelopeOf(otrHome, { ...TOOL_SETTINGS, OTR_PROD_DATABASES: PROD_LINES }, "start", "--workspace", workspace, ...flags);

  const listOnly = await run();
  assert.ok(!listOnly.ok && listOnly.error.code === "BUILD_FAILED", "인자가 없으면 작업트리의 개발 접속 그대로 기동한다");
  assert.equal(readState(otrHome, workspaceId(workspace))?.dbSummary[0]?.target, "DEV ***:1521/dev");

  const both = await run("--allow-prod");
  assert.equal(!both.ok && both.error.code, "BUILD_FAILED", "만든 운영 접속 설정이 DB 가드를 통과해 빌드까지 갔다");
  const state = readState(otrHome, workspaceId(workspace));
  assert.deepEqual(
    [state?.dbSummary[0]?.target, state?.dbMode, state?.pid],
    ["PROD ***:1521/prod1", "dev", null],
    "운영으로 판정했지만 JVM이 남지 않은 실패 기록은 운영 표시를 지운다",
  );
  assert.equal(fs.readFileSync(contextFile, "utf8"), original, "작업트리 context.xml은 바꾸지 않는다");
  const recorded = JSON.stringify([both, state]);
  for (const secret of [PROD_DNS_HOST, PROD_USER, PROD_PASSWORD]) assert.equal(recorded.includes(secret), false, secret);
});

test("운영 start --instance는 확인 때 본 기록과 잠금 안의 기록이 다르면 띄우지 않는다", async () => {
  const { otrHome } = teamMachine("prod-start-instance", TEAM_ALLOWLIST);
  const workspace = fakeErp("prod-start-instance");
  const env = { ...TOOL_SETTINGS, OTR_PROD_DATABASES: PROD_LINES };
  const first = await envelopeOf(otrHome, env, "start", "--workspace", workspace, "--allow-prod", "--instance", "none");
  assert.equal(!first.ok && first.error.code, "BUILD_FAILED", "기록이 없을 때 none이면 진행한다");
  const uuid = readState(otrHome, workspaceId(workspace))!.instanceUuid;
  const stale = await envelopeOf(otrHome, env, "start", "--workspace", workspace, "--allow-prod", "--instance", "none");
  assert.equal(!stale.ok && stale.error.code, "INSTANCE_CHANGED", "확인 뒤 다른 기동이 기록을 남겼으면 멈춘다");
  assert.equal(readState(otrHome, workspaceId(workspace))!.instanceUuid, uuid, "멈추면 기록을 바꾸지 않는다");
  const same = await envelopeOf(otrHome, env, "start", "--workspace", workspace, "--allow-prod", "--instance", uuid);
  assert.equal(!same.ok && same.error.code, "BUILD_FAILED");
  const bad = await envelopeOf(otrHome, env, "start", "--workspace", workspace, "--instance", "zzz");
  assert.equal(!bad.ok && bad.error.code, "INVALID_ARGUMENT");
});

test("운영 접속 설정이 Tomcat 설정에 들어가고, 실패·일반 기동 뒤에는 남지 않는다", async () => {
  const { otrHome } = teamMachine("prod-descriptor", TEAM_ALLOWLIST);
  const workspace = fakeErp("prod-descriptor");
  fs.mkdirSync(path.join(workspace, "build", "classes", "java", "main"), { recursive: true });
  const tomcat = path.join(tmp, "prod-descriptor-tomcat");
  for (const file of ["bin/bootstrap.jar", "bin/tomcat-juli.jar", "conf/catalina.properties", "conf/catalina.policy", "conf/logging.properties", "conf/web.xml"]) {
    write(path.join(tomcat, file));
  }
  const settings = { ...TOOL_SETTINGS, OTR_TOMCAT_HOME: tomcat };
  const descriptor = path.join(otrHome, "instances", workspaceId(workspace), "conf", "Catalina", "localhost", "hypertexERP.xml");
  const prod = await envelopeOf(otrHome, { ...settings, OTR_PROD_DATABASES: PROD_LINES }, "start", "--workspace", workspace, "--no-build", "--allow-prod");
  assert.equal(prod.ok, false, "가짜 JDK라 JVM은 뜨지 않는다");
  assert.equal(!prod.ok && ["BUILD_OUTPUT_MISSING", "RENDER_FAILED", "STAGING_FAILED"].includes(prod.error.code), false, JSON.stringify(prod));
  assert.equal(fs.existsSync(descriptor), false, "JVM이 남지 않은 운영 실패는 운영 접속 설정을 지운다");
  assert.equal(JSON.stringify(prod).includes(PROD_PASSWORD), false);

  // 운영 접속이 든 설정 파일과 JVM 없는 운영 기록이 남은 상태를 만든다(이전 버전이 남겼거나 정리 전에 끊긴 경우).
  const id = workspaceId(workspace);
  const stale = () => {
    write(descriptor, `<Context><Resource password="${PROD_PASSWORD}"/></Context>`);
    const state = JSON.parse(fs.readFileSync(instancePaths(otrHome, id).stateFile, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(instancePaths(otrHome, id).stateFile, JSON.stringify({ ...state, status: "failed", pid: null, dbMode: "prod" }));
  };
  stale();
  const retry = await envelopeOf(otrHome, TOOL_SETTINGS, "start", "--workspace", workspace);
  assert.equal(!retry.ok && retry.error.code, "BUILD_FAILED");
  assert.equal(fs.existsSync(descriptor), false, "일반 기동은 빌드가 실패해도 이전 접속 설정을 먼저 지운다");

  stale();
  const stopped = await envelopeOf(otrHome, {}, "stop", "--id", id);
  assert.ok(stopped.ok, JSON.stringify(stopped));
  assert.equal(fs.existsSync(descriptor), false, "중지는 기록의 모드와 상관없이 접속 설정을 지운다");
});

test("일반 sync도 작업트리 context.xml이 운영을 가리키면 막는다", async () => {
  const overlapping = { ...TEAM_ALLOWLIST, allowedDevDatabases: [...TEAM_ALLOWLIST.allowedDevDatabases, { name: "섞임", type: "oracle", host: PROD_DNS_HOST, port: 1521, sid: "PROD1" }] };
  const { otrHome } = teamMachine("prod-sync-context", overlapping);
  const workspace = fakeErp("prod-sync-context");
  const started = await envelopeOf(otrHome, TOOL_SETTINGS, "start", "--workspace", workspace);
  assert.equal(!started.ok && started.error.code, "BUILD_FAILED", "개발 기록을 하나 남긴다");
  write(path.join(workspace, "src", "main", "webapp", "META-INF", "context.xml"), contextXml(PROD_DNS_HOST, "PROD1"));
  const fingerprint = databaseFingerprint({ host: PROD_DNS_HOST, port: 1521, sid: "PROD1" });
  write(path.join(otrHome, "prod-fingerprints.json"), JSON.stringify({ schemaVersion: 1, prodFingerprints: [fingerprint], invalid: false }));
  const synced = await envelopeOf(otrHome, {}, "sync", "--workspace", workspace);
  assert.equal(!synced.ok && synced.error.code, "PROD_DB_BLOCKED");
  assert.equal(JSON.stringify(synced).includes(PROD_DNS_HOST), false);

  // 지난 기동에 따로 지정한 개발 파일이 기록에 있어도, 지금 작업트리 기본 위치가 운영이면 막는다. 반대도 같다.
  const explicit = path.join(workspace, "dev-context.xml");
  write(explicit, contextXml(TEAM_ALLOWLIST.allowedDevDatabases[0]!.host, TEAM_ALLOWLIST.allowedDevDatabases[0]!.sid));
  const launchFile = instancePaths(otrHome, workspaceId(workspace)).launchFile;
  write(launchFile, JSON.stringify({ javaExe: "java.exe", contextXml: explicit }));
  const withRecorded = await envelopeOf(otrHome, {}, "sync", "--workspace", workspace);
  assert.equal(!withRecorded.ok && withRecorded.error.code, "PROD_DB_BLOCKED", "기본 위치를 빼먹지 않는다");
  write(path.join(workspace, "src", "main", "webapp", "META-INF", "context.xml"), fs.readFileSync(explicit));
  write(explicit, contextXml(PROD_DNS_HOST, "PROD1"));
  const recordedProd = await envelopeOf(otrHome, {}, "sync", "--workspace", workspace);
  assert.equal(!recordedProd.ok && recordedProd.error.code, "PROD_DB_BLOCKED", "기록된 지정 파일도 검사한다");
});

test("CLI를 직접 불러도 플러그인이 남긴 지문 파일로 운영 대상을 막는다(예전 팀 파일에 섞여 있어도)", async () => {
  const overlapping = { ...TEAM_ALLOWLIST, allowedDevDatabases: [{ name: "섞임", type: "oracle", host: PROD_DNS_HOST, port: 1521, sid: "PROD1" }] };
  const { otrHome } = teamMachine("prod-fingerprint-file", overlapping, false);
  const workspace = fakeErp("prod-fingerprint-file", contextXml(PROD_DNS_HOST, "PROD1"));
  const file = path.join(otrHome, "prod-fingerprints.json");
  const fingerprint = databaseFingerprint({ host: PROD_DNS_HOST, port: 1521, sid: "PROD1" });

  write(file, JSON.stringify({ schemaVersion: 1, prodFingerprints: [fingerprint], invalid: false }));
  for (const command of ["doctor", "start"]) {
    const blocked = await envelopeOf(otrHome, TOOL_SETTINGS, command, "--workspace", workspace);
    assert.equal(!blocked.ok && blocked.error.code, "PROD_DB_BLOCKED", command);
  }
  const pending = path.join(otrHome, "prod-fingerprints.pending");
  write(file, JSON.stringify({ schemaVersion: 1, prodFingerprints: [], invalid: false }));
  write(pending, "");
  const stale = await envelopeOf(otrHome, TOOL_SETTINGS, "doctor", "--workspace", workspace);
  assert.equal(!stale.ok && stale.error.code, "CONFIG_INVALID", "갱신 중 표시가 남았으면 이전 지문을 믿지 않는다");
  fs.rmSync(pending);
  write(file, JSON.stringify({ schemaVersion: 1, prodFingerprints: [], invalid: true }));
  const invalid = await envelopeOf(otrHome, TOOL_SETTINGS, "start", "--workspace", workspace);
  assert.equal(!invalid.ok && invalid.error.code, "CONFIG_INVALID", "운영 목록 형식이 틀렸다고 남았으면 판정하지 않는다");
  write(file, "{");
  const broken = await envelopeOf(otrHome, {}, "doctor", "--workspace", workspace);
  assert.equal(!broken.ok && broken.error.code, "CONFIG_INVALID");
  assert.equal(fs.existsSync(path.join(otrHome, "instances")), false);
  fs.rmSync(file);
  const withoutFile = await envelopeOf(otrHome, {}, "doctor", "--workspace", workspace);
  assert.ok(withoutFile.ok, "지문 파일이 없으면 doctor는 막지 않고(운영 DB를 알아볼 기준이 없음) 알린다");
  assert.ok(withoutFile.warnings?.some((warning) => warning.startsWith("운영 DB 접속이 비어 있어")));
  const direct = await envelopeOf(otrHome, TOOL_SETTINGS, "start", "--workspace", workspace);
  assert.equal(!direct.ok && direct.error.code, "CONFIG_MISSING", "기준이 없으면 CLI 직접 start는 막는다");
});

/** JVM 없이 운영 실행 중 기록을 만든다. 실제 운영 기동은 이 테스트 범위 밖이다. */
function markProd(otrHome: string, workspace: string): void {
  const file = instancePaths(otrHome, workspaceId(workspace)).stateFile;
  const state = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(file, JSON.stringify({ ...state, dbMode: "prod" }));
}

test("일반 실행에서도 운영 지문과 맞는 대상은 예전 개발 목록에 있어도 막는다", async () => {
  const { otrHome } = teamMachine("prod-fingerprint", TEAM_ALLOWLIST, false);
  const workspace = fakeErp("prod-fingerprint", contextXml(PROD_DNS_HOST, "PROD1"));
  const devLines = `겹침=${PROD_DNS_HOST}:1521:prod1`;
  const fingerprint = databaseFingerprint({ host: PROD_DNS_HOST.toUpperCase(), port: 1521, sid: "PROD1" });
  const withoutFingerprint = await envelopeOf(otrHome, { OTR_DEV_DATABASES: devLines }, "doctor", "--workspace", workspace);
  assert.ok(withoutFingerprint.ok, "지문이 없으면 막을 기준이 없다(doctor는 알리기만 한다)");
  for (const command of ["doctor", "start"]) {
    const blocked = await envelopeOf(
      otrHome,
      { ...TOOL_SETTINGS, OTR_DEV_DATABASES: devLines, OTR_PROD_FINGERPRINTS: fingerprint },
      command,
      "--workspace",
      workspace,
    );
    assert.equal(!blocked.ok && blocked.error.code, "PROD_DB_BLOCKED", command);
    assert.equal(JSON.stringify(blocked).includes(PROD_DNS_HOST), false);
  }
  const malformed = await envelopeOf(otrHome, { ...TOOL_SETTINGS, OTR_PROD_FINGERPRINTS: "zz" }, "start", "--workspace", workspace);
  assert.equal(!malformed.ok && malformed.error.code, "CONFIG_INVALID");
  assert.equal(fs.existsSync(path.join(otrHome, "instances")), false);
});

test("운영 모드 인스턴스는 운영 허용 없이 sync·restart를 막고 stop은 허용한다", async () => {
  const { otrHome } = teamMachine("prod-instance", TEAM_ALLOWLIST);
  const workspace = fakeErp("prod-instance", contextXml(PROD_DNS_HOST, "PROD1"));
  const prodEnv = { ...TOOL_SETTINGS, OTR_PROD_DATABASES: PROD_LINES };
  const started = await envelopeOf(otrHome, prodEnv, "start", "--workspace", workspace, "--allow-prod");
  assert.equal(!started.ok && started.error.code, "BUILD_FAILED");
  markProd(otrHome, workspace);
  const status = await envelopeOf(otrHome, {}, "status", "--workspace", workspace);
  assert.ok(status.ok && "instance" in status.data && status.data.instance?.dbMode === "prod");

  const synced = await envelopeOf(otrHome, prodEnv, "sync", "--workspace", workspace);
  assert.equal(!synced.ok && synced.error.code, "PROD_MODE_REQUIRED");
  const restarted = await envelopeOf(otrHome, prodEnv, "restart", "--workspace", workspace, "--no-build");
  assert.equal(!restarted.ok && restarted.error.code, "PROD_MODE_REQUIRED");
  const otherInstance = await envelopeOf(
    otrHome,
    prodEnv,
    "restart",
    "--workspace",
    workspace,
    "--no-build",
    "--allow-prod",
    "--instance",
    "00000000-0000-4000-8000-000000000000",
  );
  assert.equal(!otherInstance.ok && otherInstance.error.code, "INSTANCE_CHANGED", "확인한 인스턴스가 아니면 끄기 전에 멈춘다");
  assert.deepEqual(
    [readState(otrHome, workspaceId(workspace))?.status, readState(otrHome, workspaceId(workspace))?.dbMode],
    ["failed", "prod"],
    "막힌 명령은 상태를 바꾸지 않는다",
  );

  const stopped = await envelopeOf(otrHome, {}, "stop", "--workspace", workspace);
  assert.ok(stopped.ok, JSON.stringify(stopped));
  const uuid = readState(otrHome, workspaceId(workspace))!.instanceUuid;
  const afterStop = await envelopeOf(otrHome, prodEnv, "restart", "--workspace", workspace, "--no-build", "--allow-prod", "--instance", uuid);
  assert.equal(!afterStop.ok && afterStop.error.code, "INSTANCE_CHANGED", "확인한 뒤 먼저 중지됐으면 오래된 재시작은 다시 띄우지 않는다");
  assert.deepEqual([readState(otrHome, workspaceId(workspace))?.status, readState(otrHome, workspaceId(workspace))?.dbMode], ["stopped", "dev"]);
});

test("운영 기동은 운영 접속에 이름이 있는 Resource만 운영으로 바꾸고 나머지는 개발 그대로 기록하며, 이름이 맞는 것이 없으면 막는다", async () => {
  const { otrHome } = teamMachine("prod-mixed", TEAM_ALLOWLIST);
  const factory = contextXml(DEV_HOST, "dev").slice("<Context>".length, -"</Context>".length).replace('name="HYPERTEXERP"', 'name="FACTORY"');
  const mixed = `<Context>${contextXml(DEV_HOST, "DEV").slice("<Context>".length, -"</Context>".length)}${factory}</Context>`;
  const workspace = fakeErp("prod-mixed", mixed);
  const env = { ...TOOL_SETTINGS, OTR_PROD_DATABASES: PROD_LINES };
  const started = await envelopeOf(otrHome, env, "start", "--workspace", workspace, "--allow-prod");
  assert.equal(!started.ok && started.error.code, "BUILD_FAILED", "막지 않고 빌드까지 갔다");
  assert.deepEqual(readState(otrHome, workspaceId(workspace))?.dbSummary, [
    { name: "HYPERTEXERP", source: "context.xml", target: "PROD ***:1521/prod1" },
    { name: "FACTORY", source: "context.xml", target: "DEV ***:1521/dev" },
  ]);
  const none = fakeErp("prod-none", `<Context>${factory}</Context>`);
  const refused = await envelopeOf(otrHome, env, "start", "--workspace", none, "--allow-prod");
  assert.deepEqual([!refused.ok && refused.error.code, !refused.ok && refused.error.details?.kind], ["CONFIG_INVALID", "prod"], "0건 일치는 막는다");
  // 에이전트·CLI 직접 실행에는 운영 접속(비밀번호 포함)이 없어 운영으로 띄울 수 없다.
  const agent = await envelopeOf(otrHome, TOOL_SETTINGS, "start", "--workspace", workspace, "--allow-prod");
  assert.deepEqual([!agent.ok && agent.error.code, !agent.ok && agent.error.details?.kind], ["CONFIG_MISSING", "prod"]);
});

test("호스트가 이름·SID 안에 붙은 같은 가짜 입력이 doctor 성공·실패, start 오류, state.json, 경고, 패널 어디에도 남지 않는다", async () => {
  const host = "fakedbhost01";
  const seen = (value: unknown) => JSON.stringify(value).toLowerCase().includes(host);
  const allowlist = { schemaVersion: 1, allowedDevDatabases: [{ name: `${host}-dept`, type: "oracle", host, port: 1521, sid: `${host}x` }] };
  const { otrHome } = teamMachine("mask-everywhere", allowlist);

  const workspace = fakeErp("mask-everywhere", contextXml(host, `${host}x`));
  const doctored = await envelopeOf(otrHome, TOOL_SETTINGS, "doctor", "--workspace", workspace);
  assert.ok(doctored.ok, JSON.stringify(doctored));
  assert.equal(seen(doctored), false, `doctor 성공: ${JSON.stringify(doctored)}`);
  assert.equal(seen(environmentView((doctored.data as DoctorData).environment)), false, "패널 실행 환경 카드");

  publishProd(otrHome, [{ host, port: 1521, sid: `${host}x` }]);
  const refused = await envelopeOf(otrHome, TOOL_SETTINGS, "doctor", "--workspace", workspace);
  assert.equal(!refused.ok && refused.error.code, "PROD_DB_BLOCKED");
  assert.equal(seen(refused), false, `doctor 실패(환경 요약 포함): ${JSON.stringify(refused)}`);
  publishProd(otrHome, PROD_TARGETS);

  const started = await envelopeOf(otrHome, TOOL_SETTINGS, "start", "--workspace", workspace);
  assert.equal(!started.ok && started.error.code, "BUILD_FAILED");
  assert.equal(seen(started), false, `start 오류: ${JSON.stringify(started)}`);
  const stateFile = instancePaths(otrHome, workspaceId(workspace)).stateFile;
  assert.equal(fs.readFileSync(stateFile, "utf8").toLowerCase().includes(host), false, "state.json");

  // 준비 확인의 JNDI 실패(오류)와 보조 JNDI 실패(경고)는 원래 이름으로 조립되고, 마지막 관문 redact가 가린다.
  // 자유 문장의 호스트는 단어 경계 단위로 가린다. 다른 단어에 붙은 경우는 README의 남은 위험이다(owner 결정).
  const findings = analyzeLogs(
    `NameNotFoundException: Name [jdbc/${host}] is not bound\nNamingException: sub/${host} lookup\n`,
    { primary: `jdbc/${host}`, secondary: [`sub/${host}`] },
  );
  setMaskedValues({ hosts: [host] });
  try {
    assert.equal(findings.fatal?.code, "JNDI_FAILED");
    assert.equal(seen(redact(findings.fatal!.message)), false, "기동 오류 메시지");
    assert.equal(seen(redactEnvelope({ ok: true, warnings: findings.degraded }, [])), false, "기동 경고");
  } finally {
    setMaskedValues({ hosts: [], secrets: [] });
  }
});

function dcodeWebXml(
  configParam = "<init-param><param-name>config</param-name><param-value>D:/legacy-dcode/WEB-INF/</param-value></init-param>",
): string {
  return `<web-app><filter><filter-name>FrameworkFilter</filter-name><filter-class>com.sfw.context.FrameworkFilter</filter-class>${configParam}</filter></web-app>`;
}

function dcodeSfwConf(options: { udConnections?: string; variables?: string } = {}): string {
  const ud =
    options.udConnections ??
    `<ud_connections><conn id="MSSQL_TEST" url="jdbc:sqlserver://mssql-dev.fake.example:1433;databaseName=test"/></ud_connections>`;
  const variables =
    options.variables ??
    `<variables>
      <variable id="WORK_DIR"><![CDATA[D:/legacy-dcode/WEB-INF/xfw/]]></variable>
      <variable id="SERVER_DIR"><![CDATA[D:/legacy-dcode]]></variable>
      <variable id="SERVER_DOC_DIR"><![CDATA[D:/legacy-dcode]]></variable>
      <variable id="ATTCH_DIR"><![CDATA[D:/legacy-dcode]]></variable>
      <variable id="REPORT_DIR"><![CDATA[D:/legacy-dcode/report/]]></variable>
      <variable id="UPLOAD_DIR"><![CDATA[D:/legacy-dcode/upload/]]></variable>
    </variables>`;
  return `<config><ws_connections><conn id="HYPERTEXERP" default="true"/></ws_connections>${ud}${variables}</config>`;
}

function fakeDcode(
  name: string,
  options: { context?: string | null; webXml?: string; sfwConf?: string } = {},
): string {
  const dir = path.join(tmp, name);
  const webapp = path.join(dir, "src", "main", "webapp");
  write(path.join(dir, "settings.gradle"), "rootProject.name = 'erp-dcode'\n");
  write(path.join(dir, "gradle/wrapper/gradle-wrapper.jar"));
  write(path.join(webapp, "WEB-INF/web.xml"), options.webXml ?? dcodeWebXml());
  write(path.join(webapp, "index.jsp"), "v1");
  write(path.join(webapp, "WEB-INF/config/sfw_conf.xml"), options.sfwConf ?? dcodeSfwConf());
  const context = options.context === undefined ? contextXml(DEV_HOST, "DEV") : options.context;
  if (context !== null) write(path.join(webapp, "META-INF/context.xml"), context);
  return dir;
}

const DCODE_SETTINGS = { ...TOOL_SETTINGS, OTR_SETTINGS_PROJECT: "erp-dcode" };

test("erp-dcode doctor는 MSSQL_TEST에 DB_UNVERIFIED(sfw_conf.xml)를 싣고 인스턴스 파일을 만들지 않는다", async () => {
  const { otrHome } = teamMachine("dcode-doctor-ok", null);
  const workspace = fakeDcode("dcode-doctor-ok");
  const doctor = await envelopeOf(otrHome, DCODE_SETTINGS, "doctor", "--workspace", workspace);
  assert.ok(doctor.ok, JSON.stringify(doctor));
  const data = doctor.data as DoctorData;
  assert.equal(data.erpType, "erp-dcode");
  assert.deepEqual(data.contextResources, ["HYPERTEXERP"]);
  assert.deepEqual(data.dbNotices, [{ code: "DB_UNVERIFIED", name: "MSSQL_TEST", source: "sfw_conf.xml" }]);
  assert.deepEqual(data.dbSummary, [
    { name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" },
    { name: "MSSQL_TEST", source: "sfw_conf.xml", target: "DEV 판정 불가" },
  ]);
  assert.deepEqual(
    data.checks.find((check) => check.name === "dcode-config"),
    { name: "dcode-config", ok: true, detail: "WEB-INF/web.xml(1곳) · sfw_conf.xml(6곳) 경로 치환 대상 확인" },
  );
  assert.ok(data.checks.every((check) => check.ok));
  assert.equal(fs.existsSync(path.join(otrHome, "instances")), false, "doctor는 인스턴스 폴더를 만들지 않는다");

  const maskedHosts = ["mssqlfake", "mssqlappfake", "mssqlbracefake", "mssqlaliasfake", "mssqlcommentfake"];
  const maskedWorkspace = fakeDcode("dcode-doc-mssql-mask", {
    context: `<Context>
      <Resource name="HYPERTEXERP" auth="Container" type="javax.sql.DataSource" driverClassName="oracle.jdbc.driver.OracleDriver" url="jdbc:oracle:thin:@${DEV_HOST}:1521:DEV" username="fake-u" password="fake-password"/>
      <!-- <Resource name="OLD_COMMENT" url="jdbc:sqlserver://mssqlcommentfake" /> -->
    </Context>`,
    sfwConf: dcodeSfwConf({
      udConnections: `<ud_connections>
        <conn id="mssqlfake_TEST" url="jdbc:sqlserver://mssqlfake:1433;databaseName=test"/>
        <conn id="mssqlappfake_APP" url="jdbc:sqlserver://;applicationName=My App;serverName=mssqlappfake;databaseName=DEV"/>
        <conn id="mssqlbracefake_BRACE" url="jdbc:sqlserver://;serverName={mssqlbracefake};databaseName=DEV"/>
        <conn id="mssqlaliasfake_ALIAS" url="jdbc:sqlserver://;applicationName={a;b};server={mssqlaliasfake\\INST:1433};databaseName=DEV"/>
        <conn id="mssqlcommentfake_REF" url="jdbc:sqlserver://localhost:1433;databaseName=local"/>
      </ud_connections>`,
    }),
  });
  const maskedRes = await envelopeOf(otrHome, DCODE_SETTINGS, "doctor", "--workspace", maskedWorkspace);
  assert.ok(maskedRes.ok && "checks" in maskedRes.data, JSON.stringify(maskedRes));
  assert.deepEqual(maskedRes.data.contextResources, ["HYPERTEXERP"]);
  const rawMasked = JSON.stringify(maskedRes).toLowerCase();
  for (const host of maskedHosts) {
    assert.equal(rawMasked.includes(host), false, `${host} in ${rawMasked}`);
  }
  assert.deepEqual(
    maskedRes.data.dbNotices,
    maskedHosts.map(() => ({ code: "DB_UNVERIFIED", name: "***", source: "sfw_conf.xml" })),
  );
  assert.deepEqual(maskedRes.data.dbSummary, [
    { name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" },
    ...maskedHosts.map(() => ({ name: "***", source: "sfw_conf.xml", target: "DEV 판정 불가" })),
  ]);
});

test("erp-dcode 설정 치환 대상이 빠지거나 중복되면 doctor·start가 RENDER_FAILED로 막고 안전한 details를 싣는다", async () => {
  const assertDoctorRenderDetails = (details: Record<string, unknown> | undefined, expectedRender: Record<string, unknown>) => {
    assert.ok(details !== undefined);
    assert.deepEqual(Object.keys(details).sort(), [...Object.keys(expectedRender), "contextResources", "environment"].sort());
    const { environment, contextResources, ...renderFields } = details;
    assert.deepEqual(renderFields, expectedRender);
    assert.ok(isDoctorEnvironment(environment), JSON.stringify(details));
    assert.deepEqual(contextResources, ["HYPERTEXERP"]);
  };
  const { otrHome } = teamMachine("dcode-render-fail", null);

  const missingWeb = fakeDcode("dcode-missing-web", { webXml: dcodeWebXml("") });
  const r1 = await envelopeOf(otrHome, DCODE_SETTINGS, "doctor", "--workspace", missingWeb);
  assert.ok(!r1.ok);
  assert.equal(r1.error.code, "RENDER_FAILED");
  assertDoctorRenderDetails(r1.error.details, {
    file: "WEB-INF/web.xml",
    items: ["FrameworkFilter.config"],
    missing: ["FrameworkFilter.config"],
  });

  const duplicatedWeb = fakeDcode("dcode-dup-web", {
    webXml: dcodeWebXml(
      "<init-param><param-name>config</param-name><param-value>D:/a/</param-value></init-param><init-param><param-name>config</param-name><param-value>D:/b/</param-value></init-param>",
    ),
  });
  const r2 = await envelopeOf(otrHome, DCODE_SETTINGS, "doctor", "--workspace", duplicatedWeb);
  assert.ok(!r2.ok);
  assert.equal(r2.error.code, "RENDER_FAILED");
  assertDoctorRenderDetails(r2.error.details, {
    file: "WEB-INF/web.xml",
    items: ["FrameworkFilter.config"],
    duplicated: ["FrameworkFilter.config"],
  });

  const brokenSfw = fakeDcode("dcode-broken-sfw", {
    sfwConf: dcodeSfwConf({
      variables: `<variables>
        <variable id="SERVER_DIR"><![CDATA[D:/legacy-dcode]]></variable>
        <variable id="SERVER_DOC_DIR"><![CDATA[D:/legacy-dcode]]></variable>
        <variable id="ATTCH_DIR"><![CDATA[D:/legacy-dcode]]></variable>
        <variable id="REPORT_DIR"><![CDATA[D:/legacy-dcode/report/]]></variable>
        <variable id="UPLOAD_DIR"><![CDATA[D:/legacy-dcode/upload/]]></variable>
        <variable id="UPLOAD_DIR"><![CDATA[D:/legacy-dcode/upload2/]]></variable>
      </variables>`,
    }),
  });
  const expectedBrokenSfw = {
    file: "WEB-INF/config/sfw_conf.xml",
    items: ["WORK_DIR", "UPLOAD_DIR"],
    missing: ["WORK_DIR"],
    duplicated: ["UPLOAD_DIR"],
  };
  const r3 = await envelopeOf(otrHome, DCODE_SETTINGS, "doctor", "--workspace", brokenSfw);
  assert.ok(!r3.ok);
  assert.equal(r3.error.code, "RENDER_FAILED");
  assertDoctorRenderDetails(r3.error.details, expectedBrokenSfw);

  const startFail = await envelopeOf(otrHome, DCODE_SETTINGS, "start", "--workspace", brokenSfw);
  assert.ok(!startFail.ok);
  assert.equal(startFail.error.code, "RENDER_FAILED");
  assert.deepEqual(startFail.error.details, expectedBrokenSfw);
  assert.equal(fs.existsSync(path.join(otrHome, "instances")), false, "깨진 설정이면 인스턴스를 만들지 않는다");

  const nestedWeb = fakeDcode("dcode-nested-web", {
    webXml: `<?xml version="1.0" encoding="UTF-8"?>
<web-app>
  <unused><filter><filter-class>com.sfw.context.FrameworkFilter</filter-class><init-param><param-name>config</param-name><param-value>D:/legacy/</param-value></init-param></filter></unused>
</web-app>`,
  });
  const nestedWebRes = await envelopeOf(otrHome, DCODE_SETTINGS, "doctor", "--workspace", nestedWeb);
  assert.ok(!nestedWebRes.ok);
  assert.equal(nestedWebRes.error.code, "RENDER_FAILED");
  assertDoctorRenderDetails(nestedWebRes.error.details, {
    file: "WEB-INF/web.xml",
    items: ["FrameworkFilter.config"],
    missing: ["FrameworkFilter.config"],
  });

  const nestedSfw = fakeDcode("dcode-nested-sfw", {
    sfwConf: dcodeSfwConf({
      variables: `<other><variables>
        <variable id="WORK_DIR"><![CDATA[D:/legacy-dcode/xfw/]]></variable>
        <variable id="SERVER_DIR"><![CDATA[D:/legacy-dcode]]></variable>
        <variable id="SERVER_DOC_DIR"><![CDATA[D:/legacy-dcode]]></variable>
        <variable id="ATTCH_DIR"><![CDATA[D:/legacy-dcode]]></variable>
        <variable id="REPORT_DIR"><![CDATA[D:/legacy-dcode/report/]]></variable>
        <variable id="UPLOAD_DIR"><![CDATA[D:/legacy-dcode/upload/]]></variable>
      </variables></other>`,
    }),
  });
  const nestedSfwRes = await envelopeOf(otrHome, DCODE_SETTINGS, "doctor", "--workspace", nestedSfw);
  assert.ok(!nestedSfwRes.ok);
  assert.equal(nestedSfwRes.error.code, "RENDER_FAILED");
  assertDoctorRenderDetails(nestedSfwRes.error.details, {
    file: "WEB-INF/config/sfw_conf.xml",
    items: ["WORK_DIR", "SERVER_DIR", "SERVER_DOC_DIR", "ATTCH_DIR", "REPORT_DIR", "UPLOAD_DIR"],
    missing: ["WORK_DIR", "SERVER_DIR", "SERVER_DOC_DIR", "ATTCH_DIR", "REPORT_DIR", "UPLOAD_DIR"],
  });
});

test("erp-dcode sync·staging은 web.xml과 sfw_conf.xml의 7개 경로를 인스턴스 경로로 치환하고 원본을 건드리지 않는다", async () => {
  const { otrHome } = teamMachine("dcode-sync", null);
  const workspace = fakeDcode("dcode-sync");
  const srcWebXml = path.join(workspace, "src/main/webapp/WEB-INF/web.xml");
  const srcSfwConf = path.join(workspace, "src/main/webapp/WEB-INF/config/sfw_conf.xml");
  const originalWebXml = fs.readFileSync(srcWebXml);
  const originalSfwConf = fs.readFileSync(srcSfwConf);

  const started = await envelopeOf(otrHome, DCODE_SETTINGS, "start", "--workspace", workspace);
  assert.equal(!started.ok && started.error.code, "BUILD_FAILED");
  const { app } = instancePaths(otrHome, workspaceId(workspace));
  const appPosix = app.replaceAll("\\", "/").replace(/\/+$/, "");

  const first = await envelopeOf(otrHome, DCODE_SETTINGS, "sync", "--workspace", workspace);
  assert.ok(first.ok, JSON.stringify(first));
  assert.ok("copied" in first.data && first.data.copied === 3, `index.jsp + web.xml + sfw_conf.xml: ${JSON.stringify(first.data)}`);

  const deployedWebXmlPath = path.join(app, "WEB-INF/web.xml");
  const deployedSfwConfPath = path.join(app, "WEB-INF/config/sfw_conf.xml");
  const renderedWebXml = fs.readFileSync(deployedWebXmlPath, "utf8");
  const renderedSfwConf = fs.readFileSync(deployedSfwConfPath, "utf8");

  assert.ok(renderedWebXml.includes(`<param-value>${appPosix}/WEB-INF/</param-value>`), renderedWebXml);
  assert.equal(renderedWebXml.includes("D:/legacy-dcode"), false);
  for (const expected of [
    `<variable id="WORK_DIR"><![CDATA[${appPosix}/WEB-INF/xfw/]]></variable>`,
    `<variable id="SERVER_DIR"><![CDATA[${appPosix}]]></variable>`,
    `<variable id="SERVER_DOC_DIR"><![CDATA[${appPosix}]]></variable>`,
    `<variable id="ATTCH_DIR"><![CDATA[${appPosix}]]></variable>`,
    `<variable id="REPORT_DIR"><![CDATA[${appPosix}/report/]]></variable>`,
    `<variable id="UPLOAD_DIR"><![CDATA[${appPosix}/upload/]]></variable>`,
  ]) {
    assert.ok(renderedSfwConf.includes(expected), `${expected}\n---\n${renderedSfwConf}`);
  }
  assert.equal(renderedSfwConf.includes("D:/legacy-dcode"), false);
  assert.ok(fs.readFileSync(srcWebXml).equals(originalWebXml), "원본 web.xml은 바이트 단위로 그대로다");
  assert.ok(fs.readFileSync(srcSfwConf).equals(originalSfwConf), "원본 sfw_conf.xml은 바이트 단위로 그대로다");

  write(path.join(workspace, "src/main/webapp/index.jsp"), "v2 changed");
  const second = await envelopeOf(otrHome, DCODE_SETTINGS, "sync", "--workspace", workspace);
  assert.ok(second.ok, JSON.stringify(second));
  assert.ok("copied" in second.data && second.data.copied === 1, JSON.stringify(second.data));
  assert.equal(fs.readFileSync(path.join(app, "index.jsp"), "utf8"), "v2 changed");
  assert.equal(fs.readFileSync(deployedWebXmlPath, "utf8"), renderedWebXml);
  assert.equal(fs.readFileSync(deployedSfwConfPath, "utf8"), renderedSfwConf);

  write(path.join(workspace, "src/main/webapp/index.jsp"), "v3 broken");
  write(srcWebXml, dcodeWebXml(""));
  const blocked = await envelopeOf(otrHome, DCODE_SETTINGS, "sync", "--workspace", workspace);
  assert.ok(!blocked.ok);
  assert.equal(blocked.error.code, "RENDER_FAILED");
  assert.deepEqual(blocked.error.details, {
    file: "WEB-INF/web.xml",
    items: ["FrameworkFilter.config"],
    missing: ["FrameworkFilter.config"],
  });
  assert.equal(fs.readFileSync(path.join(app, "index.jsp"), "utf8"), "v2 changed");
  assert.equal(fs.readFileSync(deployedWebXmlPath, "utf8"), renderedWebXml);
  assert.equal(fs.readFileSync(deployedSfwConfPath, "utf8"), renderedSfwConf);

  const stagedWorkspace = fakeDcode("dcode-stage");
  fs.mkdirSync(path.join(stagedWorkspace, "build", "classes", "java", "main"), { recursive: true });
  const tomcat = path.join(tmp, "dcode-stage-tomcat");
  for (const file of ["bin/bootstrap.jar", "bin/tomcat-juli.jar", "conf/catalina.properties", "conf/catalina.policy", "conf/logging.properties", "conf/web.xml"]) {
    write(path.join(tomcat, file));
  }
  const stageStart = await envelopeOf(
    otrHome,
    { ...DCODE_SETTINGS, OTR_TOMCAT_HOME: tomcat },
    "start",
    "--workspace",
    stagedWorkspace,
    "--no-build",
  );
  assert.equal(!stageStart.ok && stageStart.error.code, "JVM_EXITED", JSON.stringify(stageStart));
  const stagedApp = instancePaths(otrHome, workspaceId(stagedWorkspace)).app;
  const stagedAppPosix = stagedApp.replaceAll("\\", "/").replace(/\/+$/, "");
  assert.ok(fs.readFileSync(path.join(stagedApp, "WEB-INF/web.xml"), "utf8").includes(`<param-value>${stagedAppPosix}/WEB-INF/</param-value>`));
  assert.ok(
    fs.readFileSync(path.join(stagedApp, "WEB-INF/config/sfw_conf.xml"), "utf8").includes(`<variable id="WORK_DIR"><![CDATA[${stagedAppPosix}/WEB-INF/xfw/]]></variable>`),
  );
});

test("erp-dcode는 다른 프로젝트 운영 지문으로도 PROD_DB_BLOCKED를 막고, 운영 기동에서는 일치 Resource만 PROD로 바꾼다", async () => {
  const { otrHome } = teamMachine("dcode-prod", null);
  const blockedWorkspace = fakeDcode("dcode-prod-blocked", { context: contextXml(PROD_DNS_HOST, "PROD1") });
  const docBlocked = await envelopeOf(otrHome, DCODE_SETTINGS, "doctor", "--workspace", blockedWorkspace);
  assert.equal(!docBlocked.ok && docBlocked.error.code, "PROD_DB_BLOCKED");
  const startBlocked = await envelopeOf(otrHome, DCODE_SETTINGS, "start", "--workspace", blockedWorkspace);
  assert.equal(!startBlocked.ok && startBlocked.error.code, "PROD_DB_BLOCKED");
  assert.equal(fs.existsSync(path.join(otrHome, "instances")), false);

  const factory = contextXml(DEV_HOST, "dev").slice("<Context>".length, -"</Context>".length).replace('name="HYPERTEXERP"', 'name="FACTORY"');
  const mixed = `<Context>${contextXml(DEV_HOST, "DEV").slice("<Context>".length, -"</Context>".length)}${factory}</Context>`;
  const prodWorkspace = fakeDcode("dcode-prod-mixed", { context: mixed });
  const contextFile = path.join(prodWorkspace, "src/main/webapp/META-INF/context.xml");
  const originalContext = fs.readFileSync(contextFile, "utf8");

  const prodLaunch = await envelopeOf(
    otrHome,
    { ...DCODE_SETTINGS, OTR_PROD_DATABASES: PROD_LINES },
    "start",
    "--workspace",
    prodWorkspace,
    "--allow-prod",
  );
  assert.equal(!prodLaunch.ok && prodLaunch.error.code, "BUILD_FAILED", "DB 가드와 dcode 설정 치환 검증을 통과해 빌드까지 갔다");
  assert.deepEqual(readState(otrHome, workspaceId(prodWorkspace))?.dbSummary, [
    { name: "HYPERTEXERP", source: "context.xml", target: "PROD ***:1521/prod1" },
    { name: "FACTORY", source: "context.xml", target: "DEV ***:1521/dev" },
    { name: "MSSQL_TEST", source: "sfw_conf.xml", target: "DEV 판정 불가" },
  ]);
  assert.equal(fs.readFileSync(contextFile, "utf8"), originalContext, "작업트리 context.xml은 바꾸지 않는다");
  const serialized = JSON.stringify([prodLaunch, readState(otrHome, workspaceId(prodWorkspace))]);
  for (const secret of [PROD_DNS_HOST, PROD_USER, PROD_PASSWORD]) assert.equal(serialized.includes(secret), false, secret);
});

function fakeProjectWorkspace(erpType: ErpType, name: string): string {
  if (erpType === "erp-dcode") return fakeDcode(name);
  const dir = fakeErp(name);
  if (erpType === "erp-ggfac") write(path.join(dir, "settings.gradle"), "rootProject.name = 'erp-ggfac'\n");
  return dir;
}

async function findFreePortOrNull(first: number, last: number): Promise<number | null> {
  for (let port = first; port <= last; port++) {
    if (await isPortFree(port)) return port;
  }
  return null;
}

async function findFreePortDesc(first: number, last: number): Promise<number> {
  for (let port = last; port >= first; port--) {
    if (await isPortFree(port)) return port;
  }
  throw new Error(`테스트용 빈 포트가 ${first}~${last} 대역에 없습니다.`);
}

const EXPECTED_HTTP_BANDS: Readonly<Record<ErpType, readonly [number, number]>> = {
  "erp-gg": [18080, 18109],
  "erp-ggfac": [18110, 18139],
  "erp-dcode": [18140, 18169],
};

test("start는 erp-gg·erp-ggfac·erp-dcode에 각 프로젝트 HTTP 대역 포트와 URL을 state.json에 기록한다", async () => {
  const { otrHome } = teamMachine("port-bands-start", null);
  for (const erpType of ["erp-gg", "erp-ggfac", "erp-dcode"] as const) {
    const [first, last] = EXPECTED_HTTP_BANDS[erpType];
    const workspace = fakeProjectWorkspace(erpType, `port-band-start-${erpType}`);
    const started = await envelopeOf(
      otrHome,
      { ...TOOL_SETTINGS, OTR_SETTINGS_PROJECT: erpType },
      "start",
      "--workspace",
      workspace,
    );
    assert.equal(!started.ok && started.error.code, "BUILD_FAILED", `${erpType}: ${JSON.stringify(started)}`);
    const state = readState(otrHome, workspaceId(workspace));
    assert.ok(state !== null && isInstanceState(state), erpType);
    assert.equal(state.erpType, erpType);
    assert.ok(state.ports.http >= first && state.ports.http <= last, `${erpType}: ${state.ports.http} not in ${first}~${last}`);
    assert.equal(state.url, `http://127.0.0.1:${state.ports.http}/hypertexERP/`, erpType);
  }
});

test("구버전 state.json에 18080 대역 포트가 남은 erp-ggfac·erp-dcode는 start·restart 시 자기 대역으로 이관하고 URL을 갱신한다", async () => {
  for (const erpType of ["erp-ggfac", "erp-dcode"] as const) {
    const [first, last] = EXPECTED_HTTP_BANDS[erpType];
    const otherBand = erpType === "erp-ggfac" ? EXPECTED_HTTP_BANDS["erp-dcode"] : EXPECTED_HTTP_BANDS["erp-ggfac"];
    const freeOutOfBand =
      (await findFreePortOrNull(18080, 18109)) ??
      (await findFreePortOrNull(otherBand[0], otherBand[1])) ??
      (await findFreePortOrNull(18170, 18179));
    const legacyPorts = freeOutOfBand === null || freeOutOfBand === 18080 ? [18080] : [18080, freeOutOfBand];
    const env = { ...TOOL_SETTINGS, OTR_SETTINGS_PROJECT: erpType };
    for (const command of ["start", "restart"] as const) {
      for (const legacyPort of legacyPorts) {
        const label = `${erpType}-${command}-${legacyPort}`;
        const { otrHome } = teamMachine(`port-migrate-${label}`, null);
        const workspace = fakeProjectWorkspace(erpType, `port-migrate-${label}`);
        const id = workspaceId(workspace);
        const seeded = await envelopeOf(otrHome, env, "start", "--workspace", workspace);
        assert.equal(!seeded.ok && seeded.error.code, "BUILD_FAILED", label);
        const previous = readState(otrHome, id);
        assert.ok(previous !== null);
        writeState(otrHome, {
          ...previous,
          status: "stopped",
          phase: "idle",
          pid: null,
          ports: { ...previous.ports, http: legacyPort },
          url: `http://127.0.0.1:${legacyPort}/hypertexERP/`,
        });

        const rerun = await envelopeOf(otrHome, env, command, "--workspace", workspace);
        assert.equal(!rerun.ok && rerun.error.code, "BUILD_FAILED", `${label}: ${JSON.stringify(rerun)}`);
        const migrated = readState(otrHome, id);
        assert.ok(migrated !== null && isInstanceState(migrated), label);
        assert.notEqual(migrated.ports.http, legacyPort, label);
        assert.ok(migrated.ports.http >= first && migrated.ports.http <= last, `${label}: ${migrated.ports.http} not in ${first}~${last}`);
        assert.equal(migrated.url, `http://127.0.0.1:${migrated.ports.http}/hypertexERP/`, label);
      }
    }
  }
});

test("자기 대역 안의 빈 HTTP 포트가 기록된 erp-gg·erp-ggfac·erp-dcode는 restart 시 그 포트를 그대로 유지한다", async () => {
  for (const erpType of ["erp-gg", "erp-ggfac", "erp-dcode"] as const) {
    const [first, last] = EXPECTED_HTTP_BANDS[erpType];
    const chosenPort = await findFreePortDesc(first + 1, last);
    const { otrHome } = teamMachine(`port-keep-${erpType}`, null);
    const workspace = fakeProjectWorkspace(erpType, `port-keep-${erpType}`);
    const id = workspaceId(workspace);
    const env = { ...TOOL_SETTINGS, OTR_SETTINGS_PROJECT: erpType };

    const seeded = await envelopeOf(otrHome, env, "start", "--workspace", workspace);
    assert.equal(!seeded.ok && seeded.error.code, "BUILD_FAILED", erpType);
    const previous = readState(otrHome, id);
    assert.ok(previous !== null);
    writeState(otrHome, {
      ...previous,
      status: "stopped",
      phase: "idle",
      pid: null,
      ports: { ...previous.ports, http: chosenPort },
      url: `http://127.0.0.1:${chosenPort}/hypertexERP/`,
    });

    const restarted = await envelopeOf(otrHome, env, "restart", "--workspace", workspace);
    assert.equal(!restarted.ok && restarted.error.code, "BUILD_FAILED", `${erpType}: ${JSON.stringify(restarted)}`);
    const kept = readState(otrHome, id);
    assert.ok(kept !== null && isInstanceState(kept), erpType);
    assert.equal(kept.ports.http, chosenPort, erpType);
    assert.equal(kept.url, `http://127.0.0.1:${chosenPort}/hypertexERP/`, erpType);
  }
});

test("OTR_HTTP_PORT_RANGE가 유효하면 doctor·start·restart에 적용되고 대역 변경 시 자동 이관하며, 틀리면 CONFIG_INVALID로 막는다", async () => {
  const { otrHome } = teamMachine("custom-port-range", null);
  const workspace = fakeProjectWorkspace("erp-ggfac", "custom-port-ggfac");
  const id = workspaceId(workspace);
  const baseFirst = await findFreePortOrNull(19320, 19360);
  assert.ok(baseFirst !== null);
  const customRange = `${baseFirst}-${baseFirst + 4}`;
  const env = { ...TOOL_SETTINGS, OTR_SETTINGS_PROJECT: "erp-ggfac", OTR_HTTP_PORT_RANGE: customRange };

  const checked = await envelopeOf(otrHome, env, "doctor", "--workspace", workspace);
  assert.equal(checked.ok, true, JSON.stringify(checked));
  assert.ok(checked.ok && "checks" in checked.data);
  assert.deepEqual(
    checked.data.checks.find((check) => check.name === "http-port-range"),
    { name: "http-port-range", ok: true, detail: `${baseFirst}~${baseFirst + 4} (사용자 지정)` },
  );

  const started = await envelopeOf(otrHome, env, "start", "--workspace", workspace);
  assert.equal(!started.ok && started.error.code, "BUILD_FAILED", JSON.stringify(started));
  const afterStart = readState(otrHome, id);
  assert.ok(afterStart !== null && isInstanceState(afterStart));
  assert.ok(afterStart.ports.http >= baseFirst && afterStart.ports.http <= baseFirst + 4);
  assert.equal(afterStart.url, `http://127.0.0.1:${afterStart.ports.http}/hypertexERP/`);

  // 단일 포트 대역으로 변경 후 restart 시 새 단일 포트로 자동 이관한다.
  const singlePort = await findFreePortOrNull(19370, 19410);
  assert.ok(singlePort !== null);
  const singleEnv = { ...TOOL_SETTINGS, OTR_SETTINGS_PROJECT: "erp-ggfac", OTR_HTTP_PORT_RANGE: String(singlePort) };
  const restarted = await envelopeOf(otrHome, singleEnv, "restart", "--workspace", workspace);
  assert.equal(!restarted.ok && restarted.error.code, "BUILD_FAILED", JSON.stringify(restarted));
  const afterRestart = readState(otrHome, id);
  assert.ok(afterRestart !== null && isInstanceState(afterRestart));
  assert.equal(afterRestart.ports.http, singlePort);
  assert.equal(afterRestart.url, `http://127.0.0.1:${singlePort}/hypertexERP/`);

  // OTR_SETTINGS_PROJECT 없이 erp-ggfac에 OTR_HTTP_PORT_RANGE만 주면 erp-gg 몫으로 보고 무시한다.
  const unscoped = await envelopeOf(
    otrHome,
    { ...TOOL_SETTINGS, OTR_HTTP_PORT_RANGE: "invalid-for-gg-only" },
    "doctor",
    "--workspace",
    workspace,
  );
  assert.equal(unscoped.ok, true, "OTR_SETTINGS_PROJECT가 없으면 다른 프로젝트의 OTR_HTTP_PORT_RANGE는 무시한다");

  // 타 프로젝트 기본 대역과 겹치는 값을 주면 CLI doctor는 성공하되 warnings에 경고를 싣는다.
  const ggWorkspace = fakeProjectWorkspace("erp-gg", "custom-port-overlap-gg");
  const overlapDoc = await envelopeOf(
    otrHome,
    { ...TOOL_SETTINGS, OTR_SETTINGS_PROJECT: "erp-gg", OTR_HTTP_PORT_RANGE: "18115" },
    "doctor",
    "--workspace",
    ggWorkspace,
  );
  assert.equal(overlapDoc.ok, true, JSON.stringify(overlapDoc));
  if (overlapDoc.ok) {
    assert.ok(
      (overlapDoc.warnings ?? []).some((warning) => /erp-ggfac 기본 대역\(18110~18139\)과 겹칩니다/.test(warning)),
      JSON.stringify(overlapDoc.warnings),
    );
  }

  // 잘못된 OTR_HTTP_PORT_RANGE는 doctor와 start 모두 CONFIG_INVALID(kind=ports)로 차단한다.
  const badCases: readonly [string, string][] = [
    ["0-100", "bounds"],
    ["1023-2000", "bounds"],
    ["70000", "bounds"],
    ["18100-18080", "order"],
    ["abc", "format"],
    ["8082\n", "format"],
    ["18500-18510", "overlap_shutdown"],
    ["15005-15010", "overlap_jdwp"],
  ];
  for (const [bad, reason] of badCases) {
    const badEnv = { ...TOOL_SETTINGS, OTR_SETTINGS_PROJECT: "erp-ggfac", OTR_HTTP_PORT_RANGE: bad };
    const doc = await envelopeOf(otrHome, badEnv, "doctor", "--workspace", workspace);
    assert.equal(doc.ok, false, `doctor ${bad}`);
    if (!doc.ok) {
      assert.equal(doc.error.code, "CONFIG_INVALID", bad);
      assert.equal(doc.error.details?.kind, "ports", bad);
      assert.equal(doc.error.details?.reason, reason, bad);
      assert.ok(doc.error.details?.environment, "doctor 실패에도 environment가 실린다");
    }
    const run = await envelopeOf(otrHome, badEnv, "start", "--workspace", workspace);
    assert.equal(run.ok, false, `start ${bad}`);
    if (!run.ok) {
      assert.equal(run.error.code, "CONFIG_INVALID", bad);
      assert.equal(run.error.details?.kind, "ports", bad);
      assert.equal(run.error.details?.reason, reason, bad);
    }
  }

  // sync도 잘못된 OTR_HTTP_PORT_RANGE가 있으면 파일 복사 전에 CONFIG_INVALID(kind=ports)로 차단한다.
  const syncBad = await envelopeOf(
    otrHome,
    { ...TOOL_SETTINGS, OTR_SETTINGS_PROJECT: "erp-ggfac", OTR_HTTP_PORT_RANGE: "8082\uFFFD" },
    "sync",
    "--workspace",
    workspace,
  );
  assert.equal(syncBad.ok, false, JSON.stringify(syncBad));
  if (!syncBad.ok) {
    assert.equal(syncBad.error.code, "CONFIG_INVALID");
    assert.equal(syncBad.error.details?.kind, "ports");
    assert.equal(syncBad.error.details?.reason, "format");
  }
});
