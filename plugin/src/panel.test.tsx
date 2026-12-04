import { mock } from "node:test";
import { afterEach, assert, describe, hostError, mockHost, mount, test, type MockHost, type TestElement, type TestPanel } from "orca/testing";
import { clampList } from "./budget.ts";
import { erp, instance, scenarios, snapshot, stoppedInstance } from "./panel.fixtures.ts";
import * as panel from "./panel.tsx";
import type { ActionReply, RunnerSnapshot } from "./protocol.ts";

const ACCEPTED: ActionReply = { ok: true, accepted: true, actionId: "00000000-0000-4000-8000-00000000000a" };
const TARGET = {
  workspaceKey: "key-erp-gg",
  instanceId: "0123456789ab",
  instanceUuid: "00000000-0000-4000-8000-000000000001",
};

let view: TestPanel | null = null;
afterEach(async () => {
  mock.timers.reset();
  await view?.unmount();
  view = null;
});

async function show(state: RunnerSnapshot, requests: Record<string, unknown> = {}): Promise<{ view: TestPanel; host: MockHost }> {
  const host = mockHost({
    requests: {
      "runner.snapshot": state,
      "runner.refresh": state,
      "runner.visibility": null,
      "runner.start": ACCEPTED,
      "runner.stop": ACCEPTED,
      "runner.restart": ACCEPTED,
      "runner.sync": ACCEPTED,
      ...requests,
    },
    results: { "shell.openExternal": { opened: true } },
  });
  view = await mount(panel, { host });
  return { view, host };
}

function requestsOf(host: MockHost, name: string): unknown[] {
  return (host.callsOf("plugin.request") as { name: string; input?: unknown }[])
    .filter((call) => call.name === name)
    .map((call) => call.input);
}

const DELETED_ID = "aaaaaaaaaaaa";
function only(found: TestElement[]): TestElement {
  assert.equal(found.length, 1);
  return found[0]!;
}
function inRow(shown: TestPanel, id: string, text: RegExp): TestElement {
  return only(shown.findAll({ role: "button", text }).filter(({ path }) => path.split("/").includes(id)));
}
function inCard(shown: TestPanel, text: RegExp): TestElement {
  const { path: card } = only(shown.findAll({ type: "Card" }));
  return only(shown.findAll({ role: "button", text }).filter(({ path }) => path.startsWith(`${card}/`)));
}
const buttons = (shown: TestPanel) => shown.findAll({ role: "button" }).map(({ text, label }) => text || label);

function assertClean(shown: TestPanel): void {
  assert.deepEqual(shown.errors, []);
  assert.deepEqual(shown.warnings, []);
  assert.deepEqual(shown.refusals, []);
}

