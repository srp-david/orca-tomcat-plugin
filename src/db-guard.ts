import fs from "node:fs";
import path from "node:path";
import type { DbSource, DbTarget } from "../plugin/src/contract.ts";
import type { AllowedDevDatabase } from "./config.ts";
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
  connections: JndiConnections;
  warnings: string[];
}

export interface JndiConnections {
  primary: string;
  secondary: string[];
}

type BlockCode = "PROD_DB_BLOCKED" | "URL_UNRECOGNIZED";
type Verdict = { kind: "dev"; target: string } | { kind: BlockCode; reason: string };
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

function displayName(name: string | undefined): string {
  return name !== undefined && /^[A-Za-z][\w/-]{0,63}$/.test(name) ? name : "(이름 확인 불가)";
}

function classify(attributes: Map<string, string>, allowed: AllowedDevDatabase[]): Verdict {
  const unknown = (reason: string): Verdict => ({ kind: "URL_UNRECOGNIZED", reason });
  if ([...attributes.keys()].some((name) => !HARMLESS_ATTRIBUTES.has(name))) {
    return unknown("접속 대상을 바꿀 수 있는 속성");
  }
  const match = ORACLE_SID_URL.exec(attributes.get("url") ?? "");
  if (!match) return unknown("host:port:SID 형식의 Oracle URL이 아님");
  const driver = attributes.get("driverClassName");
  if (driver !== undefined && !ORACLE_DRIVERS.has(driver)) return unknown("알 수 없는 JDBC 드라이버");

  const [, host, port, sid] = match;
  const entry = allowed.find(
    (candidate) =>
      candidate.host.toLowerCase() === host!.toLowerCase() &&
      candidate.port === Number(port) &&
      candidate.sid.toLowerCase() === sid!.toLowerCase(),
  );
  return entry
    ? { kind: "dev", target: `DEV ***:${entry.port}/${entry.sid.toLowerCase()}` }
    : { kind: "PROD_DB_BLOCKED", reason: "DEV 화이트리스트 밖의 Oracle 접속" };
}

function throwIfBlocked(violations: Violation[]): void {
  if (violations.length === 0) return;
  const code: BlockCode = violations.some((violation) => violation.code === "PROD_DB_BLOCKED")
    ? "PROD_DB_BLOCKED"
    : "URL_UNRECOGNIZED";
  const message =
    code === "PROD_DB_BLOCKED"
      ? "DEV 화이트리스트에 없는 DB 접속이 있어 기동을 막았습니다."
      : "대상을 판정할 수 없는 DB 접속이 있어 기동을 막았습니다.";
  throw new OtrError(code, message, { violations });
}

function inspectContext(bytes: Uint8Array, allowed: AllowedDevDatabase[]) {
  const text = decodeXml(bytes);
  const tokens = tokenizeXml(text);
  const root = tokens[0] as Extract<XmlToken, { kind: "start" }>;
  if (root.name !== "Context") throw new OtrError("XML_REJECTED", "context.xml의 루트 요소가 Context가 아닙니다.");

  const resources: VerifiedResource[] = [];
  const dbSummary: DbTarget[] = [];
  const violations: Violation[] = [];
  const block = (code: BlockCode, name: string | undefined, reason: string) =>
    violations.push({ code, name: displayName(name), source: "context.xml", reason });

  tokens.forEach((token, index) => {
    if (token.kind !== "start") return;
    if (token.name === "ResourceLink") {
      block("URL_UNRECOGNIZED", attributeMap(token.attributes).get("name"), "ResourceLink는 대상을 확인할 수 없음");
      return;
    }
    if (token.name !== "Resource") return;

    const attributes = attributeMap(token.attributes);
    const name = attributes.get("name");
    if (attributes.get("type") !== "javax.sql.DataSource" || attributes.get("driverClassName") === undefined) {
      block("URL_UNRECOGNIZED", name, "JDBC DataSource 정의가 아님");
      return;
    }
    let end = token.end;
    if (!token.selfClosing) {
      const closing = tokens.slice(index + 1).find((next) => next.kind !== "text" || next.text.trim() !== "");
      if (closing?.kind !== "end") {
        block("URL_UNRECOGNIZED", name, "하위 요소가 있는 Resource");
        return;
      }
      end = closing.end;
    }
    const verdict = classify(attributes, allowed);
    if (verdict.kind !== "dev" || name === undefined) {
      block(verdict.kind === "dev" ? "URL_UNRECOGNIZED" : verdict.kind, name, verdict.kind === "dev" ? "이름 없음" : verdict.reason);
      return;
    }
    resources.push({ name, xml: text.slice(token.start, end) } as VerifiedResource);
    dbSummary.push({ name: displayName(name), source: "context.xml", target: verdict.target });
  });
  return { resources, dbSummary, violations };
}

function inspectSfw(bytes: Uint8Array, allowed: AllowedDevDatabase[]): SfwInspection {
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
      const name = displayName(attributes.get("id"));
      const verdict = classify(attributes, allowed);
      if (verdict.kind === "dev") dbSummary.push({ name, source: "sfw_conf.xml", target: verdict.target });
      else violations.push({ code: verdict.kind, name, source: "sfw_conf.xml", reason: verdict.reason });
    } else if ([...attributes.values()].some((value) => /jdbc:/i.test(value))) {
      violations.push({
        code: "URL_UNRECOGNIZED",
        name: displayName(attributes.get("id")),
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

export function inspectSfwConf(bytes: Uint8Array, allowed: AllowedDevDatabase[]): VerifiedSfwConf {
  throwIfBlocked(inspectSfw(bytes, allowed).violations);
  return { bytes } as VerifiedSfwConf;
}

export interface GuardInput {
  contextXml: Uint8Array;
  sfwConfXml: Uint8Array;
  allowed: AllowedDevDatabase[];
}

export function guardDatabases({ contextXml, sfwConfXml, allowed }: GuardInput): GuardReport {
  const context = inspectContext(contextXml, allowed);
  const sfw = inspectSfw(sfwConfXml, allowed);
  throwIfBlocked([...context.violations, ...sfw.violations]);

  const { primary, secondary } = sfw.connections;
  const defined = new Set(context.resources.map((resource) => resource.name));
  if (!defined.has(primary)) {
    throw new OtrError("DEFAULT_JNDI_MISSING", `context.xml에 기본 JNDI ${displayName(primary)} Resource가 없습니다.`);
  }
  const missing = secondary.filter((id) => !defined.has(id));
  return {
    resources: context.resources,
    sfwConf: { bytes: sfwConfXml } as VerifiedSfwConf,
    dbSummary: [...context.dbSummary, ...sfw.dbSummary],
    connections: sfw.connections,
    warnings: missing.map((id) => `보조 JNDI ${displayName(id)}의 Resource가 context.xml에 없습니다.`),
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
