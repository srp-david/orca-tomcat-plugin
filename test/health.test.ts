import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { OtrError } from "../src/errors.ts";
import { analyzeLogs, markLogs, readNewLogs, waitUntilReady, writeProbe, type ReadinessInput } from "../src/health.ts";
import { redact } from "../src/redact.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "otr-health-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const connections = { primary: "HYPERTEXERP", secondary: ["FACTORY"] };
const BANNER = "[x] INFO  [localhost-startStop-1] - ==================== S-Framework 3.0.0 ====================\n";
const analyze = (text: string) => analyzeLogs(text, connections);

test("정상 기동 로그는 치명·저하 없이 배너를 인식한다", () => {
  const findings = analyze(`${BANNER}정보: Server startup in 3139 ms\n경고: [SHA1PRNG] 알고리즘\nWARNING: x\nINFO: y\n`);
  assert.equal(findings.fatal, null);
  assert.deepEqual(findings.degraded, []);
  assert.equal(findings.bannerSeen, true);
  assert.deepEqual(findings.levels, { info: 2, warning: 2, severe: 0 });
});

test("한글·영문 로그의 컨텍스트 실패와 포트 충돌은 치명이다", () => {
  for (const line of [
    "심각: 컨텍스트 [/hypertexERP]의 시작이 실패했습니다.",
    "SEVERE: Context [/hypertexERP] startup failed due to previous errors",
  ]) {
    assert.equal(analyze(line).fatal?.code, "CONTEXT_FAILED", line);
  }
  assert.equal(
    analyze("java.net.BindException: Address already in use: JVM_Bind /127.0.0.1:18080\n심각: 시작이 실패").fatal?.code,
    "PORT_CONFLICT",
  );
});

test("기본 JNDI 실패는 치명, 보조 JNDI 실패는 저하다", () => {
  assert.equal(analyze("ERROR - JNDI lookup failed [HYPERTEXERP]").fatal?.code, "JNDI_FAILED");
  assert.equal(analyze("javax.naming.NameNotFoundException: Name [HYPERTEXERP] is not bound").fatal?.code, "JNDI_FAILED");
  const secondary = analyze("ERROR - JNDI lookup failed [FACTORY]");
  assert.equal(secondary.fatal, null);
  assert.equal(secondary.degraded.length, 1);
  assert.match(secondary.degraded[0]!, /FACTORY/);
  assert.equal(analyze("connections : HYPERTEXERP(ORACLE), FACTORY(ORACLE)").fatal, null);
});

test("한/영 심각 로그는 저하로 보고 발췌에서 비밀을 가린다", () => {
  for (const level of ["심각", "SEVERE"]) {
    const findings = analyze(`${BANNER}${level}: jdbc:oracle:thin:@192.0.2.10:1521:DEV password=fake-password\n`);
    assert.equal(findings.levels.severe, 1);
    assert.equal(findings.degraded.length, 1);
    assert.doesNotMatch(findings.degraded.join(), /192\.0\.2\.10|fake-password|thin/);
  }
});

test("계층형 JNDI 이름의 실패를 전체 이름으로 찾는다", () => {
  const nested = { primary: "jdbc/HYPERTEXERP", secondary: ["jdbc/fac-tory.sub", "FACTORY"] };
  for (const line of [
    "JNDI lookup failed [jdbc/HYPERTEXERP]",
    "javax.naming.NameNotFoundException: Name [jdbc/HYPERTEXERP] is not bound in this Context. Unable to find [jdbc].",
    "javax.naming.NamingException: java:comp/env/jdbc/HYPERTEXERP.",
  ]) {
    assert.equal(analyzeLogs(line, nested).fatal?.code, "JNDI_FAILED", line);
  }
  const secondary = analyzeLogs("JNDI lookup failed [jdbc/fac-tory.sub]", nested);
  assert.equal(secondary.fatal, null);
  assert.equal(secondary.degraded.length, 1);
  assert.match(secondary.degraded[0]!, /jdbc\/fac-tory\.sub/);
  assert.equal(analyze("NameNotFoundException: java:comp/env/HYPERTEXERP").fatal?.code, "JNDI_FAILED");
});

