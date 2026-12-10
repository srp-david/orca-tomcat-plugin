import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createHash } from "node:crypto";
import { configuredHosts, consumePanelLaunch, environmentOf, loadConfig, loadToolPaths, readSetup, requireProdGuard, workspaceHosts } from "../src/config.ts";
import { detectWorkspace, workspaceId } from "../src/detector.ts";
import { OtrError } from "../src/errors.ts";
import { redact } from "../src/redact.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "otr-ws-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const hasCode = (code: string) => (error: unknown) => error instanceof OtrError && error.code === code;

function write(file: string, content = ""): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fakeErp(name: string): string {
  const dir = path.join(tmp, name);
  write(path.join(dir, "settings.gradle"), `rootProject.name = '${name}'\n`);
  write(path.join(dir, "src/main/webapp/WEB-INF/web.xml"), "<web-app/>");
  write(path.join(dir, "gradle/wrapper/gradle-wrapper.jar"));
  return dir;
}

test("erp-gg 워크트리를 감지하고 폴더 이름과 무관하게 판정한다", () => {
  const dir = fakeErp("erp-gg");
  const renamed = path.join(tmp, "feature-x");
  fs.renameSync(dir, renamed);
  const workspace = detectWorkspace(renamed);
  assert.equal(workspace.erpType, "erp-gg");
  assert.equal(workspace.path, renamed);
  assert.match(workspace.id, /^[0-9a-f]{12}$/);
});

test("erp-ggfac와 erp-dcode 워크트리도 지원 대상으로 감지한다", () => {
  assert.equal(detectWorkspace(fakeErp("erp-ggfac")).erpType, "erp-ggfac");
  assert.equal(detectWorkspace(fakeErp("erp-dcode")).erpType, "erp-dcode");
});

test("ERP가 아니거나 없는 폴더는 UNSUPPORTED_WORKSPACE다", () => {
  const plain = path.join(tmp, "plain");
  write(path.join(plain, "settings.gradle"), "rootProject.name = 'other'");
  assert.throws(() => detectWorkspace(plain), hasCode("UNSUPPORTED_WORKSPACE"));
  assert.throws(() => detectWorkspace(path.join(tmp, "missing")), hasCode("UNSUPPORTED_WORKSPACE"));
  const incomplete = path.join(tmp, "incomplete");
  write(path.join(incomplete, "settings.gradle"), "rootProject.name = 'erp-gg'");
  assert.throws(() => detectWorkspace(incomplete), hasCode("UNSUPPORTED_WORKSPACE"));
});

test("같은 폴더는 경로 표기가 달라도 같은 id다", () => {
  const dir = path.join(tmp, "Same-Dir");
  fs.mkdirSync(dir);
  assert.equal(workspaceId(dir), workspaceId(dir + path.sep));
  assert.equal(workspaceId(dir), workspaceId(dir.toUpperCase()));
  assert.notEqual(workspaceId(dir), workspaceId(tmp));
});

function fakeConfig(): { home: string; raw: Record<string, unknown> } {
  const home = fs.mkdtempSync(path.join(tmp, "home-"));
  const tools = path.join(home, "tools");
  for (const file of [
    "tomcat/bin/bootstrap.jar",
    "tomcat/bin/tomcat-juli.jar",
    "jdk8/bin/java.exe",
    "jdk17/bin/java.exe",
    "ws/config/websquare.xml",
  ]) {
    write(path.join(tools, file));
  }
  return {
    home,
    raw: {
      schemaVersion: 1,
      tomcatHome: path.join(tools, "tomcat"),
      jdk8Home: path.join(tools, "jdk8"),
      gradleJdkHome: path.join(tools, "jdk17"),
      websquareHome: path.join(tools, "ws"),
      allowedDevDatabases: [{ name: "fake-dev", type: "oracle", host: "192.0.2.10", port: 1521, sid: "dev" }],
    },
  };
}

function saveConfig(home: string, value: unknown): void {
  fs.writeFileSync(path.join(home, "config.json"), typeof value === "string" ? value : JSON.stringify(value));
}

test("config.json을 읽어 검증한다", () => {
  const { home, raw } = fakeConfig();
  const env = { USERPROFILE: home, ProgramFiles: path.join(home, "none") };
  assert.throws(() => loadConfig(home, "erp-gg", env), hasCode("CONFIG_MISSING"));
  saveConfig(home, "\uFEFF" + JSON.stringify(raw));
  assert.equal(loadConfig(home, "erp-gg", env).tomcatHome, raw.tomcatHome);
});

