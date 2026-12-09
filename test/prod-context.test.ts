import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { markProdFingerprintsUnpublished, prodAllowlistView, writeProdFingerprints } from "../plugin/src/db-lines.ts";
import { clampText } from "../plugin/src/budget.ts";
import { environmentView } from "../plugin/src/environment-view.ts";
import { maskDeep, maskText, NO_MASK, outputMaskValues, setDisplayMask } from "../plugin/src/output-mask.ts";
import { configuredHosts, configuredSecrets, databaseFingerprint, parseProdLines, type ProdDatabase } from "../src/config.ts";
import { redact, redactEnvelope, redactTarget, setMaskedValues, setSecretValues } from "../src/redact.ts";
import { DEV_ONLY, guardDatabases } from "../src/db-guard.ts";
import { OtrError } from "../src/errors.ts";
import { analyzeLogs } from "../src/health.ts";
import { prodContextXml } from "../src/prod-context.ts";
import { tokenizeXml } from "../src/xml.ts";

const DEV_HOST = "192.0.2.10";
const PROD_HOST = "prod-db.fake.example";
const PROD_PASSWORD = `fake-"p&ss<|=`;
const devList = [{ name: "fake-dev", type: "oracle" as const, host: DEV_HOST, port: 1521, sid: "dev" }];
const prod: ProdDatabase[] = parseProdLines(`HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-prod-user|${PROD_PASSWORD}`, "운영");

function resource(name: string, extra = ` username="fake-user" password="fake-password"`): string {
  return `<Resource name="${name}" auth="Container" type="javax.sql.DataSource" driverClassName="oracle.jdbc.OracleDriver" url="jdbc:oracle:thin:@${DEV_HOST}:1521:DEV"${extra} maxActive="20"/>`;
}
const context = (...body: string[]) => Buffer.from(`<Context reloadable="true">\n${body.join("\n")}\n</Context>`);
const sfw = Buffer.from(`<config><ws_connections><conn id="HYPERTEXERP" type="ORACLE" default="true"/></ws_connections></config>`);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

test("운영 접속 정보는 이름이 같은 Resource의 url·계정·비밀번호만 바꾸고, 틀은 그대로 둔다", () => {
  const template = context(resource("HYPERTEXERP"));
  const before = Buffer.from(template);
  const generated = text(prodContextXml(template, prod));
  assert.deepEqual(template, before, "틀 바이트는 바꾸지 않는다");
  assert.ok(generated.includes(`url="jdbc:oracle:thin:@${PROD_HOST}:1521:PROD1"`));
  assert.ok(generated.includes(`username="fake-prod-user"`));
  assert.ok(generated.includes(`password="fake-&quot;p&amp;ss&lt;|="`), "비밀번호는 XML 속성으로 이스케이프한다");
  assert.ok(generated.includes(`maxActive="20"`) && !generated.includes(DEV_HOST), "다른 속성은 두고 개발 접속은 남기지 않는다");

  const lists = { dev: devList, prod, allowProd: true, prodFingerprints: new Set<string>() };
  const report = guardDatabases({ contextXml: Buffer.from(generated), sfwConfXml: sfw, lists });
  assert.equal(report.dbMode, "prod");
  assert.deepEqual(report.dbSummary, [{ name: "HYPERTEXERP", source: "context.xml", target: "PROD ***:1521/prod1" }]);
  assert.equal(JSON.stringify(report.dbSummary).includes(PROD_PASSWORD), false);
});

test("탭이 든 비밀번호는 문자 참조로 써서 XML 파서가 읽어도 원문과 같다", () => {
  const [entry] = parseProdLines(`HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-user|fake	pass`, "운영");
  assert.equal(entry?.password, "fake	pass");
  const generated = text(prodContextXml(context(resource("HYPERTEXERP")), [entry!]));
  assert.equal(generated.includes("	"), false, "속성값에 탭을 그대로 두지 않는다(속성값 정규화로 공백이 된다)");
  assert.ok(generated.includes(`password="fake&#x9;pass"`));
  const password = tokenizeXml(generated).flatMap((token) => (token.kind === "start" ? token.attributes : [])).find(({ name }) => name === "password");
  assert.equal(password?.value, "fake	pass");
});

