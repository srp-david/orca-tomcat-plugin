import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { UNVERIFIED_TARGET } from "../plugin/src/contract.ts";
import { databaseFingerprint } from "../src/config.ts";
import {
  contextResourceNames,
  DEV_ONLY,
  guardDatabases,
  inspectSfwConf,
  resolveContextXml,
  type DatabaseTarget,
  type DbLists,
} from "../src/db-guard.ts";
import { OtrError } from "../src/errors.ts";
import { analyzeLogs } from "../src/health.ts";
import { redact, redactEnvelope, setSecretValues } from "../src/redact.ts";
import { prodFingerprints } from "../plugin/src/db-lines.ts";

const DEV_HOST = "192.0.2.10";
const PROD_HOST = "198.51.100.20";
const PROD_DNS = "prod-db.fake.example";
const PROD3_HOST = "prod3.fake.example";
const PASSWORD = "fake-password";
const PROD_FP = databaseFingerprint({ host: PROD_HOST, port: 1521, sid: "PROD1" });
const DNS_FP = databaseFingerprint({ host: PROD_DNS, port: 1521, sid: "PRD" });
/** 일반(개발) 기동: 모든 프로젝트 운영 접속의 지문만 안다. */
const allowed: DbLists = DEV_ONLY(new Set([PROD_FP, DNS_FP]));
const NONE: ReadonlySet<string> = new Set();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "otr-guard-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const DEV_URL = `jdbc:oracle:thin:@${DEV_HOST}:1521:DEV`;
const PROD_URL = `jdbc:oracle:thin:@${PROD_HOST}:1521:PROD1`;

function resource(name: string, url: string, extra = ""): string {
  return `<Resource name="${name}" auth="Container" type="javax.sql.DataSource"
      driverClassName="oracle.jdbc.OracleDriver" url="${url}"
      username="fake-user" password="${PASSWORD}" maxActive="20" maxIdle="10" maxWait="-1"${extra}/>`;
}
const context = (...body: string[]) => `<Context reloadable="true">\n${body.join("\n")}\n</Context>`;

const WS_CONNECTIONS = `<ws_connections>
  <conn id="HYPERTEXERP" type="ORACLE" default="true"/>
  <conn id="FACTORY" type="ORACLE"/>
</ws_connections>`;
const sfw = (body = "") => `<?xml version="1.0" encoding="utf-8"?>
<config>
  <variables>
    <variable id="SERVER_TYPE" type="SERVER"><![CDATA[DEV]]></variable><!-- PROD OR DEV do not delete -->
    <variable id="UPLOAD_DIR" type="USER"><![CDATA[\${app.root}/upload]]></variable>
  </variables>
  ${WS_CONNECTIONS}
  ${body}
</config>`;

function guard(contextXml: string, sfwConfXml = sfw()) {
  return guardDatabases({ contextXml: Buffer.from(contextXml), sfwConfXml: Buffer.from(sfwConfXml), lists: allowed });
}

const guardWith = (lists: DbLists, contextXml: string, sfwConfXml = sfw()) =>
  guardDatabases({ contextXml: Buffer.from(contextXml), sfwConfXml: Buffer.from(sfwConfXml), lists });

function blockedWith(code: string, run: () => unknown): OtrError {
  let caught: unknown;
  assert.throws(run, (error) => {
    caught = error;
    return error instanceof OtrError && error.code === code;
  }, `기대한 코드: ${code}`);
  return caught as OtrError;
}

const bothDev = context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", `jdbc:oracle:thin:@${DEV_HOST}:1521:dev`));

