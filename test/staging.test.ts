import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { OtrError } from "../src/errors.ts";
import { inspectSfwConf } from "../src/db-guard.ts";
import { removeLink } from "../src/managed-path.ts";
import {
  deployDcodeSfwConf,
  deployDcodeWebXml,
  deploySfwConf,
  prepareDcodeConfigs,
  renderDcodeSfwConf,
  renderDcodeWebXml,
  renderWebsquareXml,
  replaceClasses,
  stageWebsquareHome,
  syncLibs,
  syncWebapp,
} from "../src/staging.ts";
import { decodeXml, escapeXmlText, tokenizeXml, wrapXmlCdata } from "../src/xml.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "otr-staging-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let workspace: string;
let app: string;
const OLD = new Date("2026-01-02T03:04:05.678Z");

function write(root: string, rel: string, content = rel, mtime = OLD): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.utimesSync(file, mtime, mtime);
}
const web = (rel: string, content?: string, mtime?: Date) => write(path.join(workspace, "src/main/webapp"), rel, content, mtime);
const inApp = (rel: string) => path.join(app, rel);
const exists = (rel: string) => fs.existsSync(inApp(rel));
const read = (rel: string) => fs.readFileSync(inApp(rel), "utf8");
const removeSource = (rel: string) => fs.rmSync(path.join(workspace, "src/main/webapp", rel), { recursive: true });
const sync = () => syncWebapp(workspace, app);

const stagingFailed = (error: unknown) => error instanceof OtrError && error.code === "STAGING_FAILED";

function snapshot(root: string): Record<string, string> {
  const entries = fs.readdirSync(root, { recursive: true, encoding: "utf8" }).toSorted();
  return Object.fromEntries(
    entries
      .filter((rel) => fs.statSync(path.join(root, rel)).isFile())
      .map((rel) => [rel, `${fs.statSync(path.join(root, rel)).mtimeMs}:${fs.readFileSync(path.join(root, rel), "utf8")}`]),
  );
}

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(tmp, "case-"));
  workspace = path.join(root, "ws");
  app = path.join(root, "home", "app");
  web("index.jsp");
  web("ui/ws/screen.xml");
  web("ui/js/language/ko.js", "source-ko");
  web("doc/template/report.xlsx", "template");
  web("upload/.gitkeep", "");
  web("META-INF/context.xml", "<Context secret='fake'/>");
  web("META-INF/MANIFEST.MF");
  web("WEB-INF/web.xml");
  web("WEB-INF/lib/servlet-api-2.4.jar");
});

test("webapp을 복사하면서 소스 mtime을 보존하고 두 번째에는 모두 건너뛴다", () => {
  const first = sync();
  assert.ok(first.copied > 0);
  assert.ok(Math.abs(fs.statSync(inApp("ui/ws/screen.xml")).mtimeMs - OLD.getTime()) < 2);
  const second = sync();
  assert.deepEqual({ copied: second.copied, removed: second.removed }, { copied: 0, removed: 0 });
  assert.equal(second.skipped, first.copied);
});

test("크기가 같아도 mtime이 다르면 다시 복사한다", () => {
  sync();
  web("index.jsp", "INDEX.JSP", new Date("2026-02-01T00:00:00Z"));
  assert.equal(sync().copied, 1);
  assert.equal(read("index.jsp"), "INDEX.JSP");
  web("index.jsp", "index.old", OLD);
  sync();
  assert.equal(read("index.jsp"), "index.old");
});

test("META-INF/context.xml과 servlet-api는 배포하지 않고 이미 있으면 지운다", () => {
  write(app, "META-INF/context.xml", "stale");
  sync();
  syncLibs(workspace, app);
  assert.equal(exists("META-INF/context.xml"), false);
  assert.equal(exists("META-INF/MANIFEST.MF"), true);
  assert.equal(exists("WEB-INF/lib/servlet-api-2.4.jar"), false);
});

test("하드링크나 링크 없이 독립 복사본을 만든다", () => {
  sync();
  fs.writeFileSync(inApp("ui/js/language/ko.js"), "generated");
  fs.writeFileSync(inApp("doc/template/report.xlsx"), "touched");
  const source = path.join(workspace, "src/main/webapp");
  assert.equal(fs.readFileSync(path.join(source, "ui/js/language/ko.js"), "utf8"), "source-ko");
  assert.equal(fs.readFileSync(path.join(source, "doc/template/report.xlsx"), "utf8"), "template");
  assert.equal(fs.statSync(inApp("index.jsp")).nlink, 1);
});

test("앱이 다시 만든 언어 파일은 소스가 더 새로워질 때까지 유지한다", () => {
  sync();
  fs.writeFileSync(inApp("ui/js/language/ko.js"), "generated");
  write(app, "ui/js/language/id.js", "generated-id");
  sync();
  assert.equal(read("ui/js/language/ko.js"), "generated");
  assert.equal(read("ui/js/language/id.js"), "generated-id");
  web("ui/js/language/ko.js", "source-v2", new Date(Date.now() + 60_000));
  sync();
  assert.equal(read("ui/js/language/ko.js"), "source-v2");
});

test("소스에서 지운 파일과 폴더를 정리하되 런타임 생성물과 프로브는 남긴다", () => {
  web("ui/old/a.js");
  web("doc/template/old.xlsx");
  sync();
  for (const kept of ["upload/2026/file.pdf", "doc/out.xlsx", "WEB-INF/xfw/tmp.dat", ".otr-11111111.txt"]) write(app, kept);
  removeSource("ui/old");
  removeSource("ui/ws/screen.xml");
  removeSource("doc/template/old.xlsx");
  const result = sync();
  assert.equal(result.removed, 3);
  for (const gone of ["ui/old", "ui/ws/screen.xml", "doc/template/old.xlsx"]) assert.equal(exists(gone), false, gone);
  for (const kept of [
    "upload/2026/file.pdf",
    "doc/out.xlsx",
    "doc/template/report.xlsx",
    "WEB-INF/xfw/tmp.dat",
    ".otr-11111111.txt",
  ]) {
    assert.equal(exists(kept), true, kept);
  }
});

