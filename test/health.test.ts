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

const dcodeConnections = { primary: "HYPERTEXERP", secondary: ["DUZON_ACTION", "CONTROL"] };
const DCODE_BANNER = "INFO - ==================== S-FrameWork 1.0 ====================\n";

function dcodeConnectionWrapperTrace(header: string, extraLines: readonly string[] = []): string {
  return [
    header,
    "\tat org.apache.naming.NamingContext.lookup(NamingContext.java:824)",
    "\tat org.apache.naming.NamingContext.lookup(NamingContext.java:173)",
    "\tat com.sfw.queue.ConnectionWrapper.datasourceSetter(ConnectionWrapper.java:36)",
    "\tat com.sfw.queue.ConnectionWrapper.setJDBCConnection(ConnectionWrapper.java:22)",
    "\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:54)",
    "\tat com.sfw.context.FrameworkFilter.init(FrameworkFilter.java:49)",
    "\tat org.apache.catalina.core.ApplicationFilterConfig.initFilter(ApplicationFilterConfig.java:279)",
    ...extraLines,
  ].join("\n");
}

test("erp-dcode ConnectionWrapper 보조 JNDI 조회 실패 스택(한글·영문·java:comp/env·계층형)은 치명 오류가 아니라 degraded 경고다", async () => {
  const koreanLog = [
    DCODE_BANNER,
    dcodeConnectionWrapperTrace(
      "javax.naming.NameNotFoundException: Name [DUZON_ACTION]은(는) 이 컨텍스트에 바인딩되지 않았습니다. [DUZON_ACTION]을(를) 찾을 수 없습니다.",
    ),
    dcodeConnectionWrapperTrace(
      "javax.naming.NameNotFoundException: Name [CONTROL]은(는) 이 컨텍스트에 바인딩되지 않았습니다. [CONTROL]을(를) 찾을 수 없습니다.",
    ),
  ].join("\n");

  const englishLog = [
    DCODE_BANNER,
    dcodeConnectionWrapperTrace(
      "javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context. Unable to find [DUZON_ACTION].",
    ),
    dcodeConnectionWrapperTrace(
      "javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context. Unable to find [CONTROL].",
    ),
  ].join("\n");

  for (const log of [koreanLog, englishLog]) {
    for (const erpType of [undefined, "erp-dcode"] as const) {
      const findings = analyzeLogs(log, dcodeConnections, [], erpType);
      assert.equal(findings.fatal, null, `${erpType ?? "default"}: ${log}`);
      assert.deepEqual(findings.degraded, [
        "보조 JNDI DUZON_ACTION 조회가 실패했습니다.",
        "보조 JNDI CONTROL 조회가 실패했습니다.",
      ]);
      assert.equal(findings.bannerSeen, true);
    }
  }

  const javaCompLog = dcodeConnectionWrapperTrace("javax.naming.NameNotFoundException: java:comp/env/DUZON_ACTION");
  const javaCompFindings = analyzeLogs(javaCompLog, dcodeConnections, [], "erp-dcode");
  assert.equal(javaCompFindings.fatal, null);
  assert.deepEqual(javaCompFindings.degraded, ["보조 JNDI DUZON_ACTION 조회가 실패했습니다."]);

  const hierarchicalLog = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [jdbc/DUZON_ACTION] is not bound in this Context. Unable to find [jdbc].",
  );
  const hierarchicalFindings = analyzeLogs(
    hierarchicalLog,
    { primary: "HYPERTEXERP", secondary: ["jdbc/DUZON_ACTION"] },
    [],
    "erp-dcode",
  );
  assert.equal(hierarchicalFindings.fatal, null);
  assert.deepEqual(hierarchicalFindings.degraded, ["보조 JNDI jdbc/DUZON_ACTION 조회가 실패했습니다."]);

  const server = await webServer((url) => ({ status: 200, body: url.includes(".otr-") ? "probe-body" : "<html/>" }));
  try {
    const ready = await waitUntilReady({
      httpPort: server.port,
      probe: { name: `.otr-${uuid}.txt`, body: "probe-body" },
      child: new FakeChild() as unknown as ReadinessInput["child"],
      connections: dcodeConnections,
      dbHosts: [],
      erpType: "erp-dcode",
      readLogs: () => koreanLog,
      timeoutMs: 2_000,
      signal: new AbortController().signal,
    });
    assert.deepEqual(ready, {
      degraded: ["보조 JNDI DUZON_ACTION 조회가 실패했습니다.", "보조 JNDI CONTROL 조회가 실패했습니다."],
    });
  } finally {
    await server.close();
  }
});

