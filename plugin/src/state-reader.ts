import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { envValue, type Env } from "./adapter/child-env.ts";
import {
  clampComposed,
  clampList,
  clampPath,
  clampText,
  MAX_DISPLAY_PATH_BYTES,
  MAX_FACT_BYTES,
  MAX_LABEL_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_URL_BYTES,
} from "./budget.ts";
import { isInstanceId, isInstanceState, type DbTarget, type InstanceState, type InstanceStatus } from "./contract.ts";
import { cleanupCandidateOf, openableUrlOf, type InstanceDetail, type InstanceSummary } from "./protocol.ts";
import { isMaskedName, maskDisplay } from "./output-mask.ts";
import { workspaceKeyOf } from "./workspace-key.ts";

const PROBE_TIMEOUT_MS = 1_500;
const MAX_PROBE_BYTES = 1_024;
const CLI_BUILD_LIMIT_MS = 5 * 60_000;
const CLI_MAX_READY_LIMIT_MS = 60 * 60_000;
const SLACK_MS = 5 * 60_000;
const STOPPING_LIMIT_MS = 2 * 60_000;

export type StateRead =
  | { kind: "ok"; state: InstanceState }
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "unreadable"; code: string };

export type StatesRead = { kind: "ok"; reads: Map<string, StateRead> } | { kind: "folder-unreadable"; code: string };

export function otrHome(env: Env, home: string): string {
  return path.resolve(envValue(env, "OTR_HOME") || path.join(home, ".orca-tomcat-runner"));
}

export function instanceDir(otrRoot: string, id: string): string {
  return path.join(otrRoot, "instances", id);
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "";
}

/** Windows에서는 CLI가 state.json을 바꿔치기하는 순간 읽기가 거부될 수 있다. */
async function readText(file: string): Promise<string | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.promises.readFile(file, "utf8");
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(code)) throw error;
      await sleep(25);
    }
  }
}

/** 계약에 더해, 파일 이름으로 쓰는 기동 식별자의 모양까지 본다. */
function parseState(text: string, id: string): InstanceState | null {
  try {
    const parsed: unknown = JSON.parse(text);
    const accepted =
      isInstanceState(parsed) &&
      parsed.id === id &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(parsed.instanceUuid);
    return accepted ? parsed : null;
  } catch {
    return null;
  }
}

export async function readState(otrRoot: string, id: string): Promise<StateRead> {
  try {
    const text = await readText(path.join(instanceDir(otrRoot, id), "state.json"));
    if (text === null) return { kind: "missing" };
    const state = parseState(text, id);
    return state === null ? { kind: "invalid" } : { kind: "ok", state };
  } catch (error) {
    return { kind: "unreadable", code: errorCode(error) };
  }
}

/** 확인과 실행 사이에 다른 일이 끼어들지 않도록, 실행 직전의 마지막 대조에만 쓴다. */
export function readStateSync(otrRoot: string, id: string): StateRead {
  try {
    const state = parseState(fs.readFileSync(path.join(instanceDir(otrRoot, id), "state.json"), "utf8"), id);
    return state === null ? { kind: "invalid" } : { kind: "ok", state };
  } catch (error) {
    return { kind: "unreadable", code: errorCode(error) };
  }
}

export async function readStates(otrRoot: string): Promise<StatesRead> {
  let names: string[];
  try {
    names = await fs.promises.readdir(path.join(otrRoot, "instances"));
  } catch (error) {
    const code = errorCode(error);
    return code === "ENOENT" ? { kind: "ok", reads: new Map() } : { kind: "folder-unreadable", code };
  }
  const ids = names.filter(isInstanceId).sort();
  const reads = new Map(await Promise.all(ids.map(async (id) => [id, await readState(otrRoot, id)] as const)));
  return { kind: "ok", reads };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

function getLoopback(port: number, requestPath: string, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    const request = http.get(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        agent: false,
        signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > MAX_PROBE_BYTES) request.destroy();
        });
        response.on("end", () => resolve(response.statusCode === 200 ? body : null));
        response.on("error", () => resolve(null));
        response.on("close", () => resolve(null));
      },
    );
    request.on("error", () => resolve(null));
  });
}

/** PID와 포트는 재사용되므로, CLI가 이번 기동에만 만든 확인 파일의 본문까지 같아야 응답으로 본다. */
async function responds(otrRoot: string, state: InstanceState, signal: AbortSignal): Promise<boolean> {
  const name = `.otr-${state.instanceUuid}.txt`;
  const expected = await readText(path.join(instanceDir(otrRoot, state.id), "app", name)).catch(() => null);
  return expected !== null && (await getLoopback(state.ports.http, `/hypertexERP/${name}`, signal)) === expected;
}

