import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { workspaceId } from "../src/detector.ts";
import { acquireLock, instancePaths, isLockHeld, isProcessAlive, readState } from "../src/state.ts";
import { databaseFingerprint } from "../src/config.ts";

const csc = path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const skip = !fs.existsSync(csc) && "java.exe 대역을 만들 csc.exe가 없다";
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "otr-foreground-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const FAKE_JAVA = `
using System; using System.IO; using System.Net; using System.Net.Sockets; using System.Text.RegularExpressions; using System.Threading;
class FakeJava {
  static void Main(string[] args) {
    File.AppendAllText(Environment.GetEnvironmentVariable("FAKE_JAVA_PIDS"), System.Diagnostics.Process.GetCurrentProcess().Id + "\\n");
    string home = null, instance = null;
    foreach (string arg in args) {
      if (arg.StartsWith("-Dcatalina.base=")) home = arg.Substring(16);
      if (arg.StartsWith("-Dotr.instance=")) instance = Guid.Parse(arg.Substring(15)).ToString();
    }
    if (home == null) RunEndlessBuild(); else RunTomcat(home, instance);
  }
  static void RunEndlessBuild() { Thread.Sleep(Timeout.Infinite); }
  static void RunTomcat(string home, string instance) {
    if (Environment.GetEnvironmentVariable("FAKE_JAVA_HTTP") == "1") new Thread(() => ServeHttp(home, instance)) { IsBackground = true }.Start();
    Match server = Regex.Match(File.ReadAllText(Path.Combine(home, "conf", "server.xml")), "<Server port=\\"(\\\\d+)\\" address=\\"127.0.0.1\\" shutdown=\\"([0-9a-f]+)\\"");
    TcpListener listener = new TcpListener(IPAddress.Loopback, int.Parse(server.Groups[1].Value));
    listener.Start();
    for (;;) using (TcpClient client = listener.AcceptTcpClient()) {
      string line = new StreamReader(client.GetStream()).ReadLine();
      if (line == server.Groups[2].Value) return;
    }
  }
  static void ServeHttp(string home, string instance) {
    string probePath = "/hypertexERP/.otr-" + instance + ".txt";
    string probeFile = Path.Combine(home, "app", ".otr-" + instance + ".txt");
    Match connector = Regex.Match(File.ReadAllText(Path.Combine(home, "conf", "server.xml")), "<Connector port=\\"(\\\\d+)\\"");
    TcpListener listener = new TcpListener(IPAddress.Loopback, int.Parse(connector.Groups[1].Value));
    listener.Start();
    for (;;) using (TcpClient client = listener.AcceptTcpClient()) {
      string request = new StreamReader(client.GetStream()).ReadLine() ?? "";
      string[] parts = request.Split(' ');
      string target = parts.Length > 1 ? parts[1] : "";
      string body = null;
      if (target == probePath) body = File.ReadAllText(probeFile);
      else if (target == "/hypertexERP/index.jsp") body = "<html/>";
      string status = body == null ? "404 Not Found" : "200 OK";
      byte[] content = System.Text.Encoding.UTF8.GetBytes(body ?? "");
      byte[] head = System.Text.Encoding.ASCII.GetBytes("HTTP/1.1 " + status + "\\r\\nConnection: close\\r\\nContent-Length: " + content.Length + "\\r\\n\\r\\n");
      client.GetStream().Write(head, 0, head.Length);
      client.GetStream().Write(content, 0, content.Length);
    }
  }
}`;

const home = path.join(tmp, "home");
const pidFile = path.join(tmp, "pids.txt");
const fakePids = () => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number) : []);

function write(file: string, content = ""): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

before(async () => {
  if (skip) return;
  const java = path.join(tmp, "jdk", "bin", "java.exe");
  const source = path.join(tmp, "FakeJava.cs");
  write(source, FAKE_JAVA);
  fs.mkdirSync(path.dirname(java), { recursive: true });
  await promisify(execFile)(csc, ["/nologo", `/out:${java}`, source], { windowsHide: true });
  for (const file of ["bin/bootstrap.jar", "bin/tomcat-juli.jar"]) write(path.join(tmp, "tomcat", file));
  for (const file of ["catalina.properties", "catalina.policy", "logging.properties", "web.xml"]) {
    write(path.join(tmp, "tomcat", "conf", file));
  }
  write(path.join(tmp, "websquare", "config", "websquare.xml"), `<w><baseDir value="x"/></w>`);
  write(
    path.join(home, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      tomcatHome: path.join(tmp, "tomcat"),
      jdk8Home: path.join(tmp, "jdk"),
      gradleJdkHome: path.join(tmp, "jdk"),
      websquareHome: path.join(tmp, "websquare"),
    }),
  );
  // 플러그인이 남긴 운영 지문(가짜 운영 DB 하나). 지문이 없으면 CLI 직접 실행은 막힌다.
  write(
    path.join(home, "prod-fingerprints.json"),
    JSON.stringify({ schemaVersion: 1, prodFingerprints: [databaseFingerprint({ host: "prod-db.fake.example", port: 1521, sid: "PRD" })], invalid: false }),
  );
});

function fakeErp(name: string): string {
  const dir = path.join(tmp, name);
  const webapp = path.join(dir, "src", "main", "webapp");
  write(path.join(dir, "settings.gradle"), "rootProject.name = 'erp-gg'\n");
  write(path.join(dir, "gradle/wrapper/gradle-wrapper.jar"));
  write(path.join(dir, "build/classes/java/main/A.class"));
  write(path.join(webapp, "WEB-INF/web.xml"), "<web-app/>");
  write(path.join(webapp, "WEB-INF/config/sfw_conf.xml"), "<config/>");
  write(
    path.join(webapp, "META-INF/context.xml"),
    `<Context><Resource name="HYPERTEXERP" type="javax.sql.DataSource" driverClassName="oracle.jdbc.OracleDriver" url="jdbc:oracle:thin:@192.0.2.10:1521:dev" username="fake-user" password="fake-password"/></Context>`,
  );
  return dir;
}

// Windows에서 다른 프로세스에 보내는 SIGINT는 핸들러를 거치지 않고 강제 종료가 되므로, 자식이 스스로 emit하게 한다.
const DRIVER = `
  import { main } from ${JSON.stringify(new URL("../src/cli.ts", import.meta.url).href)};
  process.stdin.on("data", (signal) => process.emit(signal.toString().trim()));
  process.exitCode = await main(process.argv.slice(1));
  process.stdin.destroy();
  if (process.listenerCount("SIGINT") + process.listenerCount("SIGTERM") > 0) process.exitCode = 99;
