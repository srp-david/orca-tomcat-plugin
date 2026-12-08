import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { isInstanceState, type InstanceState } from "../plugin/src/contract.ts";
import { OtrError } from "../src/errors.ts";
import { allocatePorts as allocate, isPortFree, type PortRequest } from "../src/ports.ts";
import { acquireLock, instancePaths, isLockHeld, listStates, readState, withInstanceLock, withLock, writeState } from "../src/state.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "otr-state-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const newHome = () => fs.mkdtempSync(path.join(tmp, "home-"));
const allocatePorts = (request: PortRequest) => allocate(request, (ports) => ports);
const hasCode = (code: string) => (error: unknown) => error instanceof OtrError && error.code === code;

function state(home: string, id: string, patch: Partial<InstanceState> = {}): InstanceState {
  return {
    schemaVersion: 1,
    id,
    instanceUuid: "11111111-2222-3333-4444-555555555555",
    erpType: "erp-gg",
    workspacePath: "C:\\ws",
    instanceDir: instancePaths(home, id).dir,
    status: "running",
    phase: "ready",
    pid: process.pid,
    processCreatedAt: null,
    ports: { http: 18080, shutdown: 18500, jdwp: null },
    url: "http://127.0.0.1:18080/hypertexERP/",
    sessionCookieName: `JSESSIONID_${id}`,
    dbSummary: [],
    webReady: true,
    dbConnectivity: "unverified",
    logs: { stdout: "", stderr: "", catalina: "", build: "" },
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastError: null,
    ...patch,
  };
}

async function listen(host: string): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer().listen(0, host).unref();
  await once(server, "listening");
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("state.json을 쓰고 다시 읽으면 같고 임시 파일이 남지 않는다", () => {
  const home = newHome();
  const original = state(home, "0123456789ab");
  writeState(home, original);
  const read = readState(home, "0123456789ab");
  assert.ok(read && isInstanceState(read));
  assert.deepEqual({ ...read, updatedAt: "" }, { ...original, updatedAt: "" });
  assert.deepEqual(fs.readdirSync(instancePaths(home, "0123456789ab").dir), ["state.json"]);
});

test("상태 저장이 쓰기·닫기·교체 중 어디서 실패해도 기존 상태를 남기고 임시 파일을 치운다", (context) => {
  const home = newHome();
  const id = "0123456789ab";
  const { dir, stateFile } = instancePaths(home, id);
  writeState(home, state(home, id));
  const saved = fs.readFileSync(stateFile, "utf8");
  const failing = () => Object.assign(new Error("injected"), { code: "ENOSPC" });
  const { writeFileSync, closeSync } = fs;
  const injections = {
    writeFileSync: (...args: Parameters<typeof writeFileSync>) => {
      writeFileSync(args[0], "partial", args[2]);
      throw failing();
    },
    closeSync: (fd: number) => {
      closeSync(fd);
      throw failing();
    },
    renameSync: () => {
      throw failing();
    },
  };
  for (const [method, implementation] of Object.entries(injections)) {
    const mock = context.mock.method(fs, method as keyof typeof injections, implementation as never);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(() => writeState(home, state(home, id, { status: "failed" })), { code: "ENOSPC" }, method);
    }
    assert.ok(mock.mock.callCount() >= 2, method);
    mock.mock.restore();
    assert.equal(fs.readFileSync(stateFile, "utf8"), saved, method);
    assert.deepEqual(fs.readdirSync(dir), ["state.json"], method);
  }
  writeState(home, state(home, id, { status: "degraded" }));
  assert.equal(readState(home, id)?.status, "degraded");
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
});

