import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { isEnvelope, isInstanceId, isInstanceState } from "../plugin/src/contract.ts";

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
const validData: Record<string, Record<string, unknown>[]> = {
  doctor: [
    {
      id: "0123456789ab",
      workspacePath: "C:\\ws",
      erpType: "erp-gg",
      checks: [{ name: "config", ok: true, detail: "d" }],
      dbSummary,
      dbConnectivity: "unverified",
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
  for (const name of fs.readdirSync(path.join(root, "plugin"), { recursive: true, encoding: "utf8" })) {
    if (!/\.(ts|tsx|mjs|js)$/.test(name)) continue;
    const source = fs.readFileSync(path.join(root, "plugin", name), "utf8");
    assert.doesNotMatch(source, /\.\.[\\/]/, name);
    assert.doesNotMatch(source, /\bimport\b[\s\S]*?\bfrom\b|\bimport\s*\(|\brequire\s*\(/, name);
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
