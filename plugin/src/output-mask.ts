import fs from "node:fs";
import path from "node:path";
import { ALLOWLIST_FILE } from "./contract.ts";

/**
 * worker가 직접 내보내는 표시 문자열(패널 이벤트·요청 응답, 명령 결과, 상태바, worker 로그)의 마지막 관문.
 * CLI의 src/redact.ts와 같은 규칙이다(owner 결정 2026-12-08).
 * 1. 운영 계정·비밀번호는 글자 일부로 들어 있어도, 다른 변형·절단보다 먼저 가린다.
 * 2. DB 호스트(개발·운영)는 단어 경계 단위로만 가린다. 다른 단어에 붙은 경우(hypertexERP 안의 erp 등)는 가리지 않는다.
 * 3. DB 요약의 이름·SID 칸(구조화 데이터)에 알려진 호스트나 운영 값이 들어 있으면 그 칸을 통째로 가린다.
 * 일반 doctor에는 운영 원문을 주지 않으므로, 개발·운영 설정을 다 아는 worker가 여기서 가린다.
 */

const LOCAL_HOSTS = new Set(["127.0.0.1", "0.0.0.0", "localhost"]);
const CONFIG_FILE = "config.json";

/** 러너가 조립한 DB 요약 대상의 모양. 모드·포트는 검증해 그대로 두고 SID만 가린다. */
const TARGET = /^(DEV|PROD) \*\*\*:(\d{1,5})\/(.+)$/;

/** 패널이 되돌려 보내거나 판정에 쓰는 식별자·열거값. 가리면 동작이 깨지고, 글자가 정해진 형식에서만 나온다. */
const EXEMPT_KEYS = new Set([
  "id",
  "instanceId",
  "instanceUuid",
  "workspaceKey",
  "actionId",
  "requestId",
  "token",
  "status",
  "phase",
  "kind",
  "erpType",
  "tone",
  "code",
  "openableUrl",
  "updatedAt",
  "protection",
]);

/** 가릴 값. 호스트와 운영 계정·비밀번호는 찾는 규칙이 다르다. 둘 다 긴 값부터 둔다. */
export interface MaskValues {
  hosts: readonly string[];
  secrets: readonly string[];
}

export const NO_MASK: MaskValues = { hosts: [], secrets: [] };

function settingLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimStart())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

const xmlForm = (value: string) =>
  value.replace(
    /[&<>"'\t\n\r]/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;", "\t": "&#x9;", "\n": "&#xA;", "\r": "&#xD;" })[char]!,
  );

function hostsInFile(file: string): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")) as { allowedDevDatabases?: unknown };
    const list = Array.isArray(raw?.allowedDevDatabases) ? (raw.allowedDevDatabases as unknown[]) : [];
    return list.flatMap((entry) => {
      const host = (entry as { host?: unknown } | null)?.host;
      return typeof host === "string" ? [host] : [];
    });
  } catch {
    return [];
  }
}

const longestFirst = (values: readonly string[]) =>
  [...new Set(values.filter((value) => value !== ""))].sort((left, right) => right.length - left.length);

/** 설정이 깨졌어도 읽히는 만큼 모은다(src/config.ts의 configuredHosts·configuredSecrets와 같다). */
export function outputMaskValues(input: {
  /** 쓰지 않지만 값이 남은 예전 개발 DB 허용 목록 설정 글. 호스트는 계속 가린다. */
  legacyDevDatabases: string;
  prodDatabases: string;
  otrRoot: string;
  /** 형식 검사와 상관없이 모은 운영 계정·비밀번호(보관함 값 포함, settings-store.ts) */
  extraSecrets?: readonly string[];
}): MaskValues {
  const hosts = [
    ...[CONFIG_FILE, ALLOWLIST_FILE].flatMap((file) => hostsInFile(path.join(input.otrRoot, file))),
    ...[input.legacyDevDatabases, input.prodDatabases].flatMap((text) =>
      settingLines(text).flatMap((line) => {
        const host = /=\s*([^:=\s]+):/.exec(line)?.[1];
        return host === undefined ? [] : [host];
      }),
    ),
  ].filter((host) => !LOCAL_HOSTS.has(host.toLowerCase()));
  const secrets = settingLines(input.prodDatabases).flatMap((line) => {
    const at = line.indexOf("|");
    if (at < 0) return [];
    const rest = line.slice(at + 1);
    const split = rest.indexOf("|");
    const values = split < 0 ? [rest] : [rest.slice(0, split), rest.slice(split + 1)];
    return values.flatMap((value) => [value, xmlForm(value)]);
  });
  const extra = (input.extraSecrets ?? []).flatMap((value) => [value, xmlForm(value)]);
  return { hosts: longestFirst(hosts), secrets: longestFirst([...secrets, ...extra]) };
}

/**
 * 운영 계정·비밀번호 하나를 찾는 패턴(글자 일부로 들어 있어도). 별표로만 된 값(`**` 등)은 그 길이 이상의 별표 묶음을
 * 통째로 찾아 `***` 하나로 바꾼다. 그래야 이미 가린 `***`를 다시 가려도 길이가 늘지 않는다.
 */
function secretPattern(value: string): RegExp {
  return /^\*+$/.test(value) ? new RegExp(`\\*{${value.length},}`, "g") : new RegExp(RegExp.escape(value), "gi");
}

