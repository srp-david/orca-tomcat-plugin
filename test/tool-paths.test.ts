import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { ToolPathCheck } from "../plugin/src/contract.ts";
import { resolveToolPaths } from "../src/tool-paths.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "otr-paths-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const MARKERS = {
  tomcat: ["bin/bootstrap.jar", "bin/tomcat-juli.jar"],
  jdk: ["bin/java.exe"],
  websquare: ["config/websquare.xml"],
} as const;

function install(dir: string, kind: keyof typeof MARKERS): string {
  for (const file of MARKERS[kind]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), "");
  }
  return dir;
}

/** 실제 C:\Program Files와 사용자 홈을 보지 않도록 탐지 위치를 빈 임시 폴더로 바꾼다. */
function machine(name: string): { env: Record<string, string>; programFiles: string; userHome: string } {
  const root = path.join(tmp, name);
  const programFiles = path.join(root, "Program Files");
  const userHome = path.join(root, "home");
  fs.mkdirSync(programFiles, { recursive: true });
  fs.mkdirSync(userHome, { recursive: true });
  return { env: { ProgramFiles: programFiles, USERPROFILE: userHome }, programFiles, userHome };
}

const byKey = (checks: ToolPathCheck[]) => Object.fromEntries(checks.map((check) => [check.key, check]));

test("경로는 플러그인 설정 → config.json → 자동 탐지 순서로 정한다", () => {
  const { env, programFiles } = machine("order");
  const detected = install(path.join(programFiles, "Apache Software Foundation", "Tomcat 7.0"), "tomcat");
  const fromConfig = install(path.join(tmp, "order", "config-tomcat"), "tomcat");
  const fromSetting = install(path.join(tmp, "order", "setting-tomcat"), "tomcat");

  const tomcat = (extra: Record<string, string>, config: Record<string, unknown> | null) =>
    byKey(resolveToolPaths({ ...env, ...extra }, config)).tomcatHome!;
  assert.deepEqual(
    [tomcat({}, null).source, tomcat({}, null).path],
    ["detected", detected],
  );
  assert.deepEqual([tomcat({}, { tomcatHome: fromConfig }).source, tomcat({}, { tomcatHome: fromConfig }).path], ["config.json", fromConfig]);
  const set = tomcat({ OTR_TOMCAT_HOME: fromSetting }, { tomcatHome: fromConfig });
  assert.deepEqual([set.source, set.path, set.ok], ["setting", fromSetting, true]);
  assert.equal(tomcat({ OTR_TOMCAT_HOME: "   " }, { tomcatHome: fromConfig }).source, "config.json", "빈 설정은 설정하지 않은 것");
  assert.equal(tomcat({}, { tomcatHome: "" }).source, "detected", "config.json의 빈 값도 설정하지 않은 것");
  assert.equal(tomcat({ otr_tomcat_home: fromSetting }, null).source, "setting", "환경 변수 이름은 대소문자를 가리지 않는다");
});

test("앞 순서의 값이 틀리면 뒤로 넘어가지 않고 실패한다", () => {
  const { env, programFiles } = machine("no-fallthrough");
  install(path.join(programFiles, "Java", "jdk1.8.0_202"), "jdk");
  const valid = install(path.join(tmp, "no-fallthrough", "jdk8"), "jdk");

  const wrongSetting = byKey(resolveToolPaths({ ...env, OTR_JDK8_HOME: path.join(tmp, "nowhere") }, { jdk8Home: valid })).jdk8Home!;
  assert.deepEqual([wrongSetting.source, wrongSetting.ok], ["setting", false]);
  assert.match(wrongSetting.detail, /플러그인 설정의 jdk8Home: bin[\\/]java\.exe 파일을 찾을 수 없습니다/);

  const relative = byKey(resolveToolPaths(env, { jdk8Home: "relative\\jdk" })).jdk8Home!;
  assert.deepEqual([relative.source, relative.ok, relative.path], ["config.json", false, "relative\\jdk"]);
  assert.match(relative.detail, /config\.json의 jdk8Home: 절대 경로가 필요합니다/);

  const notString = byKey(resolveToolPaths(env, { jdk8Home: 8 })).jdk8Home!;
  assert.deepEqual([notString.source, notString.ok, notString.path], ["config.json", false, null]);
});