test("sync는 클래스와 라이브러리를 건드리지 않는다", () => {
  write(app, "WEB-INF/classes/A.class");
  write(app, "WEB-INF/lib/a.jar");
  sync();
  assert.equal(exists("WEB-INF/classes/A.class"), true);
  assert.equal(exists("WEB-INF/lib/a.jar"), true);
});

test("원본 워크트리는 바뀌지 않는다", () => {
  const before = snapshot(workspace);
  sync();
  removeSource("index.jsp");
  web("index.jsp");
  sync();
  assert.deepEqual(snapshot(workspace), before);
});

test("webapp 안의 정션은 따라가지 않고 거부한다", () => {
  const outside = path.join(workspace, "outside");
  write(outside, "secret.txt");
  fs.symlinkSync(outside, path.join(workspace, "src/main/webapp/linked"), "junction");
  assert.throws(sync, stagingFailed);
});

test("배포 쪽에 정션이 있으면 대상을 건드리지 않고 링크만 바꾼다", () => {
  const outside = path.join(workspace, "outside");
  write(outside, "screen.xml", "outside-original");
  fs.mkdirSync(inApp("ui"), { recursive: true });
  fs.symlinkSync(outside, inApp("ui/ws"), "junction");
  sync();
  assert.equal(fs.readFileSync(path.join(outside, "screen.xml"), "utf8"), "outside-original");
  assert.equal(read("ui/ws/screen.xml"), "ui/ws/screen.xml");
  assert.equal(fs.lstatSync(inApp("ui/ws")).isSymbolicLink(), false);
});

const SFW = "<config><ws_connections/></config>";
const TAMPERED = "<config><xx_connections/></config>";

test("sfw_conf.xml은 일반 복사가 건드리지 않고 검증한 바이트로만 바뀐다", () => {
  web("WEB-INF/config/sfw_conf.xml", SFW);
  web("WEB-INF/config/other.xml");
  sync();
  assert.equal(exists("WEB-INF/config/sfw_conf.xml"), false);
  assert.equal(exists("WEB-INF/config/other.xml"), true);

  const verified = inspectSfwConf(Buffer.from(SFW), []);
  assert.deepEqual(deploySfwConf(app, verified), { copied: 1, skipped: 0, removed: 0 });
  assert.equal(read("WEB-INF/config/sfw_conf.xml"), SFW);
  assert.deepEqual(deploySfwConf(app, verified), { copied: 0, skipped: 1, removed: 0 });

  web("WEB-INF/config/sfw_conf.xml", "<changed/>");
  sync();
  assert.equal(read("WEB-INF/config/sfw_conf.xml"), SFW);
  assert.deepEqual(fs.readdirSync(inApp("WEB-INF/config")).toSorted(), ["other.xml", "sfw_conf.xml"]);
});

test("sfw_conf.xml 교체는 이름이 비슷한 이웃 파일과 폴더를 지우지 않는다", () => {
  web("WEB-INF/config/sfw_conf.xml", SFW);
  web("WEB-INF/config/sfw_conf.xml.otr-part", "ordinary");
  web("WEB-INF/config/sfw_conf.xml.part/child.xml", "child");
  for (const body of [SFW, TAMPERED]) {
    sync();
    deploySfwConf(app, inspectSfwConf(Buffer.from(body), []));
    assert.equal(read("WEB-INF/config/sfw_conf.xml"), body);
    assert.equal(read("WEB-INF/config/sfw_conf.xml.otr-part"), "ordinary");
    assert.equal(read("WEB-INF/config/sfw_conf.xml.part/child.xml"), "child");
    assert.equal(fs.readdirSync(inApp("WEB-INF/config")).length, 3);
  }
});

test("seed 복사는 앱이 만든 이웃 파일을 덮어쓰지 않고 임시 파일을 남기지 않는다", () => {
  web("upload/a.txt", "source");
  write(app, "upload/a.txt.otr-part", "runtime");
  sync();
  assert.equal(read("upload/a.txt"), "source");
  assert.equal(read("upload/a.txt.otr-part"), "runtime");
  assert.deepEqual(fs.readdirSync(inApp("upload")).toSorted(), [".gitkeep", "a.txt", "a.txt.otr-part"]);
});

test("교체에 실패하면 이번에 만든 임시 파일만 치우고 기존 배포본을 남긴다", (context) => {
  write(app, "WEB-INF/config/sfw_conf.xml", "old");
  write(app, "WEB-INF/config/neighbor.xml");
  context.mock.method(fs, "renameSync", () => {
    throw Object.assign(new Error("rename"), { code: "EIO" });
  });
  assert.throws(() => deploySfwConf(app, inspectSfwConf(Buffer.from(SFW), [])), stagingFailed);
  assert.equal(read("WEB-INF/config/sfw_conf.xml"), "old");
  assert.deepEqual(fs.readdirSync(inApp("WEB-INF/config")).toSorted(), ["neighbor.xml", "sfw_conf.xml"]);
});