test("틀에 계정·비밀번호 속성이 없으면 운영 값을 덧붙인다", () => {
  const generated = text(prodContextXml(context(resource("HYPERTEXERP", "")), prod));
  assert.ok(generated.includes(`username="fake-prod-user"`) && generated.includes(`password="fake-&quot;p&amp;ss&lt;|="`));
  assert.match(generated, /maxActive="20" username=\S+ password=\S+\/>/, "url·계정·비밀번호 순서로 태그 끝에 붙인다");
});

test("운영 값이 없는 Resource가 남으면 MIXED_DB_BLOCKED, 이름이 맞는 Resource가 없으면 CONFIG_INVALID", () => {
  assert.throws(
    () => prodContextXml(context(resource("HYPERTEXERP"), resource("FACTORY")), prod),
    (error) => error instanceof OtrError && error.code === "MIXED_DB_BLOCKED" && !error.message.includes(PROD_HOST),
  );
  assert.throws(
    () => prodContextXml(context(resource("FACTORY")), prod),
    (error) => error instanceof OtrError && (error.code === "MIXED_DB_BLOCKED" || error.code === "CONFIG_INVALID"),
  );
  assert.throws(
    () => prodContextXml(context(), prod),
    (error) => error instanceof OtrError && error.code === "CONFIG_INVALID",
  );
});

test("운영 기동에서 빠진 Resource 이름을 오류에 싣되, 운영 값과 겹치는 이름은 숨긴다", () => {
  let caught: unknown;
  assert.throws(() => prodContextXml(context(resource("HYPERTEXERP"), resource("FACTORY"), resource("fake-prod-user_DS")), prod), (error) => {
    caught = error;
    return error instanceof OtrError && error.code === "MIXED_DB_BLOCKED";
  });
  const error = caught as OtrError;
  assert.deepEqual(error.details?.missing, [{ name: "FACTORY" }, { name: "***" }]);
  assert.match(error.message, /\(FACTORY, \*\*\*\)/);
  assert.equal(JSON.stringify(error.details).includes("fake-prod-user"), false);
});

test("운영 항목은 JNDI이름=host:port:SID|계정|비밀번호이고, 틀린 줄은 줄 번호만 알린다", () => {
  const [entry] = parseProdLines(`# 주석\nHYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-user|a|b|c`, "운영");
  assert.deepEqual([entry?.name, entry?.username, entry?.password], ["HYPERTEXERP", "fake-user", "a|b|c"]);
  for (const bad of [`HYPERTEXERP=${PROD_HOST}:1521:PROD1`, `운영 조회=${PROD_HOST}:1521:PROD1|u|p`, `HYPERTEXERP=${PROD_HOST}:1521:PROD1||p`]) {
    assert.throws(
      () => parseProdLines(bad, "운영"),
      (error) => error instanceof OtrError && error.code === "CONFIG_INVALID" && !error.message.includes(PROD_HOST),
      bad,
    );
  }
  assert.throws(
    () => parseProdLines(`A=${PROD_HOST}:1521:P|u|p\nA=${PROD_HOST}:1522:P|u|p`, "운영"),
    (error) => error instanceof OtrError && error.code === "CONFIG_INVALID",
  );
});

test("비밀번호의 끝 공백은 그대로 두고, 공백이 든 비밀번호도 출력에서 통째로 가린다", () => {
  const line = `HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-user|fake first last `;
  assert.equal(parseProdLines(line, "운영")[0]?.password, "fake first last ");
  const env = { OTR_PROD_DATABASES: line };
  setSecretValues(configuredSecrets(env));
  const masked = redact(`startup failed: password=fake first last user=fake-user host=${PROD_HOST}`, configuredHosts(os.tmpdir(), env));
  setSecretValues([]);
  for (const part of ["first", "last", "fake-user", PROD_HOST]) assert.equal(masked.includes(part), false, `${part}: ${masked}`);
});