test("자동 탐지 후보가 0개면 없음으로, 1개면 그 경로로 정한다", () => {
  const empty = byKey(resolveToolPaths(machine("zero").env, null));
  for (const key of ["tomcatHome", "jdk8Home", "gradleJdkHome", "websquareHome"]) {
    const check = empty[key]!;
    assert.deepEqual([check.source, check.ok, check.path, check.candidates], ["none", false, null, []], key);
    assert.match(check.detail, /플러그인 설정에서 지정하세요/, key);
  }

  const { env, programFiles, userHome } = machine("one");
  const tomcat = install(path.join(programFiles, "Apache Software Foundation", "Tomcat 7.0"), "tomcat");
  install(path.join(programFiles, "Apache Software Foundation", "Tomcat 9.0"), "tomcat");
  const jdk8 = install(path.join(programFiles, "Java", "jdk1.8.0_202"), "jdk");
  const jdk17 = install(path.join(userHome, ".jdks", "temurin-17.0.9"), "jdk");
  install(path.join(userHome, ".jdks", "corretto-21.0.1"), "jdk");
  fs.mkdirSync(path.join(programFiles, "Eclipse Adoptium", "jdk-17.0.8-hotspot"), { recursive: true });
  const found = byKey(resolveToolPaths(env, null));
  assert.deepEqual(
    ["tomcatHome", "jdk8Home", "gradleJdkHome"].map((key) => [found[key]!.source, found[key]!.path]),
    [["detected", tomcat], ["detected", jdk8], ["detected", jdk17]],
    "필수 파일이 없는 폴더(Adoptium 빈 폴더)는 후보가 아니다",
  );
  assert.equal(found.websquareHome!.source, "none", "WebSquare 홈은 탐지하지 않는다");
});

test("자동 탐지 후보가 여러 개면 고르지 않고 후보를 보여 준다", () => {
  const { env, programFiles, userHome } = machine("many");
  const a = install(path.join(programFiles, "Apache Software Foundation", "Tomcat 7.0"), "tomcat");
  const b = install(path.join(programFiles, "Apache Software Foundation", "Tomcat 7.0.109"), "tomcat");
  const jdks = [
    install(path.join(userHome, ".jdks", "corretto-17.0.8"), "jdk"),
    install(path.join(programFiles, "Eclipse Adoptium", "jdk-17.0.9-hotspot"), "jdk"),
  ];
  const found = byKey(resolveToolPaths(env, null));
  assert.deepEqual(
    [found.tomcatHome!.source, found.tomcatHome!.ok, found.tomcatHome!.path, found.tomcatHome!.candidates.toSorted()],
    ["none", false, null, [a, b]],
  );
  assert.match(found.tomcatHome!.detail, /후보가 2개라 고르지 않았습니다\. 플러그인 설정에서 지정하세요/);
  assert.deepEqual(found.gradleJdkHome!.candidates.toSorted(), jdks.toSorted());

  const chosen = byKey(resolveToolPaths({ ...env, OTR_TOMCAT_HOME: b }, null)).tomcatHome!;
  assert.deepEqual([chosen.source, chosen.path], ["setting", b], "설정하면 후보와 상관없이 그 경로를 쓴다");
});

test("~/.jdks는 이름에 17이 든 폴더를 모두 후보로 보고, release가 있으면 주 버전 17만 남긴다", () => {
  const { env, userHome } = machine("jdks");
  const release = (dir: string, version: string) => fs.writeFileSync(path.join(dir, "release"), `IMPLEMENTOR="x"\nJAVA_VERSION="${version}"\n`);
  const plain = install(path.join(userHome, ".jdks", "jdk17"), "jdk");
  const temurin = install(path.join(userHome, ".jdks", "temurin-17.0.9"), "jdk");
  release(temurin, "17.0.9");
  release(install(path.join(userHome, ".jdks", "corretto-21.0.17"), "jdk"), "21.0.17");
  release(install(path.join(userHome, ".jdks", "zulu-1.8.0_172"), "jdk"), "1.8.0_172");
  const found = byKey(resolveToolPaths(env, null)).gradleJdkHome!;
  assert.deepEqual([found.source, found.ok, found.candidates.toSorted()], ["none", false, [plain, temurin].toSorted()]);

  fs.rmSync(plain, { recursive: true });
  const single = byKey(resolveToolPaths(env, null)).gradleJdkHome!;
  assert.deepEqual([single.source, single.path], ["detected", temurin], "release가 21·8인 폴더는 이름에 17이 들어도 후보가 아니다");
});

