import type { DbTarget, ErrorInfo, InstanceState } from "../plugin/src/contract.ts";

const LOCAL_HOSTS = new Set(["127.0.0.1", "0.0.0.0", "localhost"]);
/** 러너가 조립한 DB 요약 대상의 모양. 모드·포트는 검증해 그대로 두고 SID만 가린다. */
const TARGET = /^(DEV|PROD) \*\*\*:(\d{1,5})\/(.+)$/;

/**
 * 등록값 하나를 찾는 패턴. 별표로만 된 값(`**` 등)은 그 길이 이상의 별표 묶음을 통째로 찾아 `***` 하나로 바꾼다.
 * 그래야 이미 가린 `***`를 다시 가려도 길이가 늘지 않는다(여러 번 가려도 결과가 같다).
 */
function valuePattern(value: string): RegExp {
  return /^\*+$/.test(value) ? new RegExp(`\\*{${value.length},}`, "g") : new RegExp(RegExp.escape(value), "gi");
}

/** 이 CLI 프로세스가 아는 민감값. 프로세스 시작 때 한 번 정해, 호스트 목록 없이 부르는 곳(빌드 로그 등)도 함께 가린다. */
let registered: { hosts: readonly string[]; secrets: readonly string[] } = { hosts: [], secrets: [] };

/** 알려진 DB 호스트(개발·운영)와 운영 계정·비밀번호를 등록한다. CLI 시작 때 부른다. */
export function setMaskedValues({ hosts = registered.hosts, secrets = registered.secrets }: { hosts?: readonly string[]; secrets?: readonly string[] }): void {
  registered = { hosts, secrets };
}

