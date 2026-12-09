import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { configuredHosts, loadConfig, loadToolPaths } from "../src/config.ts";
import { detectWorkspace, workspaceId } from "../src/detector.ts";
import { OtrError } from "../src/errors.ts";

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

test("erp-ggfac는 지원하고, erp-dcode는 감지하되 다음 단계라 아직 지원하지 않는다고 알린다", () => {
  assert.equal(detectWorkspace(fakeErp("erp-ggfac")).erpType, "erp-ggfac");
  assert.throws(
    () => detectWorkspace(fakeErp("erp-dcode")),
    (error: unknown) => hasCode("UNSUPPORTED_YET")(error) && /erp-dcode.*다음 단계.*erp-gg, erp-ggfac/.test((error as Error).message),
  );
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
  assert.throws(() => loadConfig(home, "erp-gg"), hasCode("CONFIG_MISSING"));
  saveConfig(home, "\uFEFF" + JSON.stringify(raw));
  assert.equal(loadConfig(home, "erp-gg").allowedDevDatabases[0]!.sid, "dev");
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
  const dev = { name: "d", type: "oracle", host: "192.0.2.10", port: 1521, sid: "dev" };
  for (const bad of [
    "{",
    { ...raw, schemaVersion: 2 },
    { ...raw, tomcatHome: path.join(home, "nowhere") },
    { ...raw, jdk8Home: "relative" },
    { ...raw, allowedDevDatabases: [] },
    { ...raw, allowedDevDatabases: [{ ...dev, type: "mssql" }] },
    { ...raw, allowedDevDatabases: [{ ...dev, host: "192.0.2.*" }] },
    { ...raw, allowedDevDatabases: [{ ...dev, port: "1521" }] },
    { ...raw, allowedDevDatabases: [{ ...dev, sid: "" }] },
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

test("허용 목록 파일이 있으면 그것만 쓰고, config.json에도 있으면 경고한다", () => {
  const { home, raw } = fakeConfig();
  const { allowedDevDatabases: _legacy, ...paths } = raw;
  saveConfig(home, paths);
  saveAllowlist(home, { schemaVersion: 1, allowedDevDatabases: [teamDb] });
  const teamOnly = loadConfig(home, "erp-gg");
  assert.deepEqual(teamOnly.allowedDevDatabases.map(({ name }) => name), ["team-dev"]);
  assert.deepEqual(teamOnly.warnings, []);

  saveConfig(home, raw);
  const both = loadConfig(home, "erp-gg");
  assert.deepEqual(both.allowedDevDatabases.map(({ name }) => name), ["team-dev"]);
  assert.equal(both.warnings.length, 1);
  assert.match(both.warnings[0]!, /^config\.json의 개발 DB 허용 목록은 쓰지 않고 allowed-dev-databases\.json만 씁니다/);
});

test("허용 목록 파일이 없으면 config.json의 목록을 그대로 쓴다(하위 호환)", () => {
  const { home, raw } = fakeConfig();
  saveConfig(home, raw);
  const config = loadConfig(home, "erp-gg");
  assert.deepEqual(config.allowedDevDatabases.map(({ sid }) => sid), ["dev"]);
  assert.deepEqual(config.warnings, []);
});

test("허용 목록이 어디에도 없거나 비었거나 깨졌으면 다른 쪽으로 넘어가지 않고 막는다", () => {
  const { home, raw } = fakeConfig();
  const { allowedDevDatabases: _legacy, ...paths } = raw;
  saveConfig(home, paths);
  assert.throws(() => loadConfig(home, "erp-gg"), hasCode("CONFIG_MISSING"));
  fs.rmSync(path.join(home, "config.json"));
  assert.throws(() => loadConfig(home, "erp-gg"), hasCode("CONFIG_MISSING"));

  saveConfig(home, raw);
  for (const bad of [
    { schemaVersion: 1, allowedDevDatabases: [] },
    { schemaVersion: 1 },
    { schemaVersion: 2, allowedDevDatabases: [teamDb] },
    { schemaVersion: 1, allowedDevDatabases: [{ ...teamDb, host: "db.example/x" }] },
    [teamDb],
    "{ db.example",
  ]) {
    saveAllowlist(home, bad);
    assert.throws(
      () => loadConfig(home, "erp-gg"),
      (error: unknown) =>
        hasCode("CONFIG_INVALID")(error) &&
        (error as Error).message.startsWith("allowed-dev-databases.json의 ") &&
        !(error as Error).message.includes("db.example"),
      JSON.stringify(bad),
    );
  }
});

test("가릴 호스트는 두 허용 목록 파일에서 모두 모은다", () => {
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

test("허용 목록 파일 항목이 있는데 읽지 못하면 config.json으로 넘어가지 않고 막는다", () => {
  const { home, raw } = fakeConfig();
  saveConfig(home, raw);
  const team = path.join(home, "allowed-dev-databases.json");
  fs.mkdirSync(team);
  assert.throws(() => loadConfig(home, "erp-gg"), (error: unknown) => hasCode("CONFIG_INVALID")(error) && /파일을 읽을 수 없습니다/.test((error as Error).message));
  fs.rmdirSync(team);

  // 연결 대상이 사라진 링크는 읽을 때 ENOENT지만 항목은 있다. 정션은 관리자 권한 없이 만들 수 있다.
  fs.symlinkSync(path.join(home, "missing-target"), team, "junction");
  assert.throws(() => fs.readFileSync(team), (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT");
  assert.throws(() => loadConfig(home, "erp-gg"), hasCode("CONFIG_INVALID"), "끊긴 링크를 없는 파일로 보고 config.json 목록을 쓰지 않는다");
});

test("팀 파일·config.json은 erp-gg 몫이라 erp-ggfac는 그 프로젝트 설정만 쓰고, 비어 있으면 개발 DB 목록이 없다고 알린다", () => {
  const { home, raw } = fakeConfig();
  saveConfig(home, raw);
  write(path.join(home, "allowed-dev-databases.json"), JSON.stringify({ schemaVersion: 1, allowedDevDatabases: raw.allowedDevDatabases }));
  assert.equal(loadConfig(home, "erp-gg", {}).allowedDevDatabases.length, 1, "erp-gg는 예전처럼 팀 파일을 쓴다");
  assert.throws(
    () => loadConfig(home, "erp-ggfac", {}),
    (error: unknown) =>
      hasCode("CONFIG_MISSING")(error) && (error as OtrError).details?.kind === "dev" && /erp-ggfac의 개발 DB 허용 목록이 없습니다/.test((error as Error).message),
  );
  const marked = { OTR_SETTINGS_PROJECT: "erp-ggfac", OTR_DEV_DATABASES: "fac=dev.fake.example:1521:dev" };
  const config = loadConfig(home, "erp-ggfac", { ...marked, OTR_TOMCAT_HOME: raw.tomcatHome as string, OTR_JDK8_HOME: raw.jdk8Home as string, OTR_GRADLE_JDK_HOME: raw.gradleJdkHome as string, OTR_WEBSQUARE_HOME: raw.websquareHome as string });
  assert.deepEqual(config.allowedDevDatabases.map(({ name }) => name), ["fac"]);
  assert.equal(config.warnings.length, 0, "erp-ggfac에는 팀 파일·config.json을 쓰지 않으니 겹침 경고도 없다");
});

test("erp-ggfac의 경로는 config.json을 읽지 않고 그 프로젝트 설정 또는 자동 탐지로 정한다", () => {
  const { home, raw } = fakeConfig();
  saveConfig(home, raw);
  const env = { OTR_SETTINGS_PROJECT: "erp-ggfac", OTR_DEV_DATABASES: "fac=dev.fake.example:1521:dev", ProgramFiles: path.join(home, "none"), USERPROFILE: home };
  assert.throws(
    () => loadToolPaths(home, "erp-ggfac", env),
    (error: unknown) => hasCode("CONFIG_MISSING")(error) && (error as OtrError).details?.kind === "paths",
  );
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
  const unmarked = { ...paths, OTR_DEV_DATABASES: "gg=dev.fake.example:1521:dev" };
  assert.deepEqual(loadConfig(home, "erp-gg", unmarked).allowedDevDatabases.map(({ name }) => name), ["gg"], "이전 버전과 같게 erp-gg에는 쓴다");
  assert.throws(() => loadConfig(home, "erp-ggfac", unmarked), hasCode("CONFIG_MISSING"), "표시가 없으면 erp-ggfac에는 쓰지 않는다");
  for (const [marker, erpType] of [["erp-gg", "erp-ggfac"], ["erp-ggfac", "erp-gg"], ["other", "erp-gg"]] as const) {
    assert.throws(
      () => loadConfig(home, erpType, { ...unmarked, OTR_SETTINGS_PROJECT: marker }),
      (error: unknown) =>
        hasCode("CONFIG_INVALID")(error) && (error as OtrError).details?.kind === "project" && new RegExp(`이 작업트리는 ${erpType}`).test((error as Error).message),
      `${marker} → ${erpType}`,
    );
  }
});
