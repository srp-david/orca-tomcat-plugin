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

test("ggfac·dcode는 감지하되 아직 지원하지 않는다", () => {
  assert.throws(() => detectWorkspace(fakeErp("erp-ggfac")), hasCode("UNSUPPORTED_YET"));
  assert.throws(() => detectWorkspace(fakeErp("erp-dcode")), hasCode("UNSUPPORTED_YET"));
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
  assert.throws(() => loadConfig(home), hasCode("CONFIG_MISSING"));
  saveConfig(home, "\uFEFF" + JSON.stringify(raw));
  assert.equal(loadConfig(home).allowedDevDatabases[0]!.sid, "dev");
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
      () => loadConfig(home),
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
  const teamOnly = loadConfig(home);
  assert.deepEqual(teamOnly.allowedDevDatabases.map(({ name }) => name), ["team-dev"]);
  assert.deepEqual(teamOnly.warnings, []);

  saveConfig(home, raw);
  const both = loadConfig(home);
  assert.deepEqual(both.allowedDevDatabases.map(({ name }) => name), ["team-dev"]);
  assert.equal(both.warnings.length, 1);
  assert.match(both.warnings[0]!, /^config\.json의 개발 DB 허용 목록은 쓰지 않고 allowed-dev-databases\.json만 씁니다/);
});

test("허용 목록 파일이 없으면 config.json의 목록을 그대로 쓴다(하위 호환)", () => {
  const { home, raw } = fakeConfig();
  saveConfig(home, raw);
  const config = loadConfig(home);
  assert.deepEqual(config.allowedDevDatabases.map(({ sid }) => sid), ["dev"]);
  assert.deepEqual(config.warnings, []);
});

test("허용 목록이 어디에도 없거나 비었거나 깨졌으면 다른 쪽으로 넘어가지 않고 막는다", () => {
  const { home, raw } = fakeConfig();
  const { allowedDevDatabases: _legacy, ...paths } = raw;
  saveConfig(home, paths);
  assert.throws(() => loadConfig(home), hasCode("CONFIG_MISSING"));
  fs.rmSync(path.join(home, "config.json"));
  assert.throws(() => loadConfig(home), hasCode("CONFIG_MISSING"));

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
      () => loadConfig(home),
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
    () => loadToolPaths(home, { ProgramFiles: programFiles, USERPROFILE: home }),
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
  assert.throws(() => loadConfig(home), (error: unknown) => hasCode("CONFIG_INVALID")(error) && /파일을 읽을 수 없습니다/.test((error as Error).message));
  fs.rmdirSync(team);

  // 연결 대상이 사라진 링크는 읽을 때 ENOENT지만 항목은 있다. 정션은 관리자 권한 없이 만들 수 있다.
  fs.symlinkSync(path.join(home, "missing-target"), team, "junction");
  assert.throws(() => fs.readFileSync(team), (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT");
  assert.throws(() => loadConfig(home), hasCode("CONFIG_INVALID"), "끊긴 링크를 없는 파일로 보고 config.json 목록을 쓰지 않는다");
});
