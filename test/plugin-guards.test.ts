import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { refusedReferences } from "./plugin-boundary.ts";

const root = path.resolve(import.meta.dirname, "..");
const pluginRoot = path.join(root, "plugin");

function files(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === ".orca" || entry.name === "node_modules") return [];
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? files(file) : [file];
  });
}

const sources = files(pluginRoot).map((file) => ({
  file,
  name: path.relative(pluginRoot, file).replaceAll("\\", "/"),
  text: fs.readFileSync(file, "utf8"),
}));
const code = sources.filter(({ name }) => /\.[cm]?[jt]sx?$/.test(name));
const shippedCode = code.filter(({ name }) => !/\.(?:test|check)\.tsx?$/.test(name));
const isPanel = (name: string) => name === "src/panel.tsx";

const manifest = JSON.parse(
  sources.find(({ name }) => name === "orca-plugin.json")?.text ?? "{}",
) as Record<string, any>;

const WORKER_METHODS = new Set(["workspace.readContext", "workspace.list", "statusBar.update", "secrets.protection"]);
const PANEL_METHODS = new Set(["shell.openExternal"]);

function refusedHostCalls(text: string, allowed: ReadonlySet<string>): string[] {
  const calls = [...text.matchAll(/\bhost\s*(?:\?\.|\.)\s*call\s*(?:<[^>]*>)?\s*\(\s*(?:(["'`])([^"'`]*)\1)?/g)];
  const bracketed = text.match(/\bhost\s*(?:\?\.)?\s*\[/g) ?? [];
  const detached = text.match(/\{[^{}]*\bcall\b[^{}]*\}\s*=\s*[\w.]*\bhost\b|\bhost\s*\.\s*call\b(?!\s*(?:<[^>]*>)?\s*\()/g) ?? [];
  return [
    ...calls.map((match) => match[2] ?? "<계산된 메서드 이름>").filter((method) => !allowed.has(method)),
    ...bracketed,
    ...detached,
  ];
}

test("검사 대상 플러그인 파일을 실제로 찾는다", () => {
  for (const name of ["orca-plugin.json", "tsconfig.json", "src/contract.ts", "src/worker.ts", "src/panel.tsx", "src/protocol.ts"]) {
    assert.ok(sources.some((source) => source.name === name), name);
  }
});

test("plugin/은 루트 밖이나 외부 모듈을 import·require하지 않는다", () => {
  const refused = (from: string, text: string) => refusedReferences(pluginRoot, path.join(pluginRoot, from), text);
  for (const sample of [
    'import { a } from "../../src/a.ts"',
    "import '../../a.ts'",
    'const a = await import("../../src/a.ts")',
    'const a = await import(/* x */ "../../src/a.ts")',
    "const a = await import(`../../a.ts`)",
    "const a = await import(name)",
    'const a = require("./a")',
    'export * from "./x/../../../a.ts"',
    'export * as "ns" from "../../../src/a.ts"',
    'import type { A } from /* x */ "../../a.ts"',
    'import lodash from "lodash"',
  ]) {
    assert.equal(refused("src/x.ts", sample).length, 1, sample);
  }
  for (const sample of ['import { a } from "./adapter/a.ts"', 'import { a } from "../x.ts"', 'await import("../x.ts")', 'import "node:fs"']) {
    assert.deepEqual(refused("src/x.ts", sample), [], sample);
  }
  assert.deepEqual(refused("src/adapter/x.ts", 'import { a } from "../protocol.ts"'), []);
  assert.equal(refused("src/adapter/x.ts", 'import { a } from "../../../etc"').length, 1);

  for (const { file, name, text } of code) assert.deepEqual(refusedReferences(pluginRoot, file, text), [], name);
});

test("plugin/은 셸을 거치거나 exec로 명령을 실행하지 않는다", () => {
  for (const { name, text } of code) {
    assert.doesNotMatch(text, /shell\s*:\s*(?!false\b)\w+/, name);
    assert.doesNotMatch(text, /(?<![.\w])exec(?:Sync)?\s*\(|\bspawnSync\b|\bexecFileSync\b|\bfork\s*\(/, name);
  }
});

test("매니페스트는 확정된 id·실행 방식·명령·이벤트만 선언한다", () => {
  assert.equal(manifest.id, "tomcat-runner");
  assert.equal(manifest.manifestVersion, 2);
  assert.equal(manifest.execution, "trusted-worker");
  assert.equal(manifest.pluginApi, 1);
  assert.equal(manifest.main, "src/worker.ts");
  assert.deepEqual(manifest.engines, { orca: ">=1.4.259" });
  assert.deepEqual(manifest.contributes.panels, [
    { id: "runner", title: "Tomcat", icon: "layers", ui: "components", entry: "src/panel.tsx" },
  ]);
  assert.deepEqual(manifest.contributes.statusBarItems, [
    { id: "tomcat", text: "Tomcat", icon: "layers", command: "openPanel" },
  ]);
  assert.deepEqual(
    manifest.contributes.commands.map((command: { id: string; when: string }) => [command.id, command.when]),
    [
      ["openPanel", "global"],
      ["startCurrent", "workspace"],
      ["startDebugCurrent", "workspace"],
      ["stopCurrent", "workspace"],
      ["restartCurrent", "workspace"],
      ["refresh", "global"],
    ],
  );
  assert.deepEqual(manifest.contributes.events, [
    { on: "workspace.changed" },
    { on: "workspace.created" },
    { on: "workspace.removed" },
  ]);
});

test("권한은 최소 4개만 선언한다(운영 비밀번호 보관함 secrets:own 포함)", () => {
  assert.deepEqual(
    manifest.capabilities.map((capability: { kind: string }) => capability.kind).sort(),
    ["secrets:own", "settings:own", "storage:own", "workspace:read"],
  );
});

test("설정 스키마는 Orca가 받는 키만 쓴다", () => {
  const settings = manifest.contributes.settings as Record<string, unknown>[];
  assert.doesNotMatch(JSON.stringify(settings), /"(?:oneOf|anyOf|exclusiveMinimum)"/);
  const fields = ["tomcatHome", "jdk8Home", "gradleJdkHome", "websquareHome", "devDatabases", "prodDatabases"];
  const text = (key: string) => ({ key, type: "string", initial: "", minimum: undefined, maximum: undefined });
  assert.deepEqual(
    settings.map(({ key, type, default: initial, minimum, maximum }) => ({ key, type, initial, minimum, maximum })),
    [
      text("cliPath"),
      text("nodePath"),
      ...["erp-gg", "erp-ggfac"].flatMap((project) => fields.map((field) => text(`${project}.${field}`))),
      { key: "pollIntervalSeconds", type: "integer", initial: 10, minimum: 5, maximum: 120 },
      // 여러 프로젝트를 지원하기 전의 전역 칸. Orca 설정에는 지우기가 없어, 옮긴 뒤 비울 수 있게 선언을 남긴다.
      ...fields.map(text),
    ],
  );
});

test("프로젝트별 경로 설정은 CLI 계약의 경로 키와 같고, 비우면 자동 탐지한다고 알린다", async () => {
  const { TOOL_KEYS } = await import("../plugin/src/contract.ts");
  const settings = manifest.contributes.settings as { key: string; title: string; description: string }[];
  for (const project of ["erp-gg", "erp-ggfac"]) {
    const paths = settings.filter(({ key }) => key.startsWith(`${project}.`) && (TOOL_KEYS as readonly string[]).includes(key.slice(project.length + 1)));
    assert.deepEqual(paths.map(({ key }) => key), TOOL_KEYS.map((key) => `${project}.${key}`));
    for (const { key, description, title } of paths) {
      assert.match(title, new RegExp(`^${project} · `), key);
      assert.match(description, key.endsWith("websquareHome") ? /비우면 .*자동 탐지.*\.run\\WEB\.run\.xml의 -DWEBSQUARE_HOME/ : /비우면 자동 탐지/, key);
    }
  }
  const legacy = settings.filter(({ key }) => (TOOL_KEYS as readonly string[]).includes(key));
  assert.ok(legacy.every(({ title, description }) => title.startsWith("(예전 값)") && /erp-gg 칸으로 옮긴 뒤 비웁니다/.test(description)));
});

test("DB 허용 목록 설정은 프로젝트마다 여러 줄 문자열이고 운영 목록은 데이터가 바뀔 수 있다고 알린다", () => {
  const settings = manifest.contributes.settings as { key: string; multiline?: boolean; description: string }[];
  for (const project of ["erp-gg", "erp-ggfac"]) {
    const lists = settings.filter(({ key }) => key === `${project}.devDatabases` || key === `${project}.prodDatabases`);
    assert.deepEqual(lists.map(({ key, multiline }) => [key, multiline]), [[`${project}.devDatabases`, true], [`${project}.prodDatabases`, true]]);
    const prod = lists.find(({ key }) => key.endsWith("prodDatabases"))!.description;
    for (const phrase of [/운영 데이터가 실제로 바뀔 수 있/, /바로 중지/, /에이전트가 CLI를 직접 부르면 쓰이지 않/, /암호화 보관함/]) assert.match(prod, phrase);
    assert.doesNotMatch(prod, /평문으로 저장/, "운영 비밀번호는 설정에 평문으로 두지 않는다");
  }
  const dev = (project: string) => settings.find(({ key }) => key === `${project}.devDatabases`)!.description;
  assert.match(dev("erp-gg"), /allowed-dev-databases\.json/, "팀 파일은 erp-gg 몫이다");
  assert.doesNotMatch(dev("erp-ggfac"), /allowed-dev-databases\.json/);
});

test("worker와 패널은 허용 목록의 host 메서드만 부른다", () => {
  assert.deepEqual(refusedHostCalls('orca.host.call("workspace.open", {})', WORKER_METHODS), ["workspace.open"]);
  assert.deepEqual(refusedHostCalls("host.call('files.saveAs', {})", PANEL_METHODS), ["files.saveAs"]);
  assert.equal(refusedHostCalls("host.call(method)", WORKER_METHODS).length, 1);
  assert.equal(refusedHostCalls('host["call"]("workspace.open")', WORKER_METHODS).length, 1);
  assert.equal(refusedHostCalls("const call = orca.host.call;", WORKER_METHODS).length, 1);
  assert.equal(refusedHostCalls("const { call } = orca.host;", WORKER_METHODS).length, 1);
  assert.deepEqual(refusedHostCalls('host.call("shell.openExternal", { url })', PANEL_METHODS), []);

  for (const { name, text } of shippedCode) {
    assert.deepEqual(refusedHostCalls(text, isPanel(name) ? PANEL_METHODS : WORKER_METHODS), [], name);
  }
  const panel = shippedCode.find(({ name }) => isPanel(name))!.text;
  const imported = /import\s*\{([^}]*)\}\s*from\s*["']orca["']/.exec(panel)?.[1] ?? "";
  assert.doesNotMatch(imported, /\b(?:shell|files|secrets)\b/, "패널은 host.call 한 경로만 쓴다");
});

test("plugin/은 무빌드·무의존성이고 Orca 폴더 한도 안에 있다", () => {
  const entries = fs.readdirSync(pluginRoot, { recursive: true, withFileTypes: true });
  const bytes = entries
    .filter((entry) => entry.isFile())
    .reduce((total, entry) => total + fs.statSync(path.join(entry.parentPath, entry.name)).size, 0);
  assert.ok(entries.some((entry) => entry.isDirectory()));
  assert.ok(entries.length < 2_000);
  assert.ok(bytes < 50 * 1024 * 1024);
  assert.equal(sources.some(({ name }) => path.basename(name) === "package.json"), false);
});

/** 찾은 값은 실패 출력에 남기지 않는다. 자격 증명·주소·Oracle 호스트의 공통 검사는 security-guard가 plugin/까지 본다. */
test("plugin/에 사내 주소·계정·비밀이 없다", () => {
  const patterns = {
    "사설 IPv4": /(?<![\w.])(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)(?:\.\d{1,3}){2,3}(?![\w.])/,
    "이메일": /[\w.+-]+@[\w-]+\.[A-Za-z]{2,}/,
    "Oracle thin URL": /jdbc:oracle:thin:@(?!192\.0\.2\.|db\.example)/i,
    "사용자 홈 경로": /[A-Za-z]:[\\/]+Users[\\/]+(?!fake\b|<)\w+/i,
    "토큰": /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9-]{20,}|eyJ[\w-]{10,}\.eyJ)/,
  };
  for (const { name, text } of sources) {
    for (const [kind, pattern] of Object.entries(patterns)) assert.equal(pattern.test(text), false, `${name}: ${kind}`);
  }
});
