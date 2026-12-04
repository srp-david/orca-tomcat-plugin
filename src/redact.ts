import type { DbTarget, ErrorInfo, InstanceState } from "../plugin/src/contract.ts";

const LOCAL_HOSTS = new Set(["127.0.0.1", "0.0.0.0", "localhost"]);

function hostPattern(host: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9-])${RegExp.escape(host)}(?![A-Za-z0-9-])`, "gi");
}

/** 로그 발췌와 예상 밖 오류 문구가 출력에 실리기 전에 통과하는 마지막 관문 */
export function redact(text: string, dbHosts: readonly string[] = []): string {
  const masked = text
    .replace(/\bjdbc:[^\s"'<>]+/gi, "jdbc:***")
    .replace(/\b(UnknownHostException:\s*)\S+/g, "$1***")
    .replace(/\b((?:user(?:name)?|passw(?:or)?d|pwd)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1***")
    .replace(/\b[0-9a-f]{64}\b/gi, "***")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, (address) => (LOCAL_HOSTS.has(address) ? address : "***"));
  return dbHosts
    .filter((host) => !LOCAL_HOSTS.has(host.toLowerCase()))
    .reduce((current, host) => current.replace(hostPattern(host), "***"), masked);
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
];

const FIXED_PATHS = new Set([
  "command",
  "error.code",
  "data.checks.name",
  ...["data", "data.instance", "data.instances"].flatMap((prefix) =>
    FIXED_INSTANCE_PATHS.map((field) => `${prefix}.${field}`),
  ),
]);

/** 호스트 이름이 계약 상수와 같은 글자여도 봉투가 v1 가드를 통과하도록 고정 필드는 가리지 않는다. */
export function redactEnvelope<T>(envelope: T, dbHosts: readonly string[]): T {
  const visit = (value: unknown, path: string): unknown => {
    if (typeof value === "string") return FIXED_PATHS.has(path) ? value : redact(value, dbHosts);
    if (Array.isArray(value)) return value.map((entry) => visit(entry, path));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, visit(entry, path === "" ? key : `${path}.${key}`)]),
    );
  };
  return visit(envelope, "") as T;
}
