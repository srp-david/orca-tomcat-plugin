import fs from "node:fs";
import path from "node:path";
import { UNVERIFIED_TARGET, type DbMode, type DbNotice, type DbSource, type DbTarget } from "../plugin/src/contract.ts";
import { databaseFingerprint, mssqlHostsIn } from "./config.ts";
import { OtrError } from "./errors.ts";
import { decodeXml, tokenizeXml, type XmlAttribute, type XmlToken } from "./xml.ts";

declare const verified: unique symbol;

/** 검사를 통과한 `<Resource>` 원문. Context descriptor에는 이것만 주입한다. */
export interface VerifiedResource {
  readonly name: string;
  readonly xml: string;
  readonly [verified]: true;
}

/** 검사를 통과한 sfw_conf.xml 바이트. 배포본은 이것으로만 만든다. */
export interface VerifiedSfwConf {
  readonly bytes: Uint8Array;
  readonly [verified]: true;
}

export interface GuardReport {
  resources: VerifiedResource[];
  sfwConf: VerifiedSfwConf;
  dbSummary: DbTarget[];
  /** 사람이 확인한 운영 접속으로 바꾼 Resource가 하나라도 있으면 prod. 나머지는 개발 값 그대로다. */
  dbMode: DbMode;
  connections: JndiConnections;
  /** 기동 뒤 일부 화면이 안 될 수 있는 경고(보조 JNDI Resource 없음). 기동 결과를 degraded로 둔다. */
  warnings: string[];
  /** 판정할 수 없는 접속을 개발로 보고 띄운다는 경고. 기동 결과는 그대로 둔다. */
  cautions: string[];
  /** 두 경고 가운데 패널에 구조로 보일 것(보조 JNDI Resource 없음, 판정 불가 접속). 이름은 가린 값이다. */
  notices: DbNotice[];
  /** 두 파일의 접속 정의에서 본 호스트. 이 기동의 로그·오류 문구에서 가린다. */
  hosts: string[];
}

export interface JndiConnections {
  primary: string;
  secondary: string[];
}

type BlockCode = "PROD_DB_BLOCKED" | "URL_UNRECOGNIZED";
type Verdict =
  | { kind: DbMode; target: string }
  | { kind: "unverified"; reason: string }
  | { kind: BlockCode; reason: string };

/** 이름과 접속 대상(host:port:SID). 운영 접속 줄이 이 모양이다. */
export interface DatabaseTarget {
  name: string;
  host: string;
  port: number;
  sid: string;
}

/**
 * 운영 접속(prod)은 플러그인이 패널 확인 뒤에 넘긴 이 프로젝트의 것만 담기고, allowProd는 이번 실행의 --allow-prod다.
 * prodFingerprints는 모든 프로젝트 운영 접속의 지문 합집합이다. 운영으로 받아들이는 것은 allowProd일 때 prod에 같은 이름·같은 대상으로
 * 있는 context.xml Resource뿐이고, 그 밖에 prod 대상이나 지문과 같은 접속은 모두 PROD_DB_BLOCKED다.
 */
export interface DbLists {
  prod: DatabaseTarget[];
  allowProd: boolean;
  prodFingerprints: ReadonlySet<string>;
}

export const DEV_ONLY = (prodFingerprints: ReadonlySet<string> = new Set()): DbLists => ({
  prod: [],
  allowProd: false,
  prodFingerprints,
});

interface Violation {
  code: BlockCode;
  name: string;
  source: DbSource;
  reason: string;
}

interface Inspection {
  dbSummary: DbTarget[];
  violations: Violation[];
  unverified: string[];
  hosts: string[];
}