test("상태가 없으면 null, 깨졌거나 모르는 필드가 있으면 STATE_INVALID다", () => {
  const home = newHome();
  assert.equal(readState(home, "0123456789ab"), null);
  writeState(home, state(home, "0123456789ab"));
  const file = instancePaths(home, "0123456789ab").stateFile;
  fs.writeFileSync(file, JSON.stringify({ ...state(home, "0123456789ab"), shutdownToken: "x" }));
  assert.throws(() => readState(home, "0123456789ab"), hasCode("STATE_INVALID"));
  assert.throws(() => writeState(home, { ...state(home, "0123456789ab"), password: "fake" } as never), hasCode("STATE_INVALID"));
});

test("잠금을 쥔 프로세스가 살아 있으면 두 번째 잠금은 INSTANCE_BUSY다", () => {
  const home = newHome();
  const { lockFile } = instancePaths(home, "0123456789ab");
  const release = acquireLock(lockFile);
  assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).pid, process.pid);
  assert.equal(isLockHeld(lockFile), true);
  assert.throws(() => acquireLock(lockFile), hasCode("INSTANCE_BUSY"));
  release();
  assert.equal(isLockHeld(lockFile), false);
  acquireLock(lockFile)();
});

test("죽은 프로세스가 남긴 잠금은 회수한다", async () => {
  const home = newHome();
  const { lockFile } = instancePaths(home, "0123456789ab");
  const child = spawn(process.execPath, ["-e", "0"]);
  await once(child, "exit");
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, JSON.stringify({ pid: child.pid, createdAt: Date.now(), nonce: "dead" }));
  assert.equal(isLockHeld(lockFile), false);
  const release = acquireLock(lockFile);
  assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).pid, process.pid);
  release();
});

test("부팅 전에 만든 잠금은 같은 PID가 살아 있어도 회수한다", () => {
  const { lockFile } = instancePaths(newHome(), "0123456789ab");
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const beforeBoot = Date.now() - os.uptime() * 1000 - 3_600_000;
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, createdAt: beforeBoot, nonce: "old" }));
  acquireLock(lockFile)();
});

test("두 프로세스가 같은 잠금을 다투면 하나만 들어간다", async () => {
  const { lockFile } = instancePaths(newHome(), "0123456789ab");
  const script = `import { acquireLock } from ${JSON.stringify(new URL("../src/state.ts", import.meta.url).href)};
    try { acquireLock(process.argv[1]); process.stdout.write("got"); setTimeout(() => {}, 1500); }
    catch (error) { process.stdout.write(error.code); }`;
  const outputs = await Promise.all(
    Array.from({ length: 4 }, async () => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, lockFile]);
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      await once(child, "close");
      return out;
    }),
  );
  assert.deepEqual(outputs.toSorted(), ["INSTANCE_BUSY", "INSTANCE_BUSY", "INSTANCE_BUSY", "got"]);
});

test("withLock은 예외가 나도 잠금을 푼다", async () => {
  const { lockFile } = instancePaths(newHome(), "0123456789ab");
  await assert.rejects(withLock(lockFile, async () => Promise.reject(new Error("x"))));
  assert.equal(isLockHeld(lockFile), false);
});

test("withInstanceLock은 대기 시간을 주면 다른 명령이 잠금을 풀 때까지 기다린다(포그라운드 종료 정리)", async () => {
  const home = newHome();
  const { lockFile } = instancePaths(home, "0123456789ab");
  const release = acquireLock(lockFile);
  await assert.rejects(withInstanceLock(home, "0123456789ab", async () => "got"), { code: "INSTANCE_BUSY" });
  setTimeout(release, 300);
  assert.equal(await withInstanceLock(home, "0123456789ab", async () => "got", 5_000), "got");
});

test("127.0.0.1·0.0.0.0·:: 어느 쪽이 쥐고 있어도 포트를 사용 중으로 본다", async () => {
  for (const host of ["127.0.0.1", "0.0.0.0", "::"]) {
    const server = await listen(host);
    assert.equal(await isPortFree(server.port), false, host);
    await server.close();
    assert.equal(await isPortFree(server.port), true, host);
  }
});