/** 호스트는 단어 경계 단위로만 찾는다(CLI src/redact.ts와 같다). */
function hostPattern(host: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9-])${RegExp.escape(host)}(?![A-Za-z0-9-])`, "gi");
}

/** 자유 문자열(오류·로그·이름·경로). 원문에서 운영 계정·비밀번호(글자 일부)와 단어 경계의 호스트 구간을 함께 구해 한 번에 가린다. */
export function maskText(text: string, { hosts, secrets }: MaskValues): string {
  return replaceMatches(text, [...secrets.map(secretPattern), ...hosts.map(hostPattern)]);
}

/**
 * 변형 전 원문에서 모든 패턴의 일치 구간을 구하고, 겹치거나 맞닿은 구간을 합쳐 한 번에 `***`로 바꾼다.
 * 차례로 치환하면 앞 치환(예: 호스트 앞부분과 같은 운영 계정)이 뒤 값(호스트 전체)을 지워 나머지가 남는다.
 */
function replaceMatches(text: string, patterns: readonly RegExp[]): string {
  const ranges = patterns
    .flatMap((pattern) => [...text.matchAll(pattern)].map((match) => [match.index, match.index + match[0].length] as [number, number]))
    .filter(([start, end]) => end > start)
    .sort((left, right) => left[0] - right[0]);
  const merged: [number, number][] = [];
  for (const [start, end] of ranges) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let shown = "";
  let at = 0;
  for (const [start, end] of merged) {
    shown += `${text.slice(at, start)}***`;
    at = end;
  }
  return shown + text.slice(at);
}


/** 구조화된 이름·SID 칸에 알려진 호스트나 운영 계정·비밀번호가 글자 일부로라도 들어 있는지. 들어 있으면 칸째 가린다. */
export function containsMasked(value: string, { hosts, secrets }: MaskValues): boolean {
  const lower = value.toLowerCase();
  return [...secrets, ...hosts].some((known) => lower.includes(known.toLowerCase()));
}

let displayValues: () => MaskValues = () => NO_MASK;

/** worker가 시작할 때 지금 설정의 가림값을 읽는 방법을 등록한다. 길이 제한 도우미(budget.ts)가 원본을 다듬기 전에 쓴다. */
export function setDisplayMask(values: () => MaskValues): void {
  displayValues = values;
}

/** 표시용 원본을 다듬기 전에 가린다. */
export function maskDisplay(text: string): string {
  return maskText(text, displayValues());
}

/** 구조화된 이름 칸. 알려진 값이 들어 있으면 칸째 가렸다고 알린다. */
export function isMaskedName(name: string, values: MaskValues = displayValues()): boolean {
  return containsMasked(name, values);
}

/**
 * DB 요약 대상(`DEV ***:포트/SID`)은 원래 구조에서 모드·포트를 검증한 뒤 SID만 본다.
 * SID에 알려진 값이 들어 있으면 SID째 `***`로 바꿔 길이가 늘지 않게 한다. 모양이 다르면 자유 문자열로 가린다.
 */
export function maskTarget(target: string, values: MaskValues = displayValues()): string {
  const match = TARGET.exec(target);
  if (match === null || Number(match[2]) > 65535) return maskText(target, values);
  const [, mode, port, sid] = match;
  return `${mode} ***:${Number(port)}/${containsMasked(sid!, values) ? "***" : sid}`;
}

/** 고정 문구만 담는 라벨(사전 진단 상태, 실행 환경 항목 이름). 호스트가 dev여도 "DEV 준비됨"이 지워지지 않게 한다. */
const FIXED_LABEL_PARENTS = new Set(["dbPreflight", "paths"]);

/**
 * 가린 부품으로 조립한 문구. 부품은 만들 때 이미 가렸고(DB 요약은 maskTarget), 다시 가리면 호스트가 dev일 때
 * 조립한 머리말(DEV ***:)이 지워진다.
 */
function isComposed(key: string, parent: string | null): boolean {
  return (
    ((key === "detail" || key === "portWarnings") && parent === "dbPreflight") ||
    (key === "value" && parent === "paths") ||
    key === "db" ||
    key === "targets" ||
    (key === "entries" && parent === "prodAllowlist")
  );
}

/** 지금 러너가 만드는 정규 URL만 그 인스턴스의 HTTP 포트와 맞을 때 그대로 둔다. 나머지 표시 URL은 가린다. */
function isRunnerUrl(url: string, owner: Record<string, unknown>): boolean {
  return typeof owner.httpPort === "number" && url === `http://127.0.0.1:${owner.httpPort}/hypertexERP/`;
}

/**
 * 객체 안의 표시 문자열을 모두 가린다(마지막 안전망). 식별자·열거값 필드, 고정 라벨, 가린 부품으로 조립한 문구는 그대로 둔다.
 * 다듬기·전송량 계산 전에 불러야 한다(monitor가 fitSnapshot 전에 부른다).
 */
export function maskDeep<T>(value: T, values: MaskValues): T {
  if (values.hosts.length === 0 && values.secrets.length === 0) return value;
  const keep = (key: string | null, parent: string | null, owner: Record<string, unknown> | null, text: string) =>
    key !== null &&
    (EXEMPT_KEYS.has(key) ||
      (key === "label" && parent !== null && FIXED_LABEL_PARENTS.has(parent)) ||
      isComposed(key, parent) ||
      (key === "url" && owner !== null && isRunnerUrl(text, owner)));
  const visit = (current: unknown, key: string | null, parent: string | null, owner: Record<string, unknown> | null): unknown => {
    if (typeof current === "string") return keep(key, parent, owner, current) ? current : maskText(current, values);
    if (Array.isArray(current)) return current.map((entry) => visit(entry, key, parent, owner));
    if (typeof current !== "object" || current === null) return current;
    const record = current as Record<string, unknown>;
    return Object.fromEntries(Object.entries(record).map(([name, entry]) => [name, visit(entry, name, key, record)]));
  };
  return visit(value, null, null, null) as T;
}