test("검색 위치의 정션도 후보로 보고, 같은 설치의 별칭은 하나로 합치며 다른 설치면 고르지 않는다", () => {
  const { env, userHome } = machine("jdk-junctions");
  const real = install(path.join(userHome, ".jdks", "temurin-17.0.9"), "jdk");
  const elsewhere = install(path.join(tmp, "jdk-junctions", "other", "corretto-17.0.8"), "jdk");
  const alias = path.join(userHome, ".jdks", "alias-17");
  fs.symlinkSync(real, alias, "junction");
  const merged = byKey(resolveToolPaths(env, null)).gradleJdkHome!;
  assert.equal(merged.source, "detected", "같은 설치를 가리키는 정션은 후보를 늘리지 않는다");

  const linked = path.join(userHome, ".jdks", "linked-17");
  fs.symlinkSync(elsewhere, linked, "junction");
  const two = byKey(resolveToolPaths(env, null)).gradleJdkHome!;
  assert.deepEqual([two.source, two.ok, two.candidates.length], ["none", false, 2]);
  assert.ok(two.candidates.includes(linked));
});

test("release가 있는데 버전을 읽지 못하면 하나뿐이어도 고르지 않고, 17-ea 같은 접미사는 주 버전으로 읽는다", () => {
  const { env, userHome } = machine("jdk-release");
  const jdk = install(path.join(userHome, ".jdks", "openjdk-17"), "jdk");
  fs.writeFileSync(path.join(jdk, "release"), 'IMPLEMENTOR="x"\n');
  const unknown = byKey(resolveToolPaths(env, null)).gradleJdkHome!;
  assert.deepEqual([unknown.source, unknown.ok, unknown.candidates], ["none", false, [jdk]]);
  assert.match(unknown.detail, /버전을 확인하지 못해 고르지 않았습니다/);

  fs.writeFileSync(path.join(jdk, "release"), 'JAVA_VERSION="17-ea"\n');
  const early = byKey(resolveToolPaths(env, null)).gradleJdkHome!;
  assert.deepEqual([early.source, early.path], ["detected", jdk]);
});

function denied(file: string): never {
  throw Object.assign(new Error(`EACCES: permission denied, ${file}`), { code: "EACCES" });
}

test("이름이 맞지 않는 형제 정션의 조회가 실패해도 정상 후보를 잃지 않는다", (t) => {
  const { env, programFiles, userHome } = machine("jdk-sibling-error");
  const jdks = install(path.join(userHome, ".jdks", "jdk17"), "jdk");
  const adoptium = install(path.join(programFiles, "Eclipse Adoptium", "jdk-17.0.9-hotspot"), "jdk");
  const broken = path.join(userHome, ".jdks", "tools-link");
  fs.symlinkSync(path.join(tmp, "jdk-sibling-error", "elsewhere"), broken, "junction");
  const statSync = fs.statSync;
  t.mock.method(fs, "statSync", (file: fs.PathLike, ...rest: unknown[]) =>
    String(file) === broken ? denied(String(file)) : (statSync as (...args: unknown[]) => unknown)(file, ...rest),
  );
  const found = byKey(resolveToolPaths(env, null)).gradleJdkHome!;
  assert.deepEqual([found.source, found.candidates.toSorted()], ["none", [adoptium, jdks].toSorted()]);
});

test("release의 버전이 잘렸거나 이상하면 하나뿐이어도 고르지 않는다", () => {
  const { env, userHome } = machine("jdk-bad-version");
  const jdk = install(path.join(userHome, ".jdks", "openjdk-17"), "jdk");
  for (const version of ["17.", "17 invalid", "17.0.9-", "x17", "17-ea+", "17.0.12-ea+", "17+", "17.0.9+9-"]) {
    fs.writeFileSync(path.join(jdk, "release"), `JAVA_VERSION="${version}"\n`);
    const found = byKey(resolveToolPaths(env, null)).gradleJdkHome!;
    assert.deepEqual([found.source, found.ok, found.candidates], ["none", false, [jdk]], version);
  }
  for (const version of ["17", "17.0.12", "17.0.9+9", "17.0.2+8-LTS", "17-ea+35", "17.0.12-ea+7"]) {
    fs.writeFileSync(path.join(jdk, "release"), `JAVA_VERSION="${version}"\n`);
    assert.equal(byKey(resolveToolPaths(env, null)).gradleJdkHome!.source, "detected", version);
  }
});

test("release 조회가 권한 오류로 실패하면 그 후보만 버전 미확인으로 보고 던지지 않는다", (t) => {
  const { env, userHome } = machine("jdk-release-denied");
  const jdk = install(path.join(userHome, ".jdks", "openjdk-17"), "jdk");
  const release = path.join(jdk, "release");
  const lstatSync = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file: fs.PathLike, ...rest: unknown[]) =>
    String(file) === release ? denied(String(file)) : (lstatSync as (...args: unknown[]) => unknown)(file, ...rest),
  );
  const found = byKey(resolveToolPaths(env, null)).gradleJdkHome!;
  assert.deepEqual([found.source, found.ok, found.candidates], ["none", false, [jdk]]);
  assert.match(found.detail, /버전을 확인하지 못해/);
});
