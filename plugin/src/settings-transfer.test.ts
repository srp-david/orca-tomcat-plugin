import { assert, describe, test } from "orca/testing";
import { buildExport, diffImport, importBase, parseImport, IMPORT_LIMIT_BYTES } from "./settings-transfer.ts";

const GG = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u\nFACTORY=prod2-db.fake.example:1522:PROD2|fake-v";
const FAC = "CONTROL=prod3-db.fake.example:1521:PROD3|fake-w";
const DCODE = "HYPERTEXERP=prod4-db.fake.example:1521:PROD4|fake-d";

const fileOf = (projects: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ format: "orca-tomcat-runner.settings", version: 1, projects, ...extra });
const entry = (patch: Record<string, unknown> = {}) => ({
  name: "HYPERTEXERP",
  host: "prod-db.fake.example",
  port: 1521,
  sid: "PROD1",
  username: "fake-u",
  ...patch,
});
const errorOf = (text: string): string => {
  const parsed = parseImport(text);
  assert.equal(parsed.ok, false, "거절해야 한다");
  return parsed.ok ? "" : parsed.error;
};

describe("설정 내보내기 파일 만들기", () => {
  test("고른 프로젝트의 운영 접속을 형식 버전 1의 JSON으로 만든다", () => {
    const { json, notes } = buildExport({ "erp-gg": GG, "erp-ggfac": FAC });
    assert.deepEqual(notes, []);
    assert.deepEqual(JSON.parse(json ?? ""), {
      format: "orca-tomcat-runner.settings",
      version: 1,
      projects: {
        "erp-gg": {
          prodDatabases: [
            { name: "HYPERTEXERP", host: "prod-db.fake.example", port: 1521, sid: "PROD1", username: "fake-u" },
            { name: "FACTORY", host: "prod2-db.fake.example", port: 1522, sid: "PROD2", username: "fake-v" },
          ],
        },
        "erp-ggfac": { prodDatabases: [{ name: "CONTROL", host: "prod3-db.fake.example", port: 1521, sid: "PROD3", username: "fake-w" }] },
      },
    });
  });

  test("운영 접속이 없는 프로젝트는 빼고, 모두 비었으면 파일을 만들지 않고 이유를 준다", () => {
    const some = buildExport({ "erp-gg": GG, "erp-ggfac": "# 아직 없음\n" });
    assert.deepEqual(Object.keys(JSON.parse(some.json ?? "").projects), ["erp-gg"]);
    assert.deepEqual(some.notes, ["erp-ggfac은(는) 운영 DB 접속이 없어 파일에서 뺐습니다."]);

    const none = buildExport({ "erp-gg": "", "erp-ggfac": "" });
    assert.equal(none.json, null);
    assert.deepEqual(none.notes, [
      "erp-gg은(는) 운영 DB 접속이 없어 파일에서 뺐습니다.",
      "erp-ggfac은(는) 운영 DB 접속이 없어 파일에서 뺐습니다.",
      "내보낼 운영 DB 접속이 없어 파일을 만들지 않았습니다.",
    ]);
  });

  test("운영 접속 형식이 틀린 프로젝트는 내보내지 않고 줄 번호로 이유를 준다", () => {
    const result = buildExport({ "erp-gg": `${GG}\nbroken fake.example`, "erp-ggfac": FAC });
    assert.deepEqual(Object.keys(JSON.parse(result.json ?? "").projects), ["erp-ggfac"]);
    assert.deepEqual(result.notes, ["erp-gg 운영 DB 접속 3번째 줄의 형식이 JNDI이름=host:port:SID|계정이 아닙니다. 이 프로젝트는 내보내지 않았습니다."]);
    assert.equal(result.notes.join("").includes("fake.example"), false, "이유에 줄 내용을 싣지 않는다");
  });

  test("설정 글에 남은 예전 형식·주석 줄의 비밀번호와 주석 줄은 넣지 않는다", () => {
    const text = [
      "# 운영 접속 메모 | 담당 fake-owner",
      "#OLD=old-db.fake.example:1521:OLD|fake-old|fake-comment-pass",
      "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u|fake-legacy-pass",
    ].join("\n");
    const { json } = buildExport({ "erp-gg": text });
    assert.ok(json);
    for (const secret of ["fake-legacy-pass", "fake-comment-pass", "fake-old", "fake-owner", "password", "#"]) {
      assert.equal(json.includes(secret), false, secret);
    }
    assert.deepEqual(JSON.parse(json).projects["erp-gg"].prodDatabases, [entry()]);
  });
});

