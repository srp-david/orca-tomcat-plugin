import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { configuredHosts, loadConfig } from "../src/config.ts";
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