describe("현재 워크트리 카드", () => {
  test("중지 상태에서는 기동과 디버그 기동만 보인다", async () => {
    for (const own of [null, stoppedInstance(), stoppedInstance({ status: "stale" })]) {
      const { view } = await show(snapshot({ active: erp(own) }));
      assert.deepEqual(buttons(view), ["기동", "디버그 기동", "새로고침"]);
      assert.ok(view.find({ text: own?.status ?? "stopped" }));
      assertClean(view);
      await view.unmount();
    }
  });

  test("실행 중에는 제어 버튼과 접속 정보를 보인다", async () => {
    const { view } = await show(snapshot({ active: erp(instance()) }));
    assert.deepEqual(buttons(view), ["동기화", "재시작", "중지", "브라우저 열기 ↗", "새로고침", "브라우저", "중지"]);
    const facts = view.find({ type: "KeyValue" })?.props.items as { label: string; value: unknown }[];
    assert.deepEqual(
      facts.map(({ label, value }) => `${label}=${value}`),
      [
        "URL=http://127.0.0.1:18080/hypertexERP/",
        "HTTP=18080",
        "Shutdown=18500",
        "JDWP=15005",
        "PID=4242",
        "DB=HYPERTEXERP · DEV ***:1521/dev",
        "로그=C:\\otr\\instances\\0123456789ab\\logs\\stdout.log",
      ],
    );
    assertClean(view);
  });

  test("기동 중에는 단계만 보이고 바꾸는 버튼이 없다", async () => {
    const { view } = await show(scenarios.starting);
    assert.ok(view.find({ type: "Spinner", label: /빌드/ }));
    assert.deepEqual(buttons(view), ["새로고침"]);
    await view.post("runner.changed", snapshot({ active: erp(stoppedInstance()), pending: [{ actionId: "a", kind: "start", workspaceKey: TARGET.workspaceKey }] }));
    assert.ok(view.find({ type: "Spinner" }));
    assert.deepEqual(buttons(view), ["새로고침"]);
    assertClean(view);
  });

  test("멈추지 못한 JVM이 남았으면 재시작과 중지만 보인다", async () => {
    const { view } = await show(snapshot({ active: erp(instance({ status: "failed", openableUrl: null })), instances: [] }));
    assert.deepEqual(buttons(view), ["재시작", "중지", "새로고침"]);
  });

  test("마지막 오류와 명령 결과를 Callout으로 보인다", async () => {
    const { view } = await show(scenarios.error);
    const callout = view.find({ type: "Callout" });
    assert.equal(callout?.props.tone, "danger");
    assert.match(callout?.text ?? "", /Gradle classes 빌드가 실패했습니다/);
    await view.post(
      "runner.changed",
      snapshot({
        active: erp(stoppedInstance()),
        notices: [{ actionId: "a", kind: "start", workspaceKey: TARGET.workspaceKey, tone: "danger", message: "기동하지 못했습니다" }],
        cliError: "CLI를 찾지 못했습니다",
      }),
    );
    assert.deepEqual(view.findAll({ type: "Callout" }).map(({ props }) => props.tone), ["warning", "danger"]);
    assertClean(view);
  });

  test("비-ERP·원격·잘린 목록·포커스 없음은 안내만 보인다", async () => {
    const labels = { displayName: "x", branch: "main", erpType: null, instance: null };
    for (const [active, title] of [
      [scenarios["non-erp"].active, /지원하는 ERP/],
      [{ kind: "remote", workspacePath: "/home/fake", workspaceKey: null, ...labels }, /원격/],
      [{ kind: "truncated", workspacePath: null, workspaceKey: null, ...labels }, /목록/],
      [scenarios.empty.active, /워크트리/],
    ] as const) {
      const { view } = await show(snapshot({ active, instances: [] }));
      assert.ok(view.find({ type: "EmptyState", label: title }), String(title));
      assert.deepEqual(buttons(view), ["새로고침"]);
      assertClean(view);
      await view.unmount();
    }
  });

  test("worker가 답하기 전과 답하지 못한 때를 구별해 보인다", async () => {
    const { view } = await show(scenarios.empty, {
      "runner.snapshot": () => {
        throw hostError("unavailable", "worker가 없습니다");
      },
    });
    assert.match(view.find({ type: "Callout" })?.text ?? "", /worker가 없습니다/);
  });
});

describe("제어 요청", () => {
  test("기동은 화면의 워크트리 경로와 디버그 여부를 보낸다", async () => {
    const { view, host } = await show(scenarios.stopped);
    await view.press({ text: "기동" });
    await view.press({ text: "디버그 기동" });
    assert.deepEqual(requestsOf(host, "runner.start"), [
      { workspaceKey: TARGET.workspaceKey, debug: false },
      { workspaceKey: TARGET.workspaceKey, debug: true },
    ]);
  });

  test("재시작·동기화는 보고 있던 인스턴스 식별자를 보낸다", async () => {
    const { view, host } = await show(scenarios.running);
    await view.press({ text: "재시작" });
    await view.press({ text: "동기화" });
    assert.deepEqual(requestsOf(host, "runner.restart"), [TARGET]);
    assert.deepEqual(requestsOf(host, "runner.sync"), [TARGET]);
    assertClean(view);
  });

  test("거절된 이유를 보이고 다음 명령에서 지운다", async () => {
    let reply: ActionReply = { ok: false, code: "STALE_TARGET", message: "보고 있던 대상이 바뀌었습니다" };
    const { view } = await show(scenarios.running, { "runner.restart": () => reply });
    await view.press({ text: "재시작" });
    assert.ok(view.find({ type: "Callout", text: /대상이 바뀌었습니다/ }));
    reply = ACCEPTED;
    await view.press({ text: "재시작" });
    assert.equal(view.find({ type: "Callout" }), null);
  });

  test("새로고침은 worker에 다시 묻고 그 결과를 그린다", async () => {
    const { view, host } = await show(scenarios.running, { "runner.refresh": scenarios.stopped });
    await view.press({ text: "새로고침" });
    assert.equal(requestsOf(host, "runner.refresh").length, 1);
    assert.ok(view.find({ text: "기동" }));
  });
});

