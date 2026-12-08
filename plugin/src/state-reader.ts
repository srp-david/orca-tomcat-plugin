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
import { openableUrlOf, type InstanceDetail, type InstanceSummary } from "./protocol.ts";
import { isMaskedName, maskDisplay, maskTarget } from "./output-mask.ts";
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

function dbText(dbSummary: readonly DbTarget[]): string {
  // 이름과 대상을 따로 가린 뒤(대상은 모드·포트를 두고 SID만) 조립하고 다듬는다.
  return clampList(
    dbSummary.map(({ name, target }) => clampComposed(`${isMaskedName(name) ? "***" : mask(name)} · ${mask(maskTarget(target))}`, MAX_LABEL_BYTES)),
  );
}

/** worker 안에만 두는 값. */
export type TrackedInstance = InstanceDetail & { workspacePath: string; updatedAt: string };

export function detailOf({ workspacePath: _path, updatedAt: _updatedAt, ...detail }: TrackedInstance): InstanceDetail {
  return detail;
}

export function summaryOf(view: InstanceDetail): InstanceSummary {
  const { id, instanceUuid, workspaceKey, displayPath, workspaceName, workspaceMissing, status, phase } = view;
  const { alive, transitioning, stateReadable, httpPort, openableUrl, prodDatabase } = view;
  return {
    id,
    instanceUuid,
    workspaceKey,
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
  return {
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
}