test("보조 JNDI 스택과 진짜 S-Framework 1.0 치명 실패가 공존하면 CONTEXT_FAILED를 놓치지 않는다", () => {
  const secondaryTrace = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [DUZON_ACTION]은(는) 이 컨텍스트에 바인딩되지 않았습니다. [DUZON_ACTION]을(를) 찾을 수 없습니다.",
  );
  const fatalSamples: readonly [string, RegExp][] = [
    [
      `org.xml.sax.SAXParseException; lineNumber: 12; columnNumber: 3; broken xml\n\tat com.sun.org.apache.xerces.internal.parsers.DOMParser.parse(DOMParser.java:257)\n\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:142)`,
      /SAXParseException/,
    ],
    [
      `java.io.IOException: cannot read config\n\tat com.sfw.context.FrameworkFilter.init(FrameworkFilter.java:58)`,
      /IOException/,
    ],
    [`ERROR: FRAMEWORK LOADING PROCESS`, /FRAMEWORK LOADING PROCESS/],
    [
      `java.io.FileNotFoundException: C:/app/WEB-INF/config/sfw_conf.xml (No such file)`,
      /sfw_conf\.xml/,
    ],
  ];
  for (const [fatalSample, expectedMessage] of fatalSamples) {
    const findings = analyzeLogs(`${secondaryTrace}\n${fatalSample}`, dcodeConnections, [], "erp-dcode");
    assert.equal(findings.fatal?.code, "CONTEXT_FAILED", fatalSample);
    assert.match(findings.fatal?.message ?? "", expectedMessage, fatalSample);
    assert.doesNotMatch(findings.fatal?.message ?? "", /DUZON_ACTION/, fatalSample);
    assert.deepEqual(findings.degraded, ["보조 JNDI DUZON_ACTION 조회가 실패했습니다."]);
  }
});