test("이름의 일부인 운영 비밀번호와 한 글자 비밀번호도 요약·출력에 남기지 않는다", () => {
  const partial = parseProdLines(
    `HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-user|fake-pass\nDept-demoAlias=${PROD_HOST}:1521:PROD1|fake-user|demoAlias`,
    "운영",
  );
  const template = context(resource("HYPERTEXERP"), resource("Dept-demoAlias"));
  const lists = { dev: devList, prod: partial, allowProd: true, prodFingerprints: new Set<string>() };
  const report = guardDatabases({ contextXml: prodContextXml(template, partial), sfwConfXml: sfw, lists });
  assert.equal(JSON.stringify(report.dbSummary).includes("demoAlias"), false, JSON.stringify(report.dbSummary));
  const short = `HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-user|~`;
  setSecretValues(configuredSecrets({ OTR_PROD_DATABASES: short }));
  try {
    for (const leaked of ["rejected value [~]", "user=x;pw~", "localhost"]) assert.equal(redact(leaked).includes("~"), false, redact(leaked));
  } finally {
    setSecretValues([]);
  }
  setSecretValues(configuredSecrets({ OTR_PROD_DATABASES: `HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-user|localhost` }));
  try {
    assert.equal(redact("refused by localhost-proxy"), "refused by ***-proxy", "비밀번호는 로컬 주소 예외·단어 경계 없이 가린다");
    assert.equal(redact("password echoed as fake-&lt;x"), "password echoed as fake-&lt;x");
  } finally {
    setSecretValues([]);
  }
  setSecretValues(configuredSecrets({ OTR_PROD_DATABASES: `HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-user|a<b` }));
  try {
    assert.equal(redact("descriptor has a&lt;b and a<b"), "descriptor has *** and ***", "XML 이스케이프 형태도 가린다");
  } finally {
    setSecretValues([]);
  }
});

