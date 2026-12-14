import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  formatHttpPortRange,
  isInstanceState,
  parseHttpPortRange,
  type ErpType,
  type InstanceState,
} from "../plugin/src/contract.ts";
import { OtrError } from "../src/errors.ts";
import { allocatePorts as allocate, HTTP_PORT_BANDS, httpPortRange, isPortFree, type PortRequest } from "../src/ports.ts";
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

async function findFreePortOrNull(first: number, last: number, skip = new Set<number>()): Promise<number | null> {
  for (let port = first; port <= last; port++) {
    if (!skip.has(port) && (await isPortFree(port))) return port;
  }
  return null;
}

async function firstFreePort(first: number, last: number, skip = new Set<number>()): Promise<number> {
  const port = await findFreePortOrNull(first, last, skip);
  if (port === null) throw new Error(`테스트용 빈 포트가 ${first}~${last} 대역에 없습니다.`);
  return port;
}

test("프로젝트별 기본 HTTP 포트 대역과 미지정 폴백 대역에서 첫 빈 포트를 할당한다", async () => {
  assert.deepEqual(HTTP_PORT_BANDS, {
    "erp-gg": [18080, 18109],
    "erp-ggfac": [18110, 18139],
    "erp-dcode": [18140, 18169],
  });
  assert.deepEqual(httpPortRange(), [18080, 18179]);

  const cases: readonly { erpType: ErpType; band: readonly [number, number] }[] = [
    { erpType: "erp-gg", band: [18080, 18109] },
    { erpType: "erp-ggfac", band: [18110, 18139] },
    { erpType: "erp-dcode", band: [18140, 18169] },
  ];

  for (const { erpType, band } of cases) {
    assert.deepEqual(httpPortRange(erpType), band);
    const expected = await firstFreePort(band[0], band[1]);
    const ports = await allocatePorts({
      home: newHome(),
      id: "bbbbbbbbbbbb",
      erpType,
      previous: null,
      http: "auto",
      jdwp: "off",
    });
    assert.equal(ports.http, expected, erpType);
    assert.ok(ports.http >= band[0] && ports.http <= band[1], erpType);
  }

  const fallbackExpected = await firstFreePort(18080, 18179);
  const fallback = await allocatePorts({
    home: newHome(),
    id: "bbbbbbbbbbbb",
    previous: null,
    http: "auto",
    jdwp: "off",
  });
  assert.equal(fallback.http, fallbackExpected);
});

test("구버전 previous.http=18080이 남은 erp-ggfac·erp-dcode는 자기 대역 첫 빈 포트로 자동 이관한다", async () => {
  const shutdown = await firstFreePort(18500, 18599);

  for (const erpType of ["erp-ggfac", "erp-dcode"] as const) {
    const [first, last] = HTTP_PORT_BANDS[erpType];
    const expected = await firstFreePort(first, last);
    const otherBand = erpType === "erp-ggfac" ? HTTP_PORT_BANDS["erp-dcode"] : HTTP_PORT_BANDS["erp-ggfac"];
    const freeOutOfBand =
      (await findFreePortOrNull(18080, 18109)) ??
      (await findFreePortOrNull(otherBand[0], otherBand[1])) ??
      (await findFreePortOrNull(18170, 18179));
    const legacyCandidates = freeOutOfBand === null || freeOutOfBand === 18080 ? [18080] : [18080, freeOutOfBand];

    for (const legacyHttp of legacyCandidates) {
      const ports = await allocatePorts({
        home: newHome(),
        id: "bbbbbbbbbbbb",
        erpType,
        previous: { http: legacyHttp, shutdown, jdwp: null },
        http: "auto",
        jdwp: "off",
      });
      assert.notEqual(ports.http, legacyHttp, `${erpType} legacy ${legacyHttp}`);
      assert.equal(ports.http, expected, `${erpType} legacy ${legacyHttp}`);
      assert.equal(ports.shutdown, shutdown, `${erpType} shutdown 유지`);
    }
  }
});