describe("설정 가져오기 내용 검사", () => {
  test("맞는 내용은 프로젝트별 운영 접속과 설정에 쓸 글로 읽는다", () => {
    const parsed = parseImport(fileOf({ "erp-ggfac": { prodDatabases: [entry({ name: "CONTROL", port: 1522 })] } }));
    assert.deepEqual(parsed, {
      ok: true,
      projects: [
        {
          project: "erp-ggfac",
          entries: [{ name: "CONTROL", host: "prod-db.fake.example", port: 1522, sid: "PROD1", username: "fake-u" }],
          text: "CONTROL=prod-db.fake.example:1522:PROD1|fake-u",
        },
      ],
      text: JSON.stringify({
        format: "orca-tomcat-runner.settings",
        version: 1,
        projects: { "erp-ggfac": { prodDatabases: [{ name: "CONTROL", host: "prod-db.fake.example", port: 1522, sid: "PROD1", username: "fake-u" }] } },
      }),
    });
  });

  test("JSON이 아니면 거절하고 원문을 싣지 않는다", () => {
    const error = errorOf("{ fake-db.fake.example");
    assert.match(error, /JSON 형식이 아닙니다/);
    assert.equal(error.includes("fake"), false);
  });

  test("64 KiB(UTF-8 바이트)를 넘으면 읽지 않는다", () => {
    const padding = "가".repeat(Math.ceil(IMPORT_LIMIT_BYTES / 3));
    assert.match(errorOf(fileOf({}, { note: padding })), /64 KiB를 넘어 읽지 않았습니다/);
    assert.match(errorOf(" ".repeat(IMPORT_LIMIT_BYTES + 1)), /64 KiB를 넘어/);
    assert.equal(parseImport(fileOf({ "erp-gg": { prodDatabases: [entry()] } }).padEnd(IMPORT_LIMIT_BYTES, " ")).ok, true, "한도까지는 읽는다");
  });

  test("format이 다르거나 없으면 거절한다", () => {
    assert.match(errorOf(JSON.stringify({ format: "other", version: 1, projects: {} })), /^format이 orca-tomcat-runner\.settings가 아닙니다/);
    assert.match(errorOf(JSON.stringify({ version: 1, projects: {} })), /^format이 orca-tomcat-runner\.settings가 아닙니다/);
    assert.match(errorOf("[]"), /^파일 맨 위가 JSON 객체가 아닙니다/);
  });

  test("지원하지 않는 version은 거절한다", () => {
    for (const version of [2, "1", 0, null]) {
      assert.match(errorOf(JSON.stringify({ format: "orca-tomcat-runner.settings", version, projects: {} })), /^지원하지 않는 version입니다/);
    }
  });

  test("알 수 없는 프로젝트는 이름을 40자까지만 보이고 거절한다", () => {
    const long = `erp-x${"y".repeat(60)}`;
    const error = errorOf(fileOf({ [long]: { prodDatabases: [entry()] } }));
    assert.match(error, /^알 수 없는 프로젝트\(erp-xy+…\)입니다\. erp-gg·erp-ggfac·erp-dcode만 가져올 수 있습니다\./);
    assert.ok(error.includes(long.slice(0, 40)) && !error.includes(long.slice(0, 41)));
    assert.match(errorOf(fileOf({ "erp-unknown": { prodDatabases: [entry()] } })), /^알 수 없는 프로젝트\(erp-unknown\)/);
    assert.match(errorOf(fileOf({})), /^projects에 가져올 프로젝트가 없습니다/);
  });

  test("알 수 없는 필드는 어느 깊이에서든 위치와 함께 거절한다", () => {
    assert.match(errorOf(fileOf({ "erp-gg": { prodDatabases: [entry()] } }, { comment: "x" })), /^파일 맨 위: 알 수 없는 필드\(comment\)가 있습니다/);
    assert.match(errorOf(fileOf({ "erp-gg": { prodDatabases: [entry()], tomcatHome: "C:\\fake" } })), /^erp-gg: 알 수 없는 필드\(tomcatHome\)가 있습니다/);
    assert.match(errorOf(fileOf({ "erp-gg": { prodDatabases: [entry()], httpPortRange: "8082-8090" } })), /^erp-gg: 알 수 없는 필드\(httpPortRange\)가 있습니다/);
    assert.match(errorOf(fileOf({ "erp-gg": { prodDatabases: [entry(), entry({ name: "B", note: "x" })] } })), /^erp-gg 운영 DB 접속 2번째 항목: 알 수 없는 필드\(note\)가 있습니다/);
  });

  test("비밀번호처럼 보이는 필드는 어느 깊이·대소문자든 거절하고 값을 싣지 않는다", () => {
    const keys = ["password", "Passwd", "PWD", "pw", "dbPassword", "secret", "apiToken", "비밀번호", "운영암호"];
    for (const key of keys) {
      const error = errorOf(fileOf({ "erp-gg": { prodDatabases: [entry({ [key]: "fake-secret-value" })] } }));
      assert.match(error, /^erp-gg 운영 DB 접속 1번째 항목: 비밀번호처럼 보이는 필드\(.+\)가 있어 읽지 않았습니다\. 비밀번호는 파일에 넣지 않습니다\. 각자 설정 탭에서 입력하세요\.$/, key);
      assert.equal(error.includes("fake-secret-value"), false, key);
    }
    assert.match(errorOf(fileOf({ "erp-gg": { prodDatabases: [entry()] } }, { password: "fake-x" })), /^파일 맨 위: 비밀번호처럼 보이는 필드\(password\)/);
    assert.match(errorOf(fileOf({ "erp-gg": { prodDatabases: [entry({ host: { secret: "x" } })] } })), /^erp-gg 운영 DB 접속 1번째 항목 host: 비밀번호처럼 보이는 필드\(secret\)/);
    assert.match(errorOf(fileOf({ "erp-gg": { prodDatabases: [entry()] }, "erp-x": { token: "x" } })), /비밀번호처럼 보이는 필드\(token\)/, "알 수 없는 프로젝트 안도 먼저 본다");
  });

  test("계정 칸 등에 예전 형식 비밀번호(| 뒤 값)를 끼워 넣으면 거절한다", () => {
    for (const patch of [{ username: "fake-u|fake-inline-pass" }, { sid: "PROD1|fake-u|fake-inline-pass" }]) {
      const error = errorOf(fileOf({ "erp-gg": { prodDatabases: [entry(patch)] } }));
      assert.match(error, /^erp-gg 운영 DB 접속 1번째 항목: 비밀번호처럼 보이는 값\(\| 뒤 값\)이 있어 읽지 않았습니다/);
      assert.equal(error.includes("fake-inline-pass"), false);
    }
  });

  test("운영 접속이 빈 프로젝트와 목록이 없는 프로젝트는 거절한다", () => {
    assert.match(errorOf(fileOf({ "erp-gg": { prodDatabases: [] } })), /^erp-gg 운영 DB 접속이 비어 있습니다/);
    assert.match(errorOf(fileOf({ "erp-gg": {} })), /^erp-gg: prodDatabases 목록이 없습니다/);
    assert.match(errorOf(fileOf({ "erp-gg": { prodDatabases: "HYPERTEXERP=a:1:B|u" } })), /^erp-gg: prodDatabases 목록이 없습니다/);
  });

  test("항목의 칸 형식이 틀리면 칸 이름과 항목 번호만 싣고 값은 싣지 않는다", () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ name: "1BAD" }, /2번째 항목의 JNDI 이름\(name\) 형식이 틀렸습니다/],
      [{ name: " HYPERTEXERP" }, /2번째 항목의 JNDI 이름\(name\) 형식이 틀렸습니다/],
      [{ host: "fake db.fake.example" }, /2번째 항목의 호스트\(host\) 형식이 틀렸습니다/],
      [{ host: "fake-db.fake.example:1521" }, /2번째 항목의 호스트\(host\) 형식이 틀렸습니다/],
      [{ port: 70000 }, /2번째 항목의 포트\(port\) 형식이 틀렸습니다/],
      [{ port: 1521.5 }, /2번째 항목의 포트\(port\) 형식이 틀렸습니다/],
      [{ port: "1521" }, /2번째 항목의 포트\(port\)는 정수여야 합니다/],
      [{ sid: "PROD:1" }, /2번째 항목의 SID\(sid\) 형식이 틀렸습니다/],
      [{ username: "fake user" }, /2번째 항목의 계정\(username\) 형식이 틀렸습니다/],
      [{ username: "fake\nuser" }, /2번째 항목의 계정\(username\) 형식이 틀렸습니다/],
      [{ username: 7 }, /2번째 항목의 계정\(username\)은\(는\) 문자열이어야 합니다/],
      [{ sid: undefined }, /2번째 항목에 SID\(sid\) 칸이 없습니다/],
    ];
    for (const [patch, expected] of cases) {
      const error = errorOf(fileOf({ "erp-gg": { prodDatabases: [entry({ name: "OTHER" }), entry(patch)] } }));
      assert.match(error, /^erp-gg 운영 DB 접속 /, JSON.stringify(patch));
      assert.match(error, expected, JSON.stringify(patch));
      assert.equal(/fake|db\.example/.test(error), false, `값을 싣지 않는다: ${JSON.stringify(patch)}`);
    }
    assert.match(errorOf(fileOf({ "erp-gg": { prodDatabases: ["HYPERTEXERP"] } })), /^erp-gg 운영 DB 접속 1번째 항목이 객체가 아닙니다/);
  });

  test("같은 프로젝트 안의 중복 JNDI 이름은 거절한다", () => {
    const error = errorOf(fileOf({ "erp-gg": { prodDatabases: [entry(), entry({ name: "FACTORY" }), entry({ host: "other.fake.example" })] } }));
    assert.equal(error, "erp-gg 운영 DB 접속 1번째 항목과 3번째 항목의 JNDI 이름이 같습니다.");
    assert.equal(parseImport(fileOf({ "erp-gg": { prodDatabases: [entry()] }, "erp-ggfac": { prodDatabases: [entry()] } })).ok, true, "프로젝트가 다르면 같은 이름을 쓸 수 있다");
  });
});