interface Liveness {
  status: InstanceStatus;
  alive: boolean;
  ready: boolean;
}

async function judge(otrRoot: string, state: InstanceState, now: number, signal: AbortSignal): Promise<Liveness> {
  const age = now - Date.parse(state.updatedAt);
  const alive = state.pid !== null && isProcessAlive(state.pid);
  const is = (status: InstanceStatus, live = alive, ready = false): Liveness => ({ status, alive: live, ready });
  switch (state.status) {
    case "stopped":
    case "stale":
      return is(state.status, false);
    case "failed":
    case "unknown":
      return is(state.status);
    case "starting":
      if (state.pid === null) return is(age < CLI_BUILD_LIMIT_MS + SLACK_MS ? "starting" : "stale");
      if (!alive) return is("stale");
      return is(age < CLI_MAX_READY_LIMIT_MS + SLACK_MS ? "starting" : "unknown");
    case "running":
    case "degraded":
      if (!alive) return is("stale");
      return (await responds(otrRoot, state, signal)) ? is(state.status, true, true) : is("degraded");
  }
}

/** CLI가 이미 가린 값이지만, 다른 버전이 쓴 파일일 수 있어 화면으로 보내기 전에 한 번 더 가린다. */
function mask(text: string): string {
  return text
    .replace(/\bjdbc:[^\s"'<>]+/gi, "jdbc:***")
    .replace(/\b(UnknownHostException:\s*)\S+/g, "$1***")
    .replace(/\b((?:user(?:name)?|passw(?:or)?d|pwd)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1***")
    .replace(/\b[0-9a-f]{64}\b/gi, "***")
    .replace(/\b(?!127\.0\.0\.1\b)\d{1,3}(?:\.\d{1,3}){3}\b/g, "***");
}

/**
 * 카드의 DB 줄. 개발 기동은 `개발 DB(운영 목록에 없음): HYPERTEXERP, FACTORY`, 운영 기동은
 * `운영 DB(확인 필요): HYPERTEXERP · 개발 DB 그대로: FACTORY`처럼 어느 Resource가 운영이고 개발인지만 보인다.
 * 판정할 수 없던 접속은 따로 센다. 이름은 가린 뒤 조립하고 다듬는다.
 */
function dbText(dbSummary: readonly DbTarget[]): string {
  const names = (entries: readonly DbTarget[]) =>
    clampList(entries.map(({ name }) => clampComposed(isMaskedName(name) ? "***" : mask(name), MAX_LABEL_BYTES)));
  const prod = dbSummary.filter(({ target }) => target.startsWith("PROD "));
  const dev = dbSummary.filter(({ target }) => /^DEV \*\*\*:\d{1,5}\//.test(target));
  const unverified = dbSummary.filter((entry) => !prod.includes(entry) && !dev.includes(entry));
  const parts =
    prod.length > 0
      ? [`운영 DB(확인 필요): ${names(prod)}`, ...(dev.length === 0 ? [] : [`개발 DB 그대로: ${names(dev)}`])]
      : dev.length > 0
        ? [`개발 DB(운영 목록에 없음): ${names(dev)}`]
        : [];
  return [...parts, ...(unverified.length === 0 ? [] : [`판정 불가(개발로 봄): ${names(unverified)}`])].join(" · ");
}

/** worker 안에만 두는 값. */
export type TrackedInstance = InstanceDetail & { workspacePath: string; updatedAt: string };

export function detailOf({ workspacePath: _path, updatedAt: _updatedAt, ...detail }: TrackedInstance): InstanceDetail {
  return detail;
}

export function summaryOf(view: InstanceDetail): InstanceSummary {
  const { id, instanceUuid, workspaceKey, erpType, displayPath, workspaceName, workspaceMissing, status, phase } = view;
  const { alive, transitioning, stateReadable, httpPort, openableUrl, prodDatabase, cleanupCandidate, sizeBytes, sizeUnknown } = view;
  return {
    id,
    instanceUuid,
    workspaceKey,
    erpType,
    displayPath,
    workspaceName,
    workspaceMissing,
    status,
    phase,
    alive,
    transitioning,
    stateReadable,
    httpPort,
    openableUrl,
    prodDatabase,
    cleanupCandidate,
    sizeBytes,
    sizeUnknown,
  };
}

export async function toView(
  otrRoot: string,
  state: InstanceState,
  now: number,
  signal: AbortSignal,
): Promise<TrackedInstance> {
  const { status, alive, ready } = await judge(otrRoot, state, now, signal);
  const stopping =
    state.phase === "stopping" && alive && now - Date.parse(state.updatedAt) < STOPPING_LIMIT_MS;
  const fitsLink = Buffer.byteLength(state.url, "utf8") <= MAX_URL_BYTES;
  const view: Omit<TrackedInstance, "cleanupCandidate" | "sizeBytes" | "sizeUnknown"> = {
    id: state.id,
    instanceUuid: state.instanceUuid,
    erpType: state.erpType,
    workspacePath: state.workspacePath,
    workspaceKey: workspaceKeyOf(state.workspacePath),
    displayPath: clampPath(state.workspacePath, MAX_DISPLAY_PATH_BYTES),
    workspaceName: clampText(path.win32.basename(state.workspacePath), MAX_LABEL_BYTES),
    workspaceMissing: !fs.existsSync(state.workspacePath),
    status,
    phase: state.phase,
    alive,
    transitioning: status === "starting" || stopping,
    pid: state.pid,
    ports: state.ports,
    url: clampText(state.url, MAX_FACT_BYTES),
    openableUrl: ready && fitsLink ? openableUrlOf(state.url, state.ports.http) : null,
    db: dbText(state.dbSummary),
    logPath: clampPath(state.logs.stdout, MAX_FACT_BYTES),
    httpPort: state.ports.http,
    // 알려진 원문 전체를 먼저 가리고, 일반 진단 패턴과 길이 제한은 그 뒤에 한다. 일반 패턴이 먼저면 값을 공백에서 끊어 뒷부분이 남는다.
    lastError:
      state.lastError === null
        ? null
        : { code: state.lastError.code, message: clampComposed(mask(maskDisplay(state.lastError.message)), MAX_MESSAGE_BYTES) },
    updatedAt: state.updatedAt,
    stateReadable: true,
    prodDatabase: state.dbMode === "prod",
  };
  return { ...view, cleanupCandidate: cleanupCandidateOf(view), sizeBytes: null, sizeUnknown: false };
}

const LSTAT_BATCH = 256;
const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** OTR_HOME·instances·인스턴스 폴더가 링크(정션 포함)가 아닌 실제 폴더이고, 실제 경로가 그 자리일 때만 그 폴더를 돌려준다. */
async function managedInstanceDir(otrRoot: string, id: string): Promise<string | null> {
  const instances = path.join(otrRoot, "instances");
  const dir = path.join(instances, id);
  try {
    for (const target of [otrRoot, instances, dir]) {
      const stat = await fs.promises.lstat(target);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    }
    const [realRoot, realInstances, realDir] = await Promise.all([otrRoot, instances, dir].map((target) => fs.promises.realpath(target)));
    return samePath(realInstances!, path.join(realRoot!, "instances")) && samePath(realDir!, path.join(realInstances!, id)) ? dir : null;
  } catch {
    return null;
  }
}

/** 정리 대상 인스턴스 폴더의 용량. 관리 경로가 링크이거나 밖을 가리키거나 읽지 못하면 null이다(CLI도 그 폴더는 지우지 않는다). */
export async function measureInstance(otrRoot: string, id: string, signal: AbortSignal): Promise<number | null> {
  const dir = await managedInstanceDir(otrRoot, id);
  return dir === null ? null : measureDir(dir, signal);
}

const vanished = (error: unknown) => ["ENOENT", "ENOTDIR"].includes(errorCode(error));

/**
 * 인스턴스 폴더의 파일 크기 합. 링크(정션 포함)는 따라가지 않는다. 재는 사이 사라진 항목은 건너뛰고,
 * 어느 항목이든 다른 이유(권한 등)로 읽지 못하면 전체 크기를 모르므로 null이다.
 * 한 번에 한 폴더씩 비동기로 걸어 worker의 이벤트 루프를 오래 막지 않는다.
 */
export async function measureDir(directory: string, signal: AbortSignal): Promise<number | null> {
  let total = 0;
  const pending = [directory];
  let first = true;
  while (pending.length > 0) {
    if (signal.aborted) return null;
    const current = pending.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (first || !vanished(error)) return null;
      continue;
    }
    first = false;
    const files: string[] = [];
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) pending.push(target);
      else files.push(target);
    }
    // 파일이 많은 폴더도 한 번에 정해진 수만큼만 묻는다. 재는 사이 사라진 파일은 0, 읽지 못한 파일은 null이다.
    for (let at = 0; at < files.length; at += LSTAT_BATCH) {
      if (signal.aborted) return null;
      const batch = files.slice(at, at + LSTAT_BATCH);
      const sizes = await Promise.all(
        batch.map((file) => fs.promises.lstat(file).then(({ size }) => size, (error: unknown) => (vanished(error) ? 0 : null))),
      );
      if (sizes.includes(null)) return null;
      total += (sizes as number[]).reduce((sum, size) => sum + size, 0);
    }
  }
  return total;
}
