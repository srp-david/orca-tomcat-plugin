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
const SFW1_TRACE_EXCEPTION =
  /\b(?:(?:[A-Za-z_]\w*\.)+(?:Exception|Error|Throwable)|(?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*(?:Exception|Error))\b/;
const EXCEPTION_HEADER = /^\s*((?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*)(?:\s*[:;]\s*([\s\S]*)|\s*)$/;
const SFW1_JNDI_EXCEPTION_TYPE = /^(?:javax\.naming\.)?(?:NameNotFoundException|NamingException)$/;
const SFW1_TRACE_FRAME = /^\s+at\s+(?:com\.sfw\.context\.FrameworkFilter\.init|com\.sfw\.core\.SFWEngin\.StartEngine)\b/;
const SFW1_CONNECTION_WRAPPER_FRAME = /^\s+at\s+com\.sfw\.queue\.ConnectionWrapper\./;
const STACK_FRAME_LINE = /^\s+(?:at\s+|\.\.\.\s+\d+\s+more\b)/;
const ELIDED_FRAMES_LINE = /^\s+\.\.\.\s+(\d+)\s+more\b/;
const SUPPRESSED_CAUSE = /^\s*Suppressed:\s+/;
const CHAINED_CAUSE = /^\s*(?:Caused by|Suppressed):\s+/;
const STACK_CONTINUATION = /^\s+(?:at\s+|\.\.\.\s+\d+\s+more\b)|^\s*(?:Caused by|Suppressed):\s+/;
const STANDALONE_LOG_LINE =
  /^(?:정보|경고|심각|INFO|WARNING|SEVERE)\s*:|^(?:\[\d{4}-\d{2}-\d{2}\b|\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}\b|\d{1,2}월\s+\d{1,2},\s+\d{4}\b|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},\s+\d{4}\b)/;
const STANDALONE_EXCEPTION_HEADER =
  /^\s*(?:Exception in thread\s+"[^"]+"\s+)?(?:(?:[A-Za-z_]\w*\.)+(?:Exception|Error|Throwable)|(?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*(?:Exception|Error))(?:\s*[:;]|$)/;
const NON_TARGET_WORDS =
  "jndi|name|datasource|data\\s+source|resource|context|object|initial|the|a|an|in|from|for|of|at|on|to|with|by";
const INIT_NON_TARGET_WORDS = `${NON_TARGET_WORDS}|pool|factory|instance|connection|during|while|after|before|when|within|into|because|due`;
const WORD_END = `(?=$|[\\s'"[\\](),;:!?]|\\.(?!\\S))`;
const REASON_PHRASE = `(?:(?:the\\s+)?following\\s+(?:reason|cause|error|exception))${WORD_END}`;
const TARGET_TOKEN = `(?:\\[([^\\]]+)\\]|"([^"]+)"|'([^']+)'|(?!(?:${REASON_PHRASE}|(?:${NON_TARGET_WORDS})${WORD_END}))((?:java:(?:comp\\/env\\/)?)?[^\\s'"[\\](),;]+))`;
const INIT_TARGET_TOKEN = `(?:\\[([^\\]]+)\\]|"([^"]+)"|'([^']+)'|(?!(?:${REASON_PHRASE}|(?:${INIT_NON_TARGET_WORDS})${WORD_END}))((?:java:(?:comp\\/env\\/)?)?[^\\s'"[\\](),;]+))`;
const PHRASE_JNDI_TARGET = new RegExp(
  `\\b(?:(?:cannot|could not|failed to|unable to)\\s+(?:resolve|find|look\\s*up|lookup)|lookup(?:\\s+failed)?\\s+(?:of|for))\\s+(?:(?:the|a|an)\\s+)?(?:(?:jndi\\s+name|jndi|name|datasource|data\\s+source|resource)\\s+)?${TARGET_TOKEN}`,
  "gi",
);
const INIT_RESOURCE_TARGET = new RegExp(
  `\\b(?:cannot|could not|failed to|unable to)\\s+(?:initialize|init|open|create|get|obtain|load)\\s+(?:(?:the|a|an)\\s+)?(?:jndi\\s+name|datasource|data\\s+source|resource)\\s+${INIT_TARGET_TOKEN}`,
  "gi",
);
const WRAPPER_TECH_TERMS = new Set([
  "JNDI",
  "JDBC",
  "DataSource",
  "InitialContext",
  "Context",
  "NamingContext",
  "Resource",
  "Connection",
]);
const DATASOURCE_FOLLOWERS = new Set(
  "pool factory instance object connection context lookup resolution name binding reference service resource datasource error exception failure failed initialization init configuration config temporarily currently in for from during while with by of to at on into within because due when after before is was not cannot could unable unavailable missing and or as".split(
    " ",
  ),
);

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

function indentWidth(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4;
    else break;
  }
  return width;
}