describe("가져오기 차이", () => {
  const incoming = [
    entry(),
    entry({ name: "FACTORY", host: "moved-db.fake.example" }),
    entry({ name: "CONTROL", sid: "PROD9" }),
  ];

  test("이름마다 새로 생김·바뀜·그대로·지워짐과 저장된 비밀번호가 지워지는지 보인다", () => {
    const current = `${GG}\nOLD=old-db.fake.example:1521:OLD|fake-o\n# 주석`;
    assert.deepEqual(diffImport(current, incoming, new Set(["HYPERTEXERP", "FACTORY", "OLD"])), [
      { name: "HYPERTEXERP", change: "same", dropsPassword: false },
      { name: "FACTORY", change: "changed", dropsPassword: true },
      { name: "CONTROL", change: "added", dropsPassword: false },
      { name: "OLD", change: "removed", dropsPassword: true },
    ]);
  });

  test("대상 비교는 보관함 규칙과 같다: 호스트·SID 대소문자는 같게, 계정·포트가 다르면 바뀜이다", () => {
    const rows = (current: string) => diffImport(current, [entry()], new Set(["HYPERTEXERP"]));
    assert.equal(rows("HYPERTEXERP=PROD-DB.fake.example:1521:prod1|fake-u")[0]?.change, "same");
    assert.deepEqual(rows("HYPERTEXERP=prod-db.fake.example:1521:PROD1|FAKE-U")[0], { name: "HYPERTEXERP", change: "changed", dropsPassword: true });
    assert.equal(rows("HYPERTEXERP=prod-db.fake.example:1522:PROD1|fake-u")[0]?.change, "changed");
    assert.deepEqual(rows("")[0], { name: "HYPERTEXERP", change: "added", dropsPassword: false });
  });

  test("저장된 비밀번호가 없는 이름은 바뀌거나 지워져도 비밀번호가 지워진다고 하지 않는다", () => {
    assert.deepEqual(
      diffImport(GG, [entry({ host: "moved.fake.example" })], new Set()).map(({ dropsPassword }) => dropsPassword),
      [false, false],
    );
  });
});

