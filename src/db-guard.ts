import fs from "node:fs";
import path from "node:path";
import type { DbMode, DbNotice, DbSource, DbTarget } from "../plugin/src/contract.ts";
import { databaseFingerprint, type AllowedDatabase } from "./config.ts";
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
  /** 운영 목록과 일치한 접속이 있으면 prod. 개발·운영이 섞이면 이 보고서를 만들지 않고 막는다. */
  dbMode: DbMode;
  connections: JndiConnections;
  warnings: string[];
  /** warnings 가운데 패널에 구조로 보일 것(보조 JNDI Resource 없음). 이름은 가린 값이다. */
  notices: DbNotice[];
}

export interface JndiConnections {
  primary: string;
  secondary: string[];
}

type BlockCode = "PROD_DB_BLOCKED" | "URL_UNRECOGNIZED";
type Verdict = { kind: DbMode; target: string } | { kind: BlockCode; reason: string };

/**
 * 운영 목록(prod)은 플러그인이 넘긴 값만 담기고, allowProd는 이번 실행의 --allow-prod다.
 * 둘 중 하나라도 없으면 운영 목록과 일치한 접속도 PROD_DB_BLOCKED다.
 */
export interface DbLists {
  dev: AllowedDatabase[];
  prod: AllowedDatabase[];
  allowProd: boolean;
  /** 플러그인이 넘긴 운영 목록 지문. 맞으면 개발 목록에 있어도 운영 허용 없이는 막는다. */
  prodFingerprints: ReadonlySet<string>;
}

