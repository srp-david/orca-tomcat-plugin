import { mock } from "node:test";
import { afterEach, assert, describe, hostError, mockHost, mount, test, type MockHost, type TestElement, type TestPanel } from "orca/testing";
import { clampList } from "./budget.ts";
import { botChatSelecting, DEV_READY, erp, instance, scenarios, selectedOf, snapshot, stoppedInstance } from "./panel.fixtures.ts";
import * as panel from "./panel.tsx";
import type { ActionReply, DbPreflight, RunnerSnapshot } from "./protocol.ts";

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
      "runner.selectWorkspace": state,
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

  test("로컬 ERP 작업트리가 없을 때만 지금 탭의 사정과 함께 빈 안내를 보인다", async () => {
    const labels = { displayName: "x", branch: "main", erpType: null, instance: null };
    for (const [active, reason] of [
      [scenarios["non-erp"].active, /지원하는 ERP/],
      [{ kind: "remote", workspacePath: "/home/fake", workspaceKey: null, ...labels }, /원격/],
      [{ kind: "truncated", workspacePath: null, workspaceKey: null, ...labels }, /목록이 잘려/],
      [scenarios.empty.active, /erp-gg 작업트리를 열면/],
    ] as const) {
      const { view } = await show(snapshot({ active, instances: [] }));
      const empty = view.find({ type: "EmptyState", label: "열려 있는 로컬 ERP 작업트리가 없습니다" });
      assert.match(String(empty?.props.description), reason);
      assert.equal(view.find({ type: "Select" }), null);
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

describe("작업트리 선택기", () => {
  const FEAT_KEY = "key-erp-gg";
  const MAIN_KEY = "key-erp-gg-main";

  test("봇 채팅에서도 선택기와 고른 작업트리 카드, DEV 준비됨 배지를 보인다", async () => {
    const { view } = await show(scenarios["bot-chat-picker"]);
    const select = view.find({ type: "Select", label: "로컬 ERP 작업트리" });
    assert.ok(select);
    assert.deepEqual(select.props.options, [
      { value: FEAT_KEY, label: "erp-gg · feat/sr-333-fake [실행 중 :18080]" },
      { value: MAIN_KEY, label: "erp-gg · main" },
    ]);
    assert.equal(view.valueOf(select), FEAT_KEY);
    assert.equal(view.find({ type: "EmptyState" }), null);
    assert.equal(view.find({ type: "Badge", text: "DEV 준비됨" })?.props.tone, "success");
    assert.ok(view.find({ text: "HYPERTEXERP · DEV ***:1521/dev" }));
    assert.equal(only(view.findAll({ type: "Card" })).label, "erp-gg");
    assert.deepEqual(buttons(view), ["동기화", "재시작", "중지", "브라우저 열기 ↗", "새로고침", "브라우저", "중지"]);
    assertClean(view);
  });

  test("선택기에서 고르면 runner.selectWorkspace를 보내고 답한 상태를 그린다", async () => {
    const chosen = scenarios["bot-chat-prod-blocked"];
    const { view, host } = await show(scenarios["bot-chat-picker"], { "runner.selectWorkspace": chosen });
    await view.select({ type: "Select" }, MAIN_KEY);
    assert.deepEqual(requestsOf(host, "runner.selectWorkspace"), [{ workspaceKey: MAIN_KEY }]);
    assert.equal(view.valueOf({ type: "Select" }), MAIN_KEY);
    assert.equal(view.find({ type: "Badge", text: "운영 DB 차단 예정" })?.props.tone, "danger");
    assertClean(view);
  });

  test("고르지 못하면 이유를 보이고 보던 카드를 그대로 둔다", async () => {
    const refused: ActionReply = { ok: false, code: "WORKSPACE_NOT_FOUND", message: "목록에 없습니다" };
    const { view } = await show(scenarios["bot-chat-picker"], { "runner.selectWorkspace": refused });
    await view.select({ type: "Select" }, MAIN_KEY);
    assert.ok(view.find({ type: "Callout", text: /목록에 없습니다/ }));
    assert.equal(view.find({ type: "Badge", text: "DEV 준비됨" })?.props.tone, "success");
  });

  test("운영 DB 차단 예정·context.xml 없음이면 경고하고 기동을 막는다", async () => {
    for (const [status, label, tone] of [
      ["prod_blocked", "운영 DB 차단 예정", "danger"],
      ["context_missing", "context.xml 없음", "warning"],
    ] as const) {
      const dbPreflight: DbPreflight = { status, label, detail: "사유" };
      const { view, host } = await show(snapshot({ active: scenarios.stopped.active, selected: selectedOf(erp(stoppedInstance()), dbPreflight) }));
      assert.equal(view.find({ type: "Badge", text: label })?.props.tone, tone);
      const warning = view.find({ type: "Callout", text: /기동을 거절할 설정/ });
      assert.deepEqual([warning?.props.tone, warning?.props.title], ["warning", label]);
      for (const text of ["기동", "디버그 기동"]) assert.equal(view.find({ role: "button", text })?.disabled, true, text);
      await assert.rejects(view.press({ text: "기동" }), /disabled/);
      assert.deepEqual(requestsOf(host, "runner.start"), []);
      assertClean(view);
      await view.unmount();
    }
  });

  test("차단 예정이어도 이미 실행 중인 인스턴스의 중지와 브라우저 열기는 막지 않는다", async () => {
    const blocked: DbPreflight = { status: "prod_blocked", label: "운영 DB 차단 예정", detail: "" };
    const { view, host } = await show(botChatSelecting(blocked));
    assert.equal(inCard(view, /중지/).disabled, false);
    assert.equal(inCard(view, /브라우저 열기/).disabled, false);
    await view.press(inCard(view, /중지/));
    await view.press(inCard(view, /중지/));
    assert.equal(requestsOf(host, "runner.stop").length, 1);
    await view.press(inCard(view, /브라우저 열기/));
    assert.equal(host.callsOf("shell.openExternal").length, 1);
  });

  test("DB 사전 진단 상태마다 배지 색이 정해져 있고 확인 중·설정 문제에는 기동을 막지 않는다", async () => {
    const tones = {
      checking: "neutral",
      dev_ready: "success",
      prod_blocked: "danger",
      context_missing: "warning",
      config_issue: "warning",
      unknown: "warning",
    } as const;
    for (const [status, tone] of Object.entries(tones)) {
      const dbPreflight = { status, label: `라벨-${status}`, detail: "" } as DbPreflight;
      const { view } = await show(snapshot({ active: scenarios.stopped.active, selected: selectedOf(erp(null), dbPreflight) }));
      assert.equal(view.find({ type: "Badge", text: `라벨-${status}` })?.props.tone, tone, status);
      const blocks = status === "prod_blocked" || status === "context_missing";
      assert.equal(view.find({ role: "button", text: "기동" })?.disabled, blocks, status);
      await view.unmount();
    }
  });

  test("로컬 ERP가 하나도 잡히지 않아도 목록이 잘렸거나 읽지 못했다는 안내를 보인다", async () => {
    for (const [patch, text] of [
      [{ workspacesTruncated: true }, /목록이 잘려/],
      [{ workspacesError: "작업공간 목록을 읽지 못했습니다. 새로고침해 다시 시도하세요." }, /목록을 읽지 못했습니다/],
    ] as const) {
      const { view } = await show({ ...scenarios["non-erp"], ...patch });
      assert.ok(view.find({ type: "EmptyState", label: "열려 있는 로컬 ERP 작업트리가 없습니다" }));
      assert.equal(view.find({ type: "Callout", text })?.props.tone, "warning");
      assertClean(view);
      await view.unmount();
    }
  });

  test("목록이 잘렸거나 선택기 한도를 넘으면 짧게 알린다", async () => {
    const state = { ...botChatSelecting(DEV_READY), workspacesTruncated: true, workspacesTotal: 60 };
    const { view } = await show(state);
    assert.ok(view.find({ type: "Callout", text: /목록이 잘려/ }));
    assert.ok(view.find({ text: /외 58개/ }));
    assertClean(view);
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

  test("보임 알림이 실패하면 다음 갱신에서 다시 알린다", async () => {
    let attempts = 0;
    const { view, host } = await show(scenarios.running, {
      "runner.visibility": () => {
        attempts++;
        if (attempts === 1) throw hostError("unavailable", "worker가 아직 없습니다");
        return null;
      },
    });
    await view.settled();
    await view.press({ text: "새로고침" });
    await view.settled();
    assert.deepEqual(requestsOf(host, "runner.visibility"), [{ visible: true }, { visible: true }]);
    await view.rerender();
    assert.equal(requestsOf(host, "runner.visibility").length, 2);
  });

  test("숨김 알림을 보내는 동안 다시 보이면 끝난 뒤 마지막 값인 보임을 다시 알린다", async () => {
    let shown: TestPanel | null = null;
    let holding = false;
    const { view, host } = await show(scenarios.running, {
      "runner.visibility": ({ visible }: { visible: boolean }) => {
        if (!holding || visible) return null;
        holding = false;
        return new Promise<null>((resolve) => {
          setTimeout(() => {
            void shown?.setVisible(true);
            setTimeout(() => resolve(null), 20);
          }, 20);
        });
      },
    });
    shown = view;
    await view.settled();
    holding = true;
    await view.setVisible(false);
    for (let wait = 0; wait < 50 && requestsOf(host, "runner.visibility").length < 3; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await view.settled();
    assert.deepEqual(requestsOf(host, "runner.visibility"), [{ visible: true }, { visible: false }, { visible: true }]);
  });

  test("숨김 알림이 걸린 동안 다시 보였다가 패널을 닫으면 늦은 답 뒤에도 보임을 다시 보내지 않는다", async () => {
    let shown: TestPanel | null = null;
    let holding = false;
    const { view: opened, host } = await show(scenarios.running, {
      "runner.visibility": ({ visible }: { visible: boolean }) => {
        if (!holding || visible) return null;
        holding = false;
        return new Promise<null>((resolve) => {
          setTimeout(() => {
            void shown?.setVisible(true);
            setTimeout(() => {
              void shown?.unmount();
              setTimeout(() => resolve(null), 20);
            }, 20);
          }, 20);
        });
      },
    });
    shown = opened;
    await opened.settled();
    holding = true;
    await opened.setVisible(false);
    view = null;
    await new Promise((resolve) => setTimeout(resolve, 150));
    const sent = requestsOf(host, "runner.visibility");
    assert.deepEqual(sent.at(-1), { visible: false });
    assert.deepEqual(sent.slice(2), sent.slice(2).filter((input) => !(input as { visible: boolean }).visible));
    assert.deepEqual(sent.slice(0, 2), [{ visible: true }, { visible: false }]);
  });

  test("숨김이 이미 전달됐으면 패널을 닫아도 숨김을 다시 보내지 않는다", async () => {
    const { view: opened, host } = await show(scenarios.running);
    await opened.settled();
    await opened.setVisible(false);
    await opened.settled();
    assert.deepEqual(requestsOf(host, "runner.visibility"), [{ visible: true }, { visible: false }]);
    await opened.unmount();
    view = null;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requestsOf(host, "runner.visibility"), [{ visible: true }, { visible: false }]);
  });

  test("앞선 보임 알림이 실패하면 그동안 바뀐 최신 값을 바로 보낸다", async () => {
    let shown: TestPanel | null = null;
    let calls = 0;
    const { view: opened, host } = await show(scenarios.running, {
      "runner.visibility": () => {
        calls++;
        if (calls !== 2) return null;
        return new Promise<null>((_resolve, reject) => {
          setTimeout(() => {
            void shown?.setVisible(false);
            setTimeout(() => reject(hostError("unavailable", "worker가 바쁩니다")), 20);
          }, 20);
        });
      },
    });
    shown = opened;
    await opened.settled();
    await opened.post("runner.changed", scenarios.running);
    for (let wait = 0; wait < 50 && requestsOf(host, "runner.visibility").length < 3; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await opened.settled();
    assert.deepEqual(requestsOf(host, "runner.visibility"), [{ visible: true }, { visible: true }, { visible: false }]);
  });

  test("패널을 닫으면 보이지 않는다고 알린다", async () => {
    const { view: shown, host } = await show(scenarios.running);
    await shown.unmount();
    view = null;
    assert.deepEqual(requestsOf(host, "runner.visibility").at(-1), { visible: false });
  });
});