test("플러그인은 링크된 OTR_HOME이나 링크된 지문 파일 자리에 쓰지 않는다", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "otr-fingerprint-"));
  try {
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    const linkedHome = path.join(root, "linked-home");
    fs.symlinkSync(outside, linkedHome, "junction");
    assert.throws(() => writeProdFingerprints(linkedHome, [`HYPERTEXERP=${PROD_HOST}:1521:PROD1|u|p`]));
    assert.deepEqual(fs.readdirSync(outside), [], "링크 대상 폴더에는 아무것도 쓰지 않는다");

    const home = path.join(root, "home");
    fs.mkdirSync(home);
    fs.symlinkSync(outside, path.join(home, "prod-fingerprints.json"), "junction");
    assert.throws(() => writeProdFingerprints(home, [""]));
    assert.deepEqual(fs.readdirSync(outside), []);

    const plain = path.join(root, "plain");
    writeProdFingerprints(plain, [`HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-u|fake-p`]);
    const written = fs.readFileSync(path.join(plain, "prod-fingerprints.json"), "utf8");
    assert.deepEqual(JSON.parse(written).prodFingerprints, [databaseFingerprint({ host: PROD_HOST, port: 1521, sid: "PROD1" })]);
    assert.equal(written.includes(PROD_HOST) || written.includes("fake-p"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("지문 게시에 실패하면 그 자리에 invalid를 덮어써 CLI가 이전 지문을 믿지 않게 한다", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "otr-unpublished-"));
  try {
    writeProdFingerprints(root, [`HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-u|fake-p`]);
    const pending = path.join(root, "prod-fingerprints.pending");
    assert.equal(fs.existsSync(pending), false, "갱신을 마치면 갱신 중 표시를 지운다");
    // 다른 프로그램이 지문 파일을 열어 두어 바꿔치기가 실패한 경우: 지문 자리에 폴더를 두어 rename을 실패시킨다.
    const blocked = fs.mkdtempSync(path.join(os.tmpdir(), "otr-pending-"));
    try {
      fs.mkdirSync(path.join(blocked, "prod-fingerprints.json"));
      fs.writeFileSync(path.join(blocked, "prod-fingerprints.json", "keep"), "");
      assert.throws(() => writeProdFingerprints(blocked, [`HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-u|fake-p`]));
      assert.equal(fs.existsSync(path.join(blocked, "prod-fingerprints.pending")), true, "바꾸지 못하면 갱신 중 표시가 남는다");
    } finally {
      fs.rmSync(blocked, { recursive: true, force: true });
    }
    markProdFingerprintsUnpublished(root);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "prod-fingerprints.json"), "utf8")), {
      schemaVersion: 1,
      prodFingerprints: [],
      invalid: true,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("운영 비밀번호가 SID의 일부여도 CLI 상태 요약과 패널 확인 화면 둘 다 SID째 가린다", () => {
  const line = `HYPERTEXERP=${PROD_HOST}:1521:DEMOFIXTURE01|fake-user|fixture`;
  const entries = parseProdLines(line, "운영");
  const lists = { dev: devList, prod: entries, allowProd: true, prodFingerprints: new Set<string>() };
  const report = guardDatabases({ contextXml: prodContextXml(context(resource("HYPERTEXERP")), entries), sfwConfXml: sfw, lists });
  assert.deepEqual(report.dbSummary.map(({ target }) => target), ["PROD ***:1521/***"]);
  assert.deepEqual(prodAllowlistView(line)?.entries, ["HYPERTEXERP PROD ***:1521/***"]);
});

test("한 글자 비밀번호여도 러너가 만든 URL·인스턴스 UUID·시각은 그대로 두고 문장만 가린다", () => {
  const uuid = "11111111-2222-4333-8444-555555555555";
  const url = "http://127.0.0.1:18080/hypertexERP/";
  const updatedAt = "2026-12-08T01:11:11.111Z";
  const processCreatedAt = "2026-12-08T01:11:11.1111111Z";
  const sessionCookieName = "JSESSIONID_111111111111";
  setSecretValues(configuredSecrets({ OTR_PROD_DATABASES: `HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-user|1` }));
  try {
    const data = { instanceUuid: uuid, url, updatedAt, processCreatedAt, sessionCookieName, lastError: { code: "X", message: "rejected 1" } };
    const out = redactEnvelope({ ok: true, data }, []);
    assert.deepEqual(
      [out.data.instanceUuid, out.data.url, out.data.updatedAt, out.data.processCreatedAt, out.data.sessionCookieName],
      [uuid, url, updatedAt, processCreatedAt, sessionCookieName],
      "--instance로 되돌려 쓰고, 쿠키 이름이 서버 설정과 같고, 시각을 날짜로 읽을 수 있다",
    );
    assert.equal(Number.isNaN(Date.parse(out.data.processCreatedAt)), false);
    assert.equal(out.data.lastError.message, "rejected ***");
    const forged = redactEnvelope({ data: { url: "http://db.example/1" } }, []);
    assert.equal(forged.data.url.includes("1"), false, "모양이 다르면 생성 값으로 보지 않는다");
  } finally {
    setSecretValues([]);
  }
});

test("운영 호스트가 JNDI 이름·SID의 일부여도 CLI 요약·출력과 패널 둘 다 필드째 가린다", () => {
  const host = "fakeproddb01";
  const line = `${host}-dept=${host}:1521:${host}x|fake-user|fake-pass`;
  const entries = parseProdLines(`HYPERTEXERP=${host}:1521:${host}x|fake-user|fake-pass\n${line}`, "운영");
  const lists = { dev: devList, prod: entries, allowProd: true, prodFingerprints: new Set<string>() };
  const generated = prodContextXml(context(resource("HYPERTEXERP"), resource(`${host}-dept`)), entries);
  const report = guardDatabases({ contextXml: generated, sfwConfXml: sfw, lists });
  const printed = JSON.stringify(redactEnvelope({ ok: true, data: { dbSummary: report.dbSummary } }, configuredHosts(os.tmpdir(), {})));
  assert.equal(printed.toLowerCase().includes(host), false, printed);
  assert.deepEqual(report.dbSummary.map(({ name, target }) => `${name} ${target}`), ["HYPERTEXERP PROD ***:1521/***", "*** PROD ***:1521/***"]);
  assert.equal(JSON.stringify(prodAllowlistView(line)).toLowerCase().includes(host), false);
});

test("끝에 탭이 있거나 탭만인 비밀번호도 원문과 XML 표기를 그대로 가림에 등록한다", () => {
  const secrets = (password: string) => configuredSecrets({ OTR_PROD_DATABASES: `HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-user|${password}` });
  assert.ok(secrets("fake-pass\t").includes("fake-pass\t") && secrets("fake-pass\t").includes("fake-pass&#x9;"));
  assert.ok(secrets("\t").includes("\t") && secrets("\t").includes("&#x9;"), "탭만인 비밀번호도 빠지지 않는다");
  setSecretValues(secrets("fake-pass\t"));
  try {
    assert.equal(redact("rejected value fake-pass&#x9; end"), "rejected value *** end");
  } finally {
    setSecretValues([]);
  }
});

test("운영 계정·비밀번호가 JNDI 이름이나 SID와 같아도 요약에 남기지 않는다", () => {
  const overlapping = parseProdLines(`HYPERTEXERP=${PROD_HOST}:1521:PROD1|HYPERTEXERP|prod1`, "운영");
  const generated = prodContextXml(context(resource("HYPERTEXERP")), overlapping);
  const lists = { dev: devList, prod: overlapping, allowProd: true, prodFingerprints: new Set<string>() };
  const report = guardDatabases({ contextXml: generated, sfwConfXml: sfw, lists });
  assert.deepEqual(report.dbSummary, [{ name: "***", source: "context.xml", target: "PROD ***:1521/***" }]);
  assert.deepEqual(prodAllowlistView(`HYPERTEXERP=${PROD_HOST}:1521:PROD1|HYPERTEXERP|prod1`)?.entries, ["(이름 숨김) PROD ***:1521/***"]);
});

test("일반 실행에는 운영 값이 없어 작업트리 개발 접속만 검사한다", () => {
  const report = guardDatabases({ contextXml: context(resource("HYPERTEXERP")), sfwConfXml: sfw, lists: DEV_ONLY(devList) });
  assert.equal(report.dbMode, "dev");
  const fingerprint = databaseFingerprint({ host: DEV_HOST, port: 1521, sid: "DEV" });
  assert.throws(() => guardDatabases({ contextXml: context(resource("HYPERTEXERP")), sfwConfXml: sfw, lists: DEV_ONLY(devList, new Set([fingerprint])) }));
});

test("로그 줄 끝의 끝 공백 비밀번호도 발췌를 다듬기 전에 가린다", () => {
  setSecretValues(configuredSecrets({ OTR_PROD_DATABASES: `HYPERTEXERP=${PROD_HOST}:1521:PROD1|fake-user|fake-last \t` }));
  try {
    const findings = analyzeLogs("SEVERE: rejected credential fake-last \t\n", { primary: "HYPERTEXERP", secondary: [] });
    const excerpt = findings.degraded.join("\n");
    assert.equal(excerpt.includes("fake-last"), false, excerpt);
  } finally {
    setSecretValues([]);
  }
});

test("자유 문자열은 머리말 예외 없이 가리고, DB 요약 대상은 모드·포트를 검증한 뒤 SID만 가려 조립한다", () => {
  // 자유 문자열: 머리말 모양도 예외가 아니다. 비밀번호 안에 그 모양이 들어 있어도 원문 전체가 가려진다.
  assert.equal(redact("fake DEV ***:1521/dev · dev-db", ["dev"]), "fake *** ***:1521/*** · dev-db", "호스트는 단어 경계 단위로만 가린다");
  setSecretValues(["aDEV ***:b"]);
  try {
    assert.equal(redact("login failed for aDEV ***:b end"), "login failed for *** end");
  } finally {
    setSecretValues([]);
  }
  // 구조화된 대상: 호스트가 dev여도 모드는 남고, 가림값이 든 SID는 SID째 ***라 길이가 늘지 않는다.
  const longSid = `${"a".repeat(30)}dev${"b".repeat(28)}dev`;
  assert.equal(longSid.length, 64);
  assert.equal(redactTarget("DEV ***:1521/dev", ["dev"]), "DEV ***:1521/***");
  assert.equal(redactTarget(`DEV ***:1521/${longSid}`, ["dev"]), "DEV ***:1521/***");
  assert.equal(redactTarget("DEV ***:1521/plain", ["dev"]), "DEV ***:1521/plain");
  const out = redactEnvelope({ ok: true, data: { dbSummary: [{ name: "dev-x", source: "context.xml", target: "DEV ***:1521/dev" }] } }, ["dev"]);
  assert.deepEqual(out.data.dbSummary, [{ name: "***", source: "context.xml", target: "DEV ***:1521/***" }], "구조화된 이름 칸은 칸째 가린다");
});

test("worker 가림은 설정·팀 파일의 값을 모두 알고, 원본을 가린 뒤 다듬으며, 표시 URL은 정규 러너 URL만 둔다", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "otr-output-mask-"));
  try {
    fs.writeFileSync(path.join(root, "allowed-dev-databases.json"), JSON.stringify({ allowedDevDatabases: [{ host: "teamhost01" }] }));
    const values = outputMaskValues({
      devDatabases: "dev=dev:1521:dev",
      prodDatabases: `HYPERTEXERP=${PROD_HOST}:1521:PROD1|acctprod|fake\tpass`,
      otrRoot: root,
    });
    for (const value of ["teamhost01", "dev", PROD_HOST, "acctprod", "fake\tpass", "fake&#x9;pass"]) assert.ok([...values.hosts, ...values.secrets].includes(value), value);
    // 운영 계정은 글자 일부여도 가리고, 호스트는 단어 경계 단위로만 가린다(teamhost01x는 다른 단어라 남는다).
    assert.equal(maskText("acctprod-dept DEV ***:1521/dev on teamhost01x teamhost01", values), "***-dept *** ***:1521/*** on teamhost01x ***");
    setDisplayMask(() => values);
    try {
      // 탭이 든 비밀번호: 탭을 공백으로 바꾸기 전에 가린다. 잘리는 경계에 걸려도 원문이 이미 가려져 있다.
      assert.equal(clampText("rejected fake\tpass", 1024), "rejected ***");
      assert.equal(clampText(`${"x".repeat(20)}acctprod`, 24).includes("acct"), false);
      // 64자 SID에 가림값이 있으면 SID째 가려 포트를 잃지 않는다.
      const longSid = `${"a".repeat(30)}dev${"b".repeat(28)}dev`;
      const env = {
        paths: [],
        allowlist: { source: "setting" as const, ok: true, count: 1, entries: [{ name: "fake", target: `DEV ***:1521/${longSid}` }], ignored: [], detail: "setting" },
        prodCount: null,
      };
      assert.match(environmentView(env).allowlist.value, /fake DEV \*\*\*:1521\/\*\*\*/);
    } finally {
      setDisplayMask(() => NO_MASK);
    }
    const masked = maskDeep(
      {
        workspaceKey: "dev-key",
        status: "running",
        dbPreflight: { label: "DEV 준비됨", detail: "HYPERTEXERP · DEV ***:1521/***" },
        instance: { httpPort: 18080, url: "http://127.0.0.1:18080/hypertexERP/" },
        stale: { httpPort: 18080, url: "http://dev.example:18080/x" },
      },
      values,
    );
    assert.deepEqual(masked, {
      workspaceKey: "dev-key",
      status: "running",
      dbPreflight: { label: "DEV 준비됨", detail: "HYPERTEXERP · DEV ***:1521/***" },
      instance: { httpPort: 18080, url: "http://127.0.0.1:18080/hypertexERP/" },
      stale: { httpPort: 18080, url: "http://***.example:18080/x" },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("운영 계정이 독립 호스트명의 앞부분이어도 원문에서 구간을 합쳐 호스트 전체를 한 번에 가린다(CLI·worker)", () => {
  const text = "connect to acct01.db.example failed as acct01";
  setMaskedValues({ hosts: ["acct01.db.example"], secrets: ["acct01"] });
  try {
    assert.equal(redact(text), "connect to *** failed as ***");
  } finally {
    setMaskedValues({ hosts: [], secrets: [] });
  }
  assert.equal(maskText(text, { hosts: ["acct01.db.example"], secrets: ["acct01"] }), "connect to *** failed as ***");
});