/** 운영 계정·비밀번호만 바꿔 등록한다. */
export function setSecretValues(values: readonly string[]): void {
  setMaskedValues({ secrets: values });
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

/** 호스트는 단어 경계 단위로만 찾는다. 다른 단어에 붙은 경우(hypertexERP 안의 erp 등)는 가리지 않는다. */
function hostPattern(host: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9-])${RegExp.escape(host)}(?![A-Za-z0-9-])`, "gi");
}

const longestFirst = (values: readonly string[]) =>
  [...new Set(values.filter((value) => value !== ""))].sort((left, right) => right.length - left.length);

function knownHosts(dbHosts: readonly string[]): string[] {
  return longestFirst([...registered.hosts, ...dbHosts].filter((host) => !LOCAL_HOSTS.has(host.toLowerCase())));
}

/**
 * DB 요약의 이름·SID 칸처럼 구조화된 값에 알려진 호스트나 운영 계정·비밀번호가 글자 일부로라도 들어 있는지.
 * 들어 있으면 그 칸을 통째로 가린다(owner 결정 2026-12-08).
 */
export function containsKnown(value: string, dbHosts: readonly string[] = []): boolean {
  const lower = value.toLowerCase();
  return [...registered.secrets, ...knownHosts(dbHosts)].some((known) => known !== "" && lower.includes(known.toLowerCase()));
}

/**
 * 출력·state·오류로 나가는 자유 문자열의 마지막 관문(owner 결정 2026-12-08의 규칙).
 * 1. 운영 계정·비밀번호는 글자 일부로 들어 있어도, 다른 변형·절단보다 먼저 가린다.
 * 2. DB 호스트(개발·운영)는 단어 경계 단위로만 가린다. 로컬 주소는 가리지 않는다(비밀이 아니고 접속 URL이 깨진다).
 * 발췌·공백 정리는 반드시 이 함수 뒤에 한다. 구조화된 이름·SID 칸은 containsKnown으로 칸째 가린다.
 */
export function redact(text: string, dbHosts: readonly string[] = []): string {
  const configured = replaceMatches(text, [...registered.secrets.filter((value) => value !== "").map(valuePattern), ...knownHosts(dbHosts).map(hostPattern)]);
  return configured
    .replace(/\bjdbc:[^\s"'<>]+/gi, "jdbc:***")
    .replace(/\b(UnknownHostException:\s*)\S+/g, "$1***")
    .replace(/\b((?:user(?:name)?|passw(?:or)?d|pwd)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1***")
    .replace(/\b[0-9a-f]{64}\b/gi, "***")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, (address) => (LOCAL_HOSTS.has(address) ? address : "***"));
}

type FixedInstancePath = keyof InstanceState | `dbSummary.${keyof DbTarget}` | `lastError.${keyof ErrorInfo}`;

const FIXED_INSTANCE_PATHS: readonly FixedInstancePath[] = [
  "id",
  "erpType",
  "status",
  "phase",
  "dbConnectivity",
  "dbSummary.source",
  "lastError.code",
  "dbMode",
];

const FIXED_ENVIRONMENT_PATHS = ["paths.key", "paths.source", "ignoredDevLists"];

const FIXED_PATHS = new Set([
  "command",
  "error.code",
  "error.details.kind",
  "error.details.reason",
  "error.details.file",
  "error.details.items",
  "error.details.missing",
  "error.details.duplicated",
  "data.checks.name",
  "data.dbNotices.code",
  "data.dbNotices.source",
  ...["data.environment", "error.details.environment"].flatMap((prefix) =>
    FIXED_ENVIRONMENT_PATHS.map((field) => `${prefix}.${field}`),
  ),
  ...["data", "data.instance", "data.instances"].flatMap((prefix) =>
    FIXED_INSTANCE_PATHS.map((field) => `${prefix}.${field}`),
  ),
]);

/**
 * 러너가 만든 식별자. 모양이 맞으면 글자가 정해진 형식에서만 나오므로 비밀이 실릴 수 없고,
 * 한 글자 비밀번호 등으로 가리면 URL을 열거나 UUID를 다음 요청의 --instance로 쓸 수 없게 된다.
 */
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$/;
const GENERATED_SHAPES: Readonly<Record<string, RegExp>> = {
  instanceUuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  url: /^http:\/\/127\.0\.0\.1:\d{1,5}\/hypertexERP\/$/,
  sessionCookieName: /^JSESSIONID_[0-9a-f]{12}$/,
  updatedAt: UTC_TIME,
  // 운영체제가 준 프로세스 생성 시각(PowerShell 'o' 형식, 소수 7자리 UTC)
  processCreatedAt: UTC_TIME,
};

function isGenerated(path: string, value: string): boolean {
  const field = path.slice(path.lastIndexOf(".") + 1);
  return GENERATED_SHAPES[field]?.test(value) === true;
}

/** 호스트 이름이 계약 상수와 같은 글자여도 봉투가 v1 가드를 통과하도록 고정 필드는 가리지 않는다. */
/**
 * DB 요약 대상(`DEV ***:포트/SID`)은 원래 구조에서 모드·포트를 검증한 뒤 SID만 가려 다시 조립한다.
 * SID에 가림값이 들어 있으면 SID째 `***`로 바꿔 길이가 늘지 않게 한다(패널이 포트까지 버리지 않게). 모양이 다르면 자유 문자열로 가린다.
 */
export function redactTarget(target: string, dbHosts: readonly string[] = []): string {
  const match = TARGET.exec(target);
  if (match === null || Number(match[2]) > 65535) return redact(target, dbHosts);
  const [, mode, port, sid] = match;
  return `${mode} ***:${Number(port)}/${containsKnown(sid!, dbHosts) || redact(sid!, dbHosts) !== sid ? "***" : sid}`;
}

/** DB 요약의 이름 칸(dbSummary·Resource 이름 목록 등). 알려진 값이 들어 있으면 칸째 가린다. */
const STRUCTURED_NAME = /(?:^|\.)(?:(?:dbSummary|entries|dbNotices|violations|missing)\.name|contextResources)$/;

export function redactEnvelope<T>(envelope: T, dbHosts: readonly string[]): T {
  const visit = (value: unknown, path: string): unknown => {
    if (typeof value === "string") {
      if (FIXED_PATHS.has(path) || isGenerated(path, value)) return value;
      if (path === "target" || path.endsWith(".target")) return redactTarget(value, dbHosts);
      if (STRUCTURED_NAME.test(path)) return containsKnown(value, dbHosts) || redact(value, dbHosts) !== value ? "***" : value;
      return redact(value, dbHosts);
    }
    if (Array.isArray(value)) return value.map((entry) => visit(entry, path));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, visit(entry, path === "" ? key : `${path}.${key}`)]),
    );
  };
  return visit(envelope, "") as T;
}
