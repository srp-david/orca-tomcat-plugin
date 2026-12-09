import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { databaseFingerprint, type AllowedDatabase } from "../src/config.ts";
import { DEV_ONLY, guardDatabases, inspectSfwConf, resolveContextXml, type DbLists } from "../src/db-guard.ts";
import { OtrError } from "../src/errors.ts";
import { prodFingerprints } from "../plugin/src/db-lines.ts";

const DEV_HOST = "192.0.2.10";
const PROD_HOST = "198.51.100.20";
const PASSWORD = "fake-password";
const devList: AllowedDatabase[] = [{ name: "fake-dev", type: "oracle", host: DEV_HOST, port: 1521, sid: "dev" }];
const prodList: AllowedDatabase[] = [{ name: "fake-prod", type: "oracle", host: PROD_HOST, port: 1521, sid: "PROD1" }];
const allowed: DbLists = DEV_ONLY(devList);
const NONE: ReadonlySet<string> = new Set();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "otr-guard-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const DEV_URL = `jdbc:oracle:thin:@${DEV_HOST}:1521:DEV`;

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

function blockedWith(code: string, run: () => unknown): OtrError {
  let caught: unknown;
  assert.throws(run, (error) => {
    caught = error;
    return error instanceof OtrError && error.code === code;
  }, `기대한 코드: ${code}`);
  return caught as OtrError;
}

const bothDev = context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", `jdbc:oracle:thin:@${DEV_HOST}:1521:dev`));

test("SID 대소문자가 섞여도 DEV로 판정하고 요약을 마스킹한다", () => {
  const report = guard(bothDev);
  assert.deepEqual(report.dbSummary, [
    { name: "HYPERTEXERP", source: "context.xml", target: "DEV ***:1521/dev" },
    { name: "FACTORY", source: "context.xml", target: "DEV ***:1521/dev" },
  ]);
  assert.deepEqual(report.warnings, []);
});

test("검사한 <Resource> 바이트를 그대로 넘기고 주석과 Context 속성은 넘기지 않는다", () => {
  const dev = resource("HYPERTEXERP", DEV_URL);
  const report = guard(
    context(
      `<!-- REAL DB\n${resource("HYPERTEXERP", `jdbc:oracle:thin:@${PROD_HOST}:1521:prod1`)} -->`,
      dev,
      `<!--     ${resource("FACTORY", `jdbc:oracle:thin:@${PROD_HOST}:1521:prod2`)}-->`,
      resource("FACTORY", DEV_URL),
    ),
  );
  assert.equal(report.resources.length, 2);
  assert.equal(report.resources[0]!.xml, dev);
  assert.doesNotMatch(report.resources.map((entry) => entry.xml).join(""), new RegExp(PROD_HOST.replaceAll(".", "\\.")));
});

test("주석에 DEV가 있어도 활성 Resource가 운영이면 막는다", () => {
  blockedWith("PROD_DB_BLOCKED", () =>
    guard(
      context(
        `<!-- DEV DB ${resource("HYPERTEXERP", DEV_URL)} -->`,
        resource("HYPERTEXERP", `jdbc:oracle:thin:@${PROD_HOST}:1521:prod1`),
        resource("FACTORY", DEV_URL),
      ),
    ),
  );
});

