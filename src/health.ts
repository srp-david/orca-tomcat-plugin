import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ErpType, ErrorInfo } from "../plugin/src/contract.ts";
import type { JndiConnections } from "./db-guard.ts";
import { OtrError } from "./errors.ts";
import { redact } from "./redact.ts";

export const CONTEXT_PATH = "/hypertexERP";
export const UNGUARDED_WARNING =
  "DB 접속만 검사합니다. 아마란스·메일·리포트 등 외부 연동은 차단하지 않으므로 DEV DB로 띄워도 실제 시스템을 호출할 수 있습니다.";

const POLL_INTERVAL_MS = 300;
const REQUEST_TIMEOUT_MS = 30_000;
const SCANNED_LOG = /^(stdout\.log|stderr\.log|catalina\..+\.log|localhost\..+\.log)$/;

export interface LogFindings {
  fatal: ErrorInfo | null;
  degraded: string[];
  bannerSeen: boolean;
  levels: { info: number; warning: number; severe: number };
}

const LEVELS = {
  info: /^(?:정보|INFO)\s*:/gm,
  warning: /^(?:경고|WARNING)\s*:/gm,
  severe: /^(?:심각|SEVERE)\s*:.*$/gm,
};
const JNDI_FAILURE = /JNDI lookup failed|NameNotFoundException|NamingException/;
const SFW1_LOADING_ERROR = /ERROR:\s*FRAMEWORK LOADING PROCESS/;
const SFW1_FILE_NOT_FOUND_MESSAGE = /\bFileNotFoundException\s*:\s*(.+)$/;
const SFW1_CONFIG_BASENAMES = new Set(["sfw_conf.xml", "log4j.properties"]);
const SFW1_LOG4J_ERROR = /log4j:ERROR Could not read configuration file/;
const SFW1_TRACE_EXCEPTION = /\b(?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*(?:Exception|Error)\b/;
const SFW1_TRACE_FRAME = /^\s+at\s+(?:com\.sfw\.context\.FrameworkFilter\.init|com\.sfw\.core\.SFWEngin\.StartEngine)\b/;
const STACK_CONTINUATION = /^\s+(?:at\s+|\.\.\.\s+\d+\s+more\b)|^\s*(?:Caused by|Suppressed):\s+/;
const CHAINED_CAUSE = /^\s*(?:Caused by|Suppressed):\s+/;

function isSfw1ConfigFileNotFound(line: string): boolean {
  const match = SFW1_FILE_NOT_FOUND_MESSAGE.exec(line);
  if (match === null) return false;
  let target = match[1]!.trim().replace(/\s+\([^()]*\)$/, "").trim();
  if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'"))) {
    target = target.slice(1, -1).trim();
  }
  if (target === "" || target.endsWith("/") || target.endsWith("\\")) return false;
  const basename = target.split(/[/\\]/).at(-1) ?? "";
  return SFW1_CONFIG_BASENAMES.has(basename.toLowerCase());
}

function findSfw1InitFailure(lines: readonly string[]): string | null {
  for (const line of lines) {
    if (SFW1_LOADING_ERROR.test(line) || isSfw1ConfigFileNotFound(line) || SFW1_LOG4J_ERROR.test(line)) {
      return line;
    }
  }
  for (let i = 0; i < lines.length; i++) {
    if (STACK_CONTINUATION.test(lines[i]!)) continue;
    let end = i + 1;
    while (end < lines.length && STACK_CONTINUATION.test(lines[end]!)) end++;
    if (end === i + 1) continue;
    const block = lines.slice(i, end);
    const exceptionLine = block.find(
      (line, index) => (index === 0 || CHAINED_CAUSE.test(line)) && SFW1_TRACE_EXCEPTION.test(line),
    );
    if (exceptionLine !== undefined && block.some((line) => SFW1_TRACE_FRAME.test(line))) {
      return exceptionLine;
    }
    i = end - 1;
  }
  return null;
}