export const DEV_ONLY = (dev: AllowedDatabase[], prodFingerprints: ReadonlySet<string> = new Set()): DbLists => ({
  dev,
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

interface SfwInspection {
  dbSummary: DbTarget[];
  violations: Violation[];
  connections: JndiConnections;
}

const DEFAULT_PRIMARY = "HYPERTEXERP";
const ORACLE_SID_URL = /^jdbc:oracle:thin:@([A-Za-z0-9._-]+):(\d{1,5}):([A-Za-z0-9_$#]+)$/i;
const ORACLE_DRIVERS = new Set(["oracle.jdbc.OracleDriver", "oracle.jdbc.driver.OracleDriver"]);

// 풀 크기·검증 주기처럼 접속 대상을 바꾸지 못하는 속성만 허용한다.
// factory, connectionProperties 등은 url과 다른 곳으로 붙일 수 있다.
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

/** 접속 정의의 속성 값에 든 호스트. 목록에 없는 호스트(지문으로만 아는 운영 대상 등)도 이름에서 가리려고 모은다. */
function hostsIn(attributes: Map<string, string> | undefined): string[] {
  if (attributes === undefined) return [];
  return [...attributes.values()].flatMap((value) => [...value.matchAll(/@(?:\/\/)?([A-Za-z0-9._-]+)/g)].map((match) => match[1]!));
}

/**
 * state.json과 출력에 남는 이름·SID에 들어 있으면 그 필드를 통째로 가릴 값.
 * 목록의 호스트, 이 접속 정의의 호스트, 운영 계정·비밀번호다. 패널 요약(plugin/src/db-lines.ts)과 같은 규칙이다.
 */
function sensitiveValues({ dev, prod }: DbLists, attributes?: Map<string, string>): string[] {
  const credentials = prod.flatMap((entry) => {
    const { username, password } = entry as Partial<{ username: string; password: string }>;
    return [username, password].filter((value): value is string => typeof value === "string");
  });
  return [...[...dev, ...prod].map(({ host }) => host), ...hostsIn(attributes), ...credentials]
    .filter((value) => value !== "")
    .map((value) => value.toLowerCase());
}

/** 대소문자 무시 부분 문자열로 본다. 호스트에 업무용 접두·접미사가 붙은 이름(Dept-호스트 등)도 남기지 않는다. */
function containsSensitive(value: string, sensitive: readonly string[]): boolean {
  const lower = value.toLowerCase();
  return sensitive.some((secret) => lower.includes(secret));
}

/** state.json과 출력에 남는 이름이다. 호스트·운영 계정·비밀번호가 들어 있으면 통째로 가린다. */
function displayName(name: string | undefined, lists: DbLists, attributes?: Map<string, string>): string {
  if (name === undefined || !/^[A-Za-z][\w/-]{0,63}$/.test(name)) return "(이름 확인 불가)";
  return containsSensitive(name, sensitiveValues(lists, attributes)) ? "***" : name;
}

function classify(attributes: Map<string, string>, { dev, prod, allowProd, prodFingerprints }: DbLists): Verdict {
  const unknown = (reason: string): Verdict => ({ kind: "URL_UNRECOGNIZED", reason });
  if ([...attributes.keys()].some((name) => !HARMLESS_ATTRIBUTES.has(name))) {
    return unknown("접속 대상을 바꿀 수 있는 속성");
  }
  const match = ORACLE_SID_URL.exec(attributes.get("url") ?? "");
  if (!match) return unknown("host:port:SID 형식의 Oracle URL이 아님");
  const driver = attributes.get("driverClassName");
  if (driver !== undefined && !ORACLE_DRIVERS.has(driver)) return unknown("알 수 없는 JDBC 드라이버");

  const [, host, port, sid] = match;
  const same = (candidate: AllowedDatabase) =>
    candidate.host.toLowerCase() === host!.toLowerCase() &&
    candidate.port === Number(port) &&
    candidate.sid.toLowerCase() === sid!.toLowerCase();
  // SID에 호스트·운영 계정·비밀번호가 들어 있으면 SID째 가린다. 이 요약은 state.json에 남는다.
  const lists = { dev, prod, allowProd, prodFingerprints };
  const shownSid = containsSensitive(sid!, sensitiveValues(lists, attributes)) ? "***" : sid!.toLowerCase();
  const target = `***:${Number(port)}/${shownSid}`;
  // 두 목록에 다 있으면 운영으로 본다. 운영 허용 없이 개발로 통과시키지 않는다.
  if (prod.some(same)) {
    return allowProd
      ? { kind: "prod", target: `PROD ${target}` }
      : { kind: "PROD_DB_BLOCKED", reason: "운영 DB 목록의 접속(이번 실행에 운영 허용 없음)" };
  }
  // 일반 실행에는 운영 목록 원문이 없다. 지문이 맞으면 개발 목록에 있어도 운영 대상이다.
  if (prodFingerprints.has(databaseFingerprint({ host: host!, port: Number(port), sid: sid! }))) {
    return { kind: "PROD_DB_BLOCKED", reason: "운영 DB 목록의 접속(이번 실행에 운영 허용 없음)" };
  }
  return dev.some(same)
    ? { kind: "dev", target: `DEV ${target}` }
    : { kind: "PROD_DB_BLOCKED", reason: "DEV 화이트리스트 밖의 Oracle 접속" };
}

const modeOf = ({ target }: DbTarget): DbMode => (target.startsWith("PROD ") ? "prod" : "dev");

/** 한 기동에서 개발·운영 접속이 섞이면 막는다. 운영 화면 안에서 개발 데이터가 함께 보이면 무엇을 확인했는지 알 수 없다. */
function modeOrThrow(dbSummary: DbTarget[]): DbMode {
  const modes = new Set(dbSummary.map(modeOf));
  if (modes.size > 1) {
    throw new OtrError("MIXED_DB_BLOCKED", "개발 DB와 운영 DB 접속이 한 기동에 섞여 있어 막았습니다. 한쪽으로만 맞추세요.", {
      dev: dbSummary.filter((entry) => modeOf(entry) === "dev").length,
      prod: dbSummary.filter((entry) => modeOf(entry) === "prod").length,
    });
  }
  return modes.has("prod") ? "prod" : "dev";
}

function throwIfBlocked(violations: Violation[]): void {
  if (violations.length === 0) return;
  const code: BlockCode = violations.some((violation) => violation.code === "PROD_DB_BLOCKED")
    ? "PROD_DB_BLOCKED"
    : "URL_UNRECOGNIZED";
  const message =
    code === "PROD_DB_BLOCKED"
      ? "DEV 화이트리스트에 없거나 운영 허용 없이 운영 DB 목록과 일치한 접속이 있어 기동을 막았습니다."
      : "대상을 판정할 수 없는 DB 접속이 있어 기동을 막았습니다.";
  throw new OtrError(code, message, { violations });
}

function inspectContext(bytes: Uint8Array, lists: DbLists) {
  const text = decodeXml(bytes);
  const tokens = tokenizeXml(text);
  const root = tokens[0] as Extract<XmlToken, { kind: "start" }>;
  if (root.name !== "Context") throw new OtrError("XML_REJECTED", "context.xml의 루트 요소가 Context가 아닙니다.");

  const resources: VerifiedResource[] = [];
  const dbSummary: DbTarget[] = [];
  const violations: Violation[] = [];
  const block = (code: BlockCode, name: string | undefined, reason: string, attributes?: Map<string, string>) =>
    violations.push({ code, name: displayName(name, lists, attributes), source: "context.xml", reason });

  tokens.forEach((token, index) => {
    if (token.kind !== "start") return;
    if (token.name === "ResourceLink") {
      const link = attributeMap(token.attributes);
      block("URL_UNRECOGNIZED", link.get("name"), "ResourceLink는 대상을 확인할 수 없음", link);
      return;
    }
    if (token.name !== "Resource") return;

    const attributes = attributeMap(token.attributes);
    const name = attributes.get("name");
    if (attributes.get("type") !== "javax.sql.DataSource" || attributes.get("driverClassName") === undefined) {
      block("URL_UNRECOGNIZED", name, "JDBC DataSource 정의가 아님", attributes);
      return;
    }
    let end = token.end;
    if (!token.selfClosing) {
      const closing = tokens.slice(index + 1).find((next) => next.kind !== "text" || next.text.trim() !== "");
      if (closing?.kind !== "end") {
        block("URL_UNRECOGNIZED", name, "하위 요소가 있는 Resource", attributes);
        return;
      }
      end = closing.end;
    }
    const verdict = classify(attributes, lists);
    if (!("target" in verdict)) {
      block(verdict.kind, name, verdict.reason, attributes);
      return;
    }
    if (name === undefined) {
      block("URL_UNRECOGNIZED", name, "이름 없음", attributes);
      return;
    }
    resources.push({ name, xml: text.slice(token.start, end) } as VerifiedResource);
    dbSummary.push({ name: displayName(name, lists, attributes), source: "context.xml", target: verdict.target });
  });
  return { resources, dbSummary, violations };
}

function inspectSfw(bytes: Uint8Array, lists: DbLists): SfwInspection {
  const dbSummary: DbTarget[] = [];
  const violations: Violation[] = [];
  const jndi: { id: string; isDefault: boolean }[] = [];
  const parents: string[] = [];

  for (const token of tokenizeXml(decodeXml(bytes))) {
    if (token.kind === "end") {
      parents.pop();
      continue;
    }
    if (token.kind === "text") {
      if (/jdbc:/i.test(token.text)) {
        violations.push({
          code: "URL_UNRECOGNIZED",
          name: "(본문)",
          source: "sfw_conf.xml",
          reason: "연결 정의 밖의 JDBC URL",
        });
      }
      continue;
    }
    const attributes = attributeMap(token.attributes);
    const isConnection = token.name === "conn";
    const isDirect = isConnection && (parents.includes("ud_connections") || attributes.has("url"));
    if (isDirect) {
      const name = displayName(attributes.get("id"), lists, attributes);
      const verdict = classify(attributes, lists);
      if ("target" in verdict) dbSummary.push({ name, source: "sfw_conf.xml", target: verdict.target });
      else violations.push({ code: verdict.kind, name, source: "sfw_conf.xml", reason: verdict.reason });
    } else if ([...attributes.values()].some((value) => /jdbc:/i.test(value))) {
      violations.push({
        code: "URL_UNRECOGNIZED",
        name: displayName(attributes.get("id"), lists, attributes),
        source: "sfw_conf.xml",
        reason: "연결 정의 밖의 JDBC URL",
      });
    } else if (isConnection && parents.includes("ws_connections")) {
      const id = attributes.get("id");
      if (id !== undefined) jndi.push({ id, isDefault: attributes.get("default") === "true" });
    }
    if (!token.selfClosing) parents.push(token.name);
  }

  const primary = jndi.find((connection) => connection.isDefault)?.id ?? DEFAULT_PRIMARY;
  const secondary = jndi.map((connection) => connection.id).filter((id) => id !== primary);
  return { dbSummary, violations, connections: { primary, secondary } };
}

export function inspectSfwConf(bytes: Uint8Array, lists: DbLists): VerifiedSfwConf {
  const { violations, dbSummary } = inspectSfw(bytes, lists);
  throwIfBlocked(violations);
  modeOrThrow(dbSummary);
  return { bytes } as VerifiedSfwConf;
}

export interface GuardInput {
  contextXml: Uint8Array;
  sfwConfXml: Uint8Array;
  lists: DbLists;
}

export function guardDatabases({ contextXml, sfwConfXml, lists }: GuardInput): GuardReport {
  const context = inspectContext(contextXml, lists);
  const sfw = inspectSfw(sfwConfXml, lists);
  throwIfBlocked([...context.violations, ...sfw.violations]);
  const dbSummary = [...context.dbSummary, ...sfw.dbSummary];
  const dbMode = modeOrThrow(dbSummary);

  const { primary, secondary } = sfw.connections;
  const defined = new Set(context.resources.map((resource) => resource.name));
  if (!defined.has(primary)) {
    throw new OtrError("DEFAULT_JNDI_MISSING", `context.xml에 기본 JNDI ${displayName(primary, lists)} Resource가 없습니다.`);
  }
  const missing = secondary.filter((id) => !defined.has(id));
  return {
    resources: context.resources,
    sfwConf: { bytes: sfwConfXml } as VerifiedSfwConf,
    dbSummary,
    dbMode,
    connections: sfw.connections,
    warnings: missing.map((id) => `보조 JNDI ${displayName(id, lists)}의 Resource가 context.xml에 없습니다.`),
    notices: missing.map((id) => ({ code: "SECONDARY_JNDI_MISSING", name: displayName(id, lists) })),
  };
}

/** 메인 checkout 등 다른 위치로 폴백하지 않는다. 무엇에 붙는지 사용자가 알 수 없게 되기 때문이다. */
export function resolveContextXml(workspacePath: string, explicitPath: string | null): string {
  const file = explicitPath ?? path.join(workspacePath, "src", "main", "webapp", "META-INF", "context.xml");
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new OtrError(
      "CONTEXT_XML_MISSING",
      "context.xml이 없습니다. DEV 접속 정보가 든 파일을 워크트리의 src/main/webapp/META-INF/context.xml에 두거나 --context-xml로 지정하세요.",
      { path: file },
    );
  }
  return file;
}