test("자기 대역 내부·양 끝 경계값은 재사용하고 인접 대역 경계값은 재사용하지 않는다", async () => {
  const shutdown = await firstFreePort(18500, 18599);
  const cases: readonly {
    erpType: ErpType;
    inBand: readonly number[];
    outOfBand: readonly number[];
  }[] = [
    { erpType: "erp-gg", inBand: [18080, 18095, 18109], outOfBand: [18110] },
    { erpType: "erp-ggfac", inBand: [18110, 18125, 18139], outOfBand: [18109, 18140] },
    { erpType: "erp-dcode", inBand: [18140, 18155, 18169], outOfBand: [18139, 18170] },
  ];

  for (const { erpType, inBand, outOfBand } of cases) {
    const [first, last] = HTTP_PORT_BANDS[erpType];
    const expectedFirst = await firstFreePort(first, last);
    let reusedInBand = 0;

    for (const candidate of inBand) {
      const candidateFree = await isPortFree(candidate);
      const ports = await allocatePorts({
        home: newHome(),
        id: "bbbbbbbbbbbb",
        erpType,
        previous: { http: candidate, shutdown, jdwp: null },
        http: "auto",
        jdwp: "off",
      });
      if (candidateFree) {
        assert.equal(ports.http, candidate, `${erpType} in-band ${candidate}`);
        reusedInBand++;
      } else {
        assert.equal(ports.http, expectedFirst, `${erpType} occupied in-band ${candidate}`);
      }
    }
    if (reusedInBand === 0) {
      const fallbackReuse = (await findFreePortOrNull(first, last, new Set([expectedFirst]))) ?? expectedFirst;
      const ports = await allocatePorts({
        home: newHome(),
        id: "bbbbbbbbbbbb",
        erpType,
        previous: { http: fallbackReuse, shutdown, jdwp: null },
        http: "auto",
        jdwp: "off",
      });
      assert.equal(ports.http, fallbackReuse, `${erpType} fallback in-band ${fallbackReuse}`);
      reusedInBand++;
    }
    assert.ok(reusedInBand > 0, `${erpType} 대역 내 재사용 검증이 최소 1건 실행돼야 한다`);

    for (const candidate of outOfBand) {
      const ports = await allocatePorts({
        home: newHome(),
        id: "bbbbbbbbbbbb",
        erpType,
        previous: { http: candidate, shutdown, jdwp: null },
        http: "auto",
        jdwp: "off",
      });
      assert.notEqual(ports.http, candidate, `${erpType} out-of-band ${candidate}`);
      assert.equal(ports.http, expectedFirst, `${erpType} out-of-band ${candidate}`);
    }
  }

  const fallbackFirst = await firstFreePort(18080, 18179);
  const outOfFallback = await firstFreePort(18180, 18199);
  const fallbackPorts = await allocatePorts({
    home: newHome(),
    id: "bbbbbbbbbbbb",
    previous: { http: outOfFallback, shutdown, jdwp: null },
    http: "auto",
    jdwp: "off",
  });
  assert.notEqual(fallbackPorts.http, outOfFallback);
  assert.equal(fallbackPorts.http, fallbackFirst);
});

test("다른 프로젝트의 살아 있는 인스턴스가 타 프로젝트 대역 포트를 점유하면 건너뛴다", async () => {
  const home = newHome();
  const [first, last] = HTTP_PORT_BANDS["erp-ggfac"];
  const occupied = await firstFreePort(first, last);
  const nextFree = await firstFreePort(first, last, new Set([occupied]));
  const shutdown = await firstFreePort(18500, 18599);

  writeState(
    home,
    state(home, "aaaaaaaaaaaa", {
      erpType: "erp-gg",
      ports: { http: occupied, shutdown, jdwp: null },
    }),
  );

  const ports = await allocatePorts({
    home,
    id: "bbbbbbbbbbbb",
    erpType: "erp-ggfac",
    previous: null,
    http: "auto",
    jdwp: "off",
  });
  assert.notEqual(ports.http, occupied);
  assert.equal(ports.http, nextFree);
});

test("명시적 HTTP 포트 지정은 프로젝트 대역 밖이어도 사용 가능하면 허용한다", async () => {
  const inGgBand = await firstFreePort(18080, 18109);
  const inReserveBand = await firstFreePort(18170, 18179);

  const ggfacOnGgPort = await allocatePorts({
    home: newHome(),
    id: "bbbbbbbbbbbb",
    erpType: "erp-ggfac",
    previous: null,
    http: inGgBand,
    jdwp: "off",
  });
  assert.equal(ggfacOnGgPort.http, inGgBand);

  const dcodeOnReservePort = await allocatePorts({
    home: newHome(),
    id: "cccccccccccc",
    erpType: "erp-dcode",
    previous: null,
    http: inReserveBand,
    jdwp: "off",
  });
  assert.equal(dcodeOnReservePort.http, inReserveBand);
});