test("자동 할당은 대역 안의 빈 포트를 고르고 다른 인스턴스의 예약을 피한다", async () => {
  const home = newHome();
  writeState(home, state(home, "aaaaaaaaaaaa"));
  const ports = await allocatePorts({ home, id: "bbbbbbbbbbbb", previous: null, http: "auto", jdwp: "auto" });
  assert.ok(ports.http > 18080 && ports.http <= 18179);
  assert.ok(ports.shutdown > 18500 && ports.shutdown <= 18599);
  assert.ok(ports.jdwp !== null && ports.jdwp >= 15005 && ports.jdwp <= 15104);
});

test("중지된 인스턴스의 포트는 예약이 아니다", async () => {
  const home = newHome();
  writeState(home, state(home, "aaaaaaaaaaaa", { ports: { http: 18171, shutdown: 18591, jdwp: null } }));
  const previous = { http: 18170, shutdown: 18590, jdwp: null };
  const reused = await allocatePorts({ home, id: "bbbbbbbbbbbb", previous, http: "auto", jdwp: "off" });
  assert.deepEqual(reused, previous);
  await assert.rejects(
    allocatePorts({ home, id: "bbbbbbbbbbbb", previous, http: 18171, jdwp: "off" }),
    hasCode("PORT_CONFLICT"),
  );
  writeState(home, state(home, "aaaaaaaaaaaa", { status: "stopped", pid: null, ports: { http: 18171, shutdown: 18591, jdwp: null } }));
  const explicit = await allocatePorts({ home, id: "bbbbbbbbbbbb", previous, http: 18171, jdwp: "off" });
  assert.equal(explicit.http, 18171);
});

test("HTTP로 지정한 포트를 shutdown 포트로 다시 고르지 않는다", async () => {
  const ports = await allocatePorts({
    home: newHome(),
    id: "bbbbbbbbbbbb",
    previous: { http: 18080, shutdown: 18597, jdwp: null },
    http: 18597,
    jdwp: "off",
  });
  assert.equal(ports.http, 18597);
  assert.notEqual(ports.shutdown, 18597);
});

test("지정한 포트가 점유돼 있으면 PORT_CONFLICT이고 기존 서버는 그대로다", async () => {
  const server = await listen("127.0.0.1");
  const home = newHome();
  await assert.rejects(
    allocatePorts({ home, id: "bbbbbbbbbbbb", previous: null, http: server.port, jdwp: "off" }),
    hasCode("PORT_CONFLICT"),
  );
  await assert.rejects(
    allocatePorts({ home, id: "bbbbbbbbbbbb", previous: null, http: "auto", jdwp: server.port }),
    hasCode("PORT_CONFLICT"),
  );
  assert.equal(await isPortFree(server.port), false);
  await server.close();
});

test("이전 포트가 점유됐으면 다른 빈 포트를 고른다", async () => {
  const server = await listen("127.0.0.1");
  const ports = await allocatePorts({
    home: newHome(),
    id: "bbbbbbbbbbbb",
    previous: { http: server.port, shutdown: 18595, jdwp: null },
    http: "auto",
    jdwp: "off",
  });
  assert.notEqual(ports.http, server.port);
  assert.equal(ports.shutdown, 18595);
  await server.close();
});

test("listStates는 인스턴스 폴더가 아닌 항목을 건너뛴다", () => {
  const home = newHome();
  assert.deepEqual(listStates(home), { states: [], invalidIds: [] });
  writeState(home, state(home, "aaaaaaaaaaaa"));
  fs.mkdirSync(path.join(home, "instances", "not-an-id"));
  fs.mkdirSync(path.join(home, "instances", "cccccccccccc"));
  fs.mkdirSync(path.join(home, "instances", "dddddddddddd"));
  fs.writeFileSync(path.join(home, "instances", "dddddddddddd", "state.json"), "{");
  const listing = listStates(home);
  assert.deepEqual(listing.states.map((entry) => entry.id), ["aaaaaaaaaaaa"]);
  assert.deepEqual(listing.invalidIds, ["dddddddddddd"]);
});