`;

async function interruptDuring(phase: string, signal: string, ...args: string[]) {
  const workspace = fakeErp(`${phase}-${signal}`);
  const id = workspaceId(workspace);
  const launchedBefore = fakePids().length;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", DRIVER, "start", "--foreground", "--workspace", workspace, "--json", ...args],
    { env: { ...process.env, OTR_HOME: home, FAKE_JAVA_PIDS: pidFile } },
  );
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  const closed = once(child, "close");
  const deadline = Date.now() + 30_000;
  while ((readState(home, id)?.phase !== phase || fakePids().length === launchedBefore) && Date.now() < deadline) {
    await sleep(50);
  }
  child.stdin.end(signal);
  const [code] = await closed;
  return { code: code as number, envelope: JSON.parse(stdout), state: readState(home, id)!, id, pids: fakePids().slice(launchedBefore) };
}

for (const [phase, signal, args] of [
  ["building", "SIGINT", []],
  ["health", "SIGINT", ["--no-build"]],
  ["health", "SIGTERM", ["--no-build"]],
] as const) {
  test(`--foreground가 ${phase} 중에 ${signal}을 받으면 띄운 프로세스를 정리하고 멈춘다`, { skip }, async () => {
    const { code, envelope, state, id, pids } = await interruptDuring(phase, signal, ...args);
    assert.equal(code, 1);
    assert.equal(envelope.error.code, "INTERRUPTED");
    assert.deepEqual([state.status, state.pid, state.lastError?.code], ["stopped", null, "INTERRUPTED"]);
    assert.equal(pids.length, 1);
    assert.deepEqual(pids.filter(isProcessAlive), []);
    assert.equal(isLockHeld(instancePaths(home, id).lockFile), false);
  });
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `${what}을(를) 기다리다 시간 초과`);
    await sleep(50);
  }
}

function fakeHttp(port: number, requestPath: string): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: "127.0.0.1", port, path: requestPath, agent: false }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode, body }));
    });
    request.on("error", reject);
  });
}

test("준비된 뒤 첫 종료 신호의 stop이 실패해도 다음 신호로 정상 종료한다", { skip }, async () => {
  const workspace = fakeErp("retry");
  const id = workspaceId(workspace);
  const { lockFile } = instancePaths(home, id);
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", DRIVER, "start", "--foreground", "--no-build", "--workspace", workspace, "--json"],
    { env: { ...process.env, OTR_HOME: home, FAKE_JAVA_PIDS: pidFile, FAKE_JAVA_HTTP: "1" } },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const closed = once(child, "close");
  try {
    await until(() => stdout.includes("\n"), "준비 완료");
    const { data } = JSON.parse(stdout);
    assert.equal(data.webReady, true);
    const request = (requestPath: string) => fakeHttp(data.ports.http, requestPath);
    const probe = `/hypertexERP/.otr-${data.instanceUuid}.txt`;
    const { app, secretFile } = instancePaths(home, id);
    const probeBody = fs.readFileSync(path.join(app, path.posix.basename(probe)), "utf8");
    assert.deepEqual(await request(probe), { status: 200, body: probeBody });
    assert.deepEqual(await request("/hypertexERP/index.jsp"), { status: 200, body: "<html/>" });
    const token = fs.readFileSync(secretFile, "utf8");
    for (const other of [
      "/hypertexERP/.otr-/../../shutdown.secret",
      "/hypertexERP/.otr-x/../../conf/server.xml",
      `${probe}/../../../shutdown.secret`,
      "/hypertexERP/.otr-11111111-2222-3333-4444-555555555555.txt",
      `/other${probe}`,
      `${probe}?x`,
      "/hypertexERP/index.jsp/",
      "/",
    ]) {
      const { status, body } = await request(other);
      assert.equal(status, 404, other);
      assert.equal(body.includes(token), false, other);
    }
    const release = acquireLock(lockFile);
    child.stdin.write("SIGINT\n");
    await until(() => stderr.includes("다른 명령이 처리 중"), "INSTANCE_BUSY");
    assert.equal(isProcessAlive(data.pid), true);
    assert.equal(child.exitCode, null);
    release();
    child.stdin.write("SIGINT\n");
    await until(() => child.exitCode !== null, "정상 종료");
    await closed;
    assert.equal(child.exitCode, 0);
    assert.equal(isProcessAlive(data.pid), false);
    const state = readState(home, id)!;
    assert.deepEqual([state.status, state.pid], ["stopped", null]);
    assert.equal(isLockHeld(lockFile), false);
  } finally {
    child.kill();
  }
});
