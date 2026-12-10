import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { gradleInvocation, runGradle } from "../src/builder.ts";
import { OtrError } from "../src/errors.ts";
import {
  cleanEnv,
  jvmArguments,
  judgeOwnership,
  splitCommandLine,
  stopProcess,
  takeSnapshot,
  withoutDbEnv,
  type ExpectedProcess,
  type Snapshot,
} from "../src/process.ts";
import { instancePaths, isProcessAlive } from "../src/state.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "otr-process-"));
const children: ChildProcess[] = [];
after(() => {
  for (const child of children) child.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const UUID = "11111111-2222-3333-4444-555555555555";
const BASE = "C:\\Users\\fake user\\.otr\\instances\\0123456789ab";
const JAVA = "C:\\Program Files\\Java\\jdk8\\bin\\java.exe";
const hasCode = (code: string) => (error: unknown) => error instanceof OtrError && error.code === code;

function expected(patch: Partial<ExpectedProcess> = {}): ExpectedProcess {
  return { pid: 4321, javaExe: JAVA, instanceUuid: UUID, catalinaBase: BASE, shutdownPort: 18500, ...patch };
}
function snapshot(
  process: Partial<Snapshot["processes"][number]> | null = {},
  listenerPid: number | null = 4321,
  shutdownPort = 18500,
): Snapshot {
  return {
    processes:
      process === null
        ? []
        : [
            {
              pid: 4321,
              executablePath: JAVA.toUpperCase(),
              commandLine: `"${JAVA}" -Xmx1024m "-Dcatalina.base=${BASE}" -Dotr.instance=${UUID} org.apache.catalina.startup.Bootstrap start`,
              createdAt: "2026-01-01T00:00:00.0000000Z",
              ...process,
            },
          ],
    listeners: listenerPid === null ? [] : [{ address: "127.0.0.1", port: shutdownPort, pid: listenerPid }],
  };
}

test("실행 파일·인스턴스·catalina.base가 모두 맞을 때만 소유로 판정한다", () => {
  const owned = judgeOwnership(snapshot(), expected());
  assert.deepEqual([owned.verdict, owned.pid, owned.shutdownListener], ["owned", 4321, "ours"]);
  for (const other of [
    { executablePath: "C:\\other\\java.exe" },
    { commandLine: `java "-Dcatalina.base=${BASE}" -Dotr.instance=${UUID}-x Bootstrap` },
    { commandLine: `java "-Dcatalina.base=${BASE}2" -Dotr.instance=${UUID} Bootstrap` },
    { commandLine: `notepad "notes about -Dotr.instance=${UUID} -Dcatalina.base=${BASE}"` },
  ]) {
    assert.equal(judgeOwnership(snapshot(other), expected()).verdict, "mismatch");
  }
});

test("조회하지 못했거나 권한이 없으면 unknown이다", () => {
  assert.equal(judgeOwnership(null, expected()).verdict, "unknown");
  assert.equal(judgeOwnership(snapshot({ commandLine: null }), expected()).verdict, "unknown");
  assert.equal(judgeOwnership(snapshot({ executablePath: null }), expected()).verdict, "unknown");
});

test("PID가 없으면 gone, shutdown 리스너는 별도로 판정한다", () => {
  assert.equal(judgeOwnership(snapshot(null), expected()).verdict, "gone");
  assert.equal(judgeOwnership(snapshot({}, null), expected()).shutdownListener, "none");
  assert.equal(judgeOwnership(snapshot({}, 999), expected()).shutdownListener, "other");
});

function withListener(base: Snapshot, address: string, pid: number, port = 18500): Snapshot {
  return { ...base, listeners: [...base.listeners, { address, port, pid }] };
}

test("같은 포트를 다른 PID가 어느 주소로든 열었으면 우리 리스너가 있어도 other다", () => {
  for (const address of ["127.0.0.1", "0.0.0.0", "::", "::1"]) {
    for (const base of [snapshot({}, null), snapshot()]) {
      assert.equal(judgeOwnership(withListener(base, address, 999), expected()).shutdownListener, "other", address);
    }
  }
});

test("127.0.0.1을 우리 PID가 열었을 때만 ours이고 다른 포트의 리스너는 상관없다", () => {
  const onlyWildcard = withListener(snapshot({}, null), "0.0.0.0", 4321);
  assert.equal(judgeOwnership(onlyWildcard, expected()).shutdownListener, "none");
  assert.equal(judgeOwnership(withListener(snapshot(), "0.0.0.0", 4321), expected()).shutdownListener, "ours");
  assert.equal(judgeOwnership(withListener(snapshot(), "0.0.0.0", 999, 18501), expected()).shutdownListener, "ours");
});

test("PID를 기록하기 전에 끊긴 기동은 인스턴스 UUID로 찾는다", () => {
  const found = judgeOwnership(snapshot(), expected({ pid: null }));
  assert.deepEqual([found.verdict, found.pid], ["owned", 4321]);
  assert.equal(judgeOwnership(snapshot({ commandLine: "java -version" }), expected({ pid: null })).verdict, "gone");
});

test("Windows 명령행을 따옴표와 역슬래시 규칙대로 나눈다", () => {
  assert.deepEqual(splitCommandLine(`"C:\\a b\\java.exe" "-Dx=C:\\d e\\\\" -Dy="q r" "say \\"hi\\"" plain\\path`), [
    "C:\\a b\\java.exe",
    "-Dx=C:\\d e\\",
    "-Dy=q r",
    'say "hi"',
    "plain\\path",
  ]);
});

async function fakeJvm(options: { ignoreToken?: boolean } = {}) {
  const script = `const net=require("node:net");
    const s=net.createServer(c=>{let d="";c.on("data",b=>{d+=b;process.stdout.write("got:"+b);
      if(d.startsWith("the-token")&&!${options.ignoreToken === true})process.exit(0)});c.on("error",()=>{})});
    s.listen(0,"127.0.0.1",()=>process.stdout.write("port:"+s.address().port+"\\n"));`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  while (!/port:\d+\n/.test(output)) await once(child.stdout, "data");
  const port = Number(/port:(\d+)/.exec(output)![1]);
  return { child, pid: child.pid!, port, received: () => output.split("got:").slice(1).join("") };
}

function stopArgs(jvm: { pid: number; port: number }, live: () => Snapshot | null, force = false) {
  return {
    expected: expected({ pid: jvm.pid, shutdownPort: jvm.port }),
    token: "the-token",
    force,
    timeoutMs: 700,
    takeSnapshot: async () => live(),
  };
}

const ownedBy = (jvm: { pid: number; port: number }): Snapshot => ({
  ...snapshot({ pid: jvm.pid }, jvm.pid, jvm.port),
});

test("소유가 확인되면 토큰을 보내고 PID가 사라질 때까지 기다린다", async () => {
  const jvm = await fakeJvm();
  assert.deepEqual(await stopProcess(stopArgs(jvm, () => ownedBy(jvm))), { forced: false, alreadyGone: false });
  assert.equal(isProcessAlive(jvm.pid), false);
});

test("소유가 아니거나 알 수 없으면 force여도 신호를 보내지 않는다", async () => {
  const jvm = await fakeJvm();
  const cases: [string, () => Snapshot | null][] = [
    ["OWNERSHIP_MISMATCH", () => snapshot({ pid: jvm.pid, executablePath: "C:\\x\\java.exe" }, jvm.pid, jvm.port)],
    ["OWNERSHIP_UNKNOWN", () => snapshot({ pid: jvm.pid, commandLine: null }, jvm.pid, jvm.port)],
    ["OWNERSHIP_UNKNOWN", () => null],
  ];
  for (const [code, live] of cases) {
    for (const force of [false, true]) {
      await assert.rejects(stopProcess(stopArgs(jvm, live, force)), hasCode(code));
    }
  }
  assert.equal(jvm.received(), "");
  assert.equal(isProcessAlive(jvm.pid), true);
});

test("shutdown 리스너가 다른 프로세스 것이거나 없으면 force여도 토큰도 강제 종료도 보내지 않는다", async () => {
  const jvm = await fakeJvm();
  const cases: [string, string, number | null][] = [
    ["OWNERSHIP_MISMATCH", "stale", 999],
    ["OWNERSHIP_UNKNOWN", "unknown", null],
  ];
  for (const [code, status, listener] of cases) {
    for (const force of [false, true]) {
      await assert.rejects(
        stopProcess(stopArgs(jvm, () => snapshot({ pid: jvm.pid }, listener, jvm.port), force)),
        (error: unknown) => hasCode(code)(error) && (error as OtrError).details?.status === status,
      );
    }
  }
  assert.equal(jvm.received(), "");
  assert.equal(isProcessAlive(jvm.pid), true);
});

test("다른 PID의 wildcard 리스너가 있으면 첫 조회와 강제 종료 직전 조회 모두 거절한다", async () => {
  const jvm = await fakeJvm({ ignoreToken: true });
  for (const address of ["0.0.0.0", "::", "::1"]) {
    for (const base of [ownedBy(jvm), snapshot({ pid: jvm.pid }, null)]) {
      const foreign = withListener(base, address, 999, jvm.port);
      for (const force of [false, true]) {
        await assert.rejects(stopProcess(stopArgs(jvm, () => foreign, force)), hasCode("OWNERSHIP_MISMATCH"));
      }
    }
  }
  assert.equal(jvm.received(), "");
  for (const address of ["0.0.0.0", "::"]) {
    const foreign = withListener(snapshot({ pid: jvm.pid }, null), address, 999, jvm.port);
    await assert.rejects(stopProcess(stopArgs(jvm, ownedThen(jvm, foreign), true)), hasCode("OWNERSHIP_MISMATCH"));
  }
  assert.equal(isProcessAlive(jvm.pid), true);
});

test("shutdown 토큰이 없으면 force여도 정상 종료를 건너뛰고 죽이지 않는다", async () => {
  const jvm = await fakeJvm();
  await assert.rejects(
    stopProcess({ ...stopArgs(jvm, () => ownedBy(jvm), true), token: null }),
    hasCode("OWNERSHIP_UNKNOWN"),
  );
  assert.equal(isProcessAlive(jvm.pid), true);
});

test("제한 시간을 넘기면 STOP_TIMEOUT이고 강제 종료하지 않는다", async () => {
  const jvm = await fakeJvm({ ignoreToken: true });
  await assert.rejects(stopProcess(stopArgs(jvm, () => ownedBy(jvm))), hasCode("STOP_TIMEOUT"));
  assert.match(jvm.received(), /^the-token/);
  assert.equal(isProcessAlive(jvm.pid), true);
  assert.deepEqual(await stopProcess(stopArgs(jvm, () => ownedBy(jvm), true)), { forced: true, alreadyGone: false });
  assert.equal(isProcessAlive(jvm.pid), false);
});

function ownedThen(jvm: { pid: number; port: number }, beforeKill: Snapshot | null): () => Snapshot | null {
  let calls = 0;
  return () => (calls++ === 0 ? ownedBy(jvm) : beforeKill);
}

test("강제 종료 직전에 소유가 바뀌었거나 확인되지 않으면 죽이지 않는다", async () => {
  const jvm = await fakeJvm({ ignoreToken: true });
  const cases: [string, Snapshot | null][] = [
    ["OWNERSHIP_MISMATCH", snapshot({ pid: jvm.pid, executablePath: "C:\\x.exe" }, null)],
    ["OWNERSHIP_MISMATCH", snapshot({ pid: jvm.pid }, 999, jvm.port)],
    ["OWNERSHIP_MISMATCH", snapshot({ pid: jvm.pid, createdAt: "2026-01-01T00:00:01.0000000Z" }, jvm.pid, jvm.port)],
    ["OWNERSHIP_UNKNOWN", snapshot({ pid: jvm.pid, createdAt: null }, jvm.pid, jvm.port)],
    ["OWNERSHIP_UNKNOWN", null],
  ];
  for (const [code, beforeKill] of cases) {
    await assert.rejects(stopProcess(stopArgs(jvm, ownedThen(jvm, beforeKill), true)), hasCode(code));
  }
  assert.equal(isProcessAlive(jvm.pid), true);
});

test("정상 종료 시도 중 shutdown 소켓이 먼저 닫혔어도 같은 프로세스면 강제 종료한다", async () => {
  const jvm = await fakeJvm({ ignoreToken: true });
  const outcome = await stopProcess(stopArgs(jvm, ownedThen(jvm, snapshot({ pid: jvm.pid }, null)), true));
  assert.deepEqual(outcome, { forced: true, alreadyGone: false });
  assert.equal(isProcessAlive(jvm.pid), false);
});

test("이미 사라진 프로세스는 신호 없이 끝난 것으로 본다", async () => {
  const server = net.createServer(() => assert.fail("다른 프로세스에 연결했다")).listen(0, "127.0.0.1").unref();
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  const outcome = await stopProcess(stopArgs({ pid: 4321, port }, () => snapshot(null, 999, port), true));
  assert.deepEqual(outcome, { forced: false, alreadyGone: true });
  server.close();
});

test("실제 CIM·TCP 조회로 프로세스와 리스너 소유자를 읽는다", { skip: process.platform !== "win32" }, async () => {
  const jvm = await fakeJvm();
  const live = await takeSnapshot([jvm.pid]);
  const found = live?.processes.find((entry) => entry.pid === jvm.pid);
  assert.equal(found?.executablePath?.toLowerCase(), process.execPath.toLowerCase());
  assert.match(found?.createdAt ?? "", /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.equal(live?.listeners.find((entry) => entry.port === jvm.port)?.pid, jvm.pid);
});

test("JVM 인자는 격리 경로·프로필·인스턴스 표시를 담고 디버그는 루프백에만 연다", () => {
  const paths = instancePaths("C:\\home", "0123456789ab");
  const base = { erpType: "erp-gg" as const, tomcatHome: "C:\\tomcat", paths, instanceUuid: UUID };
  const args = jvmArguments({ ...base, jdwpPort: null });
  for (const flag of [
    "-Xms256m",
    "-Xmx1024m",
    "-XX:MaxMetaspaceSize=384m",
    "-Dfile.encoding=UTF-8",
    `-DWEBSQUARE_HOME=${paths.websquareHome}`,
    "-Dcatalina.home=C:\\tomcat",
    `-Dcatalina.base=${paths.dir}`,
    `-Djava.io.tmpdir=${path.join(paths.dir, "temp")}`,
    `-Djava.util.logging.config.file=${path.join(paths.conf, "logging.properties")}`,
    "-Djava.util.logging.manager=org.apache.juli.ClassLoaderLogManager",
    "-Dsfw.profile=local",
    "-Dgg.role=web",
    `-Dotr.instance=${UUID}`,
  ]) {
    assert.ok(args.includes(flag), flag);
  }
  assert.deepEqual(args.slice(-2), ["org.apache.catalina.startup.Bootstrap", "start"]);
  assert.ok(!args.some((arg) => arg.includes("jdwp")));
  // 운영 배치 job은 sfw.scheduler=true인 서버에서만 돈다. 운영 조회 모드에서도 러너는 이 값을 켜지 않는다.
  assert.ok(!args.some((arg) => /sfw\.scheduler/i.test(arg)));
  assert.ok(
    jvmArguments({ ...base, jdwpPort: 15005 }).includes(
      "-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:15005",
    ),
  );
});

test("erp-ggfac도 IntelliJ 실행 설정과 같은 프로필·역할 속성으로 띄운다", () => {
  const paths = instancePaths("C:\\home", "0123456789ab");
  const args = jvmArguments({ erpType: "erp-ggfac", tomcatHome: "C:\\tomcat", paths, instanceUuid: UUID, jdwpPort: null });
  assert.deepEqual(
    args.filter((arg) => /^-D(?:sfw\.profile|gg\.role|dcode\.role)=/.test(arg)),
    ["-Dsfw.profile=local", "-Dgg.role=web"],
  );
  assert.ok(args.includes(`-DWEBSQUARE_HOME=${paths.websquareHome}`), "인스턴스별 WebSquare 홈을 쓴다");
});

test("erp-dcode는 -Ddcode.role=web만 넣고 -Dsfw.profile과 -Dgg.role=web은 넣지 않는다", () => {
  const paths = instancePaths("C:\\home", "0123456789ab");
  const args = jvmArguments({ erpType: "erp-dcode", tomcatHome: "C:\\tomcat", paths, instanceUuid: UUID, jdwpPort: null });
  assert.deepEqual(
    args.filter((arg) => /^-D(?:sfw\.profile|gg\.role|dcode\.role)=/.test(arg)),
    ["-Ddcode.role=web"],
  );
  assert.ok(!args.some((arg) => arg.startsWith("-Dsfw.profile")));
  assert.ok(!args.includes("-Dgg.role=web"));
  assert.ok(args.includes(`-DWEBSQUARE_HOME=${paths.websquareHome}`), "인스턴스별 WebSquare 홈을 쓴다");
});

test("자식 환경에서 JVM·Node 주입 변수를 지운다", () => {
  const env = cleanEnv("C:\\jdk", {
    Path: "p",
    java_tool_options: "x",
    _JAVA_OPTIONS: "x",
    JDK_JAVA_OPTIONS: "x",
    ELECTRON_RUN_AS_NODE: "1",
    NODE_OPTIONS: "x",
    Java_Home: "old",
    CLASSPATH: "x",
    otr_prod_databases: "운영=prod-db.fake.example:1521:PROD1",
    OTR_DEV_DATABASES: "개발=dev-db.fake.example:1521:DEV",
    Otr_Prod_Fingerprints: "0".repeat(64),
  });
  assert.deepEqual(env, { Path: "p", JAVA_HOME: "C:\\jdk" }, "DB 목록은 Gradle·Tomcat과 그 로그에 닿지 않는다");
  assert.deepEqual(
    withoutDbEnv({ Path: "p", otr_prod_databases: "x", Otr_Dev_Databases: "y", OTR_PROD_FINGERPRINTS: "z", JAVA_HOME: "j" }),
    { Path: "p", JAVA_HOME: "j" },
    "소유권 점검 같은 보조 자식에도 DB 목록·운영 접속을 넘기지 않는다",
  );
});

test("Gradle은 Wrapper jar를 JDK 17 java.exe로 직접 실행한다", () => {
  const { file, args } = gradleInvocation("C:\\jdk17", "C:\\jdk 8");
  assert.equal(file, "C:\\jdk17\\bin\\java.exe");
  assert.deepEqual(args, [
    "-Dorg.gradle.appname=gradlew",
    "-jar",
    "gradle/wrapper/gradle-wrapper.jar",
    "classes",
    "--console=plain",
    "-Dorg.gradle.java.installations.paths=C:\\jdk 8",
  ]);
});

const buildLog = path.join(tmp, "build.log");
const run = (script: string, timeoutMs = 10_000) =>
  runGradle({ file: process.execPath, args: ["-e", script], cwd: os.tmpdir(), env: process.env, logFile: buildLog, timeoutMs, signal: new AbortController().signal });

test("빌드는 종료 코드와 제한 시간으로 판정하고 로그 발췌의 비밀을 가린다", async () => {
  await run("console.log('ok')");
  assert.match(fs.readFileSync(buildLog, "utf8"), /ok/);
  await assert.rejects(
    run("console.log('error: jdbc:oracle:thin:@192.0.2.10:1521:dev');process.exit(3)"),
    (error: unknown) => hasCode("BUILD_FAILED")(error) && !JSON.stringify((error as OtrError).details).includes("192.0.2"),
  );
  await assert.rejects(run("setInterval(()=>{},1000)", 300), hasCode("BUILD_TIMEOUT"));
});

test("출력 핸들을 쥔 손자 프로세스가 남아도 빌드가 끝난 것을 안다", async () => {
  const started = Date.now();
  await run("require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},4000)'],{stdio:'inherit',detached:true}).unref()");
  assert.ok(Date.now() - started < 3_500);
});