test("가릴 호스트는 설정 일부가 틀려도 읽히는 것은 모은다", () => {
  const { home, raw } = fakeConfig();
  assert.deepEqual(configuredHosts(home), []);
  saveConfig(home, { ...raw, allowedDevDatabases: [null, { host: "db.example" }, {}, { host: 1 }] });
  assert.deepEqual(configuredHosts(home), ["db.example"]);
  saveConfig(home, "{");
  assert.deepEqual(configuredHosts(home), []);
});

test("형식이 틀린 config.json은 값을 노출하지 않고 거부한다", () => {
  const { home, raw } = fakeConfig();
  for (const bad of [
    "{",
    { ...raw, schemaVersion: 2 },
    { ...raw, tomcatHome: path.join(home, "nowhere") },
    { ...raw, jdk8Home: "relative" },
  ]) {
    saveConfig(home, bad);
    assert.throws(
      () => loadConfig(home, "erp-gg"),
      (error: unknown) => hasCode("CONFIG_INVALID")(error) && !(error as Error).message.includes("192.0.2"),
    );
  }
});

function saveAllowlist(home: string, value: unknown): void {
  fs.writeFileSync(path.join(home, "allowed-dev-databases.json"), typeof value === "string" ? value : JSON.stringify(value));
}

const teamDb = { name: "team-dev", type: "oracle", host: "db.example", port: 1522, sid: "TEAM" };

test("예전 개발 DB 허용 목록(팀 파일·config.json·설정)은 남아 있어도, 깨졌어도 기동 판정에 쓰지 않고 쓰지 않는다고만 알린다", () => {
  const { home, raw } = fakeConfig();
  saveConfig(home, raw);
  const env = { USERPROFILE: home };
  const plain = loadConfig(home, "erp-gg", env);
  assert.equal("allowedDevDatabases" in plain, false);
  assert.deepEqual(environmentOf(readSetup(home, "erp-gg", env)).ignoredDevLists, ["config.json"]);
  for (const team of [{ schemaVersion: 1, allowedDevDatabases: [teamDb] }, { schemaVersion: 1, allowedDevDatabases: [] }, "{ db.example", [teamDb]]) {
    saveAllowlist(home, team);
    assert.doesNotThrow(() => loadConfig(home, "erp-gg", { ...env, OTR_DEV_DATABASES: "broken line" }), JSON.stringify(team));
    assert.deepEqual(environmentOf(readSetup(home, "erp-gg", env)).ignoredDevLists, ["allowed-dev-databases.json", "config.json"]);
  }
  saveConfig(home, { ...raw, allowedDevDatabases: [{ host: "192.0.2.*" }] });
  assert.doesNotThrow(() => loadConfig(home, "erp-gg", env), "깨진 예전 목록도 막지 않는다");
  assert.deepEqual(environmentOf(readSetup(home, "erp-ggfac", { USERPROFILE: home })).ignoredDevLists, [], "erp-ggfac에는 팀 파일·config.json을 쓰지 않는다");
  assert.deepEqual(environmentOf(readSetup(home, "erp-dcode", { USERPROFILE: home })).ignoredDevLists, [], "erp-dcode에는 팀 파일·config.json을 쓰지 않는다");
});

test("운영 지문이 하나도 없으면 패널의 일회용 표가 있을 때만 경고하고, CLI 직접 실행은 CONFIG_MISSING으로 막는다", () => {
  const { home } = fakeConfig();
  assert.throws(
    () => requireProdGuard(home, new Set(), {}),
    (error: unknown) => hasCode("CONFIG_MISSING")(error) && (error as OtrError).details?.kind === "prod" && /패널 설정 탭/.test((error as Error).message),
  );
  const ticket = (value: string) => {
    write(path.join(home, "panel-launches", createHash("sha256").update(value).digest("hex")));
    return { OTR_PANEL_LAUNCH: value };
  };
  const value = "a".repeat(64);
  const env = ticket(value);
  assert.deepEqual(requireProdGuard(home, new Set(), env), ["운영 DB 접속이 비어 있어 운영 DB 차단을 할 수 없습니다. Tomcat 패널 설정 탭에 운영 DB 접속을 적으세요."]);
  assert.throws(() => requireProdGuard(home, new Set(), env), hasCode("CONFIG_MISSING"), "표는 한 번만 쓴다");
  // 표 파일 없이 값만 흉내 내거나, 값 없이 파일만 있거나, 모양이 다른 값은 패널 실행이 아니다.
  assert.throws(() => requireProdGuard(home, new Set(), { OTR_PANEL_LAUNCH: "b".repeat(64) }), hasCode("CONFIG_MISSING"));
  write(path.join(home, "panel-launches", "c".repeat(64)));
  assert.throws(() => requireProdGuard(home, new Set(), { OTR_PANEL_LAUNCH: "c".repeat(64) }), hasCode("CONFIG_MISSING"), "파일 이름은 값의 해시여야 한다");
  assert.equal(consumePanelLaunch(home, { OTR_PANEL_LAUNCH: "1" }), false);
  fs.mkdirSync(path.join(home, "panel-launches", createHash("sha256").update("d".repeat(64)).digest("hex")));
  assert.equal(consumePanelLaunch(home, { OTR_PANEL_LAUNCH: "d".repeat(64) }), false, "폴더는 표가 아니다");
  // 지문이 있으면 표와 상관없이 막지 않고, 남은 표는 써서 지운다.
  const spare = "e".repeat(64);
  assert.deepEqual(requireProdGuard(home, new Set(["0".repeat(64)]), ticket(spare)), []);
  assert.equal(consumePanelLaunch(home, { OTR_PANEL_LAUNCH: spare }), false);
  assert.deepEqual(requireProdGuard(home, new Set(["0".repeat(64)]), {}), []);
});