test("내용을 채우다 실패해도 이번에 만든 임시 파일을 남기지 않는다", (context) => {
  write(app, "WEB-INF/config/sfw_conf.xml", "old");
  context.mock.method(fs, "writeFileSync", () => {
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
  assert.throws(() => deploySfwConf(app, inspectSfwConf(Buffer.from(SFW), [])), stagingFailed);
  assert.deepEqual(fs.readdirSync(inApp("WEB-INF/config")), ["sfw_conf.xml"]);
  assert.equal(read("WEB-INF/config/sfw_conf.xml"), "old");
});

test("배포된 sfw_conf.xml이 같은 크기와 mtime으로 변조돼도 검증한 바이트로 덮어쓴다", () => {
  assert.equal(TAMPERED.length, SFW.length);
  web("WEB-INF/config/sfw_conf.xml", SFW);
  write(app, "WEB-INF/config/sfw_conf.xml", TAMPERED);
  sync();
  deploySfwConf(app, inspectSfwConf(Buffer.from(SFW), []));
  assert.equal(read("WEB-INF/config/sfw_conf.xml"), SFW);
});

function outsideDirectory(name: string): { dir: string; assertUntouched: () => void } {
  const dir = path.join(path.dirname(workspace), name);
  write(dir, "keep.jar", "outside");
  write(dir, "sub/keep.txt", "outside");
  const before = snapshot(dir);
  return { dir, assertUntouched: () => assert.deepEqual(snapshot(dir), before) };
}

function junction(target: string, link: string): void {
  fs.rmSync(link, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, "junction");
}

const isLink = (file: string) => fs.lstatSync(file).isSymbolicLink();

test("app·WEB-INF·lib가 정션이면 링크만 걷어 내고 밖의 파일을 건드리지 않는다", () => {
  write(path.join(workspace, "libs"), "a.jar");
  for (const rel of ["", "WEB-INF", "WEB-INF/lib"]) {
    const outside = outsideDirectory(`outside-${rel.replaceAll("/", "-")}`);
    junction(outside.dir, inApp(rel));
    sync();
    syncLibs(workspace, app);
    outside.assertUntouched();
    assert.equal(isLink(inApp(rel)), false, rel);
    assert.deepEqual(fs.readdirSync(inApp("WEB-INF/lib")), ["a.jar"]);
  }
});

test("lib 안의 링크는 대상을 건드리지 않고 jar로 바꾼다", () => {
  write(path.join(workspace, "libs"), "a.jar");
  const outside = outsideDirectory("outside-jar");
  junction(outside.dir, inApp("WEB-INF/lib/a.jar"));
  junction(outside.dir, inApp("WEB-INF/lib/orphan.jar"));
  syncLibs(workspace, app);
  outside.assertUntouched();
  assert.deepEqual(fs.readdirSync(inApp("WEB-INF/lib")), ["a.jar"]);
  assert.equal(read("WEB-INF/lib/a.jar"), "a.jar");
});

test("classes와 work가 정션이거나 정션을 품어도 밖의 파일을 건드리지 않는다", () => {
  write(workspace, "build/classes/java/main/A.class");
  const work = path.join(path.dirname(app), "work");
  for (const [classesLink, workLink] of [
    [inApp("WEB-INF/classes"), work],
    [inApp("WEB-INF/classes/nested"), path.join(work, "nested")],
  ] as const) {
    const outside = outsideDirectory("outside-classes");
    junction(outside.dir, classesLink);
    junction(outside.dir, workLink);
    replaceClasses(workspace, app, work);
    outside.assertUntouched();
    assert.deepEqual(fs.readdirSync(inApp("WEB-INF/classes")), ["A.class"]);
    assert.deepEqual(fs.readdirSync(work), []);
    assert.equal(isLink(work), false);
  }
});

test("빌드 산출물과 libs 안의 링크는 따라가지 않고 거부한다", () => {
  const outside = outsideDirectory("outside-build");
  junction(outside.dir, path.join(workspace, "build/classes/java/main/linked"));
  assert.throws(() => replaceClasses(workspace, app, path.join(path.dirname(app), "work")), stagingFailed);
  junction(outside.dir, path.join(workspace, "libs/linked.jar"));
  assert.throws(() => syncLibs(workspace, app), stagingFailed);
  outside.assertUntouched();
});

test("복사를 시작하는 원본 폴더 자체가 링크면 거부하고 배포본을 바꾸지 않는다", () => {
  const root = path.dirname(workspace);
  const websquare = path.join(root, "websquare_source");
  write(websquare, "config/websquare.xml", WEBSQUARE);
  write(websquare, "license/license");
  write(workspace, "build/classes/java/main/A.class");
  write(workspace, "build/resources/main/a.txt");
  write(path.join(workspace, "libs"), "a.jar");
  const instance = path.dirname(app);
  const deploy = {
    webapp: () => void sync(),
    libs: () => void syncLibs(workspace, app),
    classes: () => replaceClasses(workspace, app, path.join(instance, "work")),
    websquare: () => stageWebsquareHome(websquare, path.join(instance, "websquare_home"), path.join(app, "upload")),
  };
  for (const run of Object.values(deploy)) run();
  for (const [source, run] of [
    [path.join(workspace, "src/main/webapp"), deploy.webapp],
    [path.join(workspace, "src/main"), deploy.webapp],
    [path.join(workspace, "libs"), deploy.libs],
    [path.join(workspace, "src/main/webapp/WEB-INF/lib"), deploy.libs],
    [path.join(workspace, "build/classes/java/main"), deploy.classes],
    [path.join(workspace, "build/resources/main"), deploy.classes],
    [path.join(workspace, "build"), deploy.classes],
    [path.join(websquare, "config"), deploy.websquare],
    [path.join(websquare, "license"), deploy.websquare],
  ] as const) {
    const moved = path.join(root, "moved");
    fs.renameSync(source, moved);
    fs.symlinkSync(moved, source, "junction");
    const before = { source: snapshot(moved), deployed: snapshot(instance) };
    assert.throws(run, stagingFailed, source);
    assert.deepEqual({ source: snapshot(moved), deployed: snapshot(instance) }, before, source);
    fs.rmSync(source);
    fs.renameSync(moved, source);
    run();
  }
});

test("앱이 쓰는 폴더에 남은 링크는 걷어 내고 대상은 건드리지 않는다", () => {
  sync();
  const outside = outsideDirectory("outside-seed");
  for (const rel of ["upload/linked", "doc/linked", "doc/out/linked"]) junction(outside.dir, inApp(rel));
  write(app, "doc/out/report.xlsx");
  sync();
  outside.assertUntouched();
  for (const rel of ["upload/linked", "doc/linked", "doc/out/linked"]) assert.equal(exists(rel), false, rel);
  assert.equal(exists("doc/out/report.xlsx"), true);
});

test("removeLink는 인스턴스 안의 링크만 지운다", () => {
  const instance = path.join(path.dirname(workspace), "instance");
  const outside = outsideDirectory("outside-remove");
  fs.mkdirSync(instance);
  const inside = path.join(instance, "inside");
  junction(outside.dir, inside);
  removeLink(instance, inside);
  assert.equal(fs.existsSync(inside), false);
  write(instance, "file.txt");
  removeLink(instance, path.join(instance, "file.txt"));
  removeLink(instance, path.join(instance, "missing/none"));
  assert.equal(fs.existsSync(path.join(instance, "file.txt")), true);

  const elsewhere = path.join(path.dirname(workspace), "elsewhere-link");
  junction(outside.dir, elsewhere);
  junction(outside.dir, path.join(outside.dir, "nested-link"));
  junction(outside.dir, inside);
  for (const target of [
    elsewhere,
    instance,
    path.join(instance, "..", "elsewhere-link"),
    `${instance}-sibling`,
    path.join(path.dirname(workspace), "missing", "none"),
    path.join(inside, "nested-link"),
  ]) {
    assert.throws(() => removeLink(instance, target), stagingFailed, target);
  }
  assert.equal(isLink(elsewhere), true);
  assert.equal(isLink(path.join(outside.dir, "nested-link")), true);
});

test("인스턴스 폴더 자체가 링크면 배포하지 않는다", () => {
  const outside = outsideDirectory("outside-instance");
  junction(outside.dir, path.dirname(app));
  assert.throws(sync, stagingFailed);
  outside.assertUntouched();
});

test("lib는 libs/*.jar를 증분 복사하고 제거된 jar를 정리한다", () => {
  for (const jar of ["a.jar", "b.jar", "servlet-api-2.4.jar", "README.md"]) write(path.join(workspace, "libs"), jar);
  assert.equal(syncLibs(workspace, app).copied, 2);
  assert.deepEqual(fs.readdirSync(inApp("WEB-INF/lib")).toSorted(), ["a.jar", "b.jar"]);
  fs.rmSync(path.join(workspace, "libs/b.jar"));
  const second = syncLibs(workspace, app);
  assert.deepEqual({ copied: second.copied, removed: second.removed }, { copied: 0, removed: 1 });
  assert.deepEqual(fs.readdirSync(inApp("WEB-INF/lib")), ["a.jar"]);
});

test("classes는 비우고 빌드 산출물로 새로 채우며 work도 비운다", () => {
  const work = path.join(path.dirname(app), "work");
  write(app, "WEB-INF/classes/Removed.class");
  write(work, "Catalina/old_jsp.class");
  write(workspace, "build/classes/java/main/hypertexERP/A.class");
  write(workspace, "build/resources/main/hypertexERP/email_pay_template.txt");
  replaceClasses(workspace, app, work);
  assert.equal(exists("WEB-INF/classes/Removed.class"), false);
  assert.equal(exists("WEB-INF/classes/hypertexERP/A.class"), true);
  assert.equal(exists("WEB-INF/classes/hypertexERP/email_pay_template.txt"), true);
  assert.deepEqual(fs.readdirSync(work), []);
});

test("빌드 산출물이 없으면 기존 classes를 지우지 않고 실패한다", () => {
  write(app, "WEB-INF/classes/A.class");
  assert.throws(
    () => replaceClasses(workspace, app, path.join(path.dirname(app), "work")),
    (error: unknown) => error instanceof OtrError && error.code === "BUILD_OUTPUT_MISSING",
  );
  assert.equal(exists("WEB-INF/classes/A.class"), true);
});

const WEBSQUARE = `\uFEFF<?xml version="1.0" encoding="UTF-8"?>\r
<websquare>\r
\t<upload>\r
\t\t<!-- <baseDir value="/APP/websquare/upload"></baseDir>-->\r
\t\t<baseDir value="C:\\old\\upload\\">\t\r
\t\t</baseDir>\r
\t\t<encoding value="UTF-8" /><!-- 한글 주석 -->\r
\t</upload>\r
</websquare>\r
`;

test("websquare.xml은 활성 baseDir 값만 바꾸고 주석·BOM·줄바꿈을 보존한다", () => {
  const rendered = renderWebsquareXml(Buffer.from(WEBSQUARE), "C:\\home\\a&b\\app\\upload\\").toString("utf8");
  assert.equal(rendered, WEBSQUARE.replace("C:\\old\\upload\\", "C:\\home\\a&amp;b\\app\\upload\\"));
});

test("작은따옴표 속성과 작은따옴표가 든 경로로도 다시 읽히는 XML을 만든다", () => {
  const uploadDir = `C:\\Users\\o'brien & "co" <x>\\app\\upload\\`;
  for (const quote of ["'", '"']) {
    const rendered = renderWebsquareXml(Buffer.from(`<w><baseDir value=${quote}C:\\old${quote}/></w>`), uploadDir);
    const values = tokenizeXml(rendered.toString("utf8")).flatMap((token) =>
      token.kind === "start" && token.name === "baseDir" ? token.attributes.map((attribute) => attribute.value) : [],
    );
    assert.deepEqual(values, [uploadDir]);
  }
});

test("활성 baseDir가 정확히 하나가 아니면 RENDER_FAILED다", () => {
  for (const body of ["<websquare/>", `<w><baseDir value="a"/><baseDir value="b"/></w>`, "<w><baseDir/></w>"]) {
    assert.throws(
      () => renderWebsquareXml(Buffer.from(body), "C:\\x\\"),
      (error: unknown) => error instanceof OtrError && error.code === "RENDER_FAILED",
    );
  }
});

test("websquare_home은 config와 license만 복사하고 원본을 바꾸지 않는다", () => {
  const source = path.join(workspace, "websquare_source");
  write(source, "config/websquare.xml", WEBSQUARE);
  write(source, "license/license");
  write(source, "log/websquare/big.log");
  const before = snapshot(source);
  const target = path.join(path.dirname(app), "websquare_home");
  write(target, "log/websquare/mine.log");
  stageWebsquareHome(source, target, path.join(app, "upload"));
  assert.deepEqual(snapshot(source), before);
  assert.equal(fs.existsSync(path.join(target, "log/websquare/big.log")), false);
  assert.equal(fs.existsSync(path.join(target, "log/websquare/mine.log")), true);
  assert.equal(fs.existsSync(path.join(target, "license/license")), true);
  const rendered = fs.readFileSync(path.join(target, "config/websquare.xml"), "utf8");
  assert.ok(rendered.includes(`<baseDir value="${path.join(app, "upload")}${path.sep}">`));
  assert.ok(rendered.includes(`<!-- <baseDir value="/APP/websquare/upload"></baseDir>-->`));
});

test("websquare_home 원본의 config·license에 링크가 있으면 거부하고 대상을 건드리지 않는다", () => {
  const outside = outsideDirectory("outside-websquare");
  const target = path.join(path.dirname(app), "websquare_home");
  for (const link of ["config/linked", "license", "license/linked"]) {
    const source = fs.mkdtempSync(path.join(path.dirname(workspace), "wq-"));
    write(source, "config/websquare.xml", WEBSQUARE);
    junction(outside.dir, path.join(source, link));
    assert.throws(() => stageWebsquareHome(source, target, path.join(app, "upload")), stagingFailed, link);
  }
  outside.assertUntouched();
});

test("websquare_home 대상의 링크는 걷어 내고 밖의 파일을 건드리지 않는다", () => {
  const source = path.join(workspace, "websquare_source");
  write(source, "config/websquare.xml", WEBSQUARE);
  const target = path.join(path.dirname(app), "websquare_home");
  for (const link of [target, path.join(target, "config"), path.join(app, "upload")]) {
    const outside = outsideDirectory("outside-target");
    junction(outside.dir, link);
    stageWebsquareHome(source, target, path.join(app, "upload"));
    outside.assertUntouched();
    assert.equal(isLink(link), false);
    assert.ok(fs.existsSync(path.join(target, "config/websquare.xml")));
  }
});

test("escapeXmlText와 wrapXmlCdata는 특수문자와 CDATA 종료열을 안전하게 감싼다", () => {
  assert.equal(escapeXmlText(`a & b < c > d "e" 'f'`), `a &amp; b &lt; c &gt; d "e" 'f'`);
  assert.equal(wrapXmlCdata("C:/app/upload/"), "<![CDATA[C:/app/upload/]]>");
  for (const tricky of ["a]]>b", "a]]]>b", "]]>]]>", "C:/dir/a]]>b/app"]) {
    const xml = `<v>${wrapXmlCdata(tricky)}</v>`;
    const text = tokenizeXml(xml)
      .filter((token) => token.kind === "text")
      .map((token) => token.text)
      .join("");
    assert.equal(text, tricky);
  }
});

const DCODE_WEB_XML = `\uFEFF<?xml version="1.0" encoding="UTF-8"?>\r
<web-app>\r
\t<!--\r
\t<filter>\r
\t\t<filter-class>com.sfw.context.FrameworkFilter</filter-class>\r
\t\t<init-param><param-name>config</param-name><param-value>/commented/</param-value></init-param>\r
\t</filter>\r
\t-->\r
\t<filter>\r
\t\t<filter-name>other</filter-name>\r
\t\t<filter-class>com.example.OtherFilter</filter-class>\r
\t\t<init-param>\r
\t\t\t<param-name>config</param-name>\r
\t\t\t<param-value>/keep/other/</param-value>\r
\t\t</init-param>\r
\t</filter>\r
\t<filter>\r
\t\t<filter-name>sfw</filter-name>\r
\t\t<filter-class> com.sfw.context.FrameworkFilter </filter-class>\r
\t\t<init-param>\r
\t\t\t<param-name>encoding</param-name>\r
\t\t\t<param-value>UTF-8</param-value>\r
\t\t</init-param>\r
\t\t<init-param>\r
\t\t\t<param-name> config </param-name>\r
\t\t\t<param-value>C:\\old\\WEB-INF\\</param-value>\r
\t\t</init-param>\r
\t</filter>\r
</web-app>\r
`;

test("renderDcodeWebXml은 활성 FrameworkFilter의 config 값만 바꾸고 BOM·주석·다른 필터를 보존한다", () => {
  const rendered = renderDcodeWebXml(Buffer.from(DCODE_WEB_XML), "C:\\home\\a&b\\app\\").toString("utf8");
  assert.equal(rendered, DCODE_WEB_XML.replace("C:\\old\\WEB-INF\\", "C:/home/a&amp;b/app/WEB-INF/"));
  assert.ok(rendered.includes("<param-value>/keep/other/</param-value>"));
  assert.ok(rendered.includes("<param-value>/commented/</param-value>"));
});

test("renderDcodeWebXml은 자기닫힘 param-value도 치환한다", () => {
  const selfClosing = `<web-app><filter><filter-class>com.sfw.context.FrameworkFilter</filter-class><init-param><param-name>config</param-name><param-value /></init-param></filter></web-app>`;
  const rendered = renderDcodeWebXml(Buffer.from(selfClosing), "C:\\inst\\app").toString("utf8");
  assert.equal(
    rendered,
    `<web-app><filter><filter-class>com.sfw.context.FrameworkFilter</filter-class><init-param><param-name>config</param-name><param-value>C:/inst/app/WEB-INF/</param-value></init-param></filter></web-app>`,
  );
});

test("renderDcodeWebXml은 대상이 없거나 중복되면 구조화된 details로 RENDER_FAILED를 던진다", () => {
  const missingXml = `<web-app><filter><filter-class>com.sfw.context.FrameworkFilter</filter-class><init-param><param-name>other</param-name><param-value>x</param-value></init-param></filter></web-app>`;
  assert.throws(
    () => renderDcodeWebXml(Buffer.from(missingXml), "C:\\secret-host\\app"),
    (error: unknown) => {
      assert.ok(error instanceof OtrError);
      assert.equal(error.code, "RENDER_FAILED");
      assert.match(error.message, /WEB-INF\/web\.xml/);
      assert.match(error.message, /FrameworkFilter/);
      assert.match(error.message, /config/);
      assert.deepEqual(error.details, {
        file: "WEB-INF/web.xml",
        items: ["FrameworkFilter.config"],
        missing: ["FrameworkFilter.config"],
      });
      return true;
    },
  );

  const dupXml = `<web-app><filter><filter-class>com.sfw.context.FrameworkFilter</filter-class><init-param><param-name>config</param-name><param-value>a</param-value></init-param><init-param><param-name>config</param-name><param-value>b</param-value></init-param></filter></web-app>`;
  assert.throws(
    () => renderDcodeWebXml(Buffer.from(dupXml), "C:\\secret-host\\app"),
    (error: unknown) => {
      assert.ok(error instanceof OtrError);
      assert.equal(error.code, "RENDER_FAILED");
      assert.match(error.message, /WEB-INF\/web\.xml/);
      assert.match(error.message, /FrameworkFilter/);
      assert.match(error.message, /config/);
      assert.deepEqual(error.details, {
        file: "WEB-INF/web.xml",
        items: ["FrameworkFilter.config"],
        duplicated: ["FrameworkFilter.config"],
      });
      return true;
    },
  );
});

const DCODE_SFW_CONF = `\uFEFF<?xml version="1.0" encoding="UTF-8"?>\r
<config>\r
\t<ws_connections>\r
\t\t<conn id="HYPERTEXERP" default="true"/>\r
\t</ws_connections>\r
\t<variable id="WORK_DIR"><![CDATA[/outside/variables/]]></variable>\r
\t<variables>\r
\t\t<!-- <variable id="WORK_DIR"><![CDATA[/commented/]]></variable> -->\r
\t\t<variable id="OTHER"><![CDATA[/keep/other/]]></variable>\r
\t\t<variable id="WORK_DIR"><![CDATA[C:\\old\\xfw\\]]></variable>\r
\t\t<variable id="SERVER_DIR"><![CDATA[C:\\old]]></variable>\r
\t\t<variable id="SERVER_DOC_DIR"><![CDATA[C:\\old]]></variable>\r
\t\t<variable id="ATTCH_DIR"><![CDATA[C:\\old]]></variable>\r
\t\t<variable id="REPORT_DIR"><![CDATA[C:\\old\\report\\]]></variable>\r
\t\t<variable id="UPLOAD_DIR" />\r
\t</variables>\r
</config>\r
`;

test("renderDcodeSfwConf는 활성 variables 안의 6개 경로 변수를 일반 경로에서는 CDATA로 치환하고 나머지를 보존한다", () => {
  const appDir = "C:\\home\\inst-dcode\\app\\";
  const rendered = renderDcodeSfwConf(Buffer.from(DCODE_SFW_CONF), appDir).toString("utf8");
  assert.ok(rendered.startsWith("\uFEFF<?xml"));
  assert.ok(rendered.includes(`<variable id="WORK_DIR"><![CDATA[/outside/variables/]]></variable>`));
  assert.ok(rendered.includes(`<!-- <variable id="WORK_DIR"><![CDATA[/commented/]]></variable> -->`));
  assert.ok(rendered.includes(`<variable id="OTHER"><![CDATA[/keep/other/]]></variable>`));

  const appPosix = "C:/home/inst-dcode/app";
  assert.ok(rendered.includes(`<variable id="WORK_DIR"><![CDATA[${appPosix}/WEB-INF/xfw/]]></variable>`));
  assert.ok(rendered.includes(`<variable id="SERVER_DIR"><![CDATA[${appPosix}]]></variable>`));
  assert.ok(rendered.includes(`<variable id="UPLOAD_DIR"><![CDATA[${appPosix}/upload/]]></variable>`));

  const tokens = tokenizeXml(rendered);
  const insideVariables = new Map<string, string[]>();
  let inVariables = false;
  let currentVar: string | null = null;
  for (const token of tokens) {
    if (token.kind === "start") {
      if (token.name === "variables") inVariables = true;
      else if (inVariables && token.name === "variable") {
        currentVar = token.attributes.find((attribute) => attribute.name === "id")?.value ?? null;
        if (currentVar !== null) insideVariables.set(currentVar, []);
      }
    } else if (token.kind === "end") {
      if (token.name === "variable") currentVar = null;
      else if (token.name === "variables") inVariables = false;
    } else if (currentVar !== null) {
      insideVariables.get(currentVar)!.push(token.text);
    }
  }
  const expected: Record<string, string> = {
    OTHER: "/keep/other/",
    WORK_DIR: `${appPosix}/WEB-INF/xfw/`,
    SERVER_DIR: appPosix,
    SERVER_DOC_DIR: appPosix,
    ATTCH_DIR: appPosix,
    REPORT_DIR: `${appPosix}/report/`,
    UPLOAD_DIR: `${appPosix}/upload/`,
  };
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(insideVariables.get(key), [value], key);
  }
});

test("renderDcodeSfwConf는 ]]>가 포함된 경로를 단일 텍스트 노드로 이스케이프해 getLastChild에서도 전체 값이 읽히게 한다", () => {
  const appDir = "C:\\home\\a]]>b\\app\\";
  const rendered = renderDcodeSfwConf(Buffer.from(DCODE_SFW_CONF), appDir).toString("utf8");
  const appPosix = "C:/home/a]]>b/app";
  assert.ok(rendered.includes(`<variable id="SERVER_DIR">C:/home/a]]&gt;b/app</variable>`));
  assert.ok(rendered.includes(`<variable id="WORK_DIR">C:/home/a]]&gt;b/app/WEB-INF/xfw/</variable>`));
  assert.equal(rendered.includes(`]]]]><![CDATA[>`), false);

  const tokens = tokenizeXml(decodeXml(Buffer.from(rendered, "utf8")));
  const textTokensByVar = new Map<string, string[]>();
  let inVariables = false;
  let currentVar: string | null = null;
  for (const token of tokens) {
    if (token.kind === "start") {
      if (token.name === "variables") inVariables = true;
      else if (inVariables && token.name === "variable") {
        currentVar = token.attributes.find((attribute) => attribute.name === "id")?.value ?? null;
        if (currentVar !== null) textTokensByVar.set(currentVar, []);
      }
    } else if (token.kind === "end") {
      if (token.name === "variable") currentVar = null;
      else if (token.name === "variables") inVariables = false;
    } else if (currentVar !== null) {
      textTokensByVar.get(currentVar)!.push(token.text);
    }
  }
  assert.deepEqual(textTokensByVar.get("SERVER_DIR"), [appPosix]);
  assert.deepEqual(textTokensByVar.get("WORK_DIR"), [`${appPosix}/WEB-INF/xfw/`]);
  assert.deepEqual(textTokensByVar.get("UPLOAD_DIR"), [`${appPosix}/upload/`]);
});

test("renderDcodeWebXml과 renderDcodeSfwConf는 루트 직계 자식만 인정하고 잘못된 계층은 RENDER_FAILED로 막는다", () => {
  const nestedWebXml = `<web-app><unused><filter><filter-class>com.sfw.context.FrameworkFilter</filter-class><init-param><param-name>config</param-name><param-value>C:/old/</param-value></init-param></filter></unused></web-app>`;
  assert.throws(
    () => renderDcodeWebXml(Buffer.from(nestedWebXml), "C:\\inst\\app"),
    (error: unknown) =>
      error instanceof OtrError &&
      error.code === "RENDER_FAILED" &&
      error.details?.file === "WEB-INF/web.xml" &&
      Array.isArray(error.details?.missing) &&
      error.details.missing.includes("FrameworkFilter.config"),
  );

  const wrongRootWebXml = `<other><filter><filter-class>com.sfw.context.FrameworkFilter</filter-class><init-param><param-name>config</param-name><param-value>C:/old/</param-value></init-param></filter></other>`;
  assert.throws(
    () => renderDcodeWebXml(Buffer.from(wrongRootWebXml), "C:\\inst\\app"),
    (error: unknown) => error instanceof OtrError && error.code === "RENDER_FAILED",
  );

  const bothWebXml = `<web-app>
    <unused><filter><filter-class>com.sfw.context.FrameworkFilter</filter-class><init-param><param-name>config</param-name><param-value>C:/decoy/</param-value></init-param></filter></unused>
    <filter><filter-class>com.sfw.context.FrameworkFilter</filter-class><init-param><param-name>config</param-name><param-value>C:/real/</param-value></init-param></filter>
  </web-app>`;
  const renderedWeb = renderDcodeWebXml(Buffer.from(bothWebXml), "C:\\inst\\app").toString("utf8");
  assert.ok(renderedWeb.includes("<param-value>C:/decoy/</param-value>"));
  assert.ok(renderedWeb.includes("<param-value>C:/inst/app/WEB-INF/</param-value>"));

  const varsBlock = `<variables>
    <variable id="WORK_DIR"><![CDATA[C:/old/xfw/]]></variable>
    <variable id="SERVER_DIR"><![CDATA[C:/old]]></variable>
    <variable id="SERVER_DOC_DIR"><![CDATA[C:/old]]></variable>
    <variable id="ATTCH_DIR"><![CDATA[C:/old]]></variable>
    <variable id="REPORT_DIR"><![CDATA[C:/old/report/]]></variable>
    <variable id="UPLOAD_DIR"><![CDATA[C:/old/upload/]]></variable>
  </variables>`;
  assert.throws(
    () => renderDcodeSfwConf(Buffer.from(`<config><other>${varsBlock}</other></config>`), "C:\\inst\\app"),
    (error: unknown) =>
      error instanceof OtrError &&
      error.code === "RENDER_FAILED" &&
      error.details?.file === "WEB-INF/config/sfw_conf.xml" &&
      Array.isArray(error.details?.missing) &&
      error.details.missing.length === 6,
  );
  assert.throws(
    () => renderDcodeSfwConf(Buffer.from(`<other>${varsBlock}</other>`), "C:\\inst\\app"),
    (error: unknown) => error instanceof OtrError && error.code === "RENDER_FAILED",
  );

  const bothSfwConf = `<config><other>${varsBlock.replaceAll("C:/old", "C:/decoy")}</other>${varsBlock}</config>`;
  const renderedSfw = renderDcodeSfwConf(Buffer.from(bothSfwConf), "C:\\inst\\app").toString("utf8");
  assert.ok(renderedSfw.includes("<![CDATA[C:/decoy/xfw/]]>"));
  assert.ok(renderedSfw.includes("<![CDATA[C:/inst/app/WEB-INF/xfw/]]>"));
});

test("US-ASCII 선언의 web.xml·sfw_conf.xml에 한글 경로를 렌더링하면 UTF-8 선언으로 바꿔 파싱을 유지한다", () => {
  const koreanApp = "C:\\개발\\인스턴스\\app";
  for (const decl of [
    `<?xml version="1.0" encoding="US-ASCII"?>`,
    `\uFEFF<?xml version="1.0" encoding='us-ascii' standalone="no"?>`,
  ]) {
    const webXml = `${decl}\n<web-app><filter><filter-class>com.sfw.context.FrameworkFilter</filter-class><init-param><param-name>config</param-name><param-value>C:/old/</param-value></init-param></filter></web-app>`;
    const outWeb = renderDcodeWebXml(Buffer.from(webXml, "utf8"), koreanApp);
    const webText = decodeXml(outWeb);
    assert.match(webText, /^\uFEFF?<\?xml[^>]*encoding=(["'])UTF-8\1/);
    assert.doesNotMatch(webText, /us-ascii/i);
    assert.ok(webText.includes("C:/개발/인스턴스/app/WEB-INF/"));
    assert.ok(tokenizeXml(webText).length > 0);

    const sfwConf = `${decl}\n<config><variables>
      <variable id="WORK_DIR"><![CDATA[C:/old/xfw/]]></variable>
      <variable id="SERVER_DIR"><![CDATA[C:/old]]></variable>
      <variable id="SERVER_DOC_DIR"><![CDATA[C:/old]]></variable>
      <variable id="ATTCH_DIR"><![CDATA[C:/old]]></variable>
      <variable id="REPORT_DIR"><![CDATA[C:/old/report/]]></variable>
      <variable id="UPLOAD_DIR"><![CDATA[C:/old/upload/]]></variable>
    </variables></config>`;
    const outSfw = renderDcodeSfwConf(Buffer.from(sfwConf, "utf8"), koreanApp);
    const sfwText = decodeXml(outSfw);
    assert.match(sfwText, /^\uFEFF?<\?xml[^>]*encoding=(["'])UTF-8\1/);
    assert.doesNotMatch(sfwText, /us-ascii/i);
    assert.ok(sfwText.includes("<![CDATA[C:/개발/인스턴스/app/WEB-INF/xfw/]]>"));
    assert.ok(tokenizeXml(sfwText).length > 0);
  }
});

test("renderDcodeSfwConf는 누락·중복 변수를 DCODE_SFW_PATH_VARIABLES 순서로 보고하며 RENDER_FAILED를 던진다", () => {
  const xml = `<config><variables>
    <variable id="UPLOAD_DIR"><![CDATA[u1]]></variable>
    <variable id="UPLOAD_DIR"><![CDATA[u2]]></variable>
    <variable id="WORK_DIR"><![CDATA[w1]]></variable>
    <variable id="WORK_DIR"><![CDATA[w2]]></variable>
    <variable id="SERVER_DIR"><![CDATA[s]]></variable>
    <variable id="ATTCH_DIR"><![CDATA[a]]></variable>
  </variables></config>`;
  assert.throws(
    () => renderDcodeSfwConf(Buffer.from(xml), "C:\\secret\\app"),
    (error: unknown) => {
      assert.ok(error instanceof OtrError);
      assert.equal(error.code, "RENDER_FAILED");
      assert.match(error.message, /WEB-INF\/config\/sfw_conf\.xml/);
      for (const name of ["SERVER_DOC_DIR", "REPORT_DIR", "WORK_DIR", "UPLOAD_DIR"]) {
        assert.match(error.message, new RegExp(name));
      }
      assert.deepEqual(error.details, {
        file: "WEB-INF/config/sfw_conf.xml",
        items: ["SERVER_DOC_DIR", "REPORT_DIR", "WORK_DIR", "UPLOAD_DIR"],
        missing: ["SERVER_DOC_DIR", "REPORT_DIR"],
        duplicated: ["WORK_DIR", "UPLOAD_DIR"],
      });
      return true;
    },
  );

  assert.throws(
    () => renderDcodeSfwConf(Buffer.from("<config><variables/></config>"), "C:\\app"),
    (error: unknown) => {
      assert.ok(error instanceof OtrError);
      assert.equal(error.code, "RENDER_FAILED");
      assert.deepEqual(error.details, {
        file: "WEB-INF/config/sfw_conf.xml",
        items: ["WORK_DIR", "SERVER_DIR", "SERVER_DOC_DIR", "ATTCH_DIR", "REPORT_DIR", "UPLOAD_DIR"],
        missing: ["WORK_DIR", "SERVER_DIR", "SERVER_DOC_DIR", "ATTCH_DIR", "REPORT_DIR", "UPLOAD_DIR"],
      });
      return true;
    },
  );

  const dupOnly = DCODE_SFW_CONF.replace(
    `<variable id="WORK_DIR"><![CDATA[C:\\old\\xfw\\]]></variable>`,
    `<variable id="WORK_DIR"><![CDATA[a]]></variable><variable id="WORK_DIR"><![CDATA[b]]></variable>`,
  );
  assert.throws(
    () => renderDcodeSfwConf(Buffer.from(dupOnly), "C:\\app"),
    (error: unknown) => {
      assert.ok(error instanceof OtrError);
      assert.equal(error.code, "RENDER_FAILED");
      assert.deepEqual(error.details, {
        file: "WEB-INF/config/sfw_conf.xml",
        items: ["WORK_DIR"],
        duplicated: ["WORK_DIR"],
      });
      return true;
    },
  );
});

test("erp-dcode syncWebapp은 web.xml을 무시하고 prepare·deploy 함수가 원본을 건드리지 않고 배포한다", () => {
  web("WEB-INF/web.xml", DCODE_WEB_XML);
  web("WEB-INF/config/sfw_conf.xml", DCODE_SFW_CONF);
  const beforeWorkspace = snapshot(workspace);

  const verified = inspectSfwConf(Buffer.from(DCODE_SFW_CONF), undefined);
  const prepared = prepareDcodeConfigs(workspace, verified, app);
  assert.equal(fs.existsSync(app), false);
  assert.ok(prepared.webXml.toString("utf8").includes(`${app.replaceAll("\\", "/")}/WEB-INF/`));
  assert.ok(prepared.sfwConf.toString("utf8").includes(`<![CDATA[${app.replaceAll("\\", "/")}/upload/]]>`));

  syncWebapp(workspace, app, "erp-dcode");
  assert.equal(exists("WEB-INF/web.xml"), false);
  assert.equal(exists("WEB-INF/config/sfw_conf.xml"), false);

  assert.deepEqual(deployDcodeWebXml(workspace, app, prepared.webXml), { copied: 1, skipped: 0, removed: 0 });
  assert.deepEqual(deployDcodeWebXml(workspace, app), { copied: 0, skipped: 1, removed: 0 });
  assert.deepEqual(deployDcodeSfwConf(app, verified), { copied: 1, skipped: 0, removed: 0 });
  assert.deepEqual(deployDcodeSfwConf(app, verified), { copied: 0, skipped: 1, removed: 0 });

  syncWebapp(workspace, app, "erp-dcode");
  assert.equal(read("WEB-INF/web.xml"), prepared.webXml.toString("utf8"));
  assert.equal(read("WEB-INF/config/sfw_conf.xml"), prepared.sfwConf.toString("utf8"));
  assert.deepEqual(snapshot(workspace), beforeWorkspace);

  const ggApp = path.join(path.dirname(app), "gg-app");
  syncWebapp(workspace, ggApp, "erp-gg");
  assert.equal(fs.readFileSync(path.join(ggApp, "WEB-INF/web.xml"), "utf8"), DCODE_WEB_XML);

  removeSource("WEB-INF/web.xml");
  syncWebapp(workspace, app, "erp-dcode");
  assert.equal(read("WEB-INF/web.xml"), prepared.webXml.toString("utf8"));
  assert.throws(
    () => prepareDcodeConfigs(workspace, verified, app),
    (error: unknown) =>
      error instanceof OtrError &&
      error.code === "RENDER_FAILED" &&
      error.details?.file === "WEB-INF/web.xml",
  );
});
