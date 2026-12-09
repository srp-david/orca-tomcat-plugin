import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isInstanceId, isInstanceState, type ErrorCode, type InstanceState } from "../plugin/src/contract.ts";
import { OtrError } from "./errors.ts";
import { assertManagedRoots } from "./managed-path.ts";

export interface InstancePaths {
  dir: string;
  app: string;
  conf: string;
  logs: string;
  websquareHome: string;
  stateFile: string;
  lockFile: string;
  /** shutdown 토큰 원문. state.json과 출력에는 싣지 않는다. */
  secretFile: string;
  launchFile: string;
  stdoutLog: string;
  stderrLog: string;
  buildLog: string;
}

export function instancePaths(home: string, id: string): InstancePaths {
  const dir = path.join(home, "instances", id);
  const logs = path.join(dir, "logs");
  return {
    dir,
    app: path.join(dir, "app"),
    conf: path.join(dir, "conf"),
    logs,
    websquareHome: path.join(dir, "websquare_home"),
    stateFile: path.join(dir, "state.json"),
    lockFile: path.join(dir, "instance.lock"),
    secretFile: path.join(dir, "shutdown.secret"),
    launchFile: path.join(dir, "launch.json"),
    stdoutLog: path.join(logs, "stdout.log"),
    stderrLog: path.join(logs, "stderr.log"),
    buildLog: path.join(logs, "build.log"),
  };
}

export function readState(home: string, id: string): InstanceState | null {
  const { stateFile } = instancePaths(home, id);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (!isInstanceState(parsed)) {
    throw new OtrError("STATE_INVALID", "state.json이 v1 계약과 맞지 않습니다.", { path: stateFile });
  }
  return parsed;
}

export interface StateListing {
  states: InstanceState[];
  invalidIds: string[];
}

export function listStates(home: string): StateListing {
  const listing: StateListing = { states: [], invalidIds: [] };
  const root = path.join(home, "instances");
  if (!fs.existsSync(root)) return listing;
  for (const id of fs.readdirSync(root).filter(isInstanceId)) {
    try {
      const state = readState(home, id);
      if (state !== null) listing.states.push(state);
    } catch (error) {
      if (!(error instanceof OtrError)) throw error;
      listing.invalidIds.push(id);
    }
  }
  return listing;
}

/** Windows에서는 다른 프로세스가 대상 파일을 읽는 순간 rename이 EPERM/EBUSY로 실패할 수 있다. */
export function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 20 || !["EPERM", "EBUSY", "EACCES"].includes(code)) {
        fs.rmSync(from, { force: true });
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

export function writeState(home: string, state: InstanceState): InstanceState {
  const next = { ...state, updatedAt: new Date().toISOString() };
  if (!isInstanceState(next)) throw new OtrError("STATE_INVALID", "state.json v1 계약에 맞지 않는 상태는 쓰지 않습니다.");
  assertManagedRoots(home, state.id);
  const { dir, stateFile } = instancePaths(home, state.id);
  fs.mkdirSync(dir, { recursive: true });
  const temporary = `${stateFile}.${randomUUID()}.tmp`;
  const descriptor = fs.openSync(temporary, "wx");
  try {
    try {
      fs.writeFileSync(descriptor, `${JSON.stringify(next, null, 2)}\n`);
    } finally {
      fs.closeSync(descriptor);
    }
    renameWithRetry(temporary, stateFile);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  return next;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface LockOwner {
  pid: number;
  createdAt: number;
  nonce: string;
}

const UNREADABLE_LOCK_GRACE_MS = 5_000;

function readLock(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function isStale(file: string, content: string): boolean {
  let owner: LockOwner;
  try {
    owner = JSON.parse(content) as LockOwner;
  } catch {
    // 만든 직후 내용을 쓰기 전일 수 있다.
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat !== undefined && Date.now() - stat.mtimeMs > UNREADABLE_LOCK_GRACE_MS;
  }
  const bootedAt = Date.now() - os.uptime() * 1000;
  return owner.createdAt < bootedAt - 60_000 || !isProcessAlive(owner.pid);
}

function tryCreate(file: string): LockOwner | null {
  const owner: LockOwner = { pid: process.pid, createdAt: Date.now(), nonce: randomUUID() };
  try {
    fs.writeFileSync(file, JSON.stringify(owner), { flag: "wx" });
    return owner;
  } catch (error) {
    // Windows는 다른 프로세스가 막 지운 파일을 다시 만들 때 EPERM을 낼 수 있다.
    if (["EEXIST", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

/** 두 프로세스가 같은 고아 잠금을 동시에 지우면 새 잠금까지 지울 수 있어, 회수 자체를 별도 파일로 직렬화한다. */
function reclaim(file: string): void {
  const guard = `${file}.reclaim`;
  const guardOwner = tryCreate(guard);
  if (guardOwner === null) {
    const content = readLock(guard);
    if (content !== null && isStale(guard, content)) fs.rmSync(guard, { force: true });
    return;
  }
  try {
    const content = readLock(file);
    if (content !== null && isStale(file, content)) fs.rmSync(file, { force: true });
  } finally {
    fs.rmSync(guard, { force: true });
  }
}

/** createParent가 false면 잠금 파일의 폴더를 만들지 않는다. 폴더가 없으면 ENOENT로 실패한다(지운 인스턴스를 되살리지 않는다). */
export function acquireLock(file: string, busyCode: ErrorCode = "INSTANCE_BUSY", createParent = true): () => void {
  if (createParent) fs.mkdirSync(path.dirname(file), { recursive: true });
  let owner = tryCreate(file);
  if (owner === null) {
    const content = readLock(file);
    if (content === null || isStale(file, content)) {
      reclaim(file);
      owner = tryCreate(file);
    }
  }
  if (owner === null) throw new OtrError(busyCode, "다른 명령이 처리 중입니다. 끝난 뒤 다시 시도하세요.");
  const { nonce } = owner;
  return () => {
    if (readLock(file)?.includes(nonce)) fs.rmSync(file, { force: true });
  };
}

export function isLockHeld(file: string): boolean {
  const content = readLock(file);
  return content !== null && !isStale(file, content);
}

export async function withLock<T>(
  file: string,
  run: () => Promise<T>,
  options: { busyCode?: ErrorCode; waitMs?: number; createParent?: boolean } = {},
): Promise<T> {
  const deadline = Date.now() + (options.waitMs ?? 0);
  let release: () => void;
  for (;;) {
    try {
      release = acquireLock(file, options.busyCode, options.createParent);
      break;
    } catch (error) {
      if (!(error instanceof OtrError) || Date.now() >= deadline) throw error;
      await sleep(100);
    }
  }
  try {
    return await run();
  } finally {
    release();
  }
}

export async function withInstanceLock<T>(home: string, id: string, run: () => Promise<T>, waitMs = 0): Promise<T> {
  assertManagedRoots(home, id);
  return withLock(instancePaths(home, id).lockFile, run, { waitMs });
}