test("가릴 호스트는 쓰지 않는 예전 개발 목록 파일 둘에서도 모두 모은다", () => {
  const { home, raw } = fakeConfig();
  saveConfig(home, raw);
  saveAllowlist(home, { schemaVersion: 1, allowedDevDatabases: [teamDb, { host: "" }] });
  assert.deepEqual(configuredHosts(home).toSorted(), ["192.0.2.10", "db.example"]);
  saveAllowlist(home, "{");
  assert.deepEqual(configuredHosts(home), ["192.0.2.10"]);
});

test("자동 탐지 후보가 여러 개면 기동 설정 읽기는 후보를 싣고 막는다", () => {
  const { home } = fakeConfig();
  const programFiles = path.join(home, "Program Files");
  for (const version of ["Tomcat 7.0", "Tomcat 7.0.109"]) {
    for (const file of ["bin/bootstrap.jar", "bin/tomcat-juli.jar"]) write(path.join(programFiles, "Apache Software Foundation", version, file));
  }
  assert.throws(
    () => loadToolPaths(home, "erp-gg", { ProgramFiles: programFiles, USERPROFILE: home }),
    (error: unknown) =>
      hasCode("CONFIG_MISSING")(error) &&
      (error as OtrError).details?.key === "tomcatHome" &&
      ((error as OtrError).details?.candidates as string[]).length === 2 &&
      /플러그인 설정에서 지정하세요/.test((error as Error).message),
  );
});

test("erp-ggfac와 erp-dcode의 경로는 config.json을 읽지 않고 그 프로젝트 설정 또는 자동 탐지로 정한다", () => {
  const { home, raw } = fakeConfig();
  saveConfig(home, raw);
  for (const erpType of ["erp-ggfac", "erp-dcode"] as const) {
    const env = { OTR_SETTINGS_PROJECT: erpType, ProgramFiles: path.join(home, "none"), USERPROFILE: home };
    assert.throws(
      () => loadToolPaths(home, erpType, env),
      (error: unknown) => hasCode("CONFIG_MISSING")(error) && (error as OtrError).details?.kind === "paths",
      erpType,
    );
  }
  assert.equal(loadToolPaths(home, "erp-gg", { USERPROFILE: home }).tomcatHome, raw.tomcatHome, "erp-gg는 config.json을 그대로 쓴다");
});