test("다른 이름의 일부일 뿐이면 JNDI 실패로 보지 않는다", () => {
  for (const name of ["jdbc/HYPERTEXERP", "HYPERTEXERP2", "HYPERTEXERP-old", "x.HYPERTEXERP"]) {
    assert.equal(analyze(`JNDI lookup failed [${name}]`).fatal, null, name);
  }
  const nested = { primary: "jdbc/HYPERTEXERP", secondary: [] };
  assert.equal(analyzeLogs("JNDI lookup failed [HYPERTEXERP]", nested).fatal, null);
});

test("설정된 DB 호스트 이름은 JDBC URL 밖에 홀로 나와도 가린다", () => {
  const host = "dev-db.fake.example";
  for (const line of [
    `심각: java.net.UnknownHostException: ${host}`,
    `SEVERE: cannot reach ${host.toUpperCase()}.`,
    `java.net.BindException ${host}:1521`,
    `심각: ${host} 의 시작이 실패했습니다`,
  ]) {
    const findings = analyzeLogs(line, connections, [host]);
    assert.ok(!JSON.stringify(findings).toLowerCase().includes(host), line);
    assert.ok(JSON.stringify(findings).includes("***"), line);
  }
  assert.ok(!JSON.stringify(analyze(`심각: java.net.UnknownHostException: ${host}`)).includes(host));
});

test("redact는 알려진 호스트를 단어 경계 단위로만 가리고, 다른 단어에 붙은 호스트와 루프백은 남긴다(owner 결정)", () => {
  assert.equal(redact("http://localhost:18080 127.0.0.1 erp-gg", ["localhost", "127.0.0.1", "erp"]), "http://localhost:18080 127.0.0.1 erp-gg");
  assert.equal(redact("http://127.0.0.1:18080/hypertexERP/ erp/x", ["erp"]), "http://127.0.0.1:18080/hypertexERP/ ***/x");
  assert.equal(redact("db.fake.example dbxfakexexample Dept-DB.FAKE.EXAMPLEx", ["db.fake.example"]), "*** dbxfakexexample Dept-DB.FAKE.EXAMPLEx");
});

test("이번 기동 이후에 쓰인 로그만 읽는다", () => {
  const logs = fs.mkdtempSync(path.join(tmp, "logs-"));
  const catalina = path.join(logs, "catalina.2026-01-01.log");
  fs.writeFileSync(catalina, "심각: 지난 기동\n");
  const marks = markLogs(logs);
  fs.appendFileSync(catalina, "정보: 이번 기동\n");
  fs.writeFileSync(path.join(logs, "stderr.log"), "정보: 새 파일\n");
  fs.writeFileSync(path.join(logs, "build.log"), "심각: 빌드 로그는 대상이 아니다\n");
  const text = readNewLogs(logs, marks);
  assert.match(text, /이번 기동/);
  assert.match(text, /새 파일/);
  assert.doesNotMatch(text, /지난 기동|빌드 로그/);
});

test("redact는 JDBC URL·원격 IP·비밀번호·토큰을 가리고 루프백은 남긴다", () => {
  const token = "0f".repeat(32);
  const text = redact(
    `jdbc:oracle:thin:@db.example:1521:dev 198.51.100.20 password="fake-password" PWD: fake-pw ${token} 127.0.0.1:18080`,
  );
  for (const secret of ["db.example", "198.51.100.20", "fake-password", "fake-pw", token]) {
    assert.ok(!text.includes(secret), secret);
  }
  assert.ok(text.includes("127.0.0.1:18080"));
});

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
}