describe("왕복", () => {
  test("내보낸 내용을 그대로 가져오면 모두 그대로이고 설정에 쓸 글이 같은 항목이다", () => {
    const texts = { "erp-gg": `# 메모\n${GG}|fake-legacy-pass`, "erp-ggfac": FAC, "erp-dcode": DCODE };
    const { json } = buildExport(texts);
    const parsed = parseImport(json ?? "");
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.projects.map(({ project }) => project), ["erp-gg", "erp-ggfac", "erp-dcode"]);
    for (const { project, entries, text } of parsed.projects) {
      assert.ok(diffImport(texts[project], entries, new Set()).every(({ change }) => change === "same"), project);
      assert.deepEqual(diffImport(text, entries, new Set()).map(({ change }) => change), entries.map(() => "same"));
    }
    assert.equal(parsed.projects[0]!.text, GG);
    assert.equal(parsed.projects[2]!.text, DCODE);
  });

  test("erp-dcode 단독 내보내기·가져오기·차이 계산이 동작한다", () => {
    const { json, notes } = buildExport({ "erp-dcode": DCODE });
    assert.deepEqual(notes, []);
    const parsed = parseImport(json ?? "");
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.projects, [
      {
        project: "erp-dcode",
        entries: [{ name: "HYPERTEXERP", host: "prod4-db.fake.example", port: 1521, sid: "PROD4", username: "fake-d" }],
        text: DCODE,
      },
    ]);
    assert.deepEqual(
      diffImport("HYPERTEXERP=old-dcode.fake.example:1521:OLD|fake-d", parsed.projects[0]!.entries, new Set(["HYPERTEXERP"])),
      [{ name: "HYPERTEXERP", change: "changed", dropsPassword: true }],
    );
  });
});

