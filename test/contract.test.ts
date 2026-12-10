import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { isEnvelope, isInstanceId, isInstanceState } from "../plugin/src/contract.ts";
import { contractReferences, refusedReferences } from "./plugin-boundary.ts";

const root = path.resolve(import.meta.dirname, "..");

function validState(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "0123456789ab",
    instanceUuid: "11111111-2222-3333-4444-555555555555",
    erpType: "erp-gg",
    workspacePath: "C:\\ws",
    instanceDir: "C:\\home\\instances\\0123456789ab",
    status: "running",
    phase: "ready",
    pid: 1234,
    processCreatedAt: "2026-01-01T00:00:00.0000000Z",
    ports: { http: 18080, shutdown: 18500, jdwp: null },
    url: "http://127.0.0.1:18080/hypertexERP/",
    sessionCookieName: "JSESSIONID_0123456789ab",
    dbSummary: [{ name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" }],
    webReady: true,
    dbConnectivity: "unverified",
    logs: { stdout: "a", stderr: "b", catalina: "c", build: "d" },
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastError: null,
  };
}

test("state.json v1의 정의된 필드만 있으면 받아들인다", () => {
  assert.equal(isInstanceState(validState()), true);
  assert.equal(isInstanceState({ ...validState(), pid: null, lastError: { code: "JVM_EXITED", message: "x" } }), true);
});

test("erp-dcode는 state.json v1과 doctor 봉투 계약에 맞는다", () => {
  assert.equal(isInstanceState({ ...validState(), erpType: "erp-dcode" }), true);
  assert.equal(envelope("doctor", { ...validData.doctor![0], erpType: "erp-dcode" }), true);
});

test("금지 필드나 모르는 필드가 있으면 state.json으로 받아들이지 않는다", () => {
  for (const extra of [{ shutdownToken: "x" }, { password: "fake" }, { jdbcUrl: "x" }]) {
    assert.equal(isInstanceState({ ...validState(), ...extra }), false);
  }
  assert.equal(isInstanceState({ ...validState(), ports: { http: 1, shutdown: 2, jdwp: null, ajp: 3 } }), false);
  assert.equal(
    isInstanceState({ ...validState(), dbSummary: [{ name: "a", source: "context.xml", target: "t", url: "u" }] }),
    false,
  );
});

test("필드가 빠지거나 상태값이 계약 밖이면 거부한다", () => {
  const { pid: _pid, ...withoutPid } = validState();
  assert.equal(isInstanceState(withoutPid), false);
  assert.equal(isInstanceState({ ...validState(), status: "RUNNING" }), false);
  assert.equal(isInstanceState({ ...validState(), dbConnectivity: "ok" }), false);
  assert.equal(isInstanceState({ ...validState(), schemaVersion: 2 }), false);
});

const dbSummary = [{ name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" }];

function validEnvironment(): Record<string, unknown> {
  const check = (key: string) => ({ key, path: "C:\\tools", source: "detected", ok: true, detail: "d", candidates: [] });
  return {
    paths: ["tomcatHome", "jdk8Home", "gradleJdkHome", "websquareHome"].map(check),
    ignoredDevLists: ["allowed-dev-databases.json"],
    prodCount: null,
    prodFingerprints: 2,
  };
}
const validData: Record<string, Record<string, unknown>[]> = {
  doctor: [
    {
      id: "0123456789ab",
      workspacePath: "C:\\ws",
      erpType: "erp-gg",
      checks: [{ name: "tomcatHome", ok: true, detail: "d" }],
      dbSummary,
      dbConnectivity: "unverified",
      environment: validEnvironment(),
    },
  ],
  start: [validState()],
  stop: [validState()],
  restart: [validState()],
  status: [
    { id: "0123456789ab", status: "stopped", instance: null },
    { id: "0123456789ab", status: "running", instance: validState() },
    { instances: [] },
    { instances: [validState()] },
  ],
  sync: [{ id: "0123456789ab", instanceDir: "C:\\home", copied: 1, skipped: 2, removed: 0 }],
};
const envelope = (command: string, data: unknown) => isEnvelope({ schemaVersion: 1, ok: true, command, data });

test("성공 봉투는 명령에 맞는 data만 받아들인다", () => {
  for (const [command, samples] of Object.entries(validData)) {
    for (const data of samples) {
      assert.equal(envelope(command, data), true, command);
      for (const key of Object.keys(data)) {
        const { [key]: _removed, ...rest } = data;
        assert.equal(envelope(command, rest), false, `${command}에서 ${key} 누락`);
        assert.equal(envelope(command, { ...data, [key]: { unexpected: 1 } }), false, `${command}의 ${key} 타입`);
      }
    }
    assert.equal(envelope(command, {}), false, command);
    assert.equal(envelope(command, null), false, command);
  }
  assert.equal(envelope("sync", validState()), false);
  assert.equal(envelope("status", { instances: [{}] }), false);
});

test("dbSummary의 source는 정해진 두 파일 이름만 받아들인다", () => {
  for (const source of ["context.xml", "sfw_conf.xml"]) {
    assert.equal(isInstanceState({ ...validState(), dbSummary: [{ ...dbSummary[0], source }] }), true, source);
  }
  for (const source of ["web.xml", "CONTEXT.XML", "", "***", "context.xml "]) {
    const bad = [dbSummary[0], { ...dbSummary[0], source }];
    const state = { ...validState(), dbSummary: bad };
    assert.equal(isInstanceState(state), false, source);
    assert.equal(envelope("doctor", { ...validData.doctor![0], dbSummary: bad }), false, source);
    for (const command of ["start", "stop", "restart"]) assert.equal(envelope(command, state), false, source);
    assert.equal(envelope("status", { id: "0123456789ab", status: "running", instance: state }), false, source);
    assert.equal(envelope("status", { instances: [state] }), false, source);
  }
});

test("doctor의 environment는 네 경로를 정해진 순서로, 출처는 정해진 값만 받아들인다", () => {
  const doctor = (environment: unknown) => envelope("doctor", { ...validData.doctor![0], environment });
  const paths = validEnvironment().paths as Record<string, unknown>[];
  assert.equal(doctor(validEnvironment()), true);
  assert.equal(doctor({ ...validEnvironment(), paths: paths.slice(1) }), false);
  assert.equal(doctor({ ...validEnvironment(), paths: paths.toReversed() }), false);
  assert.equal(doctor({ ...validEnvironment(), paths: [{ ...paths[0], source: "guess" }, ...paths.slice(1)] }), false);
  assert.equal(doctor({ ...validEnvironment(), paths: [{ ...paths[0], path: null, candidates: ["C:\\a", 1] }, ...paths.slice(1)] }), false);
  const websquare = (patch: Record<string, unknown>) => doctor({ ...validEnvironment(), paths: [...paths.slice(0, 3), { ...paths[3], ...patch }] });
  assert.equal(websquare({ origin: "run-config" }), true, "자동 탐지 출처는 없어도 되고(이전 CLI) 있으면 정해진 값이다");
  assert.equal(websquare({ ok: false, source: "none", origin: "env", problem: "folder-missing" }), true);
  assert.equal(websquare({ origin: ".idea/workspace.xml" }), false);
  assert.equal(websquare({ ok: false, source: "none", problem: "guess" }), false);
  for (const bad of [
    { ignoredDevLists: "no" },
    { ignoredDevLists: ["setting"] },
    { ignoredDevLists: undefined },
    { prodFingerprints: -1 },
    { prodFingerprints: "2" },
    { prodCount: -1 },
  ]) {
    assert.equal(doctor({ ...validEnvironment(), ...bad }), false, JSON.stringify(bad));
  }
  assert.equal(doctor({ ...validEnvironment(), prodFingerprints: null }), true, "지문을 읽지 못했으면 null이다");
});

test("doctor의 dbNotices는 source 생략(이전 CLI)과 정해진 두 파일 이름을 받아들이고 잘못된 source·여분 키는 거부한다", () => {
  const doctor = (dbNotices: unknown) => envelope("doctor", { ...validData.doctor![0], dbNotices });
  assert.equal(doctor([{ code: "DB_UNVERIFIED", name: "MSSQL_TEST" }]), true, "이전 CLI는 source를 싣지 않는다");
  assert.equal(doctor([{ code: "SECONDARY_JNDI_MISSING", name: "FACTORY" }]), true);
  for (const source of ["context.xml", "sfw_conf.xml"]) {
    assert.equal(doctor([{ code: "DB_UNVERIFIED", name: "MSSQL_TEST", source }]), true, source);
  }
  for (const bad of [
    [{ code: "DB_UNVERIFIED", name: "MSSQL_TEST", source: "web.xml" }],
    [{ code: "DB_UNVERIFIED", name: "MSSQL_TEST", source: 123 }],
    [{ code: "DB_UNVERIFIED", name: "MSSQL_TEST", source: null }],
    [{ code: "DB_UNVERIFIED", name: "MSSQL_TEST", source: "context.xml", extra: "x" }],
    [{ code: "DB_UNVERIFIED", name: "MSSQL_TEST", extra: "x" }],
  ]) {
    assert.equal(doctor(bad), false, JSON.stringify(bad));
  }
});

test("인스턴스 id는 12자리 소문자 16진수다", () => {
  assert.equal(isInstanceId("0123456789ab"), true);
  for (const bad of ["0123456789AB", "0123456789a", "0123456789abc", "../../../../x", "", 1, null]) {
    assert.equal(isInstanceId(bad), false);
  }
});

test("--json 봉투는 성공과 실패 모양을 구별한다", () => {
  assert.equal(isEnvelope({ schemaVersion: 1, ok: true, command: "start", data: validState(), warnings: ["w"] }), true);
  assert.equal(isEnvelope({ schemaVersion: 1, ok: true, command: "start", data: validState(), warnings: [1] }), false);
  assert.equal(
    isEnvelope({ schemaVersion: 1, ok: false, command: "start", error: { code: "PORT_CONFLICT", message: "m" } }),
    true,
  );
  assert.equal(isEnvelope({ schemaVersion: 1, ok: true, command: "deploy", data: validState() }), false);
  assert.equal(isEnvelope({ schemaVersion: 1, ok: false, command: "start", error: { code: "NOPE", message: "m" } }), false);
  assert.equal(
    isEnvelope({ schemaVersion: 1, ok: false, command: "start", data: {}, error: { code: "INTERNAL", message: "m" } }),
    false,
  );
});

test("plugin/ 은 외부 모듈과 루트 밖 파일을 참조하지 않는다", () => {
  const pluginRoot = path.join(root, "plugin");
  for (const name of fs.readdirSync(pluginRoot, { recursive: true, encoding: "utf8" })) {
    if (!/\.(ts|tsx|mjs|js)$/.test(name) || name.split(path.sep).includes(".orca")) continue;
    const file = path.join(pluginRoot, name);
    const source = fs.readFileSync(file, "utf8");
    if (name === path.join("src", "contract.ts")) assert.deepEqual(contractReferences(source), [], name);
    assert.deepEqual(refusedReferences(pluginRoot, file, source), [], name);
  }
});

test("계약 파일 지킴이는 부수 효과 import를 포함한 모든 참조를 잡는다", () => {
  const contract = fs.readFileSync(path.join(root, "plugin", "src", "contract.ts"), "utf8");
  for (const line of [
    'import "node:fs";',
    "import 'node:fs';",
    'import fs from "node:fs";',
    'import * as fs from "node:fs";',
    'import { x } from "./x.ts";',
    'import type { X } from "./x.ts";',
    'import/**/"node:fs";',
    'await import("node:fs");',
    "await import(name);",
    'export * from "./x.ts";',
    'export { x } from "./x.ts";',
    'const fs = require("node:fs");',
    'export /* ; */ type { X } from "./x"',
    'export /* ; */ { a } from "node:fs"',
    'export {\n  a, // ;\n  type B, /* "; */\n} from "./x"',
    'export /* ; */ * /* from */ as ns /* ; */ from /* ; */ "./x"',
    'import /* ; */ type { X } /* ; */ from "./x"',
    'import fs = require("node:fs");',
    'type X = import("./x").X;',
    "const fs = /* ; */ require /* ; */ (`node:fs`);",
    'const up = "..";',
    'const up = "../x";',
  ]) {
    assert.notDeepEqual(contractReferences(`${line}\n${contract}`), [], line);
    assert.notDeepEqual(contractReferences(`${contract}\n${line}`), [], line);
  }
});

test("재수출의 공개 이름이 문자열이어도 모듈 지정자를 잡는다", () => {
  const pluginRoot = path.join(root, "plugin");
  const file = path.join(pluginRoot, "src", "adapter", "x.ts");
  for (const names of [
    "*",
    "* as ns",
    '* as "ns"',
    "* as 'from'",
    '* /* ; */ as /* ; */ "a;b" /* ; */',
    "{ a }",
    '{ a as "b" }',
    '{ "a" as "b" }',
    '{ "a" as b, "from" as "}" }',
    'type * as "ns"',
  ]) {
    assert.deepEqual(contractReferences(`export ${names} from "node:path";`), ["node:path"], names);
    assert.deepEqual(refusedReferences(pluginRoot, file, `export ${names} from "../../../src/a.ts";`), ["../../../src/a.ts"], names);
    assert.deepEqual(refusedReferences(pluginRoot, file, `export ${names} from "node:path";`), [], names);
  }
  assert.deepEqual(contractReferences('const a = 1; export { a as "b" };\nexport const from = "x";'), []);
});

test("계약 파일 지킴이는 주석·문자열·정규식 속의 글자를 참조로 보지 않는다", () => {
  for (const source of [
    '// import fs from "node:fs"',
    '/* export { a } from "./x"; require("x") */',
    'const text = "import fs from node:fs; require(1)";',
    "const text = `export * from './x'`;",
    'const pattern = /import\\s+"(x|y)"/;',
    "export const COMMANDS = [...list] as const;",
    "export function from(value: string) { return value; }",
    'const label = { import: 1, export: "x", from: "y" };',
  ]) {
    assert.deepEqual(contractReferences(source), [], source);
  }
});

test("동적 import는 인수 전체가 허용한 문자열 하나일 때만 통과한다", () => {
  const pluginRoot = path.join(root, "plugin");
  const refused = (text: string) => refusedReferences(pluginRoot, path.join(pluginRoot, "src", "adapter", "x.ts"), text);
  for (const text of [
    'await import("node:fs")',
    'await import("../protocol.ts")',
    'await import(/* ; ) */ "./y.ts" /* ) */)',
    "await import(\n  // )\n  './y.ts',\n)",
    'const a = import.meta.url;',
    'loader.import("lodash")',
    'const text = "import(name)"; const re = /import("x" + y)/;',
    "const text = `${await import('./y.ts')}`;",
  ]) {
    assert.deepEqual(refused(text), [], text);
  }
  for (const text of [
    'import("./a" + b)',
    "import(`./a${x}`)",
    "import(`./a`)",
    "import(name)",
    'import("./a", options)',
    'import(("./a"))',
    'import("./a" as string)',
    'import(cond ? "./a" : "./b")',
    'import(/* "./a" */ name)',
    'import("lodash")',
    'import("../../../src/a.ts")',
    "const text = `${await import('../../../src/a.ts')}`;",
    'import.defer("./a")',
    'const r = require; r("x")',
    'import fs = require("node:fs")',
    'export /* ; */ { a } from "../../../src/a.ts"',
    'import a, { b as from } from "../../../src/a.ts"',
    'import { "x;y" as z } from "lodash"',
    '/// <reference path="../../../src/a.ts" />',
    'requ\\u0069re("x")',
  ]) {
    assert.notDeepEqual(refused(text), [], text);
  }
});

test("경계 지킴이는 가져오는 파일의 위치를 기준으로 plugin/ 밖만 막는다", () => {
  const pluginRoot = path.join(root, "plugin");
  const refused = (from: string, specifier: string) =>
    refusedReferences(pluginRoot, path.join(pluginRoot, from), `import { a } from "${specifier}";`).length > 0;
  for (const [from, specifier] of [
    ["src/adapter/x.ts", "../protocol.ts"],
    ["src/adapter/x.ts", "./y.ts"],
    ["src/adapter/x.ts", "../../src/a.ts"],
    ["src/x.ts", "node:fs"],
    ["src/x.ts", "orca/worker"],
  ] as const) {
    assert.equal(refused(from, specifier), false, `${from} ${specifier}`);
  }
  for (const [from, specifier] of [
    ["src/x.ts", "../../src/a.ts"],
    ["x.ts", "../bin/a.mjs"],
    ["src/x.ts", "../../bin/a.mjs"],
    ["src/adapter/x.ts", "../../../src/a.ts"],
    ["src/adapter/x.ts", "../../../bin/a.mjs"],
    ["src/adapter/x.ts", "../../../etc"],
    ["src/adapter/x.ts", "../../../plugin-other/a.ts"],
    ["src/adapter/x.ts", "../../.."],
    ["src/x.ts", "%2e%2e/%2e%2e/src/a.ts"],
    ["src/x.ts", "./%2e%2e/%2e%2e/src/a.ts"],
    ["src/x.ts", "..\\..\\src\\a.ts"],
    ["src/x.ts", "\u002e./../src/a.ts"],
    ["src/x.ts", "C:/a.ts"],
    ["src/x.ts", "file:///C:/a.ts"],
    ["src/x.ts", "lodash"],
    ["src/x.ts", "orca-other"],
  ] as const) {
    assert.equal(refused(from, specifier), true, `${from} ${specifier}`);
  }
});

test("package.json에 의존성이 없다", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(manifest.name, "orca-tomcat-runner");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.private, true);
  for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    assert.equal(manifest[key], undefined, key);
  }
});

test("운영체제 영문 오류(EBUSY 등)는 한국어 설명을 앞에 붙이고, 러너 오류와 모르는 코드는 그대로 둔다", async () => {
  const { errorMessage, OtrError } = await import("../src/errors.ts");
  const { explainSystemError } = await import("../plugin/src/contract.ts");
  const busy = Object.assign(new Error("EBUSY: resource busy or locked, rename 'C:\\x'"), { code: "EBUSY" });
  assert.match(errorMessage(busy), /^다른 프로그램\(탐색기·편집기·백신 등\)이 파일이나 폴더를 쓰고 있습니다\. 그 프로그램을 닫고 다시 하세요\(EBUSY\)\. 원문: EBUSY/);
  assert.equal(errorMessage(new OtrError("STAGING_FAILED", "배포 파일을 만들지 못했습니다")), "배포 파일을 만들지 못했습니다");
  assert.equal(explainSystemError("spawn C:\\x ENOENT").startsWith("필요한 파일이나 폴더가 없습니다"), true);
  assert.equal(explainSystemError("EWEIRD something"), "EWEIRD something");
  const once = explainSystemError("EPERM: operation not permitted");
  assert.equal(explainSystemError(once), once, "두 번 붙이지 않는다");
});