test("프로젝트 대역이 포화되면 다른 대역을 침범하지 않고 PORT_CONFLICT와 대역 문자열을 낸다", async () => {
  const home = newHome();
  const [dcodeFirst, dcodeLast] = HTTP_PORT_BANDS["erp-dcode"];
  for (let port = dcodeFirst; port <= dcodeLast; port++) {
    const offset = port - dcodeFirst;
    const id = (offset + 1).toString(16).padStart(12, "0");
    writeState(
      home,
      state(home, id, {
        erpType: "erp-dcode",
        ports: { http: port, shutdown: 18500 + offset, jdwp: null },
      }),
    );
  }

  const expectDcodeExhausted = (error: unknown) =>
    error instanceof OtrError &&
    error.code === "PORT_CONFLICT" &&
    error.message === `${dcodeFirst}~${dcodeLast} 대역에 빈 포트가 없습니다.`;

  await assert.rejects(
    allocatePorts({
      home,
      id: "eeeeeeeeeeee",
      erpType: "erp-dcode",
      previous: null,
      http: "auto",
      jdwp: "off",
    }),
    expectDcodeExhausted,
  );

  await assert.rejects(
    allocatePorts({
      home,
      id: "ffffffffffff",
      erpType: "erp-dcode",
      previous: { http: 18080, shutdown: 18590, jdwp: null },
      http: "auto",
      jdwp: "off",
    }),
    expectDcodeExhausted,
  );

  const ggPorts = await allocatePorts({
    home,
    id: "aaaa11111111",
    erpType: "erp-gg",
    previous: null,
    http: "auto",
    jdwp: "off",
  });
  assert.ok(ggPorts.http >= 18080 && ggPorts.http <= 18109);

  const ggfacPorts = await allocatePorts({
    home,
    id: "bbbb22222222",
    erpType: "erp-ggfac",
    previous: null,
    http: "auto",
    jdwp: "off",
  });
  assert.ok(ggfacPorts.http >= 18110 && ggfacPorts.http <= 18139);
});

test("parseHttpPortRange는 빈 값·단일 포트·범위와 모든 형식·경계·내부 예약 대역 겹침을 검증한다", () => {
  assert.deepEqual(parseHttpPortRange(""), { ok: true, range: null, normalized: "" });
  assert.deepEqual(parseHttpPortRange("   \t "), { ok: true, range: null, normalized: "" });
  assert.deepEqual(parseHttpPortRange("8082"), { ok: true, range: [8082, 8082], normalized: "8082" });
  assert.deepEqual(parseHttpPortRange(" 8082 "), { ok: true, range: [8082, 8082], normalized: "8082" });
  assert.deepEqual(parseHttpPortRange("8082-8090"), { ok: true, range: [8082, 8090], normalized: "8082-8090" });
  assert.deepEqual(parseHttpPortRange(" 8082 - 8090 "), { ok: true, range: [8082, 8090], normalized: "8082-8090" });
  assert.deepEqual(parseHttpPortRange("8082-8082"), { ok: true, range: [8082, 8082], normalized: "8082-8082" });
  assert.deepEqual(parseHttpPortRange("1024"), { ok: true, range: [1024, 1024], normalized: "1024" });
  assert.deepEqual(parseHttpPortRange("65535"), { ok: true, range: [65535, 65535], normalized: "65535" });
  assert.deepEqual(parseHttpPortRange("15004"), { ok: true, range: [15004, 15004], normalized: "15004" });
  assert.deepEqual(parseHttpPortRange("15105"), { ok: true, range: [15105, 15105], normalized: "15105" });
  assert.deepEqual(parseHttpPortRange("18499"), { ok: true, range: [18499, 18499], normalized: "18499" });
  assert.deepEqual(parseHttpPortRange("18600"), { ok: true, range: [18600, 18600], normalized: "18600" });

  assert.equal(formatHttpPortRange([8082, 8082], "~"), "8082");
  assert.equal(formatHttpPortRange([8082, 8090], "~"), "8082~8090");
  assert.equal(formatHttpPortRange([8082, 8090], "-"), "8082-8090");

  for (const bad of ["abc", "08082", "01024-2000", "1024-02000", "00", "-1", "-8080", "8080.5", "8080~8090", "8080-", "-8090", "8080-8090-8100", "+8080", "8080\n8090", "8080\n-\n8090", "8082\n", "\n8082", "8082\r\n", "\n", "8082\u2028"]) {
    const parsed = parseHttpPortRange(bad);
    assert.equal(parsed.ok, false, bad);
    if (!parsed.ok) assert.equal(parsed.code, "format", bad);
  }
  for (const bad of ["0", "0-100", "1023", "1023-2000", "65536", "70000", "18080-70000"]) {
    const parsed = parseHttpPortRange(bad);
    assert.equal(parsed.ok, false, bad);
    if (!parsed.ok) assert.equal(parsed.code, "bounds", bad);
  }
  for (const bad of ["18100-18080", "9000-8999"]) {
    const parsed = parseHttpPortRange(bad);
    assert.equal(parsed.ok, false, bad);
    if (!parsed.ok) assert.equal(parsed.code, "order", bad);
  }
  for (const bad of ["18500", "18599", "18500-18510", "18499-18500", "18599-18610"]) {
    const parsed = parseHttpPortRange(bad);
    assert.equal(parsed.ok, false, bad);
    if (!parsed.ok) {
      assert.equal(parsed.code, "overlap_shutdown", bad);
      assert.match(parsed.message, /shutdown 18500~18599/, bad);
    }
  }
  for (const bad of ["15005", "15104", "15005-15010", "15000-15005", "15104-15200"]) {
    const parsed = parseHttpPortRange(bad);
    assert.equal(parsed.ok, false, bad);
    if (!parsed.ok) {
      assert.equal(parsed.code, "overlap_jdwp", bad);
      assert.match(parsed.message, /JDWP 15005~15104/, bad);
    }
  }
  const both = parseHttpPortRange("15000-19000");
  assert.equal(both.ok, false);
  if (!both.ok) {
    assert.equal(both.code, "overlap_both");
    assert.match(both.message, /JDWP 15005~15104/);
    assert.match(both.message, /shutdown 18500~18599/);
  }
});