describe("2단계 중지", () => {
  test("한 번 누르면 확인으로 바뀌고 다시 눌러야 보낸다", async () => {
    const { view, host } = await show(scenarios.running);
    await view.press(inCard(view, /중지/));
    assert.equal(inCard(view, /중지/).text, "정말 중지");
    assert.deepEqual(requestsOf(host, "runner.stop"), []);
    await view.press(inCard(view, /중지/));
    assert.deepEqual(requestsOf(host, "runner.stop"), [{ ...TARGET, from: "card" }]);
    assert.equal(inCard(view, /중지/).text, "중지");
    assertClean(view);
  });

  test("3초가 지나면 원래 버튼으로 돌아온다", async () => {
    const { view, host } = await show(scenarios.running);
    mock.timers.enable({ apis: ["setTimeout"] });
    await view.press(inCard(view, /중지/));
    mock.timers.tick(2_999);
    await view.settled();
    assert.equal(inCard(view, /중지/).text, "정말 중지");
    mock.timers.tick(1);
    await view.settled();
    assert.equal(inCard(view, /중지/).text, "중지");
    await view.press(inCard(view, /중지/));
    assert.deepEqual(requestsOf(host, "runner.stop"), []);
  });

  test("확인 중에 다른 버튼을 누르면 앞 버튼의 3초가 새 확인을 풀지 않는다", async () => {
    const { view } = await show(scenarios.running);
    mock.timers.enable({ apis: ["setTimeout"] });
    await view.press(inCard(view, /중지/));
    mock.timers.tick(2_000);
    await view.press(inRow(view, DELETED_ID, /중지/));
    assert.equal(inCard(view, /중지/).text, "중지");
    mock.timers.tick(2_000);
    await view.settled();
    assert.equal(inRow(view, DELETED_ID, /중지/).text, "정말 중지");
    mock.timers.tick(1_000);
    await view.settled();
    assert.equal(inRow(view, DELETED_ID, /중지/).text, "중지");
  });

  test("확인을 기다리는 동안 다른 기동으로 바뀌면 확인이 풀린다", async () => {
    const { view, host } = await show(scenarios.running);
    await view.press(inCard(view, /중지/));
    const replaced = instance({ instanceUuid: "00000000-0000-4000-8000-000000000009" });
    await view.post("runner.changed", snapshot({ active: erp(replaced) }));
    assert.equal(inCard(view, /중지/).text, "중지");
    await view.press(inCard(view, /중지/));
    assert.deepEqual(requestsOf(host, "runner.stop"), []);
  });

  test("목록의 중지는 그 행의 인스턴스를 보낸다", async () => {
    const { view, host } = await show(scenarios.running);
    await view.press(inRow(view, DELETED_ID, /중지/));
    await view.press(inRow(view, DELETED_ID, /중지/));
    assert.deepEqual(requestsOf(host, "runner.stop"), [
      {
        workspaceKey: "key-deleted",
        instanceId: "aaaaaaaaaaaa",
        instanceUuid: "00000000-0000-4000-8000-000000000002",
        from: "list",
      },
    ]);
  });
});

