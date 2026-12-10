import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { renderContextXml, renderServerXml, writeCatalinaBase } from "../src/catalina.ts";
import type { VerifiedResource } from "../src/db-guard.ts";
import { instancePaths } from "../src/state.ts";
import { tokenizeXml } from "../src/xml.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "otr-catalina-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "ab".repeat(32);
const ID = "0123456789ab";
const RESOURCE = `<Resource name="HYPERTEXERP" type="javax.sql.DataSource"\n   driverClassName="oracle.jdbc.OracleDriver" url="jdbc:oracle:thin:@192.0.2.10:1521:DEV" username="fake-user" password="fake-password"/>`;

const VERIFIED = { name: "HYPERTEXERP", xml: RESOURCE } as VerifiedResource;

function element(xml: string, name: string): Record<string, string>[] {
  return tokenizeXml(xml).flatMap((token) =>
    token.kind === "start" && token.name === name
      ? [Object.fromEntries(token.attributes.map((attribute) => [attribute.name, attribute.value]))]
      : [],
  );
}

test("server.xml은 127.0.0.1에만 바인드하고 난수 토큰·비APR 커넥터 하나만 둔다", () => {
  const xml = renderServerXml({ http: 18080, shutdown: 18500, jdwp: null }, TOKEN);
  assert.deepEqual(element(xml, "Server"), [{ port: "18500", address: "127.0.0.1", shutdown: TOKEN }]);
  assert.deepEqual(element(xml, "Connector"), [
    {
      port: "18080",
      address: "127.0.0.1",
      protocol: "org.apache.coyote.http11.Http11Protocol",
      connectionTimeout: "20000",
    },
  ]);
  const [host] = element(xml, "Host");
  assert.equal(host!.unpackWARs, "false");
  assert.equal(host!.autoDeploy, "false");
  assert.doesNotMatch(xml, /Apr|ajp|GlobalNamingResources/i);
});

test("hypertexERP.xml은 검증된 Resource 원문만 넣고 쿠키·세션을 인스턴스별로 나눈다", () => {
  const paths = instancePaths("C:\\home & co", ID);
  const xml = renderContextXml(paths, `JSESSIONID_${ID}`, [VERIFIED]);
  assert.deepEqual(element(xml, "Context"), [
    {
      docBase: paths.app,
      reloadable: "false",
      allowLinking: "false",
      sessionCookieName: `JSESSIONID_${ID}`,
    },
  ]);
  assert.deepEqual(element(xml, "Manager"), [{ pathname: path.join(paths.dir, "sessions", "SESSIONS.ser") }]);
  assert.ok(xml.includes(RESOURCE));
  assert.equal(element(xml, "Resource").length, 1);
});

function fakeTomcat(): string {
  const conf = path.join(tmp, "tomcat", "conf");
  fs.mkdirSync(path.join(conf, "Catalina", "localhost"), { recursive: true });
  for (const name of ["catalina.properties", "catalina.policy", "logging.properties", "web.xml"]) {
    fs.writeFileSync(path.join(conf, name), `original ${name}`);
  }
  fs.writeFileSync(path.join(conf, "server.xml"), "<Server port='-1'/>");
  fs.writeFileSync(path.join(conf, "context.xml"), `<Context>${RESOURCE}</Context>`);
  fs.writeFileSync(path.join(conf, "Catalina", "localhost", "other.xml"), "<Context/>");
  return path.join(tmp, "tomcat");
}