test("프로젝트 표시가 없는 OTR_* 설정은 erp-gg 값이라 다른 프로젝트에는 쓰지 않고, 표시가 작업트리와 다르면 막는다", () => {
  const { home, raw } = fakeConfig();
  const paths = {
    OTR_TOMCAT_HOME: raw.tomcatHome as string,
    OTR_JDK8_HOME: raw.jdk8Home as string,
    OTR_GRADLE_JDK_HOME: raw.gradleJdkHome as string,
    OTR_WEBSQUARE_HOME: raw.websquareHome as string,
  };
  const unmarked = { ...paths, USERPROFILE: home, ProgramFiles: path.join(home, "none") };
  assert.equal(loadConfig(home, "erp-gg", unmarked).tomcatHome, raw.tomcatHome, "이전 버전과 같게 erp-gg에는 쓴다");
  assert.throws(() => loadConfig(home, "erp-ggfac", unmarked), hasCode("CONFIG_MISSING"), "표시가 없으면 erp-ggfac에는 쓰지 않는다");
  assert.throws(() => loadConfig(home, "erp-dcode", unmarked), hasCode("CONFIG_MISSING"), "표시가 없으면 erp-dcode에는 쓰지 않는다");
  assert.equal(
    loadConfig(home, "erp-dcode", { ...unmarked, OTR_SETTINGS_PROJECT: "erp-dcode" }).tomcatHome,
    raw.tomcatHome,
    "OTR_SETTINGS_PROJECT=erp-dcode면 erp-dcode 설정으로 읽는다",
  );
  for (const [marker, erpType] of [
    ["erp-gg", "erp-ggfac"],
    ["erp-ggfac", "erp-gg"],
    ["erp-gg", "erp-dcode"],
    ["erp-dcode", "erp-gg"],
    ["erp-ggfac", "erp-dcode"],
    ["erp-dcode", "erp-ggfac"],
    ["other", "erp-gg"],
  ] as const) {
    assert.throws(
      () => loadConfig(home, erpType, { ...unmarked, OTR_SETTINGS_PROJECT: marker }),
      (error: unknown) =>
        hasCode("CONFIG_INVALID")(error) && (error as OtrError).details?.kind === "project" && new RegExp(`이 작업트리는 ${erpType}`).test((error as Error).message),
      `${marker} → ${erpType}`,
    );
  }
});

test("작업트리 DB 설정의 호스트는 XML 숫자 참조를 풀어 모은다(DB 가드가 읽는 값과 같게)", () => {
  const worktree = path.join(tmp, "entity-hosts");
  const context = path.join(worktree, "src", "main", "webapp", "META-INF", "context.xml");
  fs.mkdirSync(path.dirname(context), { recursive: true });
  fs.writeFileSync(
    context,
    `<Context><Resource name="A" url="jdbc:oracle:thin:@dev-db&#46;fake&#x2E;example:1521:dev"/><Resource name="B" url="jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(HOST=tns&#46;fake.example)(PORT=1521)))"/></Context>`,
  );
  const hosts = workspaceHosts(worktree);
  assert.ok(hosts.includes("dev-db.fake.example"), hosts.join(","));
  assert.ok(hosts.includes("tns.fake.example"), hosts.join(","));
});

test("workspaceHosts는 판정 불가 MSSQL JDBC URL의 속성 공백·중괄호·server 별칭·깨진 XML 호스트도 수집하고 로컬 주소는 제외한다", () => {
  const worktree = path.join(tmp, "mssql-hosts");
  const context = path.join(worktree, "src", "main", "webapp", "META-INF", "context.xml");
  const sfwConf = path.join(worktree, "src", "main", "webapp", "WEB-INF", "config", "sfw_conf.xml");
  fs.mkdirSync(path.dirname(context), { recursive: true });
  fs.mkdirSync(path.dirname(sfwConf), { recursive: true });
  fs.writeFileSync(
    context,
    `<Context>
      <Resource name="DUZON" url="jdbc:sqlserver://duzonfake:1433;DatabaseName=duzon"/>
      <Resource name="APP" url='jdbc:sqlserver://;applicationName="My App";serverName=mssqlappfake;databaseName=DEV'/>
      <Resource name="APOS" url="jdbc:sqlserver://;applicationName=O'Brien App;serverName=mssqlaposfake;databaseName=DEV"/>
      <Resource name="LOCAL" url="jdbc:sqlserver://localhost:1433;DatabaseName=local"/>
      <Resource name="LOOP" url="jdbc:sqlserver://;serverName=127.0.0.1;portNumber=1433"/>
    </Context>`,
  );
  fs.writeFileSync(
    sfwConf,
    `<config><ud_connections>
      <conn id="M1" url="jdbc:sqlserver://mssqlfake\\SQLEXPRESS:1433;databaseName=test"/>
      <conn id="M2" url="JDBC:JTDS:SQLSERVER://jtdsfake:1433/db"/>
      <conn id="M3" url="jdbc:sqlserver://;SERVERNAME=&#115;rvfake;databaseName=test"/>
      <conn id="M4" url="jdbc:sqlserver://;serverName={mssqlbracefake};databaseName=DEV"/>
      <conn id="M5" url="jdbc:sqlserver://;applicationName={a;server=decoyhost};server={mssqlaliasfake\\INST:1433};databaseName=DEV"/>
      <conn id="M6" url="jdbc:sqlserver://;applicationName={my app}};b};serverName=mssqlescapefake;databaseName=DEV"/>
      <conn id="M7" url="jdbc:sqlserver://{mssqlauthbracefake\\INST:1433};databaseName=DEV"/>
      <url>jdbc:sqlserver://;applicationName=My Body App;serverName=mssqlbodyfake;databaseName=DEV</url>
    </ud_connections></config>`,
  );
  const hosts = workspaceHosts(worktree);
  for (const expected of [
    "duzonfake",
    "mssqlappfake",
    "mssqlaposfake",
    "mssqlfake",
    "jtdsfake",
    "srvfake",
    "mssqlbracefake",
    "mssqlaliasfake",
    "mssqlescapefake",
    "mssqlauthbracefake",
    "mssqlbodyfake",
  ]) {
    assert.ok(hosts.includes(expected), `${expected} in ${hosts.join(",")}`);
  }
  assert.equal(hosts.includes("decoyhost"), false, hosts.join(","));
  for (const local of ["localhost", "127.0.0.1", "0.0.0.0"]) {
    assert.equal(hosts.includes(local), false, local);
  }

  const broken = path.join(tmp, "mssql-hosts-broken");
  const brokenContext = path.join(broken, "src", "main", "webapp", "META-INF", "context.xml");
  fs.mkdirSync(path.dirname(brokenContext), { recursive: true });
  fs.writeFileSync(brokenContext, `<Context><Resource url="jdbc:sqlserver://;applicationName=My App;serverName={mssqlbrokenfake}`);
  const brokenHosts = workspaceHosts(broken);
  assert.ok(brokenHosts.includes("mssqlbrokenfake"), brokenHosts.join(","));
});