const DEFAULT_PRIMARY = "HYPERTEXERP";
const ORACLE_SID_URL = /^jdbc:oracle:thin:@([A-Za-z0-9._-]+):(\d{1,5}):([A-Za-z0-9_$#]+)$/i;
const ORACLE_DRIVERS = new Set(["oracle.jdbc.OracleDriver", "oracle.jdbc.driver.OracleDriver"]);

// 풀 크기·검증 주기처럼 접속 대상을 바꾸지 못하는 속성만 판정할 수 있는 정의로 본다.
// factory, connectionProperties 등은 url과 다른 곳으로 붙일 수 있어, 있으면 판정 불가(경고 후 기동)다.
const HARMLESS_ATTRIBUTES = new Set([
  "id",
  "name",
  "auth",
  "type",
  "driverClassName",
  "url",
  "username",
  "password",
  "description",
  "scope",
  "singleton",
  "closeMethod",
  "defaultAutoCommit",
  "initialSize",
  "maxActive",
  "maxIdle",
  "minIdle",
  "maxWait",
  "validationQuery",
  "validationInterval",
  "testOnBorrow",
  "testOnReturn",
  "testWhileIdle",
  "timeBetweenEvictionRunsMillis",
  "numTestsPerEvictionRun",
  "minEvictableIdleTimeMillis",
  "removeAbandoned",
  "removeAbandonedTimeout",
  "logAbandoned",
  "poolPreparedStatements",
  "maxOpenPreparedStatements",
  "accessToUnderlyingConnectionAllowed",
]);

function attributeMap(attributes: XmlAttribute[]): Map<string, string> {
  return new Map(attributes.map((attribute) => [attribute.name, attribute.value]));
}

const HOST_IN_VALUE = /@(?:\/\/)?([A-Za-z0-9._-]+)/g;

/** 글에 든 호스트(@ 뒤, TNS의 HOST=, MSSQL URL). 목록에 없는 호스트도 이름·로그에서 가리려고 모은다. */
function hostsIn(texts: readonly string[]): string[] {
  return texts.flatMap((value) => [
    ...[...value.matchAll(HOST_IN_VALUE)].map((match) => match[1]!),
    ...[...value.matchAll(/\(\s*HOST\s*=\s*([A-Za-z0-9._-]+)\s*\)/gi)].map((match) => match[1]!),
    ...mssqlHostsIn(value),
  ]);
}

type Candidate = Pick<DatabaseTarget, "host" | "port" | "sid">;

/** Oracle 리스너 기본 포트. 간이 접속(host/서비스)과 TNS ADDRESS는 포트를 생략하면 이 포트로 붙는다. */
const DEFAULT_ORACLE_PORT = "1521";

const tnsValues = (text: string, key: string) =>
  [...text.matchAll(new RegExp(`\\(\\s*${key}\\s*=\\s*([A-Za-z0-9_$#.-]+)\\s*\\)`, "gi"))].map((match) => match[1]!);

/**
 * TNS 기술자의 (HOST, PORT) 짝. ADDRESS마다 그 안의 HOST·PORT만 짝짓는다(다른 ADDRESS의 포트와 섞지 않는다).
 * PORT가 없는 ADDRESS는 기본 포트로 본다. ADDRESS로 묶이지 않은 HOST는 묶이지 않은 PORT 모두와(없으면 기본 포트와) 맞춰 본다.
 */
function tnsAddresses(text: string): [string, string][] {
  const pairs: [string, string][] = [];
  const address = /\(\s*ADDRESS\s*=((?:\s*\([^()]*\))*)\s*\)/gi;
  for (const match of text.matchAll(address)) {
    const ports = tnsValues(match[1]!, "PORT");
    for (const host of tnsValues(match[1]!, "HOST")) for (const port of ports.length > 0 ? ports : [DEFAULT_ORACLE_PORT]) pairs.push([host, port]);
  }
  const rest = text.replace(address, " ");
  const ports = tnsValues(rest, "PORT");
  for (const host of tnsValues(rest, "HOST")) for (const port of ports.length > 0 ? ports : [DEFAULT_ORACLE_PORT]) pairs.push([host, port]);
  return pairs;
}

/**
 * 글에서 Oracle 접속 대상으로 보이는 것을 모두 모은다. 판정 가능한 host:port:SID 밖의 형식(//host:port/서비스, host:port/서비스,
 * 포트를 생략한 host/서비스, TNS 기술자)도 운영 지문과 같은지만은 본다. 서비스 이름은 그대로와 첫 마디(점 앞)를 SID로 맞춰 본다.
 */
function candidatesIn(texts: readonly string[]): Candidate[] {
  const found: Candidate[] = [];
  const add = (host: string, port: string, service: string) => {
    for (const sid of new Set([service, service.split(".")[0]!])) {
      if (sid !== "" && Number(port) >= 1 && Number(port) <= 65535) found.push({ host, port: Number(port), sid });
    }
  };
  for (const text of texts) {
    for (const match of text.matchAll(/@(?:\/\/)?([A-Za-z0-9._-]+):(\d{1,5})[:/]([A-Za-z0-9_$#.]+)/g)) add(match[1]!, match[2]!, match[3]!);
    for (const match of text.matchAll(/@(?:\/\/)?([A-Za-z0-9._-]+)\/([A-Za-z0-9_$#.]+)/g)) add(match[1]!, DEFAULT_ORACLE_PORT, match[2]!);
    const services = [...tnsValues(text, "SID"), ...tnsValues(text, "SERVICE_NAME")];
    for (const [host, port] of tnsAddresses(text)) for (const service of services) add(host, port, service);
  }
  return found;
}

/**
 * state.json과 출력에 남는 이름·SID에 들어 있으면 그 필드를 통째로 가릴 값.
 * 운영 접속의 호스트, 이 접속 정의의 호스트다. 패널 요약(plugin/src/db-lines.ts)과 같은 규칙이다.
 */
function sensitiveValues({ prod }: DbLists, texts: readonly string[] = []): string[] {
  const credentials = prod.flatMap((entry) => {
    const { username, password } = entry as Partial<{ username: string; password: string }>;
    return [username, password].filter((value): value is string => typeof value === "string");
  });
  return [...prod.map(({ host }) => host), ...hostsIn(texts), ...credentials].filter((value) => value !== "").map((value) => value.toLowerCase());
}

/** 대소문자 무시 부분 문자열로 본다. 호스트에 업무용 접두·접미사가 붙은 이름(Dept-호스트 등)도 남기지 않는다. */
function containsSensitive(value: string, sensitive: readonly string[]): boolean {
  const lower = value.toLowerCase();
  return sensitive.some((secret) => lower.includes(secret));
}

/** state.json과 출력에 남는 이름이다. 호스트·운영 계정·비밀번호가 들어 있으면 통째로 가린다. */
function displayName(name: string | undefined, lists: DbLists, texts: readonly string[] = []): string {
  if (name === undefined || !/^[A-Za-z][\w/-]{0,63}$/.test(name)) return "(이름 확인 불가)";
  return containsSensitive(name, sensitiveValues(lists, texts)) ? "***" : name;
}

const sameTarget = (left: Candidate, right: Candidate) =>
  left.host.toLowerCase() === right.host.toLowerCase() && left.port === right.port && left.sid.toLowerCase() === right.sid.toLowerCase();

/** 운영 접속(이번 실행에 넘어온 이 프로젝트 목록)이나 모든 프로젝트 운영 지문과 같은 대상이 글에 있는지 */
function pointsAtProd(texts: readonly string[], { prod, prodFingerprints }: DbLists): boolean {
  return candidatesIn(texts).some(
    (candidate) => prod.some((entry) => sameTarget(entry, candidate)) || prodFingerprints.has(databaseFingerprint(candidate)),
  );
}

interface Definition {
  /** 판정에 쓰는 속성(접속 정의 자신) */
  attributes: Map<string, string>;
  /** 접속 대상을 찾을 글(정의 안의 모든 속성 값과 본문) */
  texts: string[];
  /** 판정할 수 있는 모양인지 막는 구조 문제. 없으면 null이다. */
  shapeProblem: string | null;
  /** context.xml의 Resource면 그 이름. 운영 확인은 이 이름으로만 대조한다. */
  resourceName: string | null;
}

/**
 * 1. 사람이 확인한 운영 Resource(이름·대상이 운영 접속과 같음)는 운영이다. 판정할 수 없는 모양이면 운영 기동이라도 막는다.
 * 2. 그 밖에 운영 접속·운영 지문과 같은 대상이 하나라도 보이면 막는다.
 * 3. 판정할 수 있는 Oracle SID 접속은 개발이다. 나머지는 판정 불가로 경고하고 개발로 띄운다.
 */
function classify({ attributes, texts, shapeProblem, resourceName }: Definition, lists: DbLists): Verdict {
  const problem =
    shapeProblem ??
    ([...attributes.keys()].some((name) => !HARMLESS_ATTRIBUTES.has(name))
      ? "접속 대상을 바꿀 수 있는 속성"
      : !ORACLE_SID_URL.test(attributes.get("url") ?? "")
        ? "host:port:SID 형식의 Oracle URL이 아님"
        : attributes.get("driverClassName") !== undefined && !ORACLE_DRIVERS.has(attributes.get("driverClassName")!)
          ? "알 수 없는 JDBC 드라이버"
          : null);
  const confirmed = lists.allowProd && resourceName !== null ? lists.prod.find((entry) => entry.name === resourceName) : undefined;
  const match = ORACLE_SID_URL.exec(attributes.get("url") ?? "");
  const parsed = match === null ? null : { host: match[1]!, port: Number(match[2]), sid: match[3]! };
  // SID에 호스트·운영 계정·비밀번호가 들어 있으면 SID째 가린다. 이 요약은 state.json에 남는다.
  const shown = (sid: string) => (containsSensitive(sid, sensitiveValues(lists, texts)) ? "***" : sid.toLowerCase());
  if (confirmed !== undefined) {
    if (problem !== null || parsed === null || !sameTarget(confirmed, parsed)) {
      return { kind: "URL_UNRECOGNIZED", reason: `운영으로 바꾼 Resource의 접속을 확인할 수 없음(${problem ?? "운영 접속과 대상이 다름"})` };
    }
    return { kind: "prod", target: `PROD ***:${parsed.port}/${shown(parsed.sid)}` };
  }
  if (pointsAtProd(texts, lists)) {
    return {
      kind: "PROD_DB_BLOCKED",
      reason: lists.allowProd ? "운영 확인 화면에 없는 접속이 운영 DB를 가리킴" : "운영 DB 접속(모든 프로젝트 운영 목록)과 같은 대상",
    };
  }
  if (problem !== null || parsed === null) return { kind: "unverified", reason: problem ?? "판정할 수 없는 형식" };
  return { kind: "dev", target: `DEV ***:${parsed.port}/${shown(parsed.sid)}` };
}

function throwIfBlocked(violations: Violation[]): void {
  if (violations.length === 0) return;
  const code: BlockCode = violations.some((violation) => violation.code === "PROD_DB_BLOCKED") ? "PROD_DB_BLOCKED" : "URL_UNRECOGNIZED";
  const where = violations.map(({ source, name }) => `${source}의 ${name}`).join(", ");
  const message =
    code === "PROD_DB_BLOCKED"
      ? `${where}이(가) 운영 DB 접속과 같아 기동을 막았습니다. 작업트리 DB 설정을 개발 DB로 바꾸세요. 운영 데이터 조회가 목적이면 Tomcat 패널의 '운영 DB로 기동'을 쓰세요.`
      : `${where}의 접속을 확인할 수 없어 운영 DB로 띄우지 않았습니다. 그 Resource를 url·username·password만 쓰는 Oracle host:port:SID 정의로 바꾸세요.`;
  throw new OtrError(code, message, { violations });
}

/** 여는 태그부터 짝이 맞는 닫는 태그까지. 토크나이저가 짝을 이미 검사했다. */
function closingIndex(tokens: XmlToken[], index: number): number {
  const opening = tokens[index] as Extract<XmlToken, { kind: "start" }>;
  if (opening.selfClosing) return index;
  let depth = 0;
  for (let at = index + 1; at < tokens.length; at++) {
    const token = tokens[at]!;
    if (token.kind === "start" && !token.selfClosing) depth += 1;
    if (token.kind === "end") {
      if (depth === 0) return at;
      depth -= 1;
    }
  }
  throw new OtrError("XML_REJECTED", "닫히지 않은 요소가 있습니다.");
}

/** 정의 안의 모든 속성 값과 본문. 하위 요소에 든 url도 운영 지문과 대조한다. */
function textsBetween(tokens: XmlToken[], from: number, to: number): string[] {
  return tokens.slice(from, to + 1).flatMap((token) =>
    token.kind === "start" ? token.attributes.map(({ value }) => value) : token.kind === "text" ? [token.text] : [],
  );
}

function inspectContext(bytes: Uint8Array, lists: DbLists) {
  const text = decodeXml(bytes);
  const tokens = tokenizeXml(text);
  const root = tokens[0] as Extract<XmlToken, { kind: "start" }>;
  if (root.name !== "Context") throw new OtrError("XML_REJECTED", "context.xml의 루트 요소가 Context가 아닙니다.");

  const resources: VerifiedResource[] = [];
  const inspection: Inspection = { dbSummary: [], violations: [], unverified: [], hosts: [] };
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.kind !== "start" || (token.name !== "Resource" && token.name !== "ResourceLink")) {
      index += 1;
      continue;
    }
    const closing = closingIndex(tokens, index);
    const end = tokens[closing]!.kind === "start" ? token.end : (tokens[closing] as Extract<XmlToken, { kind: "end" }>).end;
    const attributes = attributeMap(token.attributes);
    const texts = textsBetween(tokens, index, closing);
    const rawName = attributes.get("name");
    const name = displayName(rawName, lists, texts);
    const shapeProblem =
      token.name === "ResourceLink"
        ? "ResourceLink는 대상을 확인할 수 없음"
        : attributes.get("type") !== "javax.sql.DataSource" || attributes.get("driverClassName") === undefined
          ? "JDBC DataSource 정의가 아님"
          : closing !== index && tokens.slice(index + 1, closing).some((inner) => inner.kind !== "text" || inner.text.trim() !== "")
            ? "하위 요소가 있는 Resource"
            : rawName === undefined
              ? "이름 없음"
              : null;
    inspection.hosts.push(...hostsIn(texts));
    const verdict = classify({ attributes, texts, shapeProblem, resourceName: rawName ?? null }, lists);
    index = closing + 1;
    if (verdict.kind === "PROD_DB_BLOCKED" || verdict.kind === "URL_UNRECOGNIZED") {
      inspection.violations.push({ code: verdict.kind, name, source: "context.xml", reason: verdict.reason });
      continue;
    }
    resources.push({ name: rawName ?? "", xml: text.slice(token.start, end) } as VerifiedResource);
    if (verdict.kind === "unverified") inspection.unverified.push(name);
    inspection.dbSummary.push({ name, source: "context.xml", target: "target" in verdict ? verdict.target : UNVERIFIED_TARGET });
  }
  return { resources, ...inspection };
}

function inspectSfw(bytes: Uint8Array, lists: DbLists): Inspection & { connections: JndiConnections } {
  const inspection: Inspection = { dbSummary: [], violations: [], unverified: [], hosts: [] };
  const jndi: { id: string; isDefault: boolean }[] = [];
  const parents: string[] = [];
  /** 연결 정의 밖에서 본 JDBC URL. 운영 지문과 같으면 막고, 아니면 판정 불가로 경고한다. */
  const loose = (name: string, texts: string[]) => {
    inspection.hosts.push(...hostsIn(texts));
    if (pointsAtProd(texts, lists)) {
      inspection.violations.push({ code: "PROD_DB_BLOCKED", name, source: "sfw_conf.xml", reason: "운영 DB 접속과 같은 대상" });
      return;
    }
    inspection.unverified.push(name);
    inspection.dbSummary.push({ name, source: "sfw_conf.xml", target: UNVERIFIED_TARGET });
  };

  for (const token of tokenizeXml(decodeXml(bytes))) {
    if (token.kind === "end") {
      parents.pop();
      continue;
    }
    if (token.kind === "text") {
      if (/jdbc:/i.test(token.text)) loose("(본문)", [token.text]);
      continue;
    }
    const attributes = attributeMap(token.attributes);
    const texts = [...attributes.values()];
    const isConnection = token.name === "conn";
    const isDirect = isConnection && (parents.includes("ud_connections") || attributes.has("url"));
    if (isDirect) {
      const name = displayName(attributes.get("id"), lists, texts);
      inspection.hosts.push(...hostsIn(texts));
      const verdict = classify({ attributes, texts, shapeProblem: null, resourceName: null }, lists);
      if (verdict.kind === "PROD_DB_BLOCKED" || verdict.kind === "URL_UNRECOGNIZED") {
        inspection.violations.push({ code: verdict.kind, name, source: "sfw_conf.xml", reason: verdict.reason });
      } else {
        if (verdict.kind === "unverified") inspection.unverified.push(name);
        inspection.dbSummary.push({ name, source: "sfw_conf.xml", target: "target" in verdict ? verdict.target : UNVERIFIED_TARGET });
      }
    } else if (texts.some((value) => /jdbc:/i.test(value))) {
      loose(displayName(attributes.get("id"), lists, texts), texts);
    } else if (isConnection && parents.includes("ws_connections")) {
      const id = attributes.get("id");
      if (id !== undefined) jndi.push({ id, isDefault: attributes.get("default") === "true" });
    }
    if (!token.selfClosing) parents.push(token.name);
  }

  const primary = jndi.find((connection) => connection.isDefault)?.id ?? DEFAULT_PRIMARY;
  const secondary = jndi.map((connection) => connection.id).filter((id) => id !== primary);
  return { ...inspection, connections: { primary, secondary } };
}

export function inspectSfwConf(bytes: Uint8Array, lists: DbLists = DEV_ONLY()): VerifiedSfwConf {
  throwIfBlocked(inspectSfw(bytes, lists).violations);
  return { bytes } as VerifiedSfwConf;
}

export interface GuardInput {
  contextXml: Uint8Array;
  sfwConfXml: Uint8Array;
  lists: DbLists;
}

const unverifiedWarning = (source: DbSource, name: string) =>
  `${source}의 ${name}은(는) 접속 형식을 판정할 수 없어 운영 DB 목록과 같은지 확인하지 못했습니다. 개발 DB로 보고 띄웁니다.`;

export function guardDatabases({ contextXml, sfwConfXml, lists }: GuardInput): GuardReport {
  const context = inspectContext(contextXml, lists);
  const sfw = inspectSfw(sfwConfXml, lists);
  throwIfBlocked([...context.violations, ...sfw.violations]);
  const dbSummary = [...context.dbSummary, ...sfw.dbSummary];
  const dbMode: DbMode = dbSummary.some(({ target }) => target.startsWith("PROD ")) ? "prod" : "dev";

  const { primary, secondary } = sfw.connections;
  const defined = new Set(context.resources.map((resource) => resource.name));
  if (!defined.has(primary)) {
    throw new OtrError("DEFAULT_JNDI_MISSING", `context.xml에 기본 JNDI ${displayName(primary, lists)} Resource가 없습니다.`);
  }
  const missing = secondary.filter((id) => !defined.has(id));
  const unverified = [
    ...context.unverified.map((name) => ({ source: "context.xml" as const, name })),
    ...sfw.unverified.map((name) => ({ source: "sfw_conf.xml" as const, name })),
  ];
  return {
    resources: context.resources,
    sfwConf: { bytes: sfwConfXml } as VerifiedSfwConf,
    dbSummary,
    dbMode,
    connections: sfw.connections,
    warnings: missing.map((id) => `보조 JNDI ${displayName(id, lists)}의 Resource가 context.xml에 없습니다.`),
    cautions: unverified.map(({ source, name }) => unverifiedWarning(source, name)),
    notices: [
      ...missing.map((id) => ({ code: "SECONDARY_JNDI_MISSING" as const, name: displayName(id, lists) })),
      ...unverified.map(({ source, name }) => ({ code: "DB_UNVERIFIED" as const, name, source })),
    ],
    hosts: [...new Set([...context.hosts, ...sfw.hosts])],
  };
}

/** context.xml의 Resource 이름(가린 값). 판정과 상관없이 읽히는 만큼 모은다(운영 기동 확인 화면용). */
export function contextResourceNames(bytes: Uint8Array, lists: DbLists): string[] {
  try {
    const tokens = tokenizeXml(decodeXml(bytes));
    return tokens.flatMap((token, index) => {
      if (token.kind !== "start" || token.name !== "Resource") return [];
      const name = token.attributes.find((attribute) => attribute.name === "name")?.value;
      return name === undefined ? [] : [displayName(name, lists, textsBetween(tokens, index, closingIndex(tokens, index)))];
    });
  } catch {
    return [];
  }
}

/** 메인 checkout 등 다른 위치로 폴백하지 않는다. 무엇에 붙는지 사용자가 알 수 없게 되기 때문이다. */
export function resolveContextXml(workspacePath: string, explicitPath: string | null): string {
  const file = explicitPath ?? path.join(workspacePath, "src", "main", "webapp", "META-INF", "context.xml");
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new OtrError(
      "CONTEXT_XML_MISSING",
      "context.xml이 없습니다. 개발 DB 접속 정보가 든 파일을 워크트리의 src/main/webapp/META-INF/context.xml에 두거나 --context-xml로 지정하세요.",
      { path: file },
    );
  }
  return file;
}