test("CATALINA_BASE를 만들며 tomcatHome은 바꾸지 않고 전역 Resource는 옮기지 않는다", () => {
  const tomcatHome = fakeTomcat();
  const before = fs.readdirSync(tomcatHome, { recursive: true }).toSorted();
  const paths = instancePaths(path.join(tmp, "home"), ID);
  fs.mkdirSync(path.join(paths.conf, "Catalina", "localhost"), { recursive: true });
  fs.writeFileSync(path.join(paths.conf, "Catalina", "localhost", "stale.xml"), "<Context/>");

  writeCatalinaBase({
    paths,
    tomcatHome,
    ports: { http: 18080, shutdown: 18500, jdwp: null },
    shutdownToken: TOKEN,
    sessionCookieName: `JSESSIONID_${ID}`,
    resources: [VERIFIED],
  });

  assert.deepEqual(fs.readdirSync(tomcatHome, { recursive: true }).toSorted(), before);
  assert.equal(fs.readFileSync(path.join(tomcatHome, "conf", "server.xml"), "utf8"), "<Server port='-1'/>");
  assert.equal(fs.readFileSync(path.join(paths.conf, "web.xml"), "utf8"), "original web.xml");
  assert.deepEqual(fs.readdirSync(path.join(paths.conf, "Catalina", "localhost")), ["hypertexERP.xml"]);
  assert.equal(element(fs.readFileSync(path.join(paths.conf, "context.xml"), "utf8"), "Resource").length, 0);
  for (const directory of ["log", "logs", "temp", "work", "webapps", "sessions"]) {
    assert.ok(fs.statSync(path.join(paths.dir, directory)).isDirectory(), directory);
  }
});

test("conf·sessions 등이 정션이어도 인스턴스 밖에 쓰지 않는다", () => {
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep.txt"), "outside");
  const paths = instancePaths(path.join(tmp, "linked-home"), ID);
  fs.mkdirSync(paths.dir, { recursive: true });
  const managed = ["conf", "log", "logs", "temp", "work", "webapps", "sessions"].map((name) => path.join(paths.dir, name));
  for (const directory of managed) fs.symlinkSync(outside, directory, "junction");
  writeCatalinaBase({
    paths,
    tomcatHome: path.join(tmp, "tomcat"),
    ports: { http: 18080, shutdown: 18500, jdwp: null },
    shutdownToken: TOKEN,
    sessionCookieName: `JSESSIONID_${ID}`,
    resources: [VERIFIED],
  });
  assert.deepEqual(fs.readdirSync(outside), ["keep.txt"]);
  for (const directory of managed) assert.equal(fs.lstatSync(directory).isSymbolicLink(), false, directory);
});

test("JVM이 쓰는 폴더 안의 링크는 걷어 낸다", () => {
  const outside = path.join(tmp, "outside-nested");
  fs.mkdirSync(outside);
  const paths = instancePaths(path.join(tmp, "nested-home"), ID);
  const links = ["log/app.log", "logs/catalina.log", "temp/t", "temp/deep/er/t", "sessions/SESSIONS.ser", "webapps/w", "shutdown.secret"].map((rel) =>
    path.join(paths.dir, rel),
  );
  for (const link of links) {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(outside, link, "junction");
  }
  writeCatalinaBase({
    paths,
    tomcatHome: path.join(tmp, "tomcat"),
    ports: { http: 18080, shutdown: 18500, jdwp: null },
    shutdownToken: TOKEN,
    sessionCookieName: `JSESSIONID_${ID}`,
    resources: [VERIFIED],
  });
  assert.deepEqual(fs.readdirSync(outside), []);
  for (const link of links.slice(0, -1)) assert.equal(fs.existsSync(link), false, link);
  assert.equal(fs.readFileSync(paths.secretFile, "utf8"), TOKEN);
});

test("shutdown 토큰은 server.xml과 shutdown.secret에만 있다", () => {
  const paths = instancePaths(path.join(tmp, "home"), ID);
  const holders = fs
    .readdirSync(paths.dir, { recursive: true, encoding: "utf8" })
    .filter((rel) => fs.statSync(path.join(paths.dir, rel)).isFile())
    .filter((rel) => fs.readFileSync(path.join(paths.dir, rel), "utf8").includes(TOKEN))
    .map((rel) => rel.replaceAll("\\", "/"));
  assert.deepEqual(holders.toSorted(), ["conf/server.xml", "shutdown.secret"]);
});