test("workspaceHosts는 활성·주석 처리된 MSSQL·Oracle Resource의 호스트를 모두 수집해 redact로 가린다", () => {
  const worktree = path.join(tmp, "commented-hosts");
  const context = path.join(worktree, "src", "main", "webapp", "META-INF", "context.xml");
  const sfwConf = path.join(worktree, "src", "main", "webapp", "WEB-INF", "config", "sfw_conf.xml");
  fs.mkdirSync(path.dirname(context), { recursive: true });
  fs.mkdirSync(path.dirname(sfwConf), { recursive: true });
  fs.writeFileSync(
    context,
    `<Context>
      <Resource name="ORACLE_ACTIVE" url="jdbc:oracle:thin:@db.example.active:1521:DEV"/>
      <!-- <Resource name="ORACLE_OLD" url="jdbc:oracle:thin:@db.example.comment:1521:OLD"/> -->
      <Resource name="MSSQL_PORT" url="jdbc:sqlserver://mssql-port.fake.example:1433"/>
      <Resource name="MSSQL_BARE" url="jdbc:sqlserver://mssql-bare.fake.example"/>
      <Resource name="MSSQL_PROP" url="jdbc:sqlserver://mssql-prop.fake.example;databaseName=DEV"/>
      <Resource name="MSSQL_APP" url="jdbc:sqlserver://;applicationName=My App;serverName=mssql-app.fake.example;databaseName=DEV"/>
      <!--
        <Resource name="MSSQL_OLD_PORT" url="jdbc:sqlserver://mssql-cport.fake.example:1433" />
        <Resource name="MSSQL_OLD_BARE" url="jdbc:sqlserver://mssql-cbare.fake.example" />
        <Resource name="MSSQL_OLD_BARE_SINGLE" url='jdbc:sqlserver://mssqlcbare1' />
        <Resource name="MSSQL_OLD_PROP" url="jdbc:sqlserver://mssql-cprop.fake.example;databaseName=DEV" />
        <Resource name="MSSQL_OLD_APP" url='jdbc:sqlserver://;applicationName="My App";serverName={mssql-capp.fake.example};databaseName=DEV' />
      -->
    </Context>`,
  );
  fs.writeFileSync(
    sfwConf,
    `<config><ud_connections>
      <!-- <conn id="OLD_SFW" url="jdbc:sqlserver://mssql-csfw.fake.example"/> -->
      <!-- old plain: "jdbc:sqlserver://mssql-cplain.fake.example" -->
    </ud_connections></config>`,
  );
  const hosts = workspaceHosts(worktree);
  for (const expected of [
    "db.example.active",
    "db.example.comment",
    "mssql-port.fake.example",
    "mssql-bare.fake.example",
    "mssql-prop.fake.example",
    "mssql-app.fake.example",
    "mssql-cport.fake.example",
    "mssql-cbare.fake.example",
    "mssqlcbare1",
    "mssql-cprop.fake.example",
    "mssql-capp.fake.example",
    "mssql-csfw.fake.example",
    "mssql-cplain.fake.example",
  ]) {
    assert.ok(hosts.includes(expected), `${expected} in ${hosts.join(",")}`);
    assert.equal(redact(`failed connecting to ${expected}`, hosts), "failed connecting to ***", expected);
  }
});