test("기본 JNDI·미등록 JNDI·ConnectionWrapper 밖의 예외는 계속 치명 오류로 잡는다", () => {
  const primaryTrace = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [HYPERTEXERP]은(는) 이 컨텍스트에 바인딩되지 않았습니다. [HYPERTEXERP]을(를) 찾을 수 없습니다.",
  );
  assert.equal(analyzeLogs(primaryTrace, dcodeConnections, [], "erp-dcode").fatal?.code, "JNDI_FAILED");

  const unknownJndiTrace = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [UNKNOWN_DB]은(는) 이 컨텍스트에 바인딩되지 않았습니다. [UNKNOWN_DB]을(를) 찾을 수 없습니다.",
  );
  assert.equal(analyzeLogs(unknownJndiTrace, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const nonConnectionWrapperTrace = [
    "javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context",
    "\tat org.apache.naming.NamingContext.lookup(NamingContext.java:824)",
    "\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:54)",
    "\tat com.sfw.context.FrameworkFilter.init(FrameworkFilter.java:49)",
  ].join("\n");
  assert.equal(analyzeLogs(nonConnectionWrapperTrace, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const unregisteredSecondaryTrace = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context",
  );
  assert.equal(
    analyzeLogs(unregisteredSecondaryTrace, { primary: "HYPERTEXERP", secondary: [] }, [], "erp-dcode").fatal?.code,
    "CONTEXT_FAILED",
  );
});

test("Caused by·Suppressed·Root exception 체인에서 순수 보조 JNDI 조회 실패만 CONTEXT_FAILED에서 제외한다", () => {
  const pureJndiChain = dcodeConnectionWrapperTrace("javax.naming.NamingException: Failed to look up datasource", [
    "Caused by: javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context",
    "\tat org.apache.naming.NamingContext.lookup(NamingContext.java:824)",
    "\t... 5 more",
  ]);
  const pureFindings = analyzeLogs(pureJndiChain, dcodeConnections, [], "erp-dcode");
  assert.equal(pureFindings.fatal, null);
  assert.deepEqual(pureFindings.degraded, ["보조 JNDI DUZON_ACTION 조회가 실패했습니다."]);

  const nonJndiCause = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context",
    ["Caused by: java.io.IOException: disk error", "\tat java.io.FileInputStream.open(Native Method)"],
  );
  assert.equal(analyzeLogs(nonJndiCause, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const nonJndiOuter = dcodeConnectionWrapperTrace("java.lang.RuntimeException: wrapper init error", [
    "Caused by: javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context",
    "\tat org.apache.naming.NamingContext.lookup(NamingContext.java:824)",
  ]);
  assert.equal(analyzeLogs(nonJndiOuter, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const nonJndiSuppressed = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context",
    ["\tSuppressed: java.lang.IllegalStateException: cleanup failed", "\t\tat com.sfw.queue.ConnectionWrapper.close(ConnectionWrapper.java:90)"],
  );
  assert.equal(analyzeLogs(nonJndiSuppressed, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const unknownSuppressed = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context",
    ["\tSuppressed: javax.naming.NameNotFoundException: Name [UNKNOWN_DB] is not bound in this Context", "\t\tat org.apache.naming.NamingContext.lookup(NamingContext.java:824)"],
  );
  assert.equal(analyzeLogs(unknownSuppressed, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const unknownOuterWithSecondarySuppressed = dcodeConnectionWrapperTrace(
    "javax.naming.NamingException: Failed to look up [UNKNOWN_DB]",
    ["\tSuppressed: javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context", "\t\tat org.apache.naming.NamingContext.lookup(NamingContext.java:824)"],
  );
  assert.equal(
    analyzeLogs(unknownOuterWithSecondarySuppressed, dcodeConnections, [], "erp-dcode").fatal?.code,
    "CONTEXT_FAILED",
  );

  const rootCauseNonJndi = dcodeConnectionWrapperTrace(
    "javax.naming.NamingException: Cannot create resource [Root exception is java.sql.SQLException: driver error]; remaining name 'DUZON_ACTION'",
  );
  assert.equal(analyzeLogs(rootCauseNonJndi, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const primaryInCause = dcodeConnectionWrapperTrace("javax.naming.NamingException: Failed to look up [DUZON_ACTION]", [
    "Caused by: javax.naming.NameNotFoundException: Name [HYPERTEXERP] is not bound in this Context",
    "\tat org.apache.naming.NamingContext.lookup(NamingContext.java:824)",
  ]);
  assert.equal(analyzeLogs(primaryInCause, dcodeConnections, [], "erp-dcode").fatal?.code, "JNDI_FAILED");

  const secondaryWithUnknownCause = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context",
    ["Caused by: javax.naming.NameNotFoundException: Name [UNKNOWN_DB] is not bound in this Context", "\t... 2 more"],
  );
  assert.equal(analyzeLogs(secondaryWithUnknownCause, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const unknownOuterWithSecondaryCause = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [UNKNOWN_DB] is not bound in this Context",
    ["Caused by: javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context", "\t... 2 more"],
  );
  assert.equal(
    analyzeLogs(unknownOuterWithSecondaryCause, dcodeConnections, [], "erp-dcode").fatal?.code,
    "CONTEXT_FAILED",
  );

  const inlineUnknownRoot = dcodeConnectionWrapperTrace(
    "javax.naming.NamingException: Cannot resolve [CONTROL] [Root exception is javax.naming.NameNotFoundException: Name [UNKNOWN_DB] is not bound in this Context]",
  );
  assert.equal(analyzeLogs(inlineUnknownRoot, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const inlineJavaLangException = dcodeConnectionWrapperTrace(
    "javax.naming.NamingException: Cannot resolve [CONTROL] [Root exception is java.lang.Exception: failed]",
  );
  assert.equal(analyzeLogs(inlineJavaLangException, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const inlineValidRoot = dcodeConnectionWrapperTrace(
    "javax.naming.NamingException: Cannot create resource [Root exception is javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context]",
  );
  const inlineValidFindings = analyzeLogs(inlineValidRoot, dcodeConnections, [], "erp-dcode");
  assert.equal(inlineValidFindings.fatal, null);
  assert.deepEqual(inlineValidFindings.degraded, ["보조 JNDI DUZON_ACTION 조회가 실패했습니다."]);
});

test("Tomcat 진단문 부분 이름·접미 문자는 등록 보조 JNDI로 오인하지 않고 Error 접미 보조 이름은 허용한다", () => {
  const partialSegmentLog = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [CONTROL/UNKNOWN_DB] is not bound in this Context. Unable to find [CONTROL].",
  );
  const partialSegmentFindings = analyzeLogs(
    partialSegmentLog,
    { primary: "HYPERTEXERP", secondary: ["CONTROL"] },
    [],
    "erp-dcode",
  );
  assert.equal(partialSegmentFindings.fatal?.code, "CONTEXT_FAILED");
  assert.deepEqual(partialSegmentFindings.degraded, []);

  const trailingHyphenLog = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [CONTROL-] is not bound in this Context.",
  );
  const trailingHyphenFindings = analyzeLogs(
    trailingHyphenLog,
    { primary: "HYPERTEXERP", secondary: ["CONTROL"] },
    [],
    "erp-dcode",
  );
  assert.equal(trailingHyphenFindings.fatal?.code, "CONTEXT_FAILED");
  assert.deepEqual(trailingHyphenFindings.degraded, []);

  const nestedBothRegisteredLog = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [CONTROL/AUX] is not bound in this Context. Unable to find [CONTROL].",
  );
  const nestedBothFindings = analyzeLogs(
    nestedBothRegisteredLog,
    { primary: "HYPERTEXERP", secondary: ["CONTROL", "CONTROL/AUX"] },
    [],
    "erp-dcode",
  );
  assert.equal(nestedBothFindings.fatal, null);
  assert.deepEqual(nestedBothFindings.degraded, ["보조 JNDI CONTROL/AUX 조회가 실패했습니다."]);

  const errorNamedSecondaryLog = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [BillingError] is not bound in this Context. Unable to find [BillingError].",
  );
  const billingFindings = analyzeLogs(
    errorNamedSecondaryLog,
    { primary: "HYPERTEXERP", secondary: ["BillingError"] },
    [],
    "erp-dcode",
  );
  assert.equal(billingFindings.fatal, null);
  assert.deepEqual(billingFindings.degraded, ["보조 JNDI BillingError 조회가 실패했습니다."]);

  const cannotResolveRegistered = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Cannot resolve CONTROL",
  );
  const cannotResolveRegFindings = analyzeLogs(cannotResolveRegistered, dcodeConnections, [], "erp-dcode");
  assert.equal(cannotResolveRegFindings.fatal, null);
  assert.deepEqual(cannotResolveRegFindings.degraded, ["보조 JNDI CONTROL 조회가 실패했습니다."]);

  for (const header of [
    "javax.naming.NameNotFoundException: Cannot resolve name [CONTROL]",
    "javax.naming.NameNotFoundException: Cannot resolve JNDI name [CONTROL]",
    "javax.naming.NameNotFoundException: Resource [java:comp/env/CONTROL] not found",
  ]) {
    const findings = analyzeLogs(dcodeConnectionWrapperTrace(header), dcodeConnections, [], "erp-dcode");
    assert.equal(findings.fatal, null, header);
    assert.deepEqual(findings.degraded, ["보조 JNDI CONTROL 조회가 실패했습니다."], header);
  }

  for (const invalidTargetHeader of [
    "javax.naming.NameNotFoundException: Cannot resolve [CONTROL.]",
    'javax.naming.NameNotFoundException: Cannot resolve "CONTROL:archive"',
    "javax.naming.NameNotFoundException: Cannot resolve CONTROL:archive",
  ]) {
    const findings = analyzeLogs(dcodeConnectionWrapperTrace(invalidTargetHeader), dcodeConnections, [], "erp-dcode");
    assert.equal(findings.fatal?.code, "CONTEXT_FAILED", invalidTargetHeader);
  }

  for (const name of ["other/billing", "other.billing", "pool", "AFTER"]) {
    const header = `javax.naming.NameNotFoundException: Cannot resolve ${name}; remaining name 'CONTROL'`;
    assert.equal(
      analyzeLogs(dcodeConnectionWrapperTrace(header), dcodeConnections, [], "erp-dcode").fatal?.code,
      "CONTEXT_FAILED",
      `unregistered: ${name}`,
    );
    assert.equal(
      analyzeLogs(
        dcodeConnectionWrapperTrace(header),
        { primary: name, secondary: ["CONTROL"] },
        [],
        "erp-dcode",
      ).fatal?.code,
      "JNDI_FAILED",
      `primary: ${name}`,
    );
  }

  for (const driverInitHeader of [
    "javax.naming.NamingException: Failed to initialize DataSource CONTROL after successful JNDI lookup: JDBC driver initialization failed",
    "javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context [Root exception is javax.naming.NamingException: JDBC driver initialization failed]",
  ]) {
    assert.equal(
      analyzeLogs(dcodeConnectionWrapperTrace(driverInitHeader), dcodeConnections, [], "erp-dcode").fatal?.code,
      "CONTEXT_FAILED",
      driverInitHeader,
    );
  }

  assert.equal(
    analyzeLogs(
      dcodeConnectionWrapperTrace("javax.naming.NameNotFoundException: HYPERTEXERP; remaining name 'CONTROL'"),
      dcodeConnections,
      [],
      "erp-dcode",
    ).fatal?.code,
    "JNDI_FAILED",
  );
  assert.equal(
    analyzeLogs(
      dcodeConnectionWrapperTrace("javax.naming.NameNotFoundException: UNKNOWN_DB; remaining name 'CONTROL'"),
      dcodeConnections,
      [],
      "erp-dcode",
    ).fatal?.code,
    "CONTEXT_FAILED",
  );

  for (const wrapper of [
    "javax.naming.NamingException: An error occurred during JNDI lookup",
    "javax.naming.NamingException: Unexpected failure while initializing JDBC pool",
    "javax.naming.NamingException: Failed to initialize DataSource",
    "javax.naming.NamingException: Failed to initialize DataSource during startup",
    "javax.naming.NamingException: DataSource temporarily unavailable",
    "javax.naming.NamingException: DataSource resolution failed",
    "javax.naming.NamingException: JNDI lookup failed for the following reason",
    "javax.naming.NamingException: JNDI provider could not complete the lookup",
  ]) {
    const log = [
      wrapper,
      "\tat com.sfw.queue.ConnectionWrapper.datasourceSetter(ConnectionWrapper.java:36)",
      "\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:54)",
      "Caused by: javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context",
      "\t... 2 more",
    ].join("\n");
    const findings = analyzeLogs(log, dcodeConnections, [], "erp-dcode");
    assert.equal(findings.fatal, null, wrapper);
    assert.deepEqual(findings.degraded, ["보조 JNDI CONTROL 조회가 실패했습니다."], wrapper);
  }

  const cannotResolveUnknownCause = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context",
    ["Caused by: javax.naming.NameNotFoundException: Cannot resolve UNKNOWN_DB", "\t... 5 more"],
  );
  assert.equal(analyzeLogs(cannotResolveUnknownCause, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const namelessNotFoundWithInlineRoot = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: [Root exception is javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context]",
  );
  assert.equal(
    analyzeLogs(namelessNotFoundWithInlineRoot, dcodeConnections, [], "erp-dcode").fatal?.code,
    "CONTEXT_FAILED",
  );

  for (const outer of [
    "javax.naming.NamingException: Lookup of UNKNOWN_DB failed",
    "javax.naming.NamingException: Missing UNKNOWN_DB",
    "javax.naming.NamingException: JNDI lookup failed for billing",
    "javax.naming.NamingException: Failed to initialize DataSource billing",
    "javax.naming.NamingException: DataSource billing is unavailable",
    "javax.naming.NamingException: DataSource supply is unavailable",
  ]) {
    const log = [
      outer,
      "\tat com.sfw.queue.ConnectionWrapper.datasourceSetter(ConnectionWrapper.java:36)",
      "\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:54)",
      "Caused by: javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context",
      "\t... 2 more",
    ].join("\n");
    assert.equal(analyzeLogs(log, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED", outer);
  }

  for (const erpType of ["erp-gg", "erp-ggfac", "erp-dcode"] as const) {
    for (const primaryLine of [
      "[main] ERROR JNDI lookup failed for HYPERTEXERP",
      "HYPERTEXERP: JNDI lookup failed",
      "DataSource [HYPERTEXERP]: JNDI lookup failed",
      "[DataSource: HYPERTEXERP] JNDI lookup failed",
      "(DataSource: HYPERTEXERP) JNDI lookup failed",
      "DataSource (HYPERTEXERP): JNDI lookup failed",
      "DataSource=HYPERTEXERP JNDI lookup failed",
      "DataSource: HYPERTEXERP, JNDI lookup failed",
      "DataSource: HYPERTEXERP: JNDI lookup failed: connection refused",
      "DataSource: HYPERTEXERP: JNDI lookup failed: pool exhausted",
      "DataSource: java:comp/env/HYPERTEXERP: JNDI lookup failed",
      "JNDI lookup failed - HYPERTEXERP",
      "JNDI lookup failed: name=HYPERTEXERP",
      "JNDI lookup failed while resolving HYPERTEXERP",
      "JNDI lookup failed during startup for HYPERTEXERP",
      "JNDI lookup failed: javax.naming.NameNotFoundException: Name [HYPERTEXERP] is not bound in this Context",
      "JNDI lookup failed; nested exception is javax.naming.NameNotFoundException: Name [HYPERTEXERP] is not bound in this Context",
      "ERROR DataSource HYPERTEXERP init failed: javax.naming.NameNotFoundException: Name [jdbc] is not bound in this Context. Unable to find [jdbc].",
      "ERROR HYPERTEXERP: javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context",
      "SEVERE: Name [CONTROL] is not bound (NamingException) while configuring pool for HYPERTEXERP",
      "JNDI lookup failed for HYPERTEXERP; using [CONTROL] instead",
      "JNDI lookup failed for HYPERTEXERP [retry 1]",
    ]) {
      assert.equal(
        analyzeLogs(primaryLine, dcodeConnections, [], erpType).fatal?.code,
        "JNDI_FAILED",
        `${erpType}: ${primaryLine}`,
      );
    }
    for (const secondaryLine of [
      "JNDI lookup failed: javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context",
      "DataSource: java:comp/env/CONTROL: JNDI lookup failed",
      "[2026-12-10 15:00:00] [main] ERROR JNDI lookup failed for CONTROL",
    ]) {
      const findings = analyzeLogs(secondaryLine, dcodeConnections, [], erpType);
      assert.equal(findings.fatal, null, `${erpType}: ${secondaryLine}`);
      assert.deepEqual(findings.degraded, ["보조 JNDI CONTROL 조회가 실패했습니다."], `${erpType}: ${secondaryLine}`);
    }
  }
});

test("Suppressed·Caused by 분기의 공통 생략 프레임(... N more)과 들여쓰기 복귀를 정확히 판정한다", () => {
  const twoFrameParent = [
    "javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context",
    "\tat com.sfw.queue.ConnectionWrapper.datasourceSetter(ConnectionWrapper.java:36)",
    "\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:54)",
  ];
  const auxConnections = { primary: "HYPERTEXERP", secondary: ["CONTROL", "AUX", "DUZON_ACTION"] };

  const causedByOneMore = [
    ...twoFrameParent,
    "Caused by: javax.naming.NameNotFoundException: Name [AUX] is not bound in this Context",
    "\tat com.example.Other.lookup(Other.java:14)",
    "\t... 1 more",
  ].join("\n");
  assert.equal(analyzeLogs(causedByOneMore, auxConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const causedByTwoMore = [
    ...twoFrameParent,
    "Caused by: javax.naming.NameNotFoundException: Name [AUX] is not bound in this Context",
    "\tat com.example.Other.lookup(Other.java:14)",
    "\t... 2 more",
  ].join("\n");
  const causedByTwoMoreFindings = analyzeLogs(causedByTwoMore, auxConnections, [], "erp-dcode");
  assert.equal(causedByTwoMoreFindings.fatal, null);
  assert.deepEqual(causedByTwoMoreFindings.degraded, [
    "보조 JNDI CONTROL 조회가 실패했습니다.",
    "보조 JNDI AUX 조회가 실패했습니다.",
  ]);

  const suppressedOneMore = [
    ...twoFrameParent,
    "\tSuppressed: javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context",
    "\t\tat com.example.Other.lookup(Other.java:14)",
    "\t\t... 1 more",
  ].join("\n");
  assert.equal(analyzeLogs(suppressedOneMore, auxConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const suppressedTwoMore = [
    ...twoFrameParent,
    "\tSuppressed: javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context",
    "\t\tat com.example.Other.lookup(Other.java:14)",
    "\t\t... 2 more",
  ].join("\n");
  const suppressedTwoMoreFindings = analyzeLogs(suppressedTwoMore, auxConnections, [], "erp-dcode");
  assert.equal(suppressedTwoMoreFindings.fatal, null);
  assert.deepEqual(suppressedTwoMoreFindings.degraded, [
    "보조 JNDI CONTROL 조회가 실패했습니다.",
    "보조 JNDI DUZON_ACTION 조회가 실패했습니다.",
  ]);

  const suppressedOutsideWrapper = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context",
    [
      "\tSuppressed: javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context",
      "\t\tat com.example.Other.lookup(Other.java:14)",
      "\t\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:54)",
    ],
  );
  assert.equal(analyzeLogs(suppressedOutsideWrapper, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  const indentedReturnToMainCause = [
    " javax.naming.NamingException: Failed to look up datasource",
    "   at org.apache.catalina.core.ApplicationFilterConfig.initFilter(ApplicationFilterConfig.java:279)",
    "   Suppressed: javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context",
    "     at com.sfw.queue.ConnectionWrapper.datasourceSetter(ConnectionWrapper.java:36)",
    " Caused by: javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context",
    "   at com.sfw.queue.ConnectionWrapper.datasourceSetter(ConnectionWrapper.java:36)",
    "   at com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:54)",
    "   at com.sfw.context.FrameworkFilter.init(FrameworkFilter.java:49)",
  ].join("\n");
  const indentedFindings = analyzeLogs(indentedReturnToMainCause, dcodeConnections, [], "erp-dcode");
  assert.equal(indentedFindings.fatal, null);
  assert.deepEqual(indentedFindings.degraded, [
    "보조 JNDI DUZON_ACTION 조회가 실패했습니다.",
    "보조 JNDI CONTROL 조회가 실패했습니다.",
  ]);
});

test("멀티라인 예외 메시지(빈 줄·설명 줄 포함)에서 보조 JNDI와 치명 IO 스택을 모두 정확히 판정한다", () => {
  const secondaryTrace = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [DUZON_ACTION]은(는) 이 컨텍스트에 바인딩되지 않았습니다. [DUZON_ACTION]을(를) 찾을 수 없습니다.",
  );

  const secondaryWithExtraDetail = [
    "javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context.",
    "    additional lookup details",
    "\tat com.sfw.queue.ConnectionWrapper.datasourceSetter(ConnectionWrapper.java:36)",
    "\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:54)",
  ].join("\n");
  const extraDetailFindings = analyzeLogs(secondaryWithExtraDetail, dcodeConnections, [], "erp-dcode");
  assert.equal(extraDetailFindings.fatal, null);
  assert.deepEqual(extraDetailFindings.degraded, ["보조 JNDI CONTROL 조회가 실패했습니다."]);

  const secondaryWithFatalDetail = [
    "javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context.",
    "    [Root exception is java.io.IOException: broken store]",
    "\tat com.sfw.queue.ConnectionWrapper.datasourceSetter(ConnectionWrapper.java:36)",
    "\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:54)",
  ].join("\n");
  assert.equal(analyzeLogs(secondaryWithFatalDetail, dcodeConnections, [], "erp-dcode").fatal?.code, "CONTEXT_FAILED");

  for (const extraTarget of ["Cannot resolve UNKNOWN_DB", "Cannot resolve HYPERTEXERP"]) {
    const secondaryWithHiddenTarget = [
      "javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context.",
      `    ${extraTarget}`,
      "\tat com.sfw.queue.ConnectionWrapper.datasourceSetter(ConnectionWrapper.java:36)",
      "\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:54)",
    ].join("\n");
    assert.equal(
      analyzeLogs(secondaryWithHiddenTarget, dcodeConnections, [], "erp-dcode").fatal?.code,
      "CONTEXT_FAILED",
      extraTarget,
    );
  }

  const jvmThreadIoAfterSecondary = [
    secondaryTrace,
    'Exception in thread "main" java.io.IOException: cannot load',
    "   see details below",
    "\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:142)",
  ].join("\n");
  const jvmThreadIoFindings = analyzeLogs(jvmThreadIoAfterSecondary, dcodeConnections, [], "erp-dcode");
  assert.equal(jvmThreadIoFindings.fatal?.code, "CONTEXT_FAILED");
  assert.match(jvmThreadIoFindings.fatal?.message ?? "", /java\.io\.IOException: cannot load/);

  const multilineIoAfterSecondary = [
    secondaryTrace,
    "java.io.IOException: cannot load",
    "   see details below",
    "\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:142)",
  ].join("\n");
  const ioFindings = analyzeLogs(multilineIoAfterSecondary, dcodeConnections, [], "erp-dcode");
  assert.equal(ioFindings.fatal?.code, "CONTEXT_FAILED");
  assert.match(ioFindings.fatal?.message ?? "", /java\.io\.IOException: cannot load/);

  const blankLineIoAfterSecondary = [
    secondaryTrace,
    "java.io.IOException: cannot load",
    "",
    "   see details below",
    "\tat com.sfw.core.SFWEngin.StartEngine(SFWEngin.java:142)",
  ].join("\n");
  const blankLineIoFindings = analyzeLogs(blankLineIoAfterSecondary, dcodeConnections, [], "erp-dcode");
  assert.equal(blankLineIoFindings.fatal?.code, "CONTEXT_FAILED");
  assert.match(blankLineIoFindings.fatal?.message ?? "", /java\.io\.IOException: cannot load/);

  const multilineSuppressedThenIoCause = dcodeConnectionWrapperTrace(
    "javax.naming.NameNotFoundException: Name [DUZON_ACTION] is not bound in this Context",
    [
      "\tSuppressed: javax.naming.NameNotFoundException: Name [CONTROL] is not bound in this Context",
      "\t\tmore details on line 2",
      "Caused by: java.io.IOException: disk error",
      "\t... 2 more",
    ],
  );
  const suppressedIoFindings = analyzeLogs(multilineSuppressedThenIoCause, dcodeConnections, [], "erp-dcode");
  assert.equal(suppressedIoFindings.fatal?.code, "CONTEXT_FAILED");
  assert.match(suppressedIoFindings.fatal?.message ?? "", /java\.io\.IOException: disk error/);
});