function jndiNameCandidates(line: string): string[] {
  const bare = line.replace(/\bjava:(?:comp\/env\/)?/g, "");
  return (bare.match(/[\w./-]+/g) ?? []).map((name) => name.replace(/^[./-]+|[./-]+$/g, ""));
}

/** Tomcat 7은 JVM 로캘에 따라 한글·영문 메시지를 섞어 쓴다. */
export function analyzeLogs(
  text: string,
  connections: JndiConnections,
  dbHosts: readonly string[] = [],
  erpType?: ErpType,
): LogFindings {
  const lines = text.split(/\r?\n/);
  // 가린 뒤에 다듬는다. 먼저 다듬으면 끝 공백이 있는 비밀번호가 등록한 값과 달라져 가림을 피한다.
  const excerpt = (line: string) => redact(line, dbHosts).trim().slice(0, 300);
  const firstLine = (pattern: RegExp) => {
    const line = lines.find((candidate) => pattern.test(candidate));
    return line === undefined ? null : excerpt(line);
  };
  const failedNames = new Set(lines.filter((line) => JNDI_FAILURE.test(line)).flatMap(jndiNameCandidates));
  const mentions = (name: string) => failedNames.has(name);

  const bind = firstLine(/BindException/);
  const context = firstLine(/시작이 실패|startup failed/i);
  const sfwInitLine = erpType === undefined || erpType === "erp-dcode" ? findSfw1InitFailure(lines) : null;
  const sfwInit = sfwInitLine === null ? null : excerpt(sfwInitLine);
  let fatal: ErrorInfo | null = null;
  if (bind !== null) fatal = { code: "PORT_CONFLICT", message: `포트를 열지 못했습니다: ${bind}` };
  else if (mentions(connections.primary)) {
    fatal = { code: "JNDI_FAILED", message: `기본 JNDI ${connections.primary} 조회가 실패했습니다.` };
  } else if (context !== null) fatal = { code: "CONTEXT_FAILED", message: `컨텍스트를 시작하지 못했습니다: ${context}` };
  else if (sfwInit !== null) fatal = { code: "CONTEXT_FAILED", message: `컨텍스트를 시작하지 못했습니다: ${sfwInit}` };

  const severe = text.match(LEVELS.severe) ?? [];
  const degraded = connections.secondary
    .filter(mentions)
    .map((name) => `보조 JNDI ${name} 조회가 실패했습니다.`);
  if (severe.length > 0) degraded.push(`심각 로그 ${severe.length}건. 첫 줄: ${excerpt(severe[0]!)}`);

  return {
    fatal,
    degraded,
    bannerSeen: /S-Frame[Ww]ork/.test(text),
    levels: {
      info: (text.match(LEVELS.info) ?? []).length,
      warning: (text.match(LEVELS.warning) ?? []).length,
      severe: severe.length,
    },
  };
}

export type LogMarks = ReadonlyMap<string, number>;

function scannedLogs(logsDir: string): string[] {
  return fs.existsSync(logsDir) ? fs.readdirSync(logsDir).filter((name) => SCANNED_LOG.test(name)) : [];
}

export function markLogs(logsDir: string): LogMarks {
  return new Map(scannedLogs(logsDir).map((name) => [name, fs.statSync(path.join(logsDir, name)).size]));
}

export function readNewLogs(logsDir: string, marks: LogMarks): string {
  return scannedLogs(logsDir)
    .map((name) => fs.readFileSync(path.join(logsDir, name)).subarray(marks.get(name) ?? 0).toString("utf8"))
    .join("\n");
}

export interface Probe {
  name: string;
  body: string;
}

export function probeName(instanceUuid: string): string {
  return `.otr-${instanceUuid}.txt`;
}

export function writeProbe(appDir: string, instanceUuid: string): Probe {
  for (const name of fs.readdirSync(appDir)) {
    if (/^\.otr-.*\.txt$/.test(name)) fs.rmSync(path.join(appDir, name));
  }
  const probe = { name: probeName(instanceUuid), body: randomUUID() };
  fs.writeFileSync(path.join(appDir, probe.name), probe.body);
  return probe;
}