describe("검토 지적 수정(288)", () => {
  test("288-1 가져올 내용은 검사한 구조로 다시 만든 정규 JSON이고, 중복 멤버로 가려진 앞쪽 값은 남지 않는다", () => {
    const raw = `{"format":"orca-tomcat-runner.settings","version":1,"projects":{"erp-gg":{"prodDatabases":[{"name":"HIDDEN","host":"hidden-marker.fake.example","port":1521,"sid":"H","username":"fake-h"}]},"erp-gg":{"prodDatabases":[${JSON.stringify(entry())}]}}}`;
    const parsed = parseImport(raw);
    assert.ok(parsed.ok);
    assert.equal(parsed.text.includes("hidden-marker"), false);
    assert.equal(parsed.text.includes("HIDDEN"), false);
    assert.deepEqual(JSON.parse(parsed.text), { format: "orca-tomcat-runner.settings", version: 1, projects: { "erp-gg": { prodDatabases: [entry()] } } });
    const again = parseImport(parsed.text);
    assert.ok(again.ok);
    assert.equal(again.text, parsed.text, "정규 JSON을 다시 읽어도 같다");
  });

  test("288-1 미리보기 기준 글은 주석 줄과 비밀번호를 뺀 항목만이고, 형식이 틀리면 만들지 않는다(288-2)", () => {
    assert.deepEqual(
      importBase("erp-gg", `# 메모 fake-memo-marker | 담당\n${GG.split("\n")[0]}|fake-legacy-pass\n${GG.split("\n")[1]}`),
      { ok: true, base: GG },
    );
    assert.deepEqual(importBase("erp-gg", ""), { ok: true, base: "" });
    const broken = importBase("erp-gg", `${GG}\nbroken line`);
    assert.equal(broken.ok, false);
    assert.match(broken.ok ? "" : broken.problem, /^erp-gg 운영 DB 접속 3번째 줄의 형식이 .*설정 탭에서 먼저 고친 뒤/);
  });

  test("288-1 비밀번호 때문에 거절한 것은 secret으로 알린다", () => {
    const secretField = parseImport(fileOf({ "erp-gg": { prodDatabases: [entry({ password: "fake-x" })] } }));
    const smuggled = parseImport(fileOf({ "erp-gg": { prodDatabases: [entry({ username: "fake-u|fake-p" })] } }));
    const other = parseImport(fileOf({ "erp-gg": { prodDatabases: [entry({ port: 0 })] } }));
    assert.deepEqual([secretField.ok || secretField.secret, smuggled.ok || smuggled.secret, other.ok || other.secret], [true, true, false]);
  });

  test("288-4 내보낼 내용이 64 KiB를 넘으면 파일을 만들지 않고 나눠 내보내라고 알린다", () => {
    const many = Array.from({ length: 450 }, (_, index) => `N${index}=prod-db.fake.example:1521:PROD1|fake-u`).join("\n");
    const result = buildExport({ "erp-gg": many });
    assert.equal(result.json, null);
    assert.match(result.notes.at(-1) ?? "", /64 KiB를 넘어 파일을 만들지 않았습니다.*프로젝트를 하나씩/);
    const fits = buildExport({ "erp-gg": many.split("\n").slice(0, 100).join("\n") });
    assert.ok(fits.json !== null && parseImport(fits.json).ok, "한도 안의 파일은 그대로 다시 가져온다");
  });

  test("288-7 형식보다 깊은 입력은 순회 전에 한국어로 거절하고 예외를 내지 않는다", () => {
    const deep = `${"[".repeat(30_000)}${"]".repeat(30_000)}`;
    assert.ok(deep.length < IMPORT_LIMIT_BYTES);
    assert.match(errorOf(deep), /^붙여넣은 내용의 중첩이 너무 깊습니다/);
    assert.match(errorOf(fileOf({ "erp-gg": { prodDatabases: [entry({ host: { a: { b: "x" } } })] } })), /^붙여넣은 내용의 중첩이 너무 깊습니다/);
    assert.match(errorOf(`{"a":"[[[[[[[[[[","format":"orca-tomcat-runner.settings"}`), /^지원하지 않는 version/, "문자열 안의 괄호는 세지 않는다");
  });

  test("재검토 288-4 원문은 한도 안이어도 정리한 글이 한도를 넘으면 거절한다", () => {
    const entries = (count: number) => Array.from({ length: count }, (_, index) => entry({ name: `N${index}`, port: 10000 }));
    let count = 1;
    while (fileOf({ "erp-gg": { prodDatabases: entries(count) } }).length <= IMPORT_LIMIT_BYTES) count++;
    const raw = fileOf({ "erp-gg": { prodDatabases: entries(count) } }).replaceAll('"port":10000', '"port":1e4');
    assert.ok(raw.length <= IMPORT_LIMIT_BYTES, "포트를 지수 표기로 적어 원문은 한도 안이다");
    assert.match(errorOf(raw), /^붙여넣은 내용을 정리하면 64 KiB를 넘어 읽지 않았습니다/);
  });

  test("재검토 288-4 parseImport가 돌려준 정규 글은 다시 넣어도 통과하고 같은 글이 된다", () => {
    const below = (count: number) => fileOf({ "erp-gg": { prodDatabases: Array.from({ length: count }, (_, index) => entry({ name: `N${index}` })) } });
    let count = 1;
    while (below(count + 1).length <= IMPORT_LIMIT_BYTES) count++;
    const inputs = [
      JSON.stringify(JSON.parse(fileOf({ "erp-gg": { prodDatabases: [entry()] }, "erp-ggfac": { prodDatabases: [entry({ name: "CONTROL" })] } })), null, 2),
      `{"format":"orca-tomcat-runner.settings","version":1,"projects":{"erp-gg":{"prodDatabases":[]}},"projects":{"erp-gg":{"prodDatabases":[${JSON.stringify(entry())}]}}}`,
      fileOf({ "erp-gg": { prodDatabases: [entry({ port: 10000 })] } }).replace('"port":10000', '"port":1e4'),
      below(count),
    ];
    for (const input of inputs) {
      const first = parseImport(input);
      assert.ok(first.ok, input.slice(0, 60));
      const again = parseImport(first.ok ? first.text : "");
      assert.ok(again.ok && first.ok && again.text === first.text, input.slice(0, 60));
    }
  });

  test("재검토 288-5 위치로 쓰이는 알 수 없는 이름도 40자로 자른다", () => {
    const long = `x${"unknown-top-field-".repeat(4)}`.padEnd(73, "y");
    assert.equal(long.length, 73);
    const error = errorOf(JSON.stringify({ [long]: { password: "fake-secret-value" }, format: "orca-tomcat-runner.settings", version: 1, projects: {} }));
    assert.match(error, /비밀번호처럼 보이는 필드/);
    assert.equal(error.includes(long), false, "73자 이름 전체를 싣지 않는다");
    assert.ok(error.includes(`${long.slice(0, 40)}…`));
    assert.equal(error.includes("fake-secret-value"), false);
    const nested = errorOf(fileOf({ "erp-gg": { prodDatabases: [entry({ [long]: "x" })] } }));
    assert.equal(nested.includes(long), false);
  });

  test("오류 문구에 싣는 이름에서 유니코드 제어·서식·줄 구분 문자를 없앤다", () => {
    const marks = ["\u0085", "\u200b", "\u202e", "\u2028"];
    const name = `x${marks.join("y")}z`;
    const errors = [
      errorOf(fileOf({ "erp-gg": { prodDatabases: [entry({ [name]: "x" })] } })),
      errorOf(JSON.stringify({ [name]: { password: "fake-secret-value" }, format: "orca-tomcat-runner.settings", version: 1, projects: {} })),
      errorOf(fileOf({ [name]: { prodDatabases: [entry()] } })),
    ];
    assert.match(errors[0], /알 수 없는 필드/);
    assert.match(errors[1], /비밀번호처럼 보이는 필드/);
    assert.match(errors[2], /알 수 없는 프로젝트/);
    for (const error of errors) for (const mark of marks) assert.equal(error.includes(mark), false, `U+${mark.codePointAt(0)!.toString(16)}: ${error}`);
  });

  test("288-7 전각 영문·분해형 한글 비밀번호 필드 이름도 비밀번호 전용 안내를 받는다", () => {
    for (const key of ["ｐａｓｓｗｏｒｄ", "비밀번호".normalize("NFD"), "ＰＷ"]) {
      const error = errorOf(fileOf({ "erp-gg": { prodDatabases: [entry({ [key]: "fake-secret-value" })] } }));
      assert.match(error, /비밀번호처럼 보이는 필드.*비밀번호는 파일에 넣지 않습니다/, key);
      assert.equal(error.includes("fake-secret-value"), false);
    }
  });
});