test("운영 지문과 다른 Oracle SID 접속은 개발로 판정하고 요약을 가린다(개발 목록 없이)", () => {
  const report = guard(bothDev);
  assert.equal(report.dbMode, "dev");
  assert.deepEqual(report.dbSummary, [
    { name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" },
    { name: "FACTORY", source: "context.xml", target: "DEV ***:1521/dev" },
  ]);
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(report.cautions, []);
  assert.ok(report.hosts.includes(DEV_HOST), "개발 호스트도 그 기동의 로그에서 가리려고 모은다");
});

test("검사한 <Resource> 바이트를 그대로 넘기고 주석과 Context 속성은 넘기지 않는다", () => {
  const dev = resource("HYPERTEXERP", DEV_URL);
  const report = guard(
    context(
      `<!-- REAL DB\n${resource("HYPERTEXERP", PROD_URL)} -->`,
      dev,
      `<!--     ${resource("FACTORY", `jdbc:oracle:thin:@${PROD_HOST}:1521:prod2`)}-->`,
      resource("FACTORY", DEV_URL),
    ),
  );
  assert.equal(report.resources.length, 2);
  assert.equal(report.resources[0]!.xml, dev);
  assert.doesNotMatch(report.resources.map((entry) => entry.xml).join(""), new RegExp(PROD_HOST.replaceAll(".", "\\.")));
});

test("주석에 개발 DB가 있어도 활성 Resource가 운영 지문과 같으면 막는다", () => {
  blockedWith("PROD_DB_BLOCKED", () =>
    guard(context(`<!-- DEV DB ${resource("HYPERTEXERP", DEV_URL)} -->`, resource("HYPERTEXERP", PROD_URL), resource("FACTORY", DEV_URL))),
  );
});

test("host·port·SID가 운영 지문과 모두 같을 때만 막고(대소문자 무시), 하나라도 다르면 개발로 띄운다", () => {
  for (const url of [PROD_URL, `jdbc:oracle:thin:@${PROD_HOST}:1521:prod1`, `jdbc:oracle:thin:@${PROD_DNS.toUpperCase()}:1521:prd`]) {
    blockedWith("PROD_DB_BLOCKED", () => guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", url))));
  }
  for (const url of [
    `jdbc:oracle:thin:@${PROD_HOST}:1521:dev`,
    `jdbc:oracle:thin:@${PROD_HOST}:1522:PROD1`,
    `jdbc:oracle:thin:@${DEV_HOST}:1521:PROD1`,
  ]) {
    const report = guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", url)));
    assert.equal(report.dbMode, "dev");
    assert.match(report.dbSummary[1]!.target, /^DEV \*\*\*:152[12]\//);
  }
});

test("이름과 관계없이 추가 Resource 하나만 운영이어도 막는다", () => {
  blockedWith("PROD_DB_BLOCKED", () => guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", DEV_URL), resource("EXTRA", PROD_URL))));
});

test("판정할 수 없는 접속은 운영 지문과 다르면 경고하고 개발로 띄운다", () => {
  for (const url of [
    "jdbc:oracle:thin:@DEVALIAS",
    `jdbc:oracle:thin:@//${DEV_HOST}:1521/dev`,
    `jdbc:oracle:thin:@${DEV_HOST}:1521/dev`,
    `jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${DEV_HOST})(PORT=1521))(CONNECT_DATA=(SID=dev)))`,
    `jdbc:oracle:thin:fake-user/${PASSWORD}@${DEV_HOST}:1521:dev`,
    `jdbc:oracle:oci:@${DEV_HOST}:1521:dev`,
    `jdbc:sqlserver://${DEV_HOST}:1433;DataBaseName=dev`,
    `jdbc:mysql://${DEV_HOST}:3306/dev`,
    "jdbc:oracle:thin:@${db.host}:1521:dev",
    `jdbc:oracle:thin:@${DEV_HOST}:1521:dev?x=1`,
    "",
  ]) {
    const extra = resource("FACTORY", url);
    const report = guard(context(resource("HYPERTEXERP", DEV_URL), extra));
    assert.equal(report.dbMode, "dev", url);
    assert.deepEqual(report.dbSummary[1], { name: "FACTORY", source: "context.xml", target: UNVERIFIED_TARGET });
    assert.deepEqual(report.notices, [{ code: "DB_UNVERIFIED", name: "FACTORY", source: "context.xml" }]);
    assert.match(report.cautions[0] ?? "", /context\.xml의 FACTORY은\(는\) 접속 형식을 판정할 수 없어/);
    assert.deepEqual(report.warnings, [], "판정 불가는 기동 결과를 degraded로 만들지 않는다");
    assert.equal(report.resources[1]!.xml, extra, "판정 불가 Resource도 그대로 넘긴다");
  }
});

test("판정할 수 없는 형식이라도 운영 지문과 같은 대상이 보이면 막는다", () => {
  for (const url of [
    `jdbc:oracle:thin:@//${PROD_HOST}:1521/PROD1`,
    `jdbc:oracle:thin:@${PROD_HOST}:1521/prod1.fake.example`,
    `jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${PROD_HOST})(PORT=1521))(CONNECT_DATA=(SID=PROD1)))`,
    `jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(HOST=${PROD_DNS})(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=prd.fake.example)))`,
    `jdbc:oracle:thin:fake-user/${PASSWORD}@${PROD_HOST}:1521:PROD1`,
    `jdbc:oracle:thin:@${PROD_HOST}:1521:PROD1?x=1`,
    `jdbc:oracle:oci:@${PROD_HOST}:1521:PROD1`,
  ]) {
    blockedWith("PROD_DB_BLOCKED", () => guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", url))));
  }
  blockedWith("PROD_DB_BLOCKED", () => guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", DEV_URL, ` connectionProperties="x=@${PROD_HOST}:1521:PROD1"`))));
  blockedWith("PROD_DB_BLOCKED", () =>
    guard(
      context(
        resource("HYPERTEXERP", DEV_URL),
        `<Resource name="FACTORY" type="javax.sql.DataSource" driverClassName="oracle.jdbc.OracleDriver"><parameter><name>url</name><value>${PROD_URL}</value></parameter></Resource>`,
      ),
    ),
  );
});

test("포트를 생략한 간이 접속·TNS 주소는 기본 포트 1521로 보고 운영 지문과 대조한다", () => {
  for (const url of [
    `jdbc:oracle:thin:@//${PROD_DNS}/PRD`,
    `jdbc:oracle:thin:@${PROD_DNS}/prd.fake.example`,
    `jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${PROD_DNS}))(CONNECT_DATA=(SID=PRD)))`,
  ]) {
    blockedWith("PROD_DB_BLOCKED", () => guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", url))));
  }
  blockedWith("PROD_DB_BLOCKED", () =>
    guard(context(resource("HYPERTEXERP", DEV_URL)), sfw(`<ud_connections><conn id="D" url="jdbc:oracle:thin:@//${PROD_DNS}/PRD"/></ud_connections>`)),
  );
  assert.equal(guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", `jdbc:oracle:thin:@//${PROD_DNS}:1522/PRD`))).dbMode, "dev");
});

test("TNS 주소는 ADDRESS마다 호스트와 포트를 짝지어, 다른 주소의 포트와 섞어 운영으로 오판하지 않는다", () => {
  const devDns = "dev-db.fake.example";
  const tns = (first: string, second: string) =>
    `jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS_LIST=(ADDRESS=(PROTOCOL=TCP)(HOST=${first}))(ADDRESS=(PROTOCOL=TCP)(HOST=${second})))(CONNECT_DATA=(SID=PRD)))`;
  const mixed = tns(`${PROD_DNS})(PORT=1522`, `${devDns})(PORT=1521`);
  assert.equal(guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", mixed))).dbMode, "dev", "운영 호스트:1522와 개발 호스트:1521은 둘 다 운영 지문이 아니다");
  const failover = tns(`${devDns})(PORT=1522`, `${PROD_DNS})(PORT=1521`);
  blockedWith("PROD_DB_BLOCKED", () => guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", failover))));
});

test("ResourceLink, DataSource가 아닌 Resource, 접속을 바꿀 수 있는 속성, 하위 요소는 경고하고 그대로 넘긴다", () => {
  for (const extra of [
    `<ResourceLink name="LINKED" global="LINKED" type="javax.sql.DataSource"/>`,
    `<Resource name="mail/Session" type="javax.mail.Session" mail.smtp.host="${DEV_HOST}"/>`,
    resource("X", DEV_URL, ` connectionProperties="a=b"`),
    resource("X", DEV_URL, ` factory="fake.Factory"`),
    resource("X", DEV_URL).replace("oracle.jdbc.OracleDriver", "fake.Driver"),
    `<Resource name="X" type="javax.sql.DataSource" driverClassName="oracle.jdbc.OracleDriver" url="${DEV_URL}"><inner/></Resource>`,
  ]) {
    const report = guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", DEV_URL), extra));
    assert.equal(report.dbSummary[2]!.target, UNVERIFIED_TARGET, extra);
    assert.equal(report.resources[2]!.xml, extra);
    assert.equal(report.notices[0]?.code, "DB_UNVERIFIED");
  }
});

test("sfw_conf.xml의 ud_connections 직접 연결과 본문의 JDBC URL도 운영 지문과 대조한다", () => {
  const conn = (url: string) => `<ud_connections><conn id="DIRECT" type="javax.sql.DataSource"
      driverClassName="oracle.jdbc.OracleDriver" url="${url}" username="fake-user" password="${PASSWORD}"/></ud_connections>`;
  blockedWith("PROD_DB_BLOCKED", () => guard(bothDev, sfw(conn(`jdbc:oracle:thin:@${PROD_HOST}:1521:prod1`))));
  blockedWith("PROD_DB_BLOCKED", () => guard(bothDev, sfw(`<variable id="X"><![CDATA[jdbc:oracle:thin:@${PROD_HOST}:1521:prod1]]></variable>`)));
  const unverified = guard(bothDev, sfw(conn(`jdbc:sqlserver://${DEV_HOST}:1433;DataBaseName=dev`)));
  assert.deepEqual(unverified.dbSummary.at(-1), { name: "DIRECT", source: "sfw_conf.xml", target: UNVERIFIED_TARGET });
  assert.deepEqual(unverified.notices, [{ code: "DB_UNVERIFIED", name: "DIRECT", source: "sfw_conf.xml" }]);
  assert.equal(guard(bothDev, sfw(`<ud_connections><conn id="DIRECT"/></ud_connections>`)).dbSummary.at(-1)?.target, UNVERIFIED_TARGET);
  const loose = guard(bothDev, sfw(`<variable id="X"><![CDATA[jdbc:oracle:thin:@${DEV_HOST}:1521:dev]]></variable>`));
  assert.deepEqual(loose.dbSummary.at(-1), { name: "(본문)", source: "sfw_conf.xml", target: UNVERIFIED_TARGET });
  assert.deepEqual(guard(bothDev, sfw(conn(DEV_URL))).dbSummary.at(-1), { name: "DIRECT", source: "sfw_conf.xml", target: "DEV ***:1521/dev" });
  guard(bothDev, sfw(`<!-- ${conn(`jdbc:oracle:thin:@${PROD_HOST}:1521:prod1`)} -->`));
});

test("CDATA 안의 주석 기호로 활성 연결을 숨길 수 없다", () => {
  const hidden = `<a><![CDATA[<!--]]></a><ud_connections><conn id="H" url="jdbc:oracle:thin:@${PROD_HOST}:1521:prod1"/></ud_connections><a><![CDATA[-->]]></a>`;
  blockedWith("PROD_DB_BLOCKED", () => guard(bothDev, sfw(hidden)));
});

test("DTD와 엔티티 선언은 거부한다", () => {
  const prologs = [
    `<!DOCTYPE Context SYSTEM "file:///c:/fake.dtd">`,
    `<!DOCTYPE Context [<!ENTITY xxe SYSTEM "file:///c:/fake.txt">]>`,
    `<!ENTITY xxe "x">`,
  ];
  for (const prolog of prologs) {
    blockedWith("XML_REJECTED", () => guard(prolog + bothDev));
    blockedWith("XML_REJECTED", () => guard(bothDev, prolog + sfw()));
  }
});

test("구조가 깨졌거나 UTF-8이 아닌 XML은 거부한다", () => {
  for (const broken of ["<Context>", "<Context><!-- </Context>", `<Context a="1" a="2"/>`, "<Context>&unknown;</Context>"]) {
    blockedWith("XML_REJECTED", () => guard(broken));
  }
  blockedWith("XML_REJECTED", () =>
    guardDatabases({ contextXml: Buffer.from(bothDev, "utf16le"), sfwConfXml: Buffer.from(sfw()), lists: allowed }),
  );
  blockedWith("XML_REJECTED", () => guard(`<?xml version="1.0" encoding="UTF-16"?>${bothDev}`));
});

test("기본 JNDI가 없으면 막고 보조 JNDI가 없으면 경고한다", () => {
  blockedWith("DEFAULT_JNDI_MISSING", () => guard(context(resource("FACTORY", DEV_URL))));
  const report = guard(context(resource("HYPERTEXERP", DEV_URL)));
  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0]!, /FACTORY/);
});

test("오류에 호스트·비밀번호·원본 URL을 싣지 않는다", () => {
  const error = blockedWith("PROD_DB_BLOCKED", () => guard(context(resource("HYPERTEXERP", PROD_URL), resource("FACTORY", "jdbc:oracle:thin:@DEVALIAS"))));
  const text = JSON.stringify({ message: error.message, details: error.details, stack: error.stack });
  for (const secret of [PROD_HOST, DEV_HOST, PASSWORD, "fake-user", "jdbc:", "DEVALIAS"]) {
    assert.ok(!text.includes(secret), secret);
  }
  assert.match(error.message, /context\.xml의 HYPERTEXERP이\(가\) 운영 DB 접속과 같아/, "무엇·어디·어떻게를 보인다");
});

test("배포된 sfw_conf.xml만 다시 검사할 수 있다", () => {
  assert.doesNotThrow(() => inspectSfwConf(Buffer.from(sfw()), allowed));
  blockedWith("PROD_DB_BLOCKED", () =>
    inspectSfwConf(Buffer.from(sfw(`<ud_connections><conn id="D" url="jdbc:oracle:thin:@${PROD_HOST}:1521:prod1"/></ud_connections>`)), allowed),
  );
});

test("워크트리에 context.xml이 없으면 다른 checkout을 찾지 않고 막는다", () => {
  const main = path.join(tmp, "main");
  const worktree = path.join(tmp, "worktree");
  fs.mkdirSync(path.join(main, "src/main/webapp/META-INF"), { recursive: true });
  fs.writeFileSync(path.join(main, "src/main/webapp/META-INF/context.xml"), bothDev);
  fs.mkdirSync(path.join(worktree, "src/main/webapp/META-INF"), { recursive: true });
  fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${main}/.git/worktrees/worktree`);
  blockedWith("CONTEXT_XML_MISSING", () => resolveContextXml(worktree, null));
  blockedWith("CONTEXT_XML_MISSING", () => resolveContextXml(main, path.join(tmp, "none.xml")));
  assert.equal(
    resolveContextXml(main, null),
    path.join(main, "src", "main", "webapp", "META-INF", "context.xml"),
  );
});

const PROD_ENTRY: DatabaseTarget = { name: "HYPERTEXERP", host: PROD_HOST, port: 1521, sid: "PROD1" };
const prodStart = (prod: DatabaseTarget[] = [PROD_ENTRY], fingerprints: ReadonlySet<string> = new Set([PROD_FP])): DbLists => ({
  prod,
  allowProd: true,
  prodFingerprints: fingerprints,
});

test("운영 접속은 이번 실행의 운영 허용과 같은 이름·대상의 운영 접속이 함께 있을 때만 PROD로 통과한다", () => {
  const prodOnly = context(resource("HYPERTEXERP", PROD_URL));
  blockedWith("PROD_DB_BLOCKED", () => guardWith({ prod: [PROD_ENTRY], allowProd: false, prodFingerprints: NONE }, prodOnly));
  blockedWith("PROD_DB_BLOCKED", () => guardWith({ prod: [], allowProd: true, prodFingerprints: new Set([PROD_FP]) }, prodOnly));
  const report = guardWith(prodStart(), prodOnly);
  assert.equal(report.dbMode, "prod");
  assert.deepEqual(report.dbSummary, [{ name: "HYPERTEXERP", source: "context.xml", target: "PROD ***:1521/prod1" }]);
  assert.equal(guard(context(resource("HYPERTEXERP", DEV_URL))).dbMode, "dev");
});

test("운영 기동은 운영 접속에 이름이 있는 Resource만 운영이고 나머지는 개발 그대로 띄운다", () => {
  const mixed = context(resource("HYPERTEXERP", PROD_URL), resource("FACTORY", DEV_URL));
  const report = guardWith(prodStart(), mixed);
  assert.equal(report.dbMode, "prod");
  assert.deepEqual(report.dbSummary, [
    { name: "HYPERTEXERP", source: "context.xml", target: "PROD ***:1521/prod1" },
    { name: "FACTORY", source: "context.xml", target: "DEV ***:1521/dev" },
  ]);
  const viaSfw = sfw(`<ud_connections><conn id="D" url="${DEV_URL}"/></ud_connections>`);
  assert.equal(guardWith(prodStart(), context(resource("HYPERTEXERP", PROD_URL)), viaSfw).dbSummary.at(-1)?.target, "DEV ***:1521/dev");
});

test("운영 기동에서도 운영 확인 화면에 없는 Resource·연결이 운영 DB를 가리키면 막는다", () => {
  // 같은 운영 대상이지만 이름이 운영 접속에 없다(사람이 확인한 것은 HYPERTEXERP뿐).
  blockedWith("PROD_DB_BLOCKED", () => guardWith(prodStart(), context(resource("HYPERTEXERP", PROD_URL), resource("FACTORY", PROD_URL))));
  // 다른 프로젝트의 운영 DB(지문으로만 앎)
  const otherProject = databaseFingerprint({ host: PROD3_HOST, port: 1521, sid: "PROD3" });
  const other = context(resource("HYPERTEXERP", PROD_URL), resource("FACTORY", `jdbc:oracle:thin:@${PROD3_HOST}:1521:PROD3`));
  const error = blockedWith("PROD_DB_BLOCKED", () => guardWith(prodStart([PROD_ENTRY], new Set([PROD_FP, otherProject])), other));
  assert.match(JSON.stringify(error.details), /운영 확인 화면에 없는 접속/);
  blockedWith("PROD_DB_BLOCKED", () =>
    guardWith(prodStart(), context(resource("HYPERTEXERP", PROD_URL)), sfw(`<ud_connections><conn id="D" url="${PROD_URL}"/></ud_connections>`)),
  );
});

test("운영으로 바꿀 Resource가 판정할 수 없는 모양이거나 대상이 다르면 URL_UNRECOGNIZED로 막는다", () => {
  blockedWith("URL_UNRECOGNIZED", () => guardWith(prodStart(), context(resource("HYPERTEXERP", PROD_URL, ` factory="fake.Factory"`))));
  blockedWith("URL_UNRECOGNIZED", () => guardWith(prodStart(), context(resource("HYPERTEXERP", DEV_URL))));
});

test("지문으로만 막은 운영 대상의 오류에도 이름에 든 접속 호스트를 싣지 않는다", () => {
  const HOST_ONLY_IN_URL = "proddb9";
  const url = `jdbc:oracle:thin:@${HOST_ONLY_IN_URL}:1521:PROD9`;
  const fingerprint = databaseFingerprint({ host: HOST_ONLY_IN_URL, port: 1521, sid: "PROD9" });
  const error = blockedWith("PROD_DB_BLOCKED", () => guardWith(DEV_ONLY(new Set([fingerprint])), context(resource(HOST_ONLY_IN_URL, url))));
  assert.equal(JSON.stringify({ message: error.message, details: error.details }).includes(HOST_ONLY_IN_URL), false);
});

test("플러그인과 CLI의 운영 지문 규칙이 같다(호스트·SID 대소문자 무시)", () => {
  const lines = `A=Prod-DB.fake.example:1521:PROD1|fake-u|fake-p\n# 주석\nB=${PROD_HOST}:1522:prod2|fake-u|fake-p`;
  assert.equal(
    prodFingerprints([lines]),
    [
      databaseFingerprint({ host: "prod-db.fake.example", port: 1521, sid: "prod1" }),
      databaseFingerprint({ host: PROD_HOST, port: 1522, sid: "PROD2" }),
    ].join(","),
  );
  assert.equal(prodFingerprints([""]), "");
  assert.equal(prodFingerprints(["broken"]), null);
});

test("지문은 모든 프로젝트 운영 접속의 합집합이라, 다른 프로젝트의 운영 DB를 가리켜도 막는다", () => {
  const ggProd = `HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-gg-user`;
  const facProd = `HYPERTEXERP=${PROD3_HOST}:1521:PROD3|fake-fac-user`;
  const union = new Set(prodFingerprints([ggProd, facProd])!.split(","));
  assert.equal(union.size, 2);
  const facTarget = context(resource("HYPERTEXERP", `jdbc:oracle:thin:@${PROD3_HOST}:1521:PROD3`));
  blockedWith("PROD_DB_BLOCKED", () => guardWith(DEV_ONLY(union), facTarget));
  const onlyOwn = new Set(prodFingerprints([ggProd])!.split(","));
  assert.equal(guardWith(DEV_ONLY(onlyOwn), facTarget).dbMode, "dev", "자기 프로젝트 지문만 쓰면 통과해 버린다(합집합이 필요한 까닭)");
  assert.equal(prodFingerprints([ggProd, "broken"]), null, "한 프로젝트라도 형식이 틀리면 지문을 만들지 않는다");
  assert.equal(prodFingerprints([ggProd, ggProd])!.split(",").length, 1, "같은 대상은 한 번만 싣는다");
});

test("보조 JNDI Resource가 없으면 기동은 막지 않고 가린 이름으로 구조 경고를 남긴다", () => {
  const report = guard(context(resource("HYPERTEXERP", DEV_URL)));
  assert.deepEqual(report.notices, [{ code: "SECONDARY_JNDI_MISSING", name: "FACTORY" }]);
  assert.match(report.warnings[0] ?? "", /보조 JNDI FACTORY의 Resource가 context\.xml에 없습니다/);
});

test("저장·출력되는 JNDI 이름·SID에서 그 접속의 호스트와 겹치는 부분은 가린다", () => {
  const HOST_LIKE = "dbhost7";
  const url = `jdbc:oracle:thin:@${HOST_LIKE}:1521:DEV`;
  const report = guard(context(resource("HYPERTEXERP", url), resource("dbhost7", url)));
  assert.deepEqual(
    report.dbSummary.map(({ name }) => name),
    ["HYPERTEXERP", "***"],
  );
  assert.equal(JSON.stringify(report.dbSummary).includes("dbhost7"), false);
  const masked = guard(context(resource("HYPERTEXERP", `jdbc:oracle:thin:@${HOST_LIKE}:1521:${HOST_LIKE}x`)));
  assert.deepEqual(masked.dbSummary[0]?.target, "DEV ***:1521/***", "호스트를 담은 SID도 가린다");
});

test("운영 판정 오류에도 운영 호스트를 싣지 않는다", () => {
  const error = blockedWith("PROD_DB_BLOCKED", () =>
    guardWith({ prod: [PROD_ENTRY], allowProd: false, prodFingerprints: NONE }, context(resource("HYPERTEXERP", PROD_URL))),
  );
  assert.equal(JSON.stringify({ message: error.message, details: error.details }).includes(PROD_HOST), false);
});

test("context.xml의 Resource 이름은 판정이 막혀도 가린 값으로 모은다(운영 확인 화면용)", () => {
  const hostLike = "proddb9";
  const xml = context(resource("HYPERTEXERP", PROD_URL), resource("FACTORY", DEV_URL), resource(hostLike, `jdbc:oracle:thin:@${hostLike}:1521:X`));
  assert.deepEqual(contextResourceNames(Buffer.from(xml), allowed), ["HYPERTEXERP", "FACTORY", "***"]);
  assert.deepEqual(contextResourceNames(Buffer.from("<Context>"), allowed), []);
});

test("MSSQL_TEST(sfw_conf.xml)와 DUZON_ACTION(context.xml)은 개발 기동에서 출처를 담은 판정 불가 경고로 통과하고, 운영 교체 대상이면 URL_UNRECOGNIZED로 막는다", () => {
  const duzonUrl = `jdbc:sqlserver://${DEV_HOST}:1433;DatabaseName=duzon_dev`;
  const mssqlConn = `<ud_connections><conn id="MSSQL_TEST" type="MSSQL" url="jdbc:sqlserver://${DEV_HOST}:1433;DatabaseName=test_dev" username="fake-u" password="${PASSWORD}"/></ud_connections>`;
  const ctx = context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", DEV_URL), resource("DUZON_ACTION", duzonUrl));
  const report = guard(ctx, sfw(mssqlConn));
  assert.equal(report.dbMode, "dev");
  assert.deepEqual(report.notices, [
    { code: "DB_UNVERIFIED", name: "DUZON_ACTION", source: "context.xml" },
    { code: "DB_UNVERIFIED", name: "MSSQL_TEST", source: "sfw_conf.xml" },
  ]);
  assert.deepEqual(report.warnings, []);
  assert.equal(report.cautions.length, 2);
  assert.match(report.cautions[0]!, /context\.xml의 DUZON_ACTION/);
  assert.match(report.cautions[1]!, /sfw_conf\.xml의 MSSQL_TEST/);

  const prodDuzon: DatabaseTarget = { name: "DUZON_ACTION", host: PROD_HOST, port: 1521, sid: "PROD1" };
  blockedWith("URL_UNRECOGNIZED", () => guardWith(prodStart([prodDuzon]), ctx, sfw(mssqlConn)));
});

test("판정 불가 MSSQL 연결의 단일 레이블 호스트와 속성 공백·중괄호·server 별칭을 출력 가림용 hosts에 모아 이름·요약·경고·로그 발췌에서 가린다", () => {
  const sfwBody = `<ud_connections>
    <conn id="mssqlfake_TEST" url="jdbc:sqlserver://mssqlfake:1433;databaseName=test" username="fake-u" password="${PASSWORD}"/>
    <conn id="jtdsfake_DS" url="JDBC:JTDS:SQLSERVER://jtdsfake:1433/db" username="fake-u" password="${PASSWORD}"/>
    <conn id="srvfake_DS" url="jdbc:sqlserver://;serverName=srvfake;portNumber=1433;databaseName=test" username="fake-u" password="${PASSWORD}"/>
    <conn id="mssqlappfake_DS" url="jdbc:sqlserver://;applicationName=My App;serverName=mssqlappfake;databaseName=DEV" username="fake-u" password="${PASSWORD}"/>
    <conn id="mssqlbracefake_DS" url="jdbc:sqlserver://;serverName={mssqlbracefake};databaseName=DEV" username="fake-u" password="${PASSWORD}"/>
    <conn id="mssqlaliasfake_DS" url="jdbc:sqlserver://;applicationName={a;b};server={mssqlaliasfake\\INST:1433};databaseName=DEV" username="fake-u" password="${PASSWORD}"/>
    <conn id="mssqlescapefake_DS" url="jdbc:sqlserver://;applicationName={a}};b};serverName=mssqlescapefake;databaseName=DEV" username="fake-u" password="${PASSWORD}"/>
    <conn id="LOCAL_MSSQL" url="jdbc:sqlserver://localhost:1433;databaseName=local" username="fake-u" password="${PASSWORD}"/>
  </ud_connections>`;
  const report = guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", DEV_URL)), sfw(sfwBody));
  assert.equal(report.dbMode, "dev");
  const expectedHosts = ["mssqlfake", "jtdsfake", "srvfake", "mssqlappfake", "mssqlbracefake", "mssqlaliasfake", "mssqlescapefake"];
  for (const host of expectedHosts) {
    assert.ok(report.hosts.includes(host), `${host} in ${report.hosts.join(",")}`);
  }
  assert.equal(report.hosts.includes("localhost"), false);
  assert.deepEqual(report.notices, [
    ...expectedHosts.map(() => ({ code: "DB_UNVERIFIED" as const, name: "***", source: "sfw_conf.xml" as const })),
    { code: "DB_UNVERIFIED", name: "LOCAL_MSSQL", source: "sfw_conf.xml" },
  ]);
  const sfwSummary = report.dbSummary.filter(({ source }) => source === "sfw_conf.xml");
  assert.deepEqual(
    sfwSummary.map(({ name }) => name),
    [...expectedHosts.map(() => "***"), "LOCAL_MSSQL"],
  );
  for (const host of expectedHosts) {
    assert.equal(JSON.stringify(report.dbSummary).toLowerCase().includes(host), false, host);
    assert.equal(JSON.stringify(report.notices).toLowerCase().includes(host), false, host);
    assert.equal(report.cautions.join("\n").toLowerCase().includes(host), false, host);
    assert.equal(redact(`failed connecting to ${host}`, report.hosts), "failed connecting to ***");
    const logFindings = analyzeLogs(`ERROR: FRAMEWORK LOADING PROCESS ${host}`, report.connections, report.hosts, "erp-dcode");
    assert.equal(logFindings.fatal?.code, "CONTEXT_FAILED");
    assert.equal(logFindings.fatal?.message.toLowerCase().includes(host), false);
  }
});

test("redactEnvelope은 호스트·비밀과 겹쳐도 dbNotices.source와 RENDER_FAILED 구조 필드를 보존한다", () => {
  setSecretValues(["WORK_DIR", "config"]);
  try {
    const okEnvelope = redactEnvelope(
      {
        schemaVersion: 1,
        ok: true,
        command: "doctor",
        data: {
          dbNotices: [
            { code: "DB_UNVERIFIED", name: "MSSQL_TEST", source: "sfw_conf.xml" },
            { code: "DB_UNVERIFIED", name: "DUZON_ACTION", source: "context.xml" },
          ],
        },
      },
      ["context", "sfw_conf", "config", "WORK_DIR"],
    );
    assert.deepEqual(okEnvelope.data.dbNotices, [
      { code: "DB_UNVERIFIED", name: "MSSQL_TEST", source: "sfw_conf.xml" },
      { code: "DB_UNVERIFIED", name: "DUZON_ACTION", source: "context.xml" },
    ]);

    const failEnvelope = redactEnvelope(
      {
        schemaVersion: 1,
        ok: false,
        command: "doctor",
        error: {
          code: "RENDER_FAILED",
          message: "config WORK_DIR failed",
          details: {
            file: "WEB-INF/config/sfw_conf.xml",
            items: ["FrameworkFilter.config", "WORK_DIR"],
            missing: ["WORK_DIR"],
            duplicated: ["SERVER_DIR"],
          },
        },
      },
      ["config", "WORK_DIR", "SERVER_DIR"],
    );
    assert.equal(failEnvelope.error.message, "*** *** failed");
    assert.deepEqual(failEnvelope.error.details, {
      file: "WEB-INF/config/sfw_conf.xml",
      items: ["FrameworkFilter.config", "WORK_DIR"],
      missing: ["WORK_DIR"],
      duplicated: ["SERVER_DIR"],
    });
  } finally {
    setSecretValues([]);
  }
});