export function readProbe(appDir: string, instanceUuid: string): Probe | null {
  const name = probeName(instanceUuid);
  const file = path.join(appDir, name);
  return fs.existsSync(file) ? { name, body: fs.readFileSync(file, "utf8") } : null;
}

function get(
  port: number,
  requestPath: string,
  timeoutMs: number,
  cancel?: AbortSignal,
): Promise<{ status: number; body: string } | null> {
  const signals = [AbortSignal.timeout(timeoutMs), ...(cancel ? [cancel] : [])];
  return new Promise((resolve) => {
    const request = http.get(
      { host: "127.0.0.1", port, path: requestPath, agent: false, signal: AbortSignal.any(signals) },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
        response.on("error", () => resolve(null));
      },
    );
    request.on("error", () => resolve(null));
  });
}

/** 다른 서버가 같은 포트에서 200을 줄 수 있어 이번 기동이 만든 본문까지 대조한다. */
export async function probeResponds(
  httpPort: number,
  probe: Probe,
  timeoutMs = 3_000,
  cancel?: AbortSignal,
): Promise<boolean> {
  const response = await get(httpPort, `${CONTEXT_PATH}/${probe.name}`, timeoutMs, cancel);
  return response?.status === 200 && response.body === probe.body;
}

export interface ReadinessInput {
  httpPort: number;
  probe: Probe;
  child: Pick<ChildProcess, "exitCode" | "signalCode" | "once" | "off">;
  connections: JndiConnections;
  dbHosts: readonly string[];
  erpType?: ErpType;
  readLogs: () => string;
  timeoutMs: number;
  signal: AbortSignal;
}

export async function waitUntilReady(input: ReadinessInput): Promise<{ degraded: string[] }> {
  const { child, signal } = input;
  const exit = new AbortController();
  const onExit = () => exit.abort();
  child.once("exit", onExit);
  try {
    return await pollUntilReady(input, AbortSignal.any([exit.signal, signal]));
  } finally {
    child.off("exit", onExit);
  }
}

/** cancel은 진행 중인 요청과 대기만 끊는다. 왜 끊겼는지는 child와 signal을 다시 보고 판정한다. */
async function pollUntilReady(input: ReadinessInput, cancel: AbortSignal): Promise<{ degraded: string[] }> {
  const { child } = input;
  const deadline = Date.now() + input.timeoutMs;
  const requestTimeout = () => Math.max(1, Math.min(deadline - Date.now(), REQUEST_TIMEOUT_MS));
  const failIfFatal = () => {
    const findings = analyzeLogs(input.readLogs(), input.connections, input.dbHosts, input.erpType);
    if (findings.fatal) throw new OtrError(findings.fatal.code, findings.fatal.message);
    return findings;
  };
  // 종료를 먼저 확인하고 로그를 읽어야, 끝나면서 남긴 치명 로그가 JVM_EXITED보다 먼저 보고된다.
  const inspect = () => {
    input.signal.throwIfAborted();
    const exited = child.exitCode !== null || child.signalCode !== null;
    const findings = failIfFatal();
    if (exited) {
      throw new OtrError("JVM_EXITED", "Tomcat JVM이 준비되기 전에 끝났습니다.", { exitCode: child.exitCode });
    }
    return findings;
  };

  for (;;) {
    inspect();
    if (Date.now() >= deadline) {
      throw new OtrError("HEALTH_TIMEOUT", `${Math.round(input.timeoutMs / 1000)}초 안에 준비되지 않았습니다.`);
    }
    if (await probeResponds(input.httpPort, input.probe, requestTimeout(), cancel)) {
      const index = await get(input.httpPort, `${CONTEXT_PATH}/index.jsp`, requestTimeout(), cancel);
      if (index?.status === 200) {
        const findings = inspect();
        const missingBanner = findings.bannerSeen ? [] : ["S-Framework 초기화 배너를 로그에서 찾지 못했습니다."];
        return { degraded: [...findings.degraded, ...missingBanner] };
      }
    }
    await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())), undefined, { signal: cancel }).catch(
      () => {},
    );
  }
}