test("host·port·SID 중 하나라도 다르면 운영으로 막는다", () => {
  for (const url of [
    `jdbc:oracle:thin:@${PROD_HOST}:1521:dev`,
    `jdbc:oracle:thin:@${DEV_HOST}:1522:dev`,
    `jdbc:oracle:thin:@${DEV_HOST}:1521:prod1`,
    `jdbc:oracle:thin:@${DEV_HOST}:1521:dev2`,
  ]) {
    blockedWith("PROD_DB_BLOCKED", () => guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", url))));
  }
});

test("이름과 관계없이 추가 Resource 하나만 운영이어도 막는다", () => {
  blockedWith("PROD_DB_BLOCKED", () =>
    guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", DEV_URL), resource("EXTRA", `jdbc:oracle:thin:@${PROD_HOST}:1521:prod1`))),
  );
});

test("해석할 수 없는 접속은 URL_UNRECOGNIZED로 막는다", () => {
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
    blockedWith("URL_UNRECOGNIZED", () => guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", url))));
  }
});

test("ResourceLink, DataSource가 아닌 Resource, 접속을 바꿀 수 있는 속성은 막는다", () => {
  for (const extra of [
    `<ResourceLink name="FACTORY" global="FACTORY" type="javax.sql.DataSource"/>`,
    `<Resource name="mail/Session" type="javax.mail.Session" mail.smtp.host="${DEV_HOST}"/>`,
    resource("X", DEV_URL, ` connectionProperties="a=b"`),
    resource("X", DEV_URL, ` factory="fake.Factory"`),
    resource("X", DEV_URL).replace("oracle.jdbc.OracleDriver", "fake.Driver"),
  ]) {
    blockedWith("URL_UNRECOGNIZED", () =>
      guard(context(resource("HYPERTEXERP", DEV_URL), resource("FACTORY", DEV_URL), extra)),
    );
  }
});

test("sfw_conf.xml의 ud_connections 직접 연결도 검사한다", () => {
  const conn = (url: string) => `<ud_connections><conn id="DIRECT" type="javax.sql.DataSource"
      driverClassName="oracle.jdbc.OracleDriver" url="${url}" username="fake-user" password="${PASSWORD}"/></ud_connections>`;
  blockedWith("PROD_DB_BLOCKED", () => guard(bothDev, sfw(conn(`jdbc:oracle:thin:@${PROD_HOST}:1521:prod1`))));
  blockedWith("URL_UNRECOGNIZED", () => guard(bothDev, sfw(conn(`jdbc:sqlserver://${DEV_HOST}:1433;DataBaseName=dev`))));
  blockedWith("URL_UNRECOGNIZED", () => guard(bothDev, sfw(`<ud_connections><conn id="DIRECT"/></ud_connections>`)));
  blockedWith("URL_UNRECOGNIZED", () =>
    guard(bothDev, sfw(`<variable id="X"><![CDATA[jdbc:oracle:thin:@${PROD_HOST}:1521:prod1]]></variable>`)),
  );
  assert.deepEqual(guard(bothDev, sfw(conn(DEV_URL))).dbSummary.at(-1), {
    name: "DIRECT",
    source: "sfw_conf.xml",
    target: "DEV ***:1521/dev",
  });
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
  const error = blockedWith("PROD_DB_BLOCKED", () =>
    guard(context(resource("HYPERTEXERP", `jdbc:oracle:thin:@${PROD_HOST}:1521:prod1`), resource("FACTORY", "jdbc:oracle:thin:@DEVALIAS"))),
  );
  const text = JSON.stringify({ message: error.message, details: error.details, stack: error.stack });
  for (const secret of [PROD_HOST, DEV_HOST, PASSWORD, "fake-user", "jdbc:", "DEVALIAS"]) {
    assert.ok(!text.includes(secret), secret);
  }
});

test("배포된 sfw_conf.xml만 다시 검사할 수 있다", () => {
  assert.doesNotThrow(() => inspectSfwConf(Buffer.from(sfw()), allowed));
  blockedWith("PROD_DB_BLOCKED", () =>
    inspectSfwConf(
      Buffer.from(sfw(`<ud_connections><conn id="D" url="jdbc:oracle:thin:@${PROD_HOST}:1521:prod1"/></ud_connections>`)),
      allowed,
    ),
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

const PROD_URL = `jdbc:oracle:thin:@${PROD_HOST}:1521:PROD1`;
const guardWith = (lists: DbLists, contextXml: string, sfwConfXml = sfw()) =>
  guardDatabases({ contextXml: Buffer.from(contextXml), sfwConfXml: Buffer.from(sfwConfXml), lists });

test("운영 접속은 운영 목록과 이번 실행의 운영 허용이 모두 있을 때만 PROD로 통과한다", () => {
  const prodOnly = context(resource("HYPERTEXERP", PROD_URL));
  blockedWith("PROD_DB_BLOCKED", () => guardWith({ dev: devList, prod: prodList, allowProd: false, prodFingerprints: NONE }, prodOnly));
  blockedWith("PROD_DB_BLOCKED", () => guardWith({ dev: devList, prod: [], allowProd: true, prodFingerprints: NONE }, prodOnly));
  const report = guardWith({ dev: devList, prod: prodList, allowProd: true, prodFingerprints: NONE }, prodOnly);
  assert.equal(report.dbMode, "prod");
  assert.deepEqual(report.dbSummary, [{ name: "HYPERTEXERP", source: "context.xml", target: "PROD ***:1521/prod1" }]);
  assert.equal(guard(context(resource("HYPERTEXERP", DEV_URL))).dbMode, "dev");
});

test("개발·운영 목록에 함께 있는 대상은 운영으로 보고, 운영 허용 없이는 막는다", () => {
  const both: AllowedDatabase[] = [{ ...prodList[0]!, host: DEV_HOST, sid: "dev" }];
  const devTarget = context(resource("HYPERTEXERP", DEV_URL));
  blockedWith("PROD_DB_BLOCKED", () => guardWith({ dev: devList, prod: both, allowProd: false, prodFingerprints: NONE }, devTarget));
  assert.equal(guardWith({ dev: devList, prod: both, allowProd: true, prodFingerprints: NONE }, devTarget).dbMode, "prod");
});

test("한 기동에 개발·운영 접속이 섞이면 MIXED_DB_BLOCKED로 막는다", () => {
  const lists: DbLists = { dev: devList, prod: prodList, allowProd: true, prodFingerprints: NONE };
  const mixedContext = context(resource("HYPERTEXERP", PROD_URL), resource("FACTORY", DEV_URL));
  const error = blockedWith("MIXED_DB_BLOCKED", () => guardWith(lists, mixedContext));
  assert.deepEqual(error.details, { dev: 1, prod: 1 });
  const viaSfw = sfw(`<ud_connections><conn id="D" url="${DEV_URL}"/></ud_connections>`);
  blockedWith("MIXED_DB_BLOCKED", () => guardWith(lists, context(resource("HYPERTEXERP", PROD_URL)), viaSfw));
  assert.equal(guardWith(lists, context(resource("HYPERTEXERP", PROD_URL), resource("FACTORY", PROD_URL))).dbMode, "prod");
});

test("운영 지문과 맞는 대상은 개발 목록에 있어도 운영 허용 없이 막는다", () => {
  const devTarget = context(resource("HYPERTEXERP", DEV_URL));
  const fingerprint = databaseFingerprint({ host: DEV_HOST, port: 1521, sid: "DEV" });
  blockedWith("PROD_DB_BLOCKED", () => guardWith(DEV_ONLY(devList, new Set([fingerprint])), devTarget));
  blockedWith("PROD_DB_BLOCKED", () => guardWith({ dev: devList, prod: [], allowProd: true, prodFingerprints: new Set([fingerprint]) }, devTarget));
  assert.equal(guardWith(DEV_ONLY(devList, new Set(["0".repeat(64)])), devTarget).dbMode, "dev");
});

test("지문으로만 막은 운영 대상의 오류에도 이름에 든 접속 호스트를 싣지 않는다", () => {
  const HOST_ONLY_IN_URL = "proddb9";
  const url = `jdbc:oracle:thin:@${HOST_ONLY_IN_URL}:1521:PROD9`;
  const fingerprint = databaseFingerprint({ host: HOST_ONLY_IN_URL, port: 1521, sid: "PROD9" });
  const listed: AllowedDatabase[] = [{ name: "섞임", type: "oracle", host: HOST_ONLY_IN_URL, port: 1521, sid: "PROD9" }];
  const error = blockedWith("PROD_DB_BLOCKED", () => guardWith(DEV_ONLY(listed, new Set([fingerprint])), context(resource(HOST_ONLY_IN_URL, url))));
  assert.equal(JSON.stringify(error.details).includes(HOST_ONLY_IN_URL), false);
  const unlisted = blockedWith("PROD_DB_BLOCKED", () => guardWith(allowed, context(resource(HOST_ONLY_IN_URL, url))));
  assert.equal(JSON.stringify(unlisted.details).includes(HOST_ONLY_IN_URL), false, "목록에 없는 호스트도 이름에서 가린다");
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

test("지문은 모든 프로젝트 운영 접속의 합집합이라, 한 프로젝트의 운영 DB가 다른 프로젝트 개발 목록에 섞여도 통과하지 못한다", () => {
  // erp-gg 운영(가짜 PROD1)과 erp-ggfac 운영(가짜 PROD3). erp-gg 개발 목록에 실수로 erp-ggfac 운영 대상이 들어갔다.
  const ggProd = `HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-gg-user`;
  const facProd = "HYPERTEXERP=198.51.100.30:1521:PROD3|fake-fac-user";
  const union = new Set(prodFingerprints([ggProd, facProd])!.split(","));
  assert.equal(union.size, 2);
  const mixedDev: AllowedDatabase[] = [...devList, { name: "섞인-fac-운영", type: "oracle", host: "198.51.100.30", port: 1521, sid: "PROD3" }];
  const facTarget = context(resource("HYPERTEXERP", "jdbc:oracle:thin:@198.51.100.30:1521:PROD3"));
  blockedWith("PROD_DB_BLOCKED", () => guardWith(DEV_ONLY(mixedDev, union), facTarget));
  const onlyOwn = new Set(prodFingerprints([ggProd])!.split(","));
  assert.equal(guardWith(DEV_ONLY(mixedDev, onlyOwn), facTarget).dbMode, "dev", "자기 프로젝트 지문만 쓰면 통과해 버린다(합집합이 필요한 까닭)");
  assert.equal(prodFingerprints([ggProd, "broken"]), null, "한 프로젝트라도 형식이 틀리면 지문을 만들지 않는다");
  assert.equal(prodFingerprints([ggProd, ggProd])!.split(",").length, 1, "같은 대상은 한 번만 싣는다");
});

test("보조 JNDI Resource가 없으면 기동은 막지 않고 가린 이름으로 구조 경고를 남긴다", () => {
  const report = guard(context(resource("HYPERTEXERP", DEV_URL)));
  assert.deepEqual(report.notices, [{ code: "SECONDARY_JNDI_MISSING", name: "FACTORY" }]);
  assert.match(report.warnings[0] ?? "", /보조 JNDI FACTORY의 Resource가 context\.xml에 없습니다/);
});

test("저장·출력되는 JNDI 이름에서 목록의 호스트와 겹치는 부분은 가린다", () => {
  const HOST_LIKE = "dbhost7";
  const hostLike: AllowedDatabase[] = [{ ...devList[0]!, host: HOST_LIKE }];
  const url = `jdbc:oracle:thin:@${HOST_LIKE}:1521:DEV`;
  const report = guardWith(DEV_ONLY(hostLike), context(resource("HYPERTEXERP", url), resource("dbhost7", url)));
  assert.deepEqual(
    report.dbSummary.map(({ name }) => name),
    ["HYPERTEXERP", "***"],
  );
  assert.equal(JSON.stringify(report.dbSummary).includes("dbhost7"), false);
  const sidLike: AllowedDatabase[] = [{ ...devList[0]!, sid: HOST_LIKE }, ...hostLike];
  const sidUrl = `jdbc:oracle:thin:@${DEV_HOST}:1521:${HOST_LIKE}`;
  const masked = guardWith(DEV_ONLY(sidLike), context(resource("HYPERTEXERP", sidUrl)));
  assert.deepEqual(masked.dbSummary[0]?.target, "DEV ***:1521/***", "호스트와 같은 SID도 가린다");
});

test("운영 판정 오류에도 운영 호스트를 싣지 않는다", () => {
  const error = blockedWith("PROD_DB_BLOCKED", () =>
    guardWith({ dev: devList, prod: prodList, allowProd: false, prodFingerprints: NONE }, context(resource("HYPERTEXERP", PROD_URL))),
  );
  assert.equal(JSON.stringify({ message: error.message, details: error.details }).includes(PROD_HOST), false);
});