function normalizeJndiName(raw: string): string {
  return raw.replace(/^java:(?:comp\/env\/)?/, "");
}

function splitInlineRootException(message: string): { outer: string; root: string | null } | null {
  const marker = "[Root exception is ";
  const start = message.indexOf(marker);
  if (start === -1) return { outer: message, root: null };

  let depth = 0;
  let end = -1;
  for (let i = start; i < message.length; i++) {
    const ch = message[i];
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) return null;

  const root = message.slice(start + marker.length, end);
  const outer = `${message.slice(0, start)} ${message.slice(end + 1)}`.trim();
  if (outer.includes(marker)) return null;
  return { outer, root };
}

function extractJndiTargets(outer: string): string[] {
  const targets: string[] = [];
  const trimmed = outer.trim();
  if (trimmed === "") return targets;

  const remaining = [...trimmed.matchAll(/\bremaining name\s+'([^']+)'/g)].map((m) => normalizeJndiName(m[1]!));
  let rest = trimmed.replace(/;?\s*\bremaining name\s+'[^']+'/g, "").trim();

  const hasTomcatNameClause =
    /\bName\s+\[[^\]]+\]/.test(rest) || /\bName\s+[^\s[\]]+\s+(?:is not bound\b|은\(는\))/.test(rest);
  if (hasTomcatNameClause) {
    rest = rest
      .replace(/\bUnable to find\s+\[[^\]]+\]\.?/g, " ")
      .replace(/\[[^\]]+\]을\(를\)\s*찾을 수 없습니다\.?/g, " ");
  }

  rest = rest.replace(/\bName\s+\[([^\]]+)\]/g, (_, name: string) => {
    targets.push(normalizeJndiName(name));
    return " ";
  });
  rest = rest.replace(/\bName\s+([^\s[\]]+)\s+(?:is not bound\b|은\(는\))/g, (_, name: string) => {
    targets.push(normalizeJndiName(name));
    return " ";
  });
  const collectTarget = (_: string, bracketed?: string, doubleQuoted?: string, singleQuoted?: string, bare?: string) => {
    const exact = bracketed ?? doubleQuoted ?? singleQuoted;
    if (exact !== undefined) targets.push(normalizeJndiName(exact));
    else if (bare !== undefined) targets.push(normalizeJndiName(bare.replace(/[:.]+$/, "")));
    return " ";
  };
  rest = rest.replace(PHRASE_JNDI_TARGET, collectTarget);
  rest = rest.replace(INIT_RESOURCE_TARGET, collectTarget);
  rest = rest.replace(/\[([^\]]+)\]/g, (_, name: string) => {
    targets.push(normalizeJndiName(name));
    return " ";
  });
  rest = rest.replace(/\bjava:(?:comp\/env\/)?([^\s\]'"(),;]+)/g, (_, name: string) => {
    targets.push(name.replace(/\.+$/, ""));
    return " ";
  });

  if (targets.length === 0 && /^[^\s:[\]'"(),;]+$/.test(rest.trim())) {
    targets.push(rest.trim().replace(/\.+$/, ""));
  }
  targets.push(...remaining);
  return targets;
}

