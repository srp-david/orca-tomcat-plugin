// 실제 erp-gg 워크트리로 수명주기 전체를 검증한다. 에이전트 셸의 Job Object가 셸 종료와 함께 JVM을 끝내므로
// 기동부터 중지까지 이 프로세스 하나가 살아 있는 동안 이어서 실행한다.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { isEnvelope, isInstanceState, PROD_FINGERPRINTS_FILE, PROD_FINGERPRINTS_PENDING_FILE } from "../../plugin/src/contract.ts";
import { configuredHosts, databaseFingerprint, otrHome, workspaceHosts } from "../../src/config.ts";
import { isPortFree } from "../../src/ports.ts";
import { splitCommandLine, takeSnapshot } from "../../src/process.ts";
import { instancePaths, isProcessAlive } from "../../src/state.ts";

const { values } = parseArgs({ options: { workspace: { type: "string" }, port: { type: "string" } } });
if (!values.workspace || !/^\d+$/.test(values.port ?? "")) {
  console.error("사용법: node test/e2e/erp-gg-smoke.mjs --workspace <erp-gg 워크트리> --port <n>");
  process.exit(2);
}
const workspace = path.resolve(values.workspace);
const port = Number(values.port);
const FIRST_SHUTDOWN_PORT = 18500;
/** 차단 단계에 쓰는 가짜 운영 DB. 전용 홈의 운영 지문에만 더한다. */
const FAKE_PROD = { host: "prod-e2e.fake.example", port: 1521, sid: "PRODE2E" };

const bin = path.resolve(import.meta.dirname, "..", "..", "bin", "orca-tomcat-runner.mjs");
// 사용자의 실제 인스턴스를 건드리지 않도록 설정 파일(config.json·운영 지문 prod-fingerprints.json과 게시 미완료 표시)만 복사한 전용 홈을 쓴다.
// 게시 중이거나 실제 운영 지문이 없으면 실행하지 않는다. 실제 지문 위에 가짜 운영 DB 지문을 더해 차단 단계를 늘 검증한다.
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "otr-e2e-")));
const devHosts = [];
const outputs = [];