describe("인스턴스 목록", () => {
  test("전체 인스턴스를 보이고 삭제된 워크트리를 경고한다", async () => {
    const { view } = await show(scenarios.running);
    assert.deepEqual(view.findAll({ type: "ListItem" }).map(({ label }) => label), ["erp-gg", "deleted"]);
    const badges = view.findAll({ text: "워크트리 없음" });
    assert.equal(badges.length, 1);
    assert.equal(badges[0]?.props.tone, "warning");
    assert.ok(view.find({ type: "Heading", text: /인스턴스 2 · 실행 중 2/ }));
    assertClean(view);
  });

  test("중지된 인스턴스에는 버튼이 없고 다른 워크트리의 결과도 보인다", async () => {
    const other = stoppedInstance({ id: "bbbbbbbbbbbb", workspaceName: "other", workspaceKey: "key-other" });
    const { view } = await show(
      snapshot({
        instances: [other],
        invalidStates: 2,
        notices: [{ actionId: "a", kind: "stop", workspaceKey: other.workspaceKey, tone: "danger", message: "끝나지 않았습니다" }],
      }),
    );
    assert.deepEqual(buttons(view), ["새로고침"]);
    assert.match(view.find({ type: "Callout" })?.text ?? "", /끝나지 않았습니다/);
    assert.ok(view.find({ type: "Text", text: /2개/ }));
  });

  for (const [total, shown, omitted] of [[49, 49, null], [50, 50, null], [51, 50, "외 1개 더 있음"]] as const) {
    test(`전체 ${total}개 가운데 ${shown}개를 그리고 생략 수를 밝힌다`, async () => {
      const rows = Array.from({ length: shown }, (_, at) => instance({ id: at.toString(16).padStart(12, "0") }));
      const { view } = await show(snapshot({ instances: rows, totals: { instances: total, active: total } }));
      assert.equal(view.findAll({ type: "ListItem" }).length, shown);
      assert.ok(view.find({ type: "Heading", text: `인스턴스 ${total} · 실행 중 ${total}` }));
      assert.equal(view.find({ type: "Text", text: /더 있음/ })?.text ?? null, omitted);
      assertClean(view);
    });
  }

  test("경로가 긴 인스턴스 50개도 패널 한도 안에서 그린다", async () => {
    const many = Array.from({ length: 50 }, (_, at) =>
      instance({ id: at.toString(16).padStart(12, "0"), workspaceName: `w${at}`, displayPath: "긴".repeat(250) }),
    );
    const { view } = await show(snapshot({ instances: many }));
    assert.equal(view.findAll({ type: "ListItem" }).length, 50);
    assertClean(view);
  });
});