test("사용자 지정 HTTP 포트 대역(범위·단일 포트)에서 할당하고 대역 변경 시 기존 포트를 자동 이관한다", async () => {
  const shutdown = await firstFreePort(18500, 18599);
  const customFirst = await firstFreePort(19200, 19230);
  const customRange: readonly [number, number] = [customFirst, customFirst + 5];
  assert.deepEqual(httpPortRange("erp-gg", customRange), customRange);

  const allocated = await allocatePorts({
    home: newHome(),
    id: "bbbbbbbbbbbb",
    erpType: "erp-gg",
    httpPortRange: customRange,
    previous: { http: 18080, shutdown, jdwp: null },
    http: "auto",
    jdwp: "off",
  });
  assert.equal(allocated.http, customFirst, "기본 대역 포트(18080)가 사용자 지정 대역 밖이면 새 대역 첫 빈 포트로 이관한다");
  assert.equal(allocated.shutdown, shutdown);

  const reused = await allocatePorts({
    home: newHome(),
    id: "bbbbbbbbbbbb",
    erpType: "erp-gg",
    httpPortRange: customRange,
    previous: { http: customFirst, shutdown, jdwp: null },
    http: "auto",
    jdwp: "off",
  });
  assert.equal(reused.http, customFirst, "사용자 지정 대역 안의 직전 포트는 재사용한다");

  const singlePort = await firstFreePort(19240, 19280);
  const singleAllocated = await allocatePorts({
    home: newHome(),
    id: "cccccccccccc",
    erpType: "erp-dcode",
    httpPortRange: [singlePort, singlePort],
    previous: { http: 18140, shutdown, jdwp: null },
    http: "auto",
    jdwp: "off",
  });
  assert.equal(singleAllocated.http, singlePort, "단일 포트 대역은 해당 포트를 할당한다");

  const occupied = await listen("127.0.0.1");
  try {
    await assert.rejects(
      allocatePorts({
        home: newHome(),
        id: "dddddddddddd",
        erpType: "erp-gg",
        httpPortRange: [occupied.port, occupied.port],
        previous: null,
        http: "auto",
        jdwp: "off",
      }),
      (error: unknown) => error instanceof OtrError && error.code === "PORT_CONFLICT" && error.message.includes(String(occupied.port)),
    );
  } finally {
    await occupied.close();
  }

  const explicitPort = await firstFreePort(19285, 19310);
  const explicit = await allocatePorts({
    home: newHome(),
    id: "eeeeeeeeeeee",
    erpType: "erp-gg",
    httpPortRange: customRange,
    previous: null,
    http: explicitPort,
    jdwp: "off",
  });
  assert.equal(explicit.http, explicitPort, "명시적 --port는 사용자 지정 대역 밖이어도 허용한다");
});