async function cli(command, ...args) {
  const child = spawn(process.execPath, [bin, command, ...args, "--json"], {
    env: { ...process.env, OTR_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const [code] = await once(child, "close");
  outputs.push(stdout, stderr);
  const envelope = JSON.parse(stdout);
  assert.ok(isEnvelope(envelope), `${command} 출력이 v1 봉투가 아니다`);
  assert.equal(envelope.command, command);
  assert.equal(code === 0, envelope.ok, `${command} 종료 코드 ${code}와 ok=${envelope.ok}가 어긋난다`);
  return envelope;
}
const here = ["--workspace", workspace];

async function succeed(command, ...args) {
  const envelope = await cli(command, ...args);
  assert.ok(envelope.ok, `${command} 실패: ${JSON.stringify(envelope.error)}`);
  return envelope;
}

async function fail(code, command, ...args) {
  const envelope = await cli(command, ...args);
  assert.equal(envelope.ok, false, `${command}이(가) 성공했다`);
  assert.equal(envelope.error.code, code);
}

async function gitStatus() {
  const { stdout } = await promisify(execFile)("git", ["-C", workspace, "status", "--porcelain"], { windowsHide: true });
  return stdout;
}

async function instanceJvms(catalinaBase) {
  const snapshot = await takeSnapshot([]);
  assert.ok(snapshot, "프로세스 목록을 조회하지 못했다");
  return snapshot.processes
    .filter((entry) => entry.commandLine && splitCommandLine(entry.commandLine).includes(`-Dcatalina.base=${catalinaBase}`))
    .map((entry) => entry.pid);
}

async function step(title, run) {
  const started = Date.now();
  const result = await run();
  console.log(`PASS ${title} (${Date.now() - started} ms)`);
  return result;
}

let paths = null;
try {
  // 게시 중(미완료 표시)이면 지문이 바뀌는 중이다. 복사 앞뒤로 표시가 없을 때만 그 사이의 지문 하나를 쓴다.
  const pending = () => fs.existsSync(path.join(otrHome(), PROD_FINGERPRINTS_PENDING_FILE));
  assert.ok(!pending(), "플러그인의 운영 지문 게시가 끝나지 않았습니다. 플러그인 설정을 다시 저장한 뒤 실행하세요.");
  for (const file of ["config.json", PROD_FINGERPRINTS_FILE]) {
    if (fs.existsSync(path.join(otrHome(), file))) fs.copyFileSync(path.join(otrHome(), file), path.join(home, file));
  }
  assert.ok(!pending(), "복사하는 동안 운영 지문 게시가 시작됐습니다. 다시 실행하세요.");
  const fingerprintFile = path.join(home, PROD_FINGERPRINTS_FILE);
  const published = fs.existsSync(fingerprintFile)
    ? JSON.parse(fs.readFileSync(fingerprintFile, "utf8").replace(/^\uFEFF/, ""))
    : { schemaVersion: 1, prodFingerprints: [], invalid: false };
  // 실제 운영 지문이 없으면 이 작업트리가 운영 DB를 가리켜도 알아볼 수 없다. 실제 Tomcat을 띄우기 전에 멈춘다.
  assert.ok(
    published.invalid === false && Array.isArray(published.prodFingerprints) && published.prodFingerprints.length > 0,
    "실제 운영 지문이 없거나 틀려 수동 E2E를 하지 않습니다. Tomcat 패널 설정 탭에 운영 DB 접속을 적으세요.",
  );
  published.prodFingerprints = [...published.prodFingerprints, databaseFingerprint(FAKE_PROD)];
  fs.writeFileSync(fingerprintFile, JSON.stringify(published));
  devHosts.push(...configuredHosts(home), ...workspaceHosts(workspace));

  await step("사전 확인: 워크트리 깨끗함, 포트 비점유", async () => {
    assert.equal(await gitStatus(), "");
    for (const candidate of [port, FIRST_SHUTDOWN_PORT]) assert.ok(await isPortFree(candidate), `포트 ${candidate} 점유`);
  });

  await step("doctor가 DEV로 판정한다", async () => {
    const { data } = await succeed("doctor", ...here);
    assert.ok(data.dbSummary.length > 0);
    for (const { target } of data.dbSummary) assert.match(target, /^DEV \*\*\*:/);
    paths = instancePaths(home, data.id);
    const { data: current } = await succeed("status", ...here);
    assert.deepEqual(current, { id: data.id, status: "stopped", instance: null });
  });

  await step("가짜 운영 DB는 PROD_DB_BLOCKED이고 JVM이 생기지 않는다", async () => {
    const fakeProd = path.join(home, "fake-prod-context.xml");
    fs.writeFileSync(
      fakeProd,
      `<Context><Resource name="HYPERTEXERP" type="javax.sql.DataSource" driverClassName="oracle.jdbc.OracleDriver"
        url="jdbc:oracle:thin:@${FAKE_PROD.host}:${FAKE_PROD.port}:${FAKE_PROD.sid}" username="fake-user" password="fake-password"/></Context>`,
    );
    await fail("PROD_DB_BLOCKED", "start", ...here, "--context-xml", fakeProd, "--port", String(port));
    assert.equal(fs.existsSync(paths.dir), false, "차단된 start가 인스턴스 폴더를 만들었다");
    assert.deepEqual(await instanceJvms(paths.dir), []);
    assert.ok(await isPortFree(port));
  });

  const started = await step("start가 준비 완료까지 가고 그동안의 동시 start는 INSTANCE_BUSY다", async () => {
    const first = succeed("start", ...here, "--port", String(port));
    first.catch(() => {});
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(paths.lockFile) && Date.now() < deadline) await sleep(20);
    await fail("INSTANCE_BUSY", "start", ...here, "--port", String(port));
    const envelope = await first;
    const { data } = envelope;
    assert.ok(isInstanceState(data));
    assert.equal(data.status, "running");
    assert.equal(data.webReady, true);
    assert.equal(data.dbConnectivity, "unverified");
    assert.equal(data.ports.http, port);
    assert.equal(data.sessionCookieName, `JSESSIONID_${data.id}`);
    assert.ok(data.processCreatedAt);
    assert.ok(envelope.warnings.some((warning) => warning.includes("아마란스")));
    return data;
  });

  await step("실행 중 start는 ALREADY_RUNNING이고 JVM은 하나다", async () => {
    await fail("ALREADY_RUNNING", "start", ...here);
    assert.deepEqual(await instanceJvms(paths.dir), [started.pid]);
  });

  await step("index.jsp 세션 쿠키와 websquare.html을 확인한다", async () => {
    const index = await fetch(`${started.url}index.jsp`);
    assert.equal(index.status, 200);
    const cookies = index.headers.getSetCookie();
    assert.ok(cookies.some((cookie) => cookie.startsWith(`${started.sessionCookieName}=`)), "인스턴스 세션 쿠키가 없다");
    assert.equal((await fetch(`${started.url}websquare/websquare.html`)).status, 200);
  });

  await step("status가 running이다", async () => {
    const { data } = await succeed("status", ...here);
    assert.equal(data.status, "running");
    assert.equal(data.instance.pid, started.pid);
    assert.equal(data.instance.webReady, true);
    const { data: everything } = await succeed("status", "--all");
    assert.equal(everything.instances.find((instance) => instance.id === started.id)?.status, "running");
  });

  await step("sync가 실행 중에 성공한다", async () => {
    const { data } = await succeed("sync", ...here);
    assert.ok(data.skipped > 0);
  });

  const restarted = await step("restart가 같은 포트의 새 JVM으로 바꾼다", async () => {
    const { data } = await succeed("restart", ...here, "--no-build");
    assert.equal(data.status, "running");
    assert.deepEqual(data.ports, started.ports);
    assert.notEqual(data.pid, started.pid);
    assert.equal(isProcessAlive(started.pid), false);
    return data;
  });

  await step("shutdown 토큰과 DB 호스트가 출력·state.json에 없고 토큰은 로그에도 없다", async () => {
    const token = fs.readFileSync(paths.secretFile, "utf8");
    assert.match(token, /^[0-9a-f]{64}$/);
    const visible = [...outputs, fs.readFileSync(paths.stateFile, "utf8")].join("\n");
    for (const secret of [token, ...devHosts]) assert.ok(!visible.includes(secret), "비밀값이 노출됐다");
    for (const name of fs.readdirSync(paths.logs)) {
      assert.ok(!fs.readFileSync(path.join(paths.logs, name), "utf8").includes(token), `${name}에 토큰이 있다`);
    }
  });

  await step("stop이 PID 소멸과 포트 해제까지 확인한다", async () => {
    const { data } = await succeed("stop", ...here);
    assert.equal(data.status, "stopped");
    assert.equal(data.pid, null);
    assert.equal(isProcessAlive(restarted.pid), false);
    assert.deepEqual(await instanceJvms(paths.dir), []);
    for (const released of new Set([port, restarted.ports.shutdown, FIRST_SHUTDOWN_PORT])) {
      assert.ok(await isPortFree(released), `포트 ${released}이(가) 남아 있다`);
    }
    const { data: after } = await succeed("status", ...here);
    assert.equal(after.status, "stopped");
  });

  await step("워크트리가 그대로다", async () => assert.equal(await gitStatus(), ""));
  console.log("OK");
} catch (error) {
  console.error(`FAIL ${error.stack ?? error}`);
  process.exitCode = 1;
} finally {
  await cleanUp();
}

/** 전용 홈 아래에서 뜬 JVM만 정리한다. 남은 JVM이 있으면 stop할 수 있게 홈을 지우지 않는다. */
async function cleanUp() {
  try {
    if (paths !== null && (await instanceJvms(paths.dir)).length > 0) await cli("stop", ...here, "--force");
    assert.deepEqual(paths === null ? [] : await instanceJvms(paths.dir), []);
    fs.rmSync(home, { recursive: true, force: true });
  } catch (error) {
    console.error(`정리하지 못했습니다. OTR_HOME=${home}\n${error.stack ?? error}`);
    process.exitCode = 1;
  }
}