describe("긴 접속 정보", () => {
  const facts = (shown: TestPanel) =>
    Object.fromEntries(
      (shown.find({ type: "KeyValue" })?.props.items as { label: string; value: unknown }[]).map(({ label, value }) => [label, value]),
    );

  test("DB 650개 요약이 들어간 카드도 접속 정보를 모두 그린다", async () => {
    const db = clampList(Array.from({ length: 650 }, (_, at) => `가짜DB${at} · DEV ***:1521/dev`));
    const { view } = await show(snapshot({ active: erp(instance({ db })) }));
    assertClean(view);
    const shown = facts(view);
    assert.equal(shown.URL, "http://127.0.0.1:18080/hypertexERP/");
    assert.equal(shown.HTTP, 18080);
    assert.equal(shown.PID, 4242);
    assert.match(String(shown.DB), /외 \d+건$/);
  });

  test("한도를 넘는 값이 와도 줄여서 그리고 생략 건수와 파일 이름을 남긴다", async () => {
    const logPath = `C:\\${"x".repeat(2_034)}\\stdout.log`;
    assert.equal(logPath.length, 2_048);
    const db = `${"가".repeat(3_000)} 외 523건`;
    const { view } = await show(snapshot({ active: erp(instance({ db, logPath, url: `http://127.0.0.1:18080/${"y".repeat(2_000)}` })) }));
    assertClean(view);
    const shown = facts(view);
    for (const value of Object.values(shown)) assert.ok(String(value).length <= 1_024);
    assert.match(String(shown.URL), /^http:\/\/127\.0\.0\.1:18080\//);
    assert.equal(shown.HTTP, 18080);
    assert.equal(shown.PID, 4242);
    assert.match(String(shown.DB), /외 523건$/);
    assert.match(String(shown["로그"]), /stdout\.log$/);
  });
});

describe("조회 실패", () => {
  test("조회 오류를 알리고 확인되지 않은 인스턴스에는 버튼을 두지 않는다", async () => {
    const stale = instance({ stateReadable: false, openableUrl: null });
    const { view } = await show(snapshot({ active: erp(stale), readError: "상태 파일 1개를 읽지 못했습니다(EISDIR)." }));
    assert.deepEqual(buttons(view), ["새로고침"]);
    assert.equal(view.findAll({ text: "조회 실패" }).length, 2);
    const callout = view.find({ type: "Callout" });
    assert.equal(callout?.props.tone, "warning");
    assert.match(callout?.text ?? "", /EISDIR/);
    assertClean(view);
  });
});

describe("URL 열기", () => {
  test("준비가 확인된 인스턴스의 URL을 shell.openExternal로 연다", async () => {
    const { view, host } = await show(scenarios.running);
    await view.press({ text: "브라우저 열기 ↗" });
    await view.press(inRow(view, DELETED_ID, /브라우저/));
    assert.deepEqual(host.callsOf("shell.openExternal"), [
      { url: "http://127.0.0.1:18080/hypertexERP/" },
      { url: "http://127.0.0.1:18081/hypertexERP/" },
    ]);
    assertClean(view);
  });

  const REFUSED = [
    "http://localhost:18080/hypertexERP/",
    "http://192.0.2.1:18080/hypertexERP/",
    "https://127.0.0.1:18080/hypertexERP/",
    "http://127.0.0.1/hypertexERP/",
    "http://127.0.0.1:18081/hypertexERP/",
    "http://127.0.0.1:18080/other/",
    "http://127.0.0.1:18080/hypertexERP2/index.jsp",
    "http://127.0.0.1:18080/hypertexerp/",
    "http://127.0.0.1:18080@x/hypertexERP/",
    "http://user@127.0.0.1:18080/hypertexERP/",
    `http://127.0.0.1:18080/hypertexERP/${".."}/x`,
    "http://127.0.0.1:18080/hypertexERP/%2e%2e/x",
    "http://127.0.0.1:18080/hypertexERP/%2E%2e/hypertexERP/",
    "http://127.0.0.1:18080/hypertexERP/%252e%252e/x",
    "http://127.0.0.1:18080/hypertexERP/%2fx",
    "http://127.0.0.1:18080/hypertexERP%2f..%2fx",
    "http://127.0.0.1:18080/hypertexERP/%5cx",
    "http://127.0.0.1:18080/hypertexERP/%255cx",
    "http://127.0.0.1:18080/hypertexERP\\..\\x",
    "http://127.0.0.1:18080/hypertexERP/%zz",
    "file:///C:/hypertexERP/",
    "javascript:alert(1)",
    "",
  ];

  test("준비되지 않았거나 인스턴스의 ERP 컨텍스트를 벗어난 URL은 열 수 없다", async () => {
    for (const openableUrl of [null, ...REFUSED]) {
      const { view, host } = await show(snapshot({ active: erp(instance({ openableUrl })) }));
      assert.equal(view.find({ text: /브라우저/ }), null, String(openableUrl));
      assert.deepEqual(host.callsOf("shell.openExternal"), []);
      await view.unmount();
    }
  });

  test("검증한 URL을 정규화한 값만 연다", async () => {
    for (const [openableUrl, opened] of [
      ["http://127.0.0.1:18080/hypertexERP", "http://127.0.0.1:18080/hypertexERP"],
      ["HTTP://127.0.0.1:018080/hypertexERP/index.jsp?a=1", "http://127.0.0.1:18080/hypertexERP/index.jsp?a=1"],
    ] as const) {
      const { view, host } = await show(snapshot({ active: erp(instance({ openableUrl })) }));
      await view.press({ text: "브라우저 열기 ↗" });
      assert.deepEqual(host.callsOf("shell.openExternal"), [{ url: opened }]);
      await view.unmount();
    }
  });
});

describe("가시성", () => {
  test("보임 여부가 바뀔 때만 worker에 알린다", async () => {
    const { view, host } = await show(scenarios.running);
    await view.rerender();
    await view.setVisible(false);
    await view.setVisible(true);
    assert.deepEqual(requestsOf(host, "runner.visibility"), [{ visible: true }, { visible: false }, { visible: true }]);
  });

  test("worker가 다시 떠서 상태를 밀어 주면 보임 여부를 다시 알린다", async () => {
    const { view, host } = await show(scenarios.running);
    await view.post("runner.changed", scenarios.stopped);
    assert.deepEqual(requestsOf(host, "runner.visibility"), [{ visible: true }, { visible: true }]);
  });

  test("패널을 닫으면 보이지 않는다고 알린다", async () => {
    const { view: shown, host } = await show(scenarios.running);
    await shown.unmount();
    view = null;
    assert.deepEqual(requestsOf(host, "runner.visibility").at(-1), { visible: false });
  });
});