function isNamelessWrapperMessage(outer: string): boolean {
  const rawTokens = outer.trim().split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) return true;
  let sentenceStart = true;
  let prevWasDataSource = false;
  for (const raw of rawTokens) {
    const token = raw.replace(/^[("'`:;,]+|[)"'`:;,.!?]+$/g, "");
    if (token === "") continue;
    const isTechTerm = WRAPPER_TECH_TERMS.has(token);
    const ok = isTechTerm || /^[a-z]+$/.test(token) || (sentenceStart && /^[A-Z][a-z]+$/.test(token));
    if (!ok) return false;
    const lower = token.toLowerCase();
    if (prevWasDataSource && !isTechTerm && !DATASOURCE_FOLLOWERS.has(lower)) return false;
    const endedSentence = /[.!?]["')]*$/.test(raw);
    sentenceStart = endedSentence;
    prevWasDataSource = token === "DataSource" && !endedSentence;
  }
  return true;
}

function inspectJndiHeader(
  body: string,
  connections: JndiConnections,
  secondary: ReadonlySet<string>,
  failedNames: ReadonlySet<string>,
  allowNamelessWrapper: boolean,
): { mentionsSecondary: boolean; isNameNotFound: boolean } | null {
  const header = EXCEPTION_HEADER.exec(body);
  if (header === null) return null;
  const [, className, rest = ""] = header;
  if (!SFW1_JNDI_EXCEPTION_TYPE.test(className!)) return null;

  const isNameNotFoundOuter = /^(?:javax\.naming\.)?NameNotFoundException$/.test(className!);
  const split = splitInlineRootException(rest);
  if (split === null) return null;

  const targets = extractJndiTargets(split.outer);
  let outerMentionsSecondary = false;
  for (const target of targets) {
    if (target === connections.primary || !secondary.has(target) || !failedNames.has(target)) return null;
    outerMentionsSecondary = true;
  }

  if (!outerMentionsSecondary) {
    const hasChild = split.root !== null || allowNamelessWrapper;
    if (!hasChild || isNameNotFoundOuter || !isNamelessWrapperMessage(split.outer)) return null;
  }

  let mentionsSecondary = outerMentionsSecondary;
  let isNameNotFound = isNameNotFoundOuter;
  if (split.root !== null) {
    const inner = inspectJndiHeader(split.root, connections, secondary, failedNames, false);
    if (inner === null || !inner.isNameNotFound) return null;
    if (inner.mentionsSecondary) mentionsSecondary = true;
    isNameNotFound = true;
  }

  return { mentionsSecondary, isNameNotFound };
}

interface TraceNode {
  indent: number;
  headerLine: string;
  continuationLines: string[];
  ownFrames: string[];
  elidedCount: number;
  effectiveFrames: string[];
  parent: TraceNode | null;
  hasCausedByChild: boolean;
  finalized: boolean;
}

function finalizeNodeFrames(node: TraceNode): boolean {
  if (node.finalized) return true;
  if (node.elidedCount > 0) {
    if (node.parent === null || node.elidedCount > node.parent.effectiveFrames.length) return false;
    node.effectiveFrames = [
      ...node.ownFrames,
      ...node.parent.effectiveFrames.slice(node.parent.effectiveFrames.length - node.elidedCount),
    ];
  } else {
    node.effectiveFrames = [...node.ownFrames];
  }
  node.finalized = true;
  return true;
}

function isSecondaryJndiLookupBlock(
  block: readonly string[],
  connections: JndiConnections,
  failedNames: ReadonlySet<string>,
): boolean {
  if (connections.secondary.length === 0) return false;
  const secondary = new Set(connections.secondary);
  const openBranches: TraceNode[] = [];
  const allNodes: TraceNode[] = [];
  let inFrames = false;

  const popBranches = (shouldPop: (indent: number) => boolean): boolean => {
    while (openBranches.length > 0 && shouldPop(openBranches.at(-1)!.indent)) {
      if (!finalizeNodeFrames(openBranches.pop()!)) return false;
    }
    return true;
  };

  for (let i = 0; i < block.length; i++) {
    const line = block[i]!;
    const isHeader = i === 0 || CHAINED_CAUSE.test(line);
    if (isHeader) {
      const indent = indentWidth(line);
      let parent: TraceNode | null = null;
      if (i === 0) {
        parent = null;
      } else if (SUPPRESSED_CAUSE.test(line)) {
        if (!popBranches((topIndent) => topIndent >= indent)) return false;
        if (openBranches.length === 0) return false;
        parent = openBranches.at(-1)!;
        if (!finalizeNodeFrames(parent)) return false;
      } else {
        if (!popBranches((topIndent) => topIndent > indent)) return false;
        if (openBranches.length === 0 || openBranches.at(-1)!.indent !== indent) return false;
        parent = openBranches.pop()!;
        if (!finalizeNodeFrames(parent)) return false;
        parent.hasCausedByChild = true;
      }

      const node: TraceNode = {
        indent,
        headerLine: line,
        continuationLines: [],
        ownFrames: [],
        elidedCount: 0,
        effectiveFrames: [],
        parent,
        hasCausedByChild: false,
        finalized: false,
      };
      openBranches.push(node);
      allNodes.push(node);
      inFrames = false;
    } else if (STACK_FRAME_LINE.test(line)) {
      const current = openBranches.at(-1);
      if (current === undefined) return false;
      inFrames = true;
      const elided = ELIDED_FRAMES_LINE.exec(line);
      if (elided !== null) {
        if (current.elidedCount > 0) return false;
        current.elidedCount = Number(elided[1]);
      } else {
        current.ownFrames.push(line);
      }
    } else {
      const current = openBranches.at(-1);
      if (current === undefined || inFrames) return false;
      current.continuationLines.push(line);
    }
  }

  if (!popBranches(() => true)) return false;

  let anyVerifiedSecondary = false;
  let anyNameNotFound = false;
  for (const node of allNodes) {
    const body = [node.headerLine.replace(CHAINED_CAUSE, ""), ...node.continuationLines].join("\n");
    const inspected = inspectJndiHeader(body, connections, secondary, failedNames, node.hasCausedByChild);
    if (inspected === null) return false;
    if (!node.hasCausedByChild && !inspected.isNameNotFound) return false;
    const hasWrapper = node.effectiveFrames.some((frame) => SFW1_CONNECTION_WRAPPER_FRAME.test(frame));
    if (inspected.mentionsSecondary || !node.hasCausedByChild) {
      if (!hasWrapper) return false;
    }
    if (inspected.isNameNotFound) anyNameNotFound = true;
    if (inspected.mentionsSecondary && hasWrapper) anyVerifiedSecondary = true;
  }
  return anyVerifiedSecondary && anyNameNotFound;
}

function findStackBlockEnd(lines: readonly string[], start: number): { end: number; nextStart: number } {
  let end = start + 1;
  let acceptingMessageContinuation = STANDALONE_EXCEPTION_HEADER.test(lines[start]!);

  while (end < lines.length) {
    const line = lines[end]!;
    if (STACK_CONTINUATION.test(line)) {
      acceptingMessageContinuation = CHAINED_CAUSE.test(line);
      end++;
      continue;
    }
    if (!acceptingMessageContinuation) break;

    let lookahead = end;
    while (
      lookahead < lines.length &&
      !STACK_CONTINUATION.test(lines[lookahead]!) &&
      !STANDALONE_LOG_LINE.test(lines[lookahead]!) &&
      !STANDALONE_EXCEPTION_HEADER.test(lines[lookahead]!)
    ) {
      lookahead++;
    }
    if (lookahead < lines.length && STACK_CONTINUATION.test(lines[lookahead]!)) {
      end = lookahead;
      continue;
    }
    return { end, nextStart: lookahead };
  }
  return { end, nextStart: end };
}

function pickFatalExceptionLine(
  block: readonly string[],
  connections: JndiConnections,
  failedNames: ReadonlySet<string>,
): string | null {
  const secondary = new Set(connections.secondary);
  let firstException: string | null = null;
  for (let i = 0; i < block.length; i++) {
    const line = block[i]!;
    if ((i === 0 || CHAINED_CAUSE.test(line)) && SFW1_TRACE_EXCEPTION.test(line)) {
      firstException ??= line;
      if (inspectJndiHeader(line.replace(CHAINED_CAUSE, ""), connections, secondary, failedNames, true) === null) {
        return line;
      }
    }
  }
  return firstException;
}

function findSfw1InitFailure(
  lines: readonly string[],
  connections: JndiConnections,
  failedNames: ReadonlySet<string>,
): string | null {
  for (const line of lines) {
    if (SFW1_LOADING_ERROR.test(line) || isSfw1ConfigFileNotFound(line) || SFW1_LOG4J_ERROR.test(line)) {
      return line;
    }
  }
  for (let i = 0; i < lines.length; i++) {
    if (STACK_CONTINUATION.test(lines[i]!)) continue;
    const { end, nextStart } = findStackBlockEnd(lines, i);
    if (end > i + 1) {
      const block = lines.slice(i, end);
      if (
        block.some((line) => SFW1_TRACE_FRAME.test(line)) &&
        !isSecondaryJndiLookupBlock(block, connections, failedNames)
      ) {
        const exceptionLine = pickFatalExceptionLine(block, connections, failedNames);
        if (exceptionLine !== null) return exceptionLine;
      }
    }
    i = Math.max(i, nextStart - 1);
  }
  return null;
}

function jndiNameCandidates(line: string): string[] {
  const bare = line.replace(/\bjava:(?:comp\/env\/)?/g, "");
  return (bare.match(/[\w./-]+/g) ?? []).map((name) => name.replace(/^[./-]+|[./-]+$/g, ""));
}

function failedJndiNamesInLine(line: string): string[] {
  const split = splitInlineRootException(line);
  if (split !== null && split.root !== null) {
    return [...failedJndiNamesInLine(split.outer), ...failedJndiNamesInLine(split.root)];
  }
  if (/\bName\s+\[[^\]]+\]/.test(line)) {
    const exact: string[] = [];
    const rest = line
      .replace(/\bUnable to find\s+\[[^\]]+\]\.?/g, " ")
      .replace(/\[[^\]]+\]을\(를\)\s*찾을 수 없습니다\.?/g, " ")
      .replace(/\bName\s+\[([^\]]+)\]/g, (_, name: string) => {
        exact.push(normalizeJndiName(name));
        return " ";
      });
    return [...exact, ...jndiNameCandidates(rest)];
  }
  return jndiNameCandidates(line);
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
  const failedNames = new Set(lines.filter((line) => JNDI_FAILURE.test(line)).flatMap(failedJndiNamesInLine));
  const mentions = (name: string) => failedNames.has(name);

  const bind = firstLine(/BindException/);
  const context = firstLine(/시작이 실패|startup failed/i);
  const sfwInitLine = erpType === undefined || erpType === "erp-dcode" ? findSfw1InitFailure(lines, connections, failedNames) : null;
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