async function webServer(handler: (url: string) => { status: number; body: string }) {
  const server = http.createServer((request, response) => {
    const { status, body } = handler(request.url ?? "");
    response.writeHead(status).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  return {
    port: (server.address() as { port: number }).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const uuid = "11111111-2222-3333-4444-555555555555";

function wait(port: number, options: { logs?: string; child?: FakeChild; timeoutMs?: number; signal?: AbortSignal } = {}) {
  return waitUntilReady({
    httpPort: port,
    probe: { name: `.otr-${uuid}.txt`, body: "probe-body" },
    child: (options.child ?? new FakeChild()) as unknown as ReadinessInput["child"],
    connections,
    dbHosts: [],
    readLogs: () => options.logs ?? BANNER,
    timeoutMs: options.timeoutMs ?? 2_000,
    signal: options.signal ?? new AbortController().signal,
  });
}

const hasCode = (code: string) => (error: unknown) => error instanceof OtrError && error.code === code;

test("프로브 본문과 index.jsp가 모두 맞아야 준비 완료다", async () => {
  const requested: string[] = [];
  const server = await webServer((url) => {
    requested.push(url);
    return { status: 200, body: url.includes(".otr-") ? "probe-body" : "<html/>" };
  });
  assert.deepEqual(await wait(server.port), { degraded: [] });
  assert.deepEqual(requested, [`/hypertexERP/.otr-${uuid}.txt`, "/hypertexERP/index.jsp"]);
  await server.close();
});

test("다른 서버가 200을 줘도 프로브 본문이 다르면 준비 완료가 아니다", async () => {
  const server = await webServer(() => ({ status: 200, body: "someone else" }));
  await assert.rejects(wait(server.port, { timeoutMs: 900 }), hasCode("HEALTH_TIMEOUT"));
  await server.close();
});

test("index.jsp가 200이 아니면 준비 완료가 아니다", async () => {
  const server = await webServer((url) => ({ status: url.includes(".otr-") ? 200 : 500, body: "probe-body" }));
  await assert.rejects(wait(server.port, { timeoutMs: 900 }), hasCode("HEALTH_TIMEOUT"));
  await server.close();
});

test("자식이 먼저 끝나면 타임아웃을 기다리지 않고 실패한다", async () => {
  const child = new FakeChild();
  const started = Date.now();
  setTimeout(() => (child.exitCode = 1), 200);
  await assert.rejects(wait(1, { child, timeoutMs: 30_000 }), hasCode("JVM_EXITED"));
  assert.ok(Date.now() - started < 5_000);
});

async function slowIndex(onIndex: () => void, { respond }: { respond: boolean }) {
  const server = http.createServer((request, response) => {
    if (request.url?.includes(".otr-")) return void response.end("probe-body");
    onIndex();
    if (respond) response.end("<html/>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  return {
    port: (server.address() as { port: number }).port,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

test("HTTP 응답을 기다리는 동안 자식이 끝나면 요청을 끊고 바로 실패한다", async () => {
  const child = new FakeChild();
  const server = await slowIndex(() => {
    child.exitCode = 1;
    child.emit("exit", 1, null);
  }, { respond: false });
  const started = Date.now();
  await assert.rejects(wait(server.port, { child, timeoutMs: 20_000 }), hasCode("JVM_EXITED"));
  assert.ok(Date.now() - started < 3_000);
  assert.equal(child.listenerCount("exit"), 0);
  server.close();
});

test("자식이 끝난 뒤 도착한 정상 응답은 준비 완료가 아니다", async () => {
  for (const exited of [{ exitCode: 1 }, { signalCode: "SIGTERM" as const }]) {
    const child = new FakeChild();
    const server = await slowIndex(() => Object.assign(child, exited), { respond: true });
    await assert.rejects(wait(server.port, { child }), hasCode("JVM_EXITED"));
    server.close();
  }
});

test("중단 요청이 오면 기다리던 요청을 끊고 그 이유로 실패한다", async () => {
  const controller = new AbortController();
  const server = await slowIndex(() => controller.abort(new OtrError("INTERRUPTED", "x")), { respond: false });
  const started = Date.now();
  await assert.rejects(
    wait(server.port, { signal: controller.signal, timeoutMs: 20_000 }),
    hasCode("INTERRUPTED"),
  );
  assert.ok(Date.now() - started < 3_000);
  server.close();
});

test("기동 로그에 치명 오류가 있으면 응답이 있어도 실패한다", async () => {
  const server = await webServer(() => ({ status: 200, body: "probe-body" }));
  await assert.rejects(wait(server.port, { logs: "JNDI lookup failed [HYPERTEXERP]" }), hasCode("JNDI_FAILED"));
  await server.close();
});

test("배너가 없으면 준비되더라도 저하로 알린다", async () => {
  const server = await webServer(() => ({ status: 200, body: "probe-body" }));
  const { degraded } = await wait(server.port, { logs: "정보: Server startup" });
  assert.equal(degraded.length, 1);
  await server.close();
});

test("새 프로브를 쓸 때 지난 프로브를 지운다", () => {
  const app = fs.mkdtempSync(path.join(tmp, "app-"));
  fs.writeFileSync(path.join(app, ".otr-old.txt"), "old");
  const probe = writeProbe(app, uuid);
  assert.deepEqual(fs.readdirSync(app), [probe.name]);
  assert.equal(fs.readFileSync(path.join(app, probe.name), "utf8"), probe.body);
});

test("S-Framework 1.0 FrameworkFilter.init가 삼킨 초기화 실패와 IOException 하위 예외를 CONTEXT_FAILED로 감지하고 비밀을 가린다", () => {
  const host = "dev-db.fake.example";
  for (const text of [
    `ERROR: FRAMEWORK LOADING PROCESS ${host} password=fake-password`,
    `java.io.FileNotFoundException: C:\\inst\\${host}\\WEB-INF\\config\\sfw_conf.xml (No such file)`,
    `java.io.FileNotFoundException: C:/app/WEB-INF/config/sfw_conf.xml (지정된 파일을 찾을 수 없습니다)`,
    `java.io.FileNotFoundException: C:/Program Files (x86)/app/WEB-INF/config/sfw_conf.xml (No such file or directory)`,
    `java.io.FileNotFoundException: C:/app/WEB-INF/log4j.properties`,
    `java.io.FileNotFoundException: C:\\inst\\WEB-INF\\config\\log4j.properties (지정된 경로를 찾을 수 없습니다)`,
    `log4j:ERROR Could not read configuration file [C:\\inst\\WEB-INF\\config\\log4j.properties]. ${host}`,
    `javax.xml.parsers.ParserConfigurationException: bad parser ${host}\n\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:101)\n\tat com.sfw.context.FrameworkFilter.init(FrameworkFilter.java:42)`,
    `org.xml.sax.SAXParseException; lineNumber: 12; columnNumber: 3; broken xml\n\tat com.sun.org.apache.xerces.internal.parsers.DOMParser.parse(DOMParser.java:257)\n\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:142)`,
    `org.xml.sax.SAXException: parse error\n\tat com.sfw.context.FrameworkFilter.init(FrameworkFilter.java:58)`,
    `java.io.IOException: cannot read config\n\tat com.sfw.context.FrameworkFilter.init(FrameworkFilter.java:58)`,
    `java.io.EOFException: unexpected EOF in sfw_conf.xml ${host}\n\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:88)\n\tat com.sfw.context.FrameworkFilter.init(FrameworkFilter.java:42)`,
    `java.io.UnsupportedEncodingException: bad charset\n\tat com.sfw.context.FrameworkFilter.init(FrameworkFilter.java:42)`,
    `java.io.FileNotFoundException: C:\\inst\\other.xml\n\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:88)`,
    `java.lang.RuntimeException: wrapper\n\tat com.sfw.context.FrameworkFilter.init(FrameworkFilter.java:58)\nCaused by: java.io.IOException: inner ${host}\n\t... 4 more`,
  ]) {
    for (const erpType of [undefined, "erp-dcode"] as const) {
      const findings = analyzeLogs(text, connections, [host], erpType);
      assert.equal(findings.fatal?.code, "CONTEXT_FAILED", `${erpType ?? "default"}: ${text}`);
      assert.ok(!JSON.stringify(findings).toLowerCase().includes(host), text);
      assert.ok(!JSON.stringify(findings).includes("fake-password"), text);
    }
  }
});

test("FrameworkFilter·SFWEngin 프레임이 없는 일반 IOException과 유사 파일명은 CONTEXT_FAILED로 오탐하지 않는다", () => {
  for (const text of [
    `java.io.IOException: Connection reset by peer\n\tat org.apache.catalina.connector.CoyoteInputStream.read(CoyoteInputStream.java:193)`,
    `org.xml.sax.SAXParseException: user upload xml broken\n\tat com.example.UploadParser.parse(UploadParser.java:22)`,
    `java.io.FileNotFoundException: C:\\temp\\export.xlsx (No such file)\n\tat com.example.ExportController.download(ExportController.java:19)`,
    `java.io.FileNotFoundException: C:/backup/sfw_conf.xml.bak (missing)`,
    `java.io.FileNotFoundException: C:/upload/mylog4j.properties.old (missing)`,
    `java.io.FileNotFoundException: C:/upload/mylog4j.properties (missing)`,
    `java.io.FileNotFoundException: C:/upload/sfw_conf.xml2 (missing)`,
    `java.io.FileNotFoundException: C:/tmp/log4j.properties+copy (No such file)`,
    `java.io.FileNotFoundException: C:/archive/sfw_conf.xml/copy.txt (No such file)`,
    `java.io.FileNotFoundException: C:/archive/sfw_conf.xml/ (Is a directory)`,
    `java.io.FileNotFoundException: C:\\archive\\sfw_conf.xml\\ (Is a directory)`,
    `java.io.IOException: ClientAbortException\n\tat org.apache.catalina.connector.OutputBuffer.flush(OutputBuffer.java:300)\n정보: initialized com.sfw.context.FrameworkFilter.init`,
  ]) {
    for (const erpType of [undefined, "erp-dcode"] as const) {
      assert.equal(analyzeLogs(text, connections, [], erpType).fatal, null, `${erpType ?? "default"}: ${text}`);
    }
  }
});

test("erp-gg·erp-ggfac에서는 S-Framework 1.0 전용 FrameworkFilter 규칙을 적용하지 않는다", async () => {
  const sfw1Samples = [
    `ERROR: FRAMEWORK LOADING PROCESS`,
    `java.io.FileNotFoundException: C:\\inst\\WEB-INF\\config\\sfw_conf.xml (No such file)`,
    `log4j:ERROR Could not read configuration file [log4j.properties].`,
    `java.io.EOFException: unexpected EOF\n\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:88)\n\tat com.sfw.context.FrameworkFilter.init(FrameworkFilter.java:42)`,
  ];
  for (const erpType of ["erp-gg", "erp-ggfac"] as const) {
    for (const sample of sfw1Samples) {
      assert.equal(analyzeLogs(sample, connections, [], erpType).fatal, null, `${erpType}: ${sample}`);
    }
  }
  const server = await webServer(() => ({ status: 200, body: "probe-body" }));
  try {
    const ready = await waitUntilReady({
      httpPort: server.port,
      probe: { name: `.otr-${uuid}.txt`, body: "probe-body" },
      child: new FakeChild() as unknown as ReadinessInput["child"],
      connections,
      dbHosts: [],
      erpType: "erp-gg",
      readLogs: () => `${BANNER}\nlog4j:ERROR Could not read configuration file [log4j.properties].`,
      timeoutMs: 2_000,
      signal: new AbortController().signal,
    });
    assert.deepEqual(ready, { degraded: [] });
  } finally {
    await server.close();
  }
});

test("S-FrameWork 대소문자 배너와 기존 치명 오류 우선순위를 유지한다", () => {
  const banner = analyze("INFO - === S-FrameWork 1.0 ===");
  assert.equal(banner.bannerSeen, true);
  assert.equal(banner.fatal, null);
  assert.equal(
    analyze("java.net.BindException: in use\nERROR: FRAMEWORK LOADING PROCESS").fatal?.code,
    "PORT_CONFLICT",
  );
  assert.equal(
    analyze("JNDI lookup failed [HYPERTEXERP]\nERROR: FRAMEWORK LOADING PROCESS").fatal?.code,
    "JNDI_FAILED",
  );
});
