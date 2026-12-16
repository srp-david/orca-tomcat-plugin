import { mock } from "node:test";
import { settings, storage, type JsonValue } from "orca";
import { afterEach, assert, describe, hostError, mockHost, mount, test, type MockHost, type TestElement, type TestPanel } from "orca/testing";
import { clampList } from "./budget.ts";
import {
  botChatSelecting,
  cleanupInstance,
  dcode,
  dcodeInstance,
  DEV_READY,
  ENV_READY,
  erp,
  ggfac,
  ggfacInstance,
  instance,
  multiProject,
  preflightOf,
  prodLists,
  prodSecretsOf,
  scenarios,
  selectedOf,
  snapshot,
  stoppedInstance,
} from "./panel.fixtures.ts";
import { createNoticeMemory } from "./notice-memory.ts";
import * as panel from "./panel.tsx";
import type { ActionReply, DbPreflight, ProdBlock, ProdSecretsView, RunnerSnapshot, SettingsReply } from "./protocol.ts";

const NOTICE_TEN_SECONDS = 10_000;
const noticeMemory = createNoticeMemory(storage);
const HIDE_NOTICES = { "runner.hideNotices": (input: { keys: string[] }) => noticeMemory.hide(input) };
const missingPasswords = (message: string): ProdBlock => ({ cause: "missing-passwords", message });
const ACCEPTED: ActionReply = { ok: true, accepted: true, actionId: "00000000-0000-4000-8000-00000000000a" };
const TARGET = {
  workspaceKey: "key-erp-gg",
  instanceId: "0123456789ab",
  instanceUuid: "00000000-0000-4000-8000-000000000001",
};

let view: TestPanel | null = null;
// Node 모의 타이머는 reset 뒤에도 남은 핸들의 큐 위치를 지우지 않아, 패널을 먼저 닫아 모의 clearTimeout으로 정리한다.
afterEach(async () => {
  await view?.unmount();
  view = null;
  mock.timers.reset();
});

type Shown = { view: TestPanel; host: MockHost };
type TabKey = "run" | "instances" | "settings" | "share";

async function show(
  state: RunnerSnapshot,
  requests: Record<string, unknown> = {},
  {
    tab = "run",
    settings = {},
    secrets = {},
    results = {},
  }: { tab?: TabKey; settings?: Record<string, string>; secrets?: Record<string, string>; results?: Record<string, unknown> } = {},
): Promise<Shown> {
  const host = mockHost({
    settings,
    secrets,
    requests: {
      "runner.snapshot": state,
      "runner.refresh": state,
      "runner.visibility": null,
      "runner.start": ACCEPTED,
      "runner.stop": ACCEPTED,
      "runner.restart": ACCEPTED,
      "runner.sync": ACCEPTED,
      "runner.selectWorkspace": state,
      ...HIDE_NOTICES,
      ...requests,
    },
    results: { "shell.openExternal": { opened: true }, ...results },
  });
  view = await mount(panel, { host });
  if (tab !== "run") await view.select({ type: "Tabs" }, tab);
  return { view, host };
}

const showList = (state: RunnerSnapshot, requests: Record<string, unknown> = {}) => show(state, requests, { tab: "instances" });

function requestsOf(host: MockHost, name: string): unknown[] {
  return (host.callsOf("plugin.request") as { name: string; input?: unknown }[])
    .filter((call) => call.name === name)
    .map((call) => call.input);
}

/** 패널의 settled는 붙잡아 둔 응답이 오기 전까지 끝나지 않는다. */
async function until(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 50 && !done(); turn++) await new Promise<void>((next) => queueMicrotask(next));
}
const untilRequested = (host: MockHost, name: string) => until(() => requestsOf(host, name).length > 0);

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

/** 설정 탭의 접힌 구역을 편다(문제가 없으면 접혀 있다). */
async function expand(shown: TestPanel, ...titles: string[]): Promise<void> {
  const all = titles.length > 0 ? titles : ["운영 DB 접속", "실행 경로 (고급)"];
  for (const title of all) {
    const section = shown.find({ type: "Collapsible", label: title });
    if (section !== null && section.props.open !== true) await shown.toggle({ type: "Collapsible", label: title });
  }
}

/** 화면 어딘가(칸 오류·안내 글 포함)에 이 글이 보이는지 */
const shows = (shown: TestPanel, text: RegExp): boolean => text.test(JSON.stringify(shown.tree()));

const STATUS_TEXT: Record<string, string> = { stopped: "중지됨", stale: "기록만 남음", running: "실행 중", failed: "실패" };

function assertClean(shown: TestPanel): void {
  assert.deepEqual(shown.errors, []);
  assert.deepEqual(shown.warnings, []);
  assert.deepEqual(shown.refusals, []);
}

describe("현재 워크트리 카드", () => {
  test("중지 상태에서는 기동과 디버그 기동만 보인다", async () => {
    for (const own of [null, stoppedInstance(), stoppedInstance({ status: "stale" })]) {
      const { view } = await show(snapshot({ active: erp(own) }));
      assert.deepEqual(buttons(view), ["새로고침", "기동", "디버그 기동"]);
      assert.ok(view.find({ type: "Badge", text: STATUS_TEXT[own?.status ?? "stopped"] }));
      assertClean(view);
      await view.unmount();
    }
  });

  test("실행 탭은 상태·URL·제어 버튼만 보이고 포트·PID·DB·로그는 자세히에 접혀 있다", async () => {
    const { view } = await show(snapshot({ active: erp(instance()) }));
    assert.deepEqual(buttons(view), ["새로고침", "동기화", "재시작", "중지", "브라우저 열기 ↗"], "인스턴스 목록은 실행 탭에 없다");
    assert.ok(view.find({ type: "Code", text: "http://127.0.0.1:18080/hypertexERP/" }));
    assert.equal(view.find({ type: "KeyValue", label: "접속 정보" }), null, "자세히는 기본으로 접혀 있다");
    assert.equal(view.find({ type: "Collapsible", label: "자세히" })?.props.defaultOpen, false);
    assert.equal(view.find({ type: "List" }), null);
    await view.toggle({ type: "Collapsible", label: "자세히" });
    const facts = view.find({ type: "KeyValue", label: "접속 정보" })?.props.items as { label: string; value: unknown }[];
    assert.deepEqual(
      facts.map(({ label, value }) => `${label}=${value}`),
      [
        "HTTP=18080",
        "Shutdown=18500",
        "JDWP=15005",
        "PID=4242",
        "DB=개발 DB(운영 목록에 없음): HYPERTEXERP",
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
    assert.deepEqual(buttons(view), ["새로고침", "재시작", "중지"]);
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
      [scenarios.empty.active, /erp-gg, erp-ggfac, erp-dcode 작업트리를 열면/],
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

  test("봇 채팅에서도 선택기와 고른 작업트리 카드, 개발 DB 배지를 보인다", async () => {
    const { view } = await show(scenarios["bot-chat-picker"]);
    const select = view.find({ type: "Select", label: "로컬 ERP 작업트리" });
    assert.ok(select);
    assert.deepEqual(select.props.options, [
      { value: "project:erp-gg", label: "erp-gg", disabled: true },
      { value: FEAT_KEY, label: "\u3000erp-gg · feat/sr-333-fake [실행 중 :18080]" },
      { value: MAIN_KEY, label: "\u3000erp-gg · main" },
    ], "프로젝트 머리 아래에 작업트리를 들여 쓴다");
    assert.equal(view.valueOf(select), FEAT_KEY);
    assert.equal(view.find({ type: "EmptyState" }), null);
    assert.equal(view.find({ type: "Badge", text: "개발 DB" })?.props.tone, "success");
    await view.toggle({ type: "Collapsible", label: "자세히" });
    assert.ok(view.find({ text: "개발 DB(운영 목록에 없음): HYPERTEXERP" }));
    assert.equal(only(view.findAll({ type: "Card" })).label, "erp-gg");
    assert.deepEqual(buttons(view), ["새로고침", "동기화", "재시작", "중지", "브라우저 열기 ↗"]);
    assertClean(view);
  });

  test("선택기에서 고르면 runner.selectWorkspace를 보내고 답한 상태를 그린다", async () => {
    const chosen = scenarios["bot-chat-prod-blocked"];
    const { view, host } = await show(scenarios["bot-chat-picker"], { "runner.selectWorkspace": chosen });
    await view.select({ type: "Select" }, MAIN_KEY);
    assert.deepEqual(requestsOf(host, "runner.selectWorkspace"), [{ workspaceKey: MAIN_KEY }]);
    assert.equal(view.valueOf({ type: "Select" }), MAIN_KEY);
    assert.equal(view.find({ type: "Callout", label: "운영 DB 접속과 같은 DB가 있어 기동을 막습니다" })?.props.tone, "danger");
    assertClean(view);
  });

  test("고르지 못하면 이유를 보이고 보던 카드를 그대로 둔다", async () => {
    const refused: ActionReply = { ok: false, code: "WORKSPACE_NOT_FOUND", message: "목록에 없습니다" };
    const { view } = await show(scenarios["bot-chat-picker"], { "runner.selectWorkspace": refused });
    await view.select({ type: "Select" }, MAIN_KEY);
    assert.ok(view.find({ type: "Callout", text: /목록에 없습니다/ }));
    assert.equal(view.find({ type: "Badge", text: "개발 DB" })?.props.tone, "success");
  });

  test("운영 DB 차단 예정·context.xml 없음이면 버튼 위에 한국어 제목과 고치는 법을 보이고 기동을 막는다", async () => {
    for (const [status, label, code] of [
      ["prod_blocked", "운영 DB 차단 예정", "PROD_DB_BLOCKED"],
      ["context_missing", "context.xml 없음", "CONTEXT_XML_MISSING"],
    ] as const) {
      const dbPreflight = preflightOf({ status, label, title: `제목-${status}`, detail: "무엇이 어디서 틀렸고 어떻게 고치는지", code, fix: "workspace" });
      const { view, host } = await show(snapshot({ active: scenarios.stopped.active, selected: selectedOf(erp(stoppedInstance()), dbPreflight) }));
      assert.equal(view.find({ type: "Badge", text: label }), null, "배지와 안내에 같은 라벨을 되풀이하지 않는다");
      const warning = only(view.findAll({ type: "Callout", label: `제목-${status}` }));
      assert.equal(warning.props.tone, "danger");
      assert.match(warning.text, /무엇이 어디서 틀렸고 어떻게 고치는지/);
      assert.match(warning.text, new RegExp(`오류 코드 ${code}`), "영문 코드는 본문 끝에 작게 둔다");
      const start = view.find({ role: "button", text: "기동" })!;
      assert.ok(warning.path < start.path, "안내는 버튼보다 위에 있다");
      for (const text of ["기동", "디버그 기동"]) assert.equal(view.find({ role: "button", text })?.disabled, true, text);
      await assert.rejects(view.press({ text: "기동" }), /disabled/);
      assert.deepEqual(requestsOf(host, "runner.start"), []);
      assertClean(view);
      await view.unmount();
    }
  });

  test("차단 예정이어도 이미 실행 중인 인스턴스의 중지와 브라우저 열기는 막지 않는다", async () => {
    const blocked = preflightOf({ status: "prod_blocked", label: "운영 DB 차단 예정", title: "막음", detail: "" });
    const { view, host } = await show(botChatSelecting(blocked));
    assert.equal(inCard(view, /중지/).disabled, false);
    assert.equal(inCard(view, /브라우저 열기/).disabled, false);
    await view.press(inCard(view, /중지/));
    await view.press(inCard(view, /중지/));
    assert.equal(requestsOf(host, "runner.stop").length, 1);
    await view.press(inCard(view, /브라우저 열기/));
    assert.equal(host.callsOf("shell.openExternal").length, 1);
  });

  test("확인 중·준비됨은 배지 한 줄, 문제는 버튼 위 안내로 보이고 막는 판정만 기동을 막는다", async () => {
    const shapes = {
      checking: ["Badge", "neutral"],
      dev_ready: ["Badge", "success"],
      prod_blocked: ["Callout", "danger"],
      context_missing: ["Callout", "danger"],
      config_issue: ["Callout", "warning"],
      cli_mismatch: ["Callout", "danger"],
      unknown: ["Callout", "warning"],
    } as const;
    for (const [status, [type, tone]] of Object.entries(shapes)) {
      const dbPreflight = preflightOf({ status: status as DbPreflight["status"], label: `라벨-${status}`, title: `라벨-${status}`, detail: "" });
      const { view } = await show(snapshot({ active: scenarios.stopped.active, selected: selectedOf(erp(null), dbPreflight) }));
      assert.equal(view.find({ type, label: `라벨-${status}` })?.props.tone ?? view.find({ type, text: `라벨-${status}` })?.props.tone, tone, status);
      const blocks = status === "prod_blocked" || status === "context_missing" || status === "cli_mismatch";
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

describe("실행 경로·DB 가드 안내 (설정 탭)", () => {
  const environmentOf = (shown: TestPanel) =>
    (shown.find({ type: "KeyValue", label: /^erp-gg 쓰는 경로/ })?.props.items as { label: string; value: unknown; tone?: string }[]) ?? null;
  const showSettings = (state: RunnerSnapshot) => show(state, {}, { tab: "settings" });

  test("쓰는 경로 네 개와 출처는 설정 탭의 실행 경로(고급)에만 있고, 문제가 없으면 접혀 있다", async () => {
    const onRun = await show(scenarios.stopped);
    assert.equal(environmentOf(onRun.view), null);
    await onRun.view.unmount();
    const { view } = await showSettings(scenarios.stopped);
    assert.equal(environmentOf(view), null, "문제가 없으면 접어 둔다");
    assert.equal(view.find({ type: "Collapsible", label: "개발 DB 허용 목록" }), null, "개발 DB 허용 목록 칸은 없다");
    await expand(view, "실행 경로 (고급)");
    const items = environmentOf(view);
    assert.deepEqual(
      items?.map(({ label, value, tone }) => [label, value, tone]),
      ENV_READY.paths.map(({ label, value }) => [label, value, undefined]),
    );
    assert.deepEqual(buttons(view), ["다시 점검", "설정 값 설명 닫기", "되돌리기", "저장"]);
    assertClean(view);
  });

  test("설정 탭은 프로젝트 → 운영 DB 접속(접힘) → 실행 경로(고급, 접힘) → HTTP 포트 대역(고급, 접힘) 순서이고 내보내기·가져오기는 없다", async () => {
    const { view } = await showSettings(scenarios["prod-running"]);
    const picker = view.find({ type: "Select", label: "프로젝트" })!;
    const prod = view.find({ type: "Collapsible", label: "운영 DB 접속" })!;
    const paths = view.find({ type: "Collapsible", label: "실행 경로 (고급)" })!;
    const ports = view.find({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" })!;
    assert.ok(picker.path < prod.path && prod.path < paths.path && paths.path < ports.path);
    assert.equal(prod.props.open, false, "운영 DB 접속은 문제가 없으면 기본 접힘");
    assert.equal(prod.props.description, "운영 접속 1건 · 비밀번호 1/1");
    assert.equal(view.find({ type: "Textarea", label: "erp-gg 운영 DB 접속" }), null, "접힌 상태에서는 입력 칸을 그리지 않는다");
    assert.equal(paths.props.open, false, "실행 경로는 기본 접힘");
    assert.equal(ports.props.open, false, "HTTP 포트 대역은 문제가 없으면 기본 접힘");
    assert.equal(ports.props.description, "기본 18080~18109");
    assert.equal(view.find({ type: "Select", label: "내보낼 프로젝트" }), null, "내보내기·가져오기는 공유 탭으로 분리됐다");
    assert.equal(view.find({ type: "Collapsible", label: "가져오기" }), null);
    assertClean(view);
  });

  test("경로를 정하지 못하면 실행 경로를 펼치고, 실행 탭에는 설정 열기 버튼과 함께 알린다", async () => {
    const onRun = await show(scenarios["env-needs-setting"]);
    const callout = only(onRun.view.findAll({ type: "Callout", label: "실행 경로를 정하지 못했습니다" }));
    assert.equal(callout.props.tone, "warning");
    assert.match(callout.text, /\[erp-gg\] Tomcat 7 홈, WebSquare 홈 경로를 정하지 못해/);
    await onRun.view.press({ role: "button", text: "erp-gg 설정 열기" });
    assert.equal(onRun.view.valueOf({ type: "Tabs" }), "settings", "설정 열기는 그 프로젝트 설정 탭으로 간다");
    assert.equal(onRun.view.valueOf({ type: "Select", label: "프로젝트" }), "erp-gg");
    await onRun.view.unmount();
    const { view } = await showSettings(scenarios["env-needs-setting"]);
    assert.equal(view.find({ type: "Collapsible", label: "실행 경로 (고급)" })?.props.open, true, "문제가 있으면 펼친다");
    const items = environmentOf(view)!;
    assert.deepEqual(items.map(({ tone }) => tone), ["warning", undefined, undefined, "warning"]);
    const options = view.find({ type: "Select", label: "프로젝트" })?.props.options as { label: string }[];
    assert.match(options[0]!.label, /경로 문제 2곳/);
    assertClean(view);
  });

  const hintOf = (shown: TestPanel, label: string) => shown.find({ type: "Field", label })?.props.description;

  test("경로 칸이 비었으면 그 작업트리의 자동 탐지 결과와 출처를 칸 설명으로 보인다", async () => {
    const { view } = await showSettings(scenarios["websquare-detected"]);
    await expand(view, "실행 경로 (고급)");
    assert.equal(hintOf(view, "WebSquare 홈"), "자동 탐지: C:\\example\\websquare_home (출처: .run/WEB.run.xml)");
    assert.equal(hintOf(view, "Tomcat 7 홈"), "자동 탐지: C:\\Program Files\\Apache Software Foundation\\Tomcat 7.0");
    assert.equal(hintOf(view, "JDK 17 홈 (Gradle)"), "비우면 자동 탐지 (.jdks, jdk-17*)", "설정 값을 쓰는 칸은 탐지 방법을 보인다");
    await view.type({ label: "erp-gg WebSquare 홈" }, "C:\\example\\mine");
    assert.equal(hintOf(view, "WebSquare 홈"), "비우면 자동 탐지 (.run/WEB.run.xml의 -DWEBSQUARE_HOME → WEBSQUARE_HOME 환경 변수)", "사람이 입력하면 그 값이 우선이다");
    assertClean(view);
  });

  test("자동 탐지에 실패하면 이유와 절대 경로 입력 안내를, 점검 결과가 없으면 탐지 방법을 보인다", async () => {
    const failed = await showSettings(scenarios["env-needs-setting"]);
    assert.equal(
      hintOf(failed.view, "WebSquare 홈"),
      "자동 탐지 실패: .run/WEB.run.xml에 -DWEBSQUARE_HOME이 없고 WEBSQUARE_HOME 환경 변수도 없습니다. 절대 경로를 입력하세요",
    );
    assert.equal(shows(failed.view, /자동 탐지합니다/), false);
    await failed.view.unmount();
    const { view } = await showSettings(scenarios.empty);
    await expand(view, "실행 경로 (고급)");
    assert.equal(hintOf(view, "WebSquare 홈"), "비우면 자동 탐지 (.run/WEB.run.xml의 -DWEBSQUARE_HOME → WEBSQUARE_HOME 환경 변수)");
  });

  test("예전 개발 DB 허용 목록 안내는 어느 상태에서도 뜨지 않는다", async () => {
    const leftover = scenarios["db-unverified"];
    const fromOlderWorker = {
      ...leftover,
      selected: { ...leftover.selected!, environment: { ...ENV_READY, ignored: ["allowed-dev-databases.json"] } },
      dbGuard: { prodListEmpty: false, ignoredDevSettings: ["erp-gg.devDatabases"] },
    } as RunnerSnapshot;
    for (const state of [leftover, fromOlderWorker, scenarios["prod-list-empty"]]) {
      for (const tab of ["run", "settings"] as const) {
        const { view } = await show(state, {}, { tab });
        assert.equal(shows(view, /개발 DB 허용 목록/), false, tab);
        await view.unmount();
      }
    }
  });

  test("판정할 수 없는 접속은 실행 탭에서 개발로 본다고 경고하고 기동은 막지 않는다", async () => {
    const { view } = await show(scenarios["db-unverified"]);
    assert.ok(view.find({ text: "개발 DB(운영 목록에 없음): HYPERTEXERP · 판정 불가(개발로 봄): context.xml의 FACTORY" }));
    assert.ok(view.find({ type: "Callout", label: "DB 설정 경고", text: /context\.xml의 FACTORY은\(는\) 접속 형식을 판정할 수 없어/ }));
    assert.equal(view.find({ role: "button", text: "기동" })?.disabled, false);
    assertClean(view);
  });

  test("모든 프로젝트 운영 접속이 비었으면 실행 탭은 경고만 하고 기동을 열어 두며, 설정 탭은 운영 DB 차단을 할 수 없다고 알린다", async () => {
    const { view, host } = await show(scenarios["prod-list-empty"]);
    assert.ok(view.find({ type: "Callout", label: "DB 설정 경고", text: /운영 DB 접속이 비어 있어 운영 DB 차단을 할 수 없습니다/ }));
    assert.equal(view.find({ role: "button", text: "운영 DB로 기동" }), null);
    await view.press({ role: "button", text: "기동" });
    assert.deepEqual(requestsOf(host, "runner.start"), [{ workspaceKey: TARGET.workspaceKey, debug: false }], "패널 기동은 경고 후 보낸다");
    await view.select({ type: "Tabs" }, "settings");
    assert.ok(view.find({ type: "Callout", label: "운영 DB 접속이 비어 있어 운영 DB 차단을 할 수 없습니다", text: /에이전트·CLI 직접 실행은 막습니다/ }));
    const prod = view.find({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(prod?.props.open, false);
    assert.equal(prod?.props.description, "운영 접속 없음");
    assertClean(view);
  });

  test("이전 CLI라 doctor를 거절했으면 CLI 버전 확인을 알리고 기동을 막으며 경로 표는 그리지 않는다", async () => {
    const mismatch = preflightOf({ status: "cli_mismatch", label: "CLI 버전 확인 필요", title: "CLI 버전을 확인하세요", detail: "cliPath를 확인하세요", code: "INVALID_ARGUMENT", fix: "cli" });
    const { view, host } = await show(snapshot({ active: erp(null), selected: selectedOf(erp(null), mismatch, null) }));
    assert.equal(view.find({ type: "Callout", label: "CLI 버전을 확인하세요" })?.props.tone, "danger");
    assert.equal(view.find({ role: "button", text: /설정 열기/ }), null, "플러그인 설정(cliPath) 문제라 설정 탭 버튼은 두지 않는다");
    for (const text of ["기동", "디버그 기동"]) assert.equal(view.find({ role: "button", text })?.disabled, true, text);
    assert.deepEqual(requestsOf(host, "runner.start"), []);
    await view.select({ type: "Tabs" }, "settings");
    await expand(view, "실행 경로 (고급)");
    assert.equal(environmentOf(view), null);
    assertClean(view);
  });

  test("진단 전이면 경로 표를 그리지 않고 기다린다고 알린다", async () => {
    const { view } = await showSettings(snapshot({ active: erp(null), selected: selectedOf(erp(null), DEV_READY, null) }));
    await expand(view, "실행 경로 (고급)");
    assert.equal(environmentOf(view), null);
    assert.ok(view.find({ type: "Text", text: /점검 결과를 기다리는 중/ }));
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
    await view.press({ role: "button", label: "새로고침" });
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
    await view.select({ type: "Tabs" }, "instances");
    await view.press(inRow(view, DELETED_ID, /중지/));
    await view.select({ type: "Tabs" }, "run");
    assert.equal(inCard(view, /중지/).text, "중지");
    await view.select({ type: "Tabs" }, "instances");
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
    const { view, host } = await showList(scenarios.running);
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
  test("전체 인스턴스를 erp-gg 묶음 머리 아래에 보이고 삭제된 워크트리를 경고한다", async () => {
    const { view } = await showList(scenarios.running);
    assert.deepEqual(view.findAll({ type: "ListItem" }).map(({ label }) => label), ["erp-gg", "deleted"]);
    assert.equal(only(view.findAll({ type: "List" })).label, "erp-gg Tomcat 인스턴스");
    assert.ok(view.find({ type: "Text", text: "erp-gg" }), "프로젝트 이름이 머리로 나온다");
    assert.ok(view.find({ type: "Badge", text: "실행 중 2" }), "묶음 머리에 실행 중 수를 보인다");
    assert.ok(view.find({ type: "Text", text: "인스턴스 없음" }), "인스턴스가 없는 프로젝트도 머리만 보인다");
    const badges = view.findAll({ text: "작업트리 없음" });
    assert.equal(badges.length, 1);
    assert.equal(badges[0]?.props.tone, "warning");
    assert.ok(view.find({ type: "Heading", text: /인스턴스 2 · 실행 중 2/ }));
    assertClean(view);
  });

  test("중지된 인스턴스에는 버튼이 없고 다른 탭에서 누른 명령의 결과는 되풀이하지 않는다", async () => {
    const other = stoppedInstance({ id: "bbbbbbbbbbbb", workspaceName: "other", workspaceKey: "key-other" });
    const { view } = await showList(
      snapshot({
        instances: [other],
        invalidStates: 2,
        notices: [{ actionId: "a", kind: "stop", workspaceKey: other.workspaceKey, tone: "danger", message: "끝나지 않았습니다" }],
      }),
    );
    assert.deepEqual(buttons(view), ["새로고침"]);
    assert.equal(view.find({ type: "Callout", text: /끝나지 않았습니다/ }), null);
    assert.ok(view.find({ type: "Text", text: /2개/ }));
  });

  test("인스턴스 탭에서 누른 중지의 결과는 이 탭에 보인다", async () => {
    const state = scenarios.running;
    const { view } = await showList(state);
    await view.press(inRow(view, DELETED_ID, /중지/));
    await view.press(inRow(view, DELETED_ID, /중지/));
    const notice = { actionId: ACCEPTED.ok ? ACCEPTED.actionId : "", kind: "stop" as const, workspaceKey: "key-deleted", tone: "danger" as const, message: "중지하지 못했습니다" };
    await view.post("runner.changed", { ...state, notices: [notice] });
    assert.ok(view.find({ type: "Callout", text: /중지하지 못했습니다/ }));
    assert.ok(view.find({ label: "안내 닫기" }));
  });

  test("여러 프로젝트의 인스턴스를 실제 프로젝트별로 묶고 행 배지는 상태와 보조 표시 하나로 줄인다", async () => {
    const { view } = await showList(multiProject());
    assert.deepEqual(
      view.findAll({ type: "List" }).map(({ label }) => label),
      ["erp-gg Tomcat 인스턴스", "erp-ggfac Tomcat 인스턴스", "erp-dcode Tomcat 인스턴스"],
    );
    const ggfacRows = view.findAll({ type: "ListItem" }).filter(({ path }) => path.startsWith(view.find({ type: "List", label: "erp-ggfac Tomcat 인스턴스" })!.path));
    assert.deepEqual(ggfacRows.map(({ label }) => label), ["fix-sys0117-save"]);
    const dcodeRows = view.findAll({ type: "ListItem" }).filter(({ path }) => path.startsWith(view.find({ type: "List", label: "erp-dcode Tomcat 인스턴스" })!.path));
    assert.deepEqual(dcodeRows.map(({ label }) => label), ["erp-dcode"]);
    assert.ok(view.find({ type: "Badge", text: "실행 중 0" }));
    const goneRow = view.findAll({ type: "ListItem" }).find(({ label }) => label === "gone")!;
    const goneBadges = view.findAll({ type: "Badge" }).filter(({ path }) => path.startsWith(`${goneRow.path}/`));
    assert.deepEqual(goneBadges.map(({ text }) => text), ["중지됨", "정리 대상 · 240 MB"], "작업트리 없음과 정리 대상을 하나로 합친다");
    const heading = view.find({ type: "Heading" })!;
    const summary = view.find({ type: "Callout", label: /^정리 대상/ })!;
    const firstList = view.findAll({ type: "List" })[0]!;
    assert.ok(heading.path < summary.path && summary.path < firstList.path, "제목 → 정리 합계 → 묶음 순서다");
    assertClean(view);
  });

  for (const [total, shown, omitted] of [[49, 49, null], [50, 50, null], [51, 50, "외 1개 더 있음"]] as const) {
    test(`전체 ${total}개 가운데 ${shown}개를 그리고 생략 수를 밝힌다`, async () => {
      const rows = Array.from({ length: shown }, (_, at) => instance({ id: at.toString(16).padStart(12, "0") }));
      const { view } = await showList(snapshot({ instances: rows, totals: { instances: total, active: total } }));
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
    const { view } = await showList(snapshot({ instances: many }));
    assert.equal(view.findAll({ type: "ListItem" }).length, 50);
    assertClean(view);
  });
});

describe("긴 접속 정보", () => {
  const facts = async (shown: TestPanel) => {
    await shown.toggle({ type: "Collapsible", label: "자세히" });
    return Object.fromEntries(
      (shown.find({ type: "KeyValue", label: "접속 정보" })?.props.items as { label: string; value: unknown }[]).map(({ label, value }) => [label, value]),
    );
  };

  test("DB 650개 요약이 들어간 카드도 접속 정보를 모두 그린다", async () => {
    const db = clampList(Array.from({ length: 650 }, (_, at) => `가짜DB${at} · DEV ***:1521/dev`));
    const { view } = await show(snapshot({ active: erp(instance({ db })) }));
    assertClean(view);
    assert.equal(view.find({ type: "Code" })?.text, "http://127.0.0.1:18080/hypertexERP/");
    const shown = await facts(view);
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
    const url = view.find({ type: "Code" })?.text ?? "";
    assert.ok(url.length <= 1_024);
    assert.match(url, /^http:\/\/127\.0\.0\.1:18080\//);
    const shown = await facts(view);
    for (const value of Object.values(shown)) assert.ok(String(value).length <= 1_024);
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
    assert.equal(view.findAll({ text: "조회 실패" }).length, 1, "카드");
    await view.select({ type: "Tabs" }, "instances");
    assert.deepEqual(buttons(view), ["새로고침", "상태 확인 실패 경고 닫기"], "인스턴스 줄에는 버튼이 없고 경고의 닫기만 있다");
    assert.equal(view.findAll({ text: "조회 실패" }).length, 1, "목록 행");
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
    await view.select({ type: "Tabs" }, "instances");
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
    await view.press({ role: "button", label: "새로고침" });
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

describe("운영 DB 조회 모드", () => {
  const LIST = { count: 1, entries: ["운영 조회 PROD ***:1521/prod1"], error: null };
  const PROD_LIST = prodLists({ "erp-gg": LIST });
  /** 요청 응답에는 토큰이 없다. 토큰은 worker가 열린 패널로 보내는 runner.prodArmed로만 온다. */
  const ARMED = { ok: true, targets: LIST.entries, expiresInSeconds: 60 };
  /** 패널이 마지막으로 보낸 1단계 요청의 식별자와 그 밖의 입력 */
  function lastArm(host: MockHost): { requestId: string; rest: Record<string, unknown> } {
    const { requestId, ...rest } = requestsOf(host, "runner.armProd").at(-1) as { requestId: string };
    return { requestId, rest };
  }
  const announce = (
    view: TestPanel,
    host: MockHost,
    token: string,
    kind: "start" | "restart" = "start",
    instanceUuid: string | null = null,
    requestId = lastArm(host).requestId,
    kept: string[] = [],
  ) =>
    view.post("runner.prodArmed", { requestId, workspaceKey: "key-erp-gg", kind, instanceUuid, token, targets: LIST.entries, kept, expiresInSeconds: 60 });

  test("운영 목록이 없으면 운영 기동 버튼을 보이지 않는다", async () => {
    const { view } = await show(scenarios.stopped);
    assert.equal(view.find({ role: "button", text: "운영 DB로 기동" }), null);
  });

  test("운영 기동은 패널 안에서 두 번 눌러야 하고, 확인 단계에 가린 대상과 경고를 보인다", async () => {
    const state = snapshot({ active: erp(stoppedInstance()), prodAllowlist: PROD_LIST });
    const { view, host } = await show(state, { "runner.armProd": ARMED });
    await view.press({ role: "button", text: "운영 DB로 기동" });
    assert.deepEqual(lastArm(host).rest, { workspaceKey: "key-erp-gg", kind: "start" });
    assert.equal(requestsOf(host, "runner.armProd").length, 1);
    assert.deepEqual(requestsOf(host, "runner.start"), [], "첫 누름으로는 기동하지 않는다");
    assert.equal(view.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할까요?" }), null, "토큰이 오기 전에는 확인 단계를 열지 않는다");
    await announce(view, host, "token-other", "start", null, "someone-else");
    assert.equal(view.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할까요?" }), null, "이 패널이 기다리지 않는 확인은 보이지 않는다");
    await announce(view, host, "token-1");
    const confirm = view.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할까요?" });
    assert.equal(confirm?.props.tone, "danger");
    assert.ok(view.find({ type: "Callout", text: /운영 조회 PROD \*\*\*:1521\/prod1/ }));
    assert.ok(view.find({ type: "Callout", text: /운영 데이터가 실제로 바뀝니다/ }));
    await view.press({ role: "button", text: "운영 DB로 기동 확인" });
    assert.deepEqual(requestsOf(host, "runner.start"), [{ workspaceKey: "key-erp-gg", debug: false, prodToken: "token-1" }]);
    assert.equal(view.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할까요?" }), null);
    assertClean(view);
  });

  test("확인 단계는 운영으로 바꿀 Resource와 개발 DB 그대로 둘 Resource를 나눠 보인다", async () => {
    const { view, host } = await show(snapshot({ active: erp(null), prodAllowlist: PROD_LIST }), { "runner.armProd": ARMED });
    await view.press({ role: "button", text: "운영 DB로 기동" });
    await announce(view, host, "token-1", "start", null, lastArm(host).requestId, ["FACTORY: 개발 DB 그대로"]);
    const confirm = view.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할까요?" })!;
    assert.match(confirm.text, /운영 DB로 바꿀 Resource:.*운영 조회 PROD \*\*\*:1521\/prod1.*작업트리 값 그대로 두는 것:.*FACTORY: 개발 DB 그대로/s);
    assertClean(view);
  });

  test("취소하면 확인 단계를 닫고 아무것도 보내지 않는다", async () => {
    const { view, host } = await show(snapshot({ active: erp(null), prodAllowlist: PROD_LIST }), { "runner.armProd": ARMED });
    await view.press({ role: "button", text: "운영 DB로 기동" });
    await announce(view, host, "token-1");
    await view.press({ role: "button", text: "취소" });
    assert.equal(view.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할까요?" }), null);
    assert.deepEqual(requestsOf(host, "runner.start"), []);
  });

  test("운영 DB 차단 예정(개발 기준)이어도 운영 기동은 열어 두고, context.xml이 없으면 막는다", async () => {
    const blocked = preflightOf({ status: "prod_blocked", label: "운영 DB 차단 예정", title: "막음", detail: "" });
    const { view } = await show(snapshot({ active: erp(null), selected: selectedOf(erp(null), blocked), prodAllowlist: PROD_LIST }));
    assert.equal(view.find({ role: "button", text: "기동" })?.disabled, true);
    assert.equal(view.find({ role: "button", text: "운영 DB로 기동" })?.disabled, false);
    await view.unmount();
    const missing = preflightOf({ status: "context_missing", label: "context.xml 없음", title: "없음", detail: "" });
    const second = await show(snapshot({ active: erp(null), selected: selectedOf(erp(null), missing), prodAllowlist: PROD_LIST }));
    assert.equal(second.view.find({ role: "button", text: "운영 DB로 기동" })?.disabled, true);
  });

  test("운영 인스턴스는 빨간 운영 DB 배지를 보이고, 동기화 없이 운영 재시작 확인과 중지만 둔다", async () => {
    const prod = instance({ prodDatabase: true, db: "HYPERTEXERP · PROD ***:1521/prod1" });
    const state = snapshot({ active: erp(prod), prodAllowlist: PROD_LIST });
    const { view, host } = await show(state, { "runner.armProd": ARMED });
    assert.ok(view.findAll({ type: "Badge", text: "운영 DB" }).every((badge) => badge.props.tone === "danger"));
    assert.equal(view.findAll({ type: "Badge", text: "운영 DB" }).length, 1, "카드");
    assert.ok(view.find({ type: "Callout", label: "운영 DB로 실행 중" }));
    assert.deepEqual(buttons(view), ["새로고침", "중지", "브라우저 열기 ↗", "운영 DB로 재시작"], "운영 버튼은 구분선 아래에 떨어뜨려 둔다");
    assert.ok(view.find({ type: "Separator" }));
    assert.ok(view.find({ type: "Text", text: "erp-gg 운영 접속 0/1" }), "운영 버튼 옆에 그 프로젝트 운영 접속 요약을 둔다");
    await view.press({ role: "button", text: "운영 DB로 재시작" });
    assert.deepEqual(lastArm(host).rest, { workspaceKey: "key-erp-gg", kind: "restart", instanceUuid: "00000000-0000-4000-8000-000000000001" });
    await announce(view, host, "token-2", "restart", "00000000-0000-4000-8000-000000000001");
    await view.press({ role: "button", text: "운영 DB로 재시작 확인" });
    assert.deepEqual(requestsOf(host, "runner.restart"), [{ ...TARGET, prodToken: "token-2" }]);
    assertClean(view);
  });

  test("운영 표시가 남은 실패 기록에는 운영 배지와 실행 중 안내를 보이지 않고 일반 기동을 둔다", async () => {
    const failed = instance({ prodDatabase: true, status: "failed", alive: false });
    const { view } = await show(snapshot({ active: erp(failed), prodAllowlist: PROD_LIST }));
    assert.equal(view.find({ type: "Callout", label: "운영 DB로 실행 중" }), null);
    assert.deepEqual(view.findAll({ type: "Badge", text: "운영 DB" }), []);
    assert.ok(buttons(view).includes("기동"), JSON.stringify(buttons(view)));
  });

  test("JVM이 없는 운영 기록은 운영 기록 정리로 중지를 보내 기록만 지운다", async () => {
    const failed = instance({ prodDatabase: true, status: "failed", alive: false });
    const { view, host } = await show(snapshot({ active: erp(failed), prodAllowlist: PROD_LIST }));
    await view.press({ role: "button", text: "운영 기록 정리" });
    assert.deepEqual(requestsOf(host, "runner.stop"), [{ ...TARGET, from: "card" }]);
  });

  test("실패 상태라도 운영 JVM이 살아 있으면 운영 배지와 실행 중 안내를 유지한다", async () => {
    const alive = instance({ prodDatabase: true, status: "failed", alive: true });
    const { view } = await show(snapshot({ active: erp(alive), prodAllowlist: PROD_LIST }));
    assert.ok(view.find({ type: "Callout", label: "운영 DB로 실행 중" }));
    assert.equal(view.findAll({ type: "Badge", text: "운영 DB" }).length, 1, "카드");
    await view.select({ type: "Tabs" }, "instances");
    assert.equal(view.findAll({ type: "Badge", text: "운영 DB" }).length, 1, "목록 행");
  });

  test("설정 탭 요약에 운영 접속 건수와 보관함 저장 수를 보이고, 설정 화면과 같은 값이라고 알린다", async () => {
    const prodSecrets = prodSecretsOf({ "erp-gg": { protection: "os-keyring" as const, saved: [true], blocked: null } });
    const { view } = await show(snapshot({ active: erp(null), prodAllowlist: PROD_LIST, prodSecrets }), {}, { tab: "settings" });
    assert.equal(view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.description, "운영 접속 1건 · 비밀번호 1/1");
    assert.equal(
      (view.find({ type: "Select", label: "프로젝트" })?.props.options as { label: string }[])[0]?.label,
      "erp-gg · 운영 접속 1건 · 비밀번호 1/1",
    );
    assert.ok(view.find({ type: "Text", text: /Tomcat Runner 플러그인 설정과 같은 값입니다/ }));
  });
});

describe("삭제된 작업트리 인스턴스 정리", () => {
  const GONE = cleanupInstance();
  const GONE_TARGET = { workspaceKey: GONE.workspaceKey, instanceId: GONE.id, instanceUuid: GONE.instanceUuid };
  const ARMED = { ok: true, expiresInSeconds: 60 };
  const lastArm = (host: MockHost) => requestsOf(host, "runner.armRemove").at(-1) as { requestId: string } & typeof GONE_TARGET;
  const announce = (view: TestPanel, requestId: string, patch: Record<string, unknown> = {}) =>
    view.post("runner.removeArmed", {
      ...GONE_TARGET,
      requestId,
      token: "remove-token-1",
      workspaceName: GONE.workspaceName,
      displayPath: GONE.displayPath,
      sizeBytes: GONE.sizeBytes,
      sizeUnknown: false,
      prodDatabase: false,
      expiresInSeconds: 60,
      ...patch,
    });
  const confirmBox = (view: TestPanel) => view.find({ type: "Callout", label: "인스턴스 폴더를 지울까요?" });

  test("정리 대상에만 배지·용량·정리 버튼을 두고, 인스턴스 탭 위쪽에 개수와 합계 용량을 보인다", async () => {
    const { view } = await showList(scenarios.cleanup);
    const badges = view.findAll({ type: "Badge", text: /^정리 대상 · / });
    assert.deepEqual(badges.map(({ text }) => text), ["정리 대상 · 240 MB", "정리 대상 · 용량 확인 중"]);
    assert.ok(badges.every(({ props }) => props.tone === "accent"));
    assert.ok(inRow(view, GONE.id, /^정리$/));
    assert.ok(inRow(view, "dddddddddddd", /^정리$/));
    assert.equal(view.findAll({ role: "button", text: /^정리$/ }).length, 2, "실행 중인 행에는 정리 버튼이 없다");
    const summary = only(view.findAll({ type: "Callout", label: /^정리 대상/ }));
    assert.equal(summary.props.title, "정리 대상 2개 · 240 MB (확인 중 1개 제외)");
    const heading = view.find({ type: "Heading" });
    const list = view.find({ type: "List" });
    assert.ok((heading?.path ?? "") < summary.path && summary.path < (list?.path ?? ""), "합계는 제목 아래, 인스턴스 목록 위에 있다");
    assertClean(view);
  });

  test("정리 대상이 없으면 합계와 정리 버튼을 보이지 않는다", async () => {
    const { view } = await showList(scenarios.running);
    assert.equal(view.find({ type: "Callout", label: /^정리 대상/ }), null);
    assert.equal(view.find({ role: "button", text: /^정리$/ }), null);
    assert.equal(view.find({ text: "정리 대상" }), null);
  });

  test("정리 버튼, 폴더 지우기, 정말 지우기를 모두 눌러야 확인 토큰과 함께 삭제를 요청한다", async () => {
    const { view, host } = await showList(scenarios.cleanup, { "runner.armRemove": ARMED, "runner.remove": ACCEPTED });
    await view.press(inRow(view, GONE.id, /^정리$/));
    const { requestId, ...target } = lastArm(host);
    assert.deepEqual(target, GONE_TARGET);
    assert.equal(confirmBox(view), null, "토큰이 오기 전에는 확인 단계를 열지 않는다");
    await announce(view, "someone-else", { token: "other-token" });
    assert.equal(confirmBox(view), null, "이 패널이 기다리지 않는 확인은 보이지 않는다");

    await announce(view, requestId);
    const box = confirmBox(view);
    assert.equal(box?.props.tone, "danger");
    assert.match(box?.text ?? "", /gone · 240 MB/);
    assert.ok((box?.text ?? "").includes(GONE.displayPath));
    assert.match(box?.text ?? "", /이 인스턴스의 폴더\(배포 사본, Tomcat 설정, 로그\)만 지웁니다/);
    assert.doesNotMatch(box?.text ?? "", /운영 접속 설정/);
    await view.press({ role: "button", text: "폴더 지우기" });
    assert.deepEqual(requestsOf(host, "runner.remove"), [], "두 번째 누름으로는 지우지 않는다");
    await view.press({ role: "button", text: "정말 지우기" });
    assert.deepEqual(requestsOf(host, "runner.remove"), [{ ...GONE_TARGET, removeToken: "remove-token-1" }]);
    assert.equal(confirmBox(view), null);
    assertClean(view);
  });

  test("마지막 확인은 3초가 지나면 풀리고, 취소하면 아무것도 보내지 않는다", async () => {
    const { view, host } = await showList(scenarios.cleanup, { "runner.armRemove": ARMED });
    mock.timers.enable({ apis: ["setTimeout"] });
    await view.press(inRow(view, GONE.id, /^정리$/));
    await announce(view, lastArm(host).requestId);
    await view.press({ role: "button", text: "폴더 지우기" });
    mock.timers.tick(2_999);
    await view.settled();
    assert.ok(view.find({ role: "button", text: "정말 지우기" }));
    mock.timers.tick(1);
    await view.settled();
    assert.ok(view.find({ role: "button", text: "폴더 지우기" }));
    await view.press({ role: "button", text: "취소" });
    assert.equal(confirmBox(view), null);
    assert.deepEqual(requestsOf(host, "runner.remove"), []);
  });

  test("운영 DB로 떴던 기록이면 운영 접속 설정도 지워진다고 알린다", async () => {
    const { view, host } = await showList(scenarios.cleanup, { "runner.armRemove": ARMED });
    await view.press(inRow(view, GONE.id, /^정리$/));
    await announce(view, lastArm(host).requestId, { prodDatabase: true });
    assert.match(confirmBox(view)?.text ?? "", /운영 접속 설정도 함께 지워집니다/);
  });

  test("확인 상자는 목록의 최신 용량을 보이고, 재지 못한 폴더는 확인 불가로 보이며 합계에서 뺀다", async () => {
    const measuring = cleanupInstance({ sizeBytes: null });
    const { view, host } = await showList(snapshot({ instances: [measuring] }), { "runner.armRemove": ARMED });
    await view.press(inRow(view, GONE.id, /^정리$/));
    await announce(view, lastArm(host).requestId, { sizeBytes: null });
    assert.match(confirmBox(view)?.text ?? "", /gone · 용량 확인 중/);
    await view.post("runner.changed", snapshot({ instances: [cleanupInstance()] }));
    assert.match(confirmBox(view)?.text ?? "", /gone · 240 MB/);

    const failed = cleanupInstance({ id: "eeeeeeeeeeee", workspaceKey: "key-failed", sizeBytes: null, sizeUnknown: true });
    await view.post("runner.changed", snapshot({ instances: [cleanupInstance(), failed] }));
    assert.ok(view.find({ type: "Badge", text: "정리 대상 · 용량 확인 불가" }));
    assert.equal(only(view.findAll({ type: "Callout", label: /^정리 대상/ })).props.title, "정리 대상 2개 · 240 MB (확인 불가 1개 제외)");
    await view.post("runner.changed", snapshot({ instances: [failed] }));
    assert.equal(only(view.findAll({ type: "Callout", label: /^정리 대상/ })).props.title, "정리 대상 1개 · 용량 확인 불가");
  });

  test("worker가 정리 확인을 거절하면 이유를 보이고 확인 단계를 열지 않는다", async () => {
    const refused: ActionReply = { ok: false, code: "NOT_CLEANABLE", message: "작업트리가 없고 중지된 인스턴스만 정리할 수 있습니다." };
    const { view, host } = await showList(scenarios.cleanup, { "runner.armRemove": refused });
    await view.press(inRow(view, GONE.id, /^정리$/));
    await announce(view, lastArm(host).requestId);
    assert.equal(confirmBox(view), null);
    assert.match(view.find({ type: "Callout", label: "요청을 처리하지 못했습니다" })?.text ?? "", /중지된 인스턴스만/);
  });

  test("확인을 기다리는 동안 그 인스턴스가 정리 대상이 아니게 되면 확인 단계가 닫힌다", async () => {
    const { view, host } = await showList(scenarios.cleanup, { "runner.armRemove": ARMED });
    await view.press(inRow(view, GONE.id, /^정리$/));
    await announce(view, lastArm(host).requestId);
    assert.ok(confirmBox(view));
    await view.post("runner.changed", snapshot({ ...scenarios.cleanup, instances: [cleanupInstance({ workspaceMissing: false, cleanupCandidate: false })] }));
    assert.equal(confirmBox(view), null);
    assert.equal(view.find({ role: "button", text: "폴더 지우기" }), null);
  });
});

describe("탭 4개와 설정 탭 편집", () => {
  const STRIPPED = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u";
  const SETTINGS = {
    "erp-gg.tomcatHome": "C:\\fake\\tomcat",
    "erp-gg.prodDatabases": `${STRIPPED}|fake-legacy-pass`,
    "erp-ggfac.prodDatabases": "CONTROL=prod-fac.fake.example:1521:PROD3|fake-f",
  };
  const PROD_LIST = { count: 1, entries: ["HYPERTEXERP PROD ***:1521/prod1"], error: null };
  const SAVED = { protection: "os-keyring" as const, saved: [true], blocked: null };
  const SAVE_REQUESTS = { "runner.armSettings": { ok: true, expiresInSeconds: 60 }, "runner.saveSettings": { ok: true } };
  const withProd = (prodSecrets: ProdSecretsView = SAVED) =>
    snapshot({ active: erp(stoppedInstance()), prodAllowlist: prodLists({ "erp-gg": PROD_LIST }), prodSecrets: prodSecretsOf({ "erp-gg": prodSecrets }) });
  const openSettings = async (state: RunnerSnapshot, requests: Record<string, unknown> = SAVE_REQUESTS, settings: Record<string, string> = SETTINGS) => {
    const shown = await show(state, requests, { tab: "settings", settings });
    await expand(shown.view);
    return shown;
  };
  /** worker가 이 패널에 보낸 저장 토큰. 요청 식별자는 패널이 마지막으로 보낸 1단계의 것이다. */
  const announceSave = (view: TestPanel, host: MockHost, token = "save-token", requestId?: string) =>
    view.post("runner.settingsArmed", {
      requestId: requestId ?? (requestsOf(host, "runner.armSettings").at(-1) as { requestId: string }).requestId,
      token,
    });
  /** 칸 이름만 주면 erp-gg 칸이다. */
  const valueOfLabel = (view: TestPanel, label: string) => view.valueOf({ label: label.startsWith("erp-") ? label : `erp-gg ${label}` });
  const field = (label: string) => ({ label: label.startsWith("erp-") ? label : `erp-gg ${label}` });

  test("실행·인스턴스·설정·공유 탭이 있고 처음에는 실행 탭이며, 마지막으로 본 탭을 기억한다", async () => {
    const { view: first } = await show(scenarios.running);
    assert.deepEqual(
      first.findAll({ type: "Tab" }).map(({ props, label }) => [props.value, label]),
      [
        ["run", "실행"],
        ["instances", "인스턴스"],
        ["settings", "설정"],
        ["share", "공유"],
      ],
    );
    assert.equal(first.valueOf({ type: "Tabs" }), "run");
    await first.select({ type: "Tabs" }, "share");
    assert.equal(first.persisted.plugin.runnerTab, "share");
    await first.unmount();
    const reopened = await mount(panel, {
      host: mockHost({ requests: { "runner.snapshot": scenarios.running, "runner.visibility": null } }),
      persisted: { plugin: { runnerTab: "share" } },
    });
    view = reopened;
    assert.equal(reopened.valueOf({ type: "Tabs" }), "share");
    assert.ok(reopened.find({ type: "Heading", text: "설정 내보내기·가져오기" }));
  });

  test("탭마다 보이는 것만 그린다: 실행은 카드, 인스턴스는 목록과 정리 합계, 설정은 점검 결과와 편집 칸, 공유는 내보내기·가져오기", async () => {
    const { view } = await show(scenarios.cleanup, {}, { settings: SETTINGS });
    assert.ok(view.find({ type: "Card" }));
    assert.equal(view.find({ type: "List" }), null);
    assert.equal(view.find({ type: "Callout", label: /^정리 대상/ }), null);
    assert.equal(view.find({ type: "Input" }), null);
    assert.equal(view.find({ type: "Select", label: "내보낼 프로젝트" }), null);

    await view.select({ type: "Tabs" }, "instances");
    assert.equal(view.find({ type: "Card" }), null);
    assert.ok(view.find({ type: "List" }));
    assert.ok(view.find({ type: "Callout", label: /^정리 대상/ }));
    assert.equal(view.find({ type: "Input" }), null);
    assert.equal(view.find({ type: "Select", label: "내보낼 프로젝트" }), null);

    await view.select({ type: "Tabs" }, "settings");
    assert.equal(view.find({ type: "Card" }), null);
    assert.equal(view.find({ type: "List" }), null);
    assert.equal(view.find({ type: "Select", label: "내보낼 프로젝트" }), null);
    assert.equal(view.find({ type: "Collapsible", label: "가져오기" }), null);
    await expand(view);
    assert.ok(view.find({ type: "KeyValue", label: /^erp-gg 쓰는 경로/ }));
    assert.deepEqual(
      view.findAll({ type: "Input" }).map(({ label }) => label),
      ["erp-gg HYPERTEXERP 비밀번호", "erp-gg Tomcat 7 홈", "erp-gg JDK 8 홈", "erp-gg JDK 17 홈 (Gradle)", "erp-gg WebSquare 홈"],
      "운영 접속·비밀번호가 위, 실행 경로가 아래다",
    );
    assert.deepEqual(view.findAll({ type: "Textarea" }).map(({ label }) => label), ["erp-gg 운영 DB 접속"]);

    await view.select({ type: "Tabs" }, "share");
    assert.equal(view.find({ type: "Card" }), null);
    assert.equal(view.find({ type: "List" }), null);
    assert.equal(view.find({ type: "Select", label: "프로젝트" }), null);
    assert.equal(view.find({ type: "Collapsible", label: "운영 DB 접속" }), null);
    assert.ok(view.find({ type: "Heading", text: "설정 내보내기·가져오기" }));
    assert.ok(view.find({ type: "Select", label: "내보낼 프로젝트" }));
    assert.ok(view.find({ type: "Collapsible", label: "가져오기" }));
    assertClean(view);
  });

  test("운영 DB 접속은 기본 접힘이고 토글로 펼치고 접으며, 접힌 상태에서도 요약과 편집 건수를 보인다", async () => {
    const { view } = await show(withProd(), SAVE_REQUESTS, { tab: "settings", settings: SETTINGS });
    const section = () => view.find({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(section()?.props.open, false, "문제가 없으면 기본 접힘");
    assert.equal(section()?.props.description, "운영 접속 1건 · 비밀번호 1/1");
    assert.equal(view.find({ type: "Textarea", ...field("운영 DB 접속") }), null);

    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(section()?.props.open, true);
    assert.ok(view.find({ type: "Textarea", ...field("운영 DB 접속") }));
    assert.ok(view.find({ type: "Input", ...field("HYPERTEXERP 비밀번호") }));

    await view.type(field("HYPERTEXERP 비밀번호"), "fake-new-pass");
    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(section()?.props.open, false, "편집 중에도 사람이 직접 접을 수 있다");
    assert.equal(section()?.props.description, "운영 접속 1건 · 비밀번호 1/1 · 고침 1");
    assertClean(view);
  });

  test("운영 DB 접속은 형식 오류·비밀번호 누락·저장 검증 실패·외부 변경으로 비밀번호가 지워질 때 자동으로 펼쳐진다", async () => {
    const invalidList = { count: 0, entries: [], error: "2번째 줄의 형식이 JNDI이름=host:port:SID|계정이 아닙니다." };
    const invalid = await show(
      snapshot({ active: erp(stoppedInstance()), prodAllowlist: prodLists({ "erp-gg": invalidList }), prodSecrets: prodSecretsOf({ "erp-gg": SAVED }) }),
      SAVE_REQUESTS,
      { tab: "settings", settings: SETTINGS },
    );
    assert.equal(invalid.view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.open, true, "저장된 형식 오류가 있으면 자동으로 펼친다");
    assert.equal(invalid.view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.description, "운영 접속 형식 오류");
    assert.ok(invalid.view.find({ type: "Callout", label: "erp-gg 운영 DB 접속 형식이 틀렸습니다", text: /2번째 줄/ }));
    assertClean(invalid.view);
    await invalid.view.unmount();

    const refused = {
      ok: false,
      code: "SETTINGS_INVALID",
      message: "형식이 틀린 칸이 있어 아무것도 저장하지 않았습니다.",
      fields: { prodDatabases: "erp-gg 운영 DB 접속 2번째 줄의 형식이 JNDI이름=host:port:SID|계정이 아닙니다." },
    };
    const { view, host } = await show(withProd(), { ...SAVE_REQUESTS, "runner.saveSettings": refused }, { tab: "settings", settings: SETTINGS });
    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    await view.type(field("운영 DB 접속"), "\nbroken");
    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.open, false);
    await view.press({ role: "button", text: "저장" });
    await announceSave(view, host);
    assert.equal(view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.open, true, "저장 검증에 실패하면 접혀 있어도 자동으로 펼친다");
    assert.match(String(view.find({ type: "Field", label: "접속 줄" })?.props.error), /2번째 줄/);
    assertClean(view);
    await view.unmount();

    const external = await show(withProd(), SAVE_REQUESTS, { tab: "settings", settings: SETTINGS });
    await external.view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    await external.view.type(field("HYPERTEXERP 비밀번호"), "fake-pass");
    await external.view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(external.view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.open, false);
    await settings.set("erp-gg.prodDatabases", "HYPERTEXERP=prod-db-b.fake.example:1521:PROD1|fake-u");
    await external.view.settled();
    assert.equal(external.view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.open, true, "다른 화면 변경으로 비밀번호 입력이 지워지면 자동으로 펼친다");
    assert.ok(shows(external.view, /입력한 비밀번호를 지웠습니다/));
    assertClean(external.view);
  });

  test("운영 DB 접속의 펼침·접힘 상태는 탭을 오가거나 저장한 뒤에도 자연스럽게 유지되고 프로젝트마다 따로 기억한다", async () => {
    const blocked = missingPasswords("erp-gg 운영 접속 1건의 비밀번호가 보관함에 없어 운영 DB로 기동할 수 없습니다. 설정 탭에서 erp-gg을(를) 고르고 입력하세요.");
    const { view, host } = await show(withProd({ protection: "os-keyring", saved: [false], blocked }), SAVE_REQUESTS, { tab: "settings", settings: SETTINGS });
    const section = () => view.find({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(section()?.props.open, true, "비밀번호 누락으로 자동 펼침");

    await view.select({ type: "Select", label: "프로젝트" }, "erp-dcode");
    assert.equal(section()?.props.open, false, "문제가 없는 다른 프로젝트는 접혀 있다");
    await view.select({ type: "Select", label: "프로젝트" }, "erp-gg");
    assert.equal(section()?.props.open, true);

    await view.type(field("HYPERTEXERP 비밀번호"), "fake-new-pass");
    await view.select({ type: "Tabs" }, "share");
    await view.select({ type: "Tabs" }, "settings");
    assert.equal(section()?.props.open, true, "다른 탭을 다녀와도 펼침 상태가 유지된다");
    assert.equal(valueOfLabel(view, "HYPERTEXERP 비밀번호"), "fake-new-pass");

    await view.press({ role: "button", text: "저장" });
    await announceSave(view, host);
    await view.post("runner.changed", withProd(SAVED));
    assert.equal(section()?.props.open, true, "저장 직후 문제가 해소돼도 갑자기 닫히지 않는다");
    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(section()?.props.open, false, "저장 뒤 직접 접을 수 있다");
    await view.select({ type: "Tabs" }, "run");
    await view.select({ type: "Tabs" }, "settings");
    assert.equal(section()?.props.open, false, "직접 접은 상태도 탭을 다녀오면 유지된다");
    assertClean(view);
  });

  test("실행 탭의 운영 차단 안내에서 설정 열기를 누르면 접어 두었던 운영 DB 접속을 다시 펼친다", async () => {
    const state = scenarios["prod-keyring-unavailable"];
    const { view } = await show(state, SAVE_REQUESTS, { tab: "settings", settings: SETTINGS });
    assert.equal(view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.open, true);
    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.open, false);
    await view.select({ type: "Tabs" }, "run");
    await view.press({ role: "button", text: "erp-gg 설정 열기" });
    assert.equal(view.valueOf({ type: "Tabs" }), "settings");
    assert.equal(view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.open, true);
    assertClean(view);
  });

  test("검토 300-2 외부 변경으로 비밀번호 입력이 지워진 뒤에도 운영 DB 접속을 다시 접을 수 있고 헤더에 오류 안내를 남긴다", async () => {
    const { view } = await show(withProd(), SAVE_REQUESTS, { tab: "settings", settings: SETTINGS });
    const section = () => view.find({ type: "Collapsible", label: "운영 DB 접속" });
    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    await view.type(field("HYPERTEXERP 비밀번호"), "fake-pass");
    await settings.set("erp-gg.prodDatabases", "HYPERTEXERP=prod-db-b.fake.example:1521:PROD1|fake-u");
    await view.settled();
    assert.equal(section()?.props.open, true);
    assert.ok(shows(view, /입력한 비밀번호를 지웠습니다/));
    assert.equal(view.find({ role: "button", text: "저장" })?.disabled, true);
    assert.equal(view.find({ role: "button", text: "되돌리기" })?.disabled, true);

    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(section()?.props.open, false, "확인한 뒤에는 사람이 다시 접을 수 있다");
    assert.match(String(section()?.props.description), /오류 확인 필요/);
    assertClean(view);
  });

  test("검토 300-3 수동으로 접은 뒤 새 운영 DB 오류가 생기거나 원인이 바뀌면 자동으로 펼치고, 같은 오류를 접은 상태는 유지한다", async () => {
    const { view } = await show(withProd(), SAVE_REQUESTS, { tab: "settings", settings: SETTINGS });
    const section = () => view.find({ type: "Collapsible", label: "운영 DB 접속" });
    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(section()?.props.open, false);

    const broken1 = snapshot({
      active: erp(stoppedInstance()),
      prodAllowlist: prodLists({ "erp-gg": { count: 0, entries: [], error: "2번째 줄의 형식이 JNDI이름=host:port:SID|계정이 아닙니다." } }),
      prodSecrets: prodSecretsOf({ "erp-gg": SAVED }),
    });
    await view.post("runner.changed", broken1);
    assert.equal(section()?.props.open, true, "새 운영 DB 오류가 오면 수동 접힘을 넘어 자동으로 펼친다");
    assert.ok(view.find({ type: "Callout", label: "erp-gg 운영 DB 접속 형식이 틀렸습니다", text: /2번째 줄/ }));

    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(section()?.props.open, false);
    await view.post("runner.changed", broken1);
    assert.equal(section()?.props.open, false, "같은 오류를 확인하고 접은 상태는 다음 폴링에서도 유지한다");

    const broken2 = snapshot({
      active: erp(stoppedInstance()),
      prodAllowlist: prodLists({ "erp-gg": { count: 0, entries: [], error: "3번째 줄의 형식이 JNDI이름=host:port:SID|계정이 아닙니다." } }),
      prodSecrets: prodSecretsOf({ "erp-gg": SAVED }),
    });
    await view.post("runner.changed", broken2);
    assert.equal(section()?.props.open, true, "오류 원인이 바뀌면 다시 펼친다");

    const twoList = { count: 2, entries: ["HYPERTEXERP PROD ***:1521/prod1", "FACTORY PROD ***:1521/prod2"], error: null };
    const oneMissing = missingPasswords("erp-gg 운영 접속 1건의 비밀번호가 보관함에 없어 운영 DB로 기동할 수 없습니다.");
    await view.post(
      "runner.changed",
      snapshot({
        active: erp(stoppedInstance()),
        prodAllowlist: prodLists({ "erp-gg": twoList }),
        prodSecrets: prodSecretsOf({ "erp-gg": { protection: "os-keyring", saved: [false, true], blocked: oneMissing } }),
      }),
    );
    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(section()?.props.open, false);
    await view.post(
      "runner.changed",
      snapshot({
        active: erp(stoppedInstance()),
        prodAllowlist: prodLists({ "erp-gg": twoList }),
        prodSecrets: prodSecretsOf({ "erp-gg": { protection: "os-keyring", saved: [true, false], blocked: oneMissing } }),
      }),
    );
    assert.equal(section()?.props.open, true, "같은 1건 누락이라도 누락 대상이 A에서 B로 바뀌면 다시 펼친다");

    await view.toggle({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(section()?.props.open, false);
    await settings.set(
      "erp-gg.prodDatabases",
      "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u\nFACTORY=prod2-moved.fake.example:1521:PROD2|fake-v",
    );
    await view.settled();
    assert.equal(section()?.props.open, true, "같은 행에서 호스트만 바뀌어도 누락 대상이 달라져 다시 펼친다");
    assertClean(view);
  });

  test("재검토 300-7 실행 경로(고급)도 첫 진단 실패·새 경로 오류·대상 변경 시 자동으로 펼치고 오류 해소 시 기본 접힘으로 돌아간다", async () => {
    const waiting = snapshot({ active: erp(stoppedInstance()), selected: selectedOf(erp(stoppedInstance()), DEV_READY, null) });
    const { view } = await show(waiting, SAVE_REQUESTS, { tab: "settings", settings: SETTINGS });
    const paths = () => view.find({ type: "Collapsible", label: "실행 경로 (고급)" });
    await view.toggle({ type: "Collapsible", label: "실행 경로 (고급)" });
    await view.toggle({ type: "Collapsible", label: "실행 경로 (고급)" });
    assert.equal(paths()?.props.open, false);

    const missingTomcat = {
      ...ENV_READY,
      paths: ENV_READY.paths.map((entry) => (entry.label === "Tomcat 7 홈" ? { ...entry, ok: false, value: "찾지 못함" } : entry)),
    };
    const state1 = snapshot({ active: erp(stoppedInstance()), selected: selectedOf(erp(stoppedInstance()), DEV_READY, missingTomcat) });
    await view.post("runner.changed", state1);
    assert.equal(paths()?.props.open, true, "첫 경로 진단이 실패해도 수동 접힘을 넘어 자동으로 펼친다");

    await view.toggle({ type: "Collapsible", label: "실행 경로 (고급)" });
    assert.equal(paths()?.props.open, false);
    await view.post("runner.changed", state1);
    assert.equal(paths()?.props.open, false, "같은 경로 오류를 접은 상태는 유지한다");

    const missingWs = {
      ...ENV_READY,
      paths: ENV_READY.paths.map((entry) => (entry.label === "WebSquare 홈" ? { ...entry, ok: false, value: "찾지 못함" } : entry)),
    };
    await view.post("runner.changed", snapshot({ active: erp(stoppedInstance()), selected: selectedOf(erp(stoppedInstance()), DEV_READY, missingWs) }));
    assert.equal(paths()?.props.open, true, "실패한 경로 대상이 바뀌면 다시 펼친다");

    await view.post("runner.changed", snapshot({ active: erp(stoppedInstance()), selected: selectedOf(erp(stoppedInstance()), DEV_READY, ENV_READY) }));
    assert.equal(paths()?.props.open, false, "자동으로 열린 경로 구역은 오류가 해소되면 기본 접힘으로 돌아간다");
    assertClean(view);
  });

  test("검토 300-4 공통 지문 오류(PROD_LIST_INVALID)에서 실행 탭 설정 열기는 형식 오류가 있는 프로젝트와 운영 DB 구역을 연다", async () => {
    const preflight = preflightOf({
      status: "config_issue",
      label: "운영 DB 접속 확인 필요",
      title: "운영 DB 접속 형식이 틀렸습니다",
      detail: "어느 프로젝트의 운영 DB 접속 형식이 틀렸습니다.",
      code: "PROD_LIST_INVALID",
      fix: "settings",
    });
    const dcodeErr = { count: 0, entries: [], error: "1번째 줄의 형식이 JNDI이름=host:port:SID|계정이 아닙니다." };
    const ggfacErr = { count: 0, entries: [], error: "2번째 줄의 형식이 JNDI이름=host:port:SID|계정이 아닙니다." };
    const ggMissingPw = missingPasswords("erp-gg 운영 접속 1건의 비밀번호가 보관함에 없어 운영 DB로 기동할 수 없습니다.");

    const single = await show(
      snapshot({
        active: erp(stoppedInstance()),
        selected: selectedOf(erp(stoppedInstance()), preflight),
        prodAllowlist: prodLists({ "erp-gg": PROD_LIST, "erp-dcode": dcodeErr }),
        prodSecrets: prodSecretsOf({ "erp-gg": { protection: "os-keyring", saved: [false], blocked: ggMissingPw } }),
      }),
      SAVE_REQUESTS,
      { settings: SETTINGS },
    );
    await single.view.press({ role: "button", text: "erp-dcode 설정 열기" });
    assert.equal(single.view.valueOf({ type: "Tabs" }), "settings");
    assert.equal(single.view.valueOf({ type: "Select", label: "프로젝트" }), "erp-dcode");
    assert.equal(single.view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.open, true);
    assert.ok(single.view.find({ type: "Callout", label: "erp-dcode 운영 DB 접속 형식이 틀렸습니다" }));
    assertClean(single.view);
    await single.view.unmount();

    const multiple = await show(
      snapshot({
        active: erp(stoppedInstance()),
        selected: selectedOf(erp(stoppedInstance()), preflight),
        prodAllowlist: prodLists({ "erp-gg": PROD_LIST, "erp-ggfac": ggfacErr, "erp-dcode": dcodeErr }),
        prodSecrets: prodSecretsOf({ "erp-gg": SAVED }),
      }),
      SAVE_REQUESTS,
      { settings: SETTINGS },
    );
    assert.ok(multiple.view.find({ type: "Text", text: "형식 오류가 있는 프로젝트: erp-ggfac, erp-dcode" }));
    await multiple.view.press({ role: "button", text: "erp-ggfac 설정 열기" });
    assert.equal(multiple.view.valueOf({ type: "Select", label: "프로젝트" }), "erp-ggfac");
    assert.equal(multiple.view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.open, true);
    assertClean(multiple.view);
    await multiple.view.unmount();

    const bothWithSelected = await show(
      snapshot({
        active: erp(stoppedInstance()),
        selected: selectedOf(erp(stoppedInstance()), preflight),
        prodAllowlist: prodLists({ "erp-gg": ggfacErr, "erp-dcode": dcodeErr }),
        prodSecrets: prodSecretsOf({ "erp-gg": SAVED }),
      }),
      SAVE_REQUESTS,
      { settings: SETTINGS },
    );
    assert.ok(bothWithSelected.view.find({ type: "Text", text: "형식 오류가 있는 프로젝트: erp-gg, erp-dcode" }), "선택한 프로젝트가 오류에 포함돼도 복수 목록을 보인다");
    assertClean(bothWithSelected.view);
    await bothWithSelected.view.unmount();

    const legacyOnly = await show(
      snapshot({
        active: dcode(null),
        selected: selectedOf(dcode(null), preflight),
        prodAllowlist: prodLists({ "erp-dcode": PROD_LIST }),
        legacy: { pending: [], conflicts: ["prodDatabases"], error: null },
      }),
      SAVE_REQUESTS,
      { settings: SETTINGS },
    );
    await legacyOnly.view.press({ role: "button", text: "erp-gg 설정 열기" });
    assert.equal(legacyOnly.view.valueOf({ type: "Select", label: "프로젝트" }), "erp-gg", "예전 공통 운영 접속 오류는 erp-gg로 연결한다");
    assert.equal(legacyOnly.view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.open, true);
    assertClean(legacyOnly.view);
    await legacyOnly.view.unmount();

    const configJsonErr = preflightOf({
      status: "config_issue",
      label: "설정 확인 필요",
      title: "config.json이 올바르지 않습니다",
      detail: "[erp-dcode] .orca-tomcat-runner\\config.json의 내용이 올바르지 않습니다.",
      code: "CONFIG_INVALID",
      fix: "settings",
    });
    const nonProdErr = await show(
      snapshot({
        active: dcode(null),
        selected: selectedOf(dcode(null), configJsonErr),
        prodAllowlist: prodLists({ "erp-dcode": PROD_LIST }),
        legacy: { pending: [], conflicts: ["prodDatabases"], error: null },
      }),
      SAVE_REQUESTS,
      { settings: SETTINGS },
    );
    await nonProdErr.view.press({ role: "button", text: "erp-dcode 설정 열기" });
    assert.equal(nonProdErr.view.valueOf({ type: "Select", label: "프로젝트" }), "erp-dcode", "지문 오류가 아닌 진단에서는 현재 프로젝트 설정을 연다");
    assertClean(nonProdErr.view);
    await nonProdErr.view.unmount();

    const maskedFingerprintErr = preflightOf({
      status: "config_issue",
      label: "설정 확인 필요",
      title: "운영 *** 지문을 확인하지 못했습니다",
      detail: "지문 파일을 읽지 못했습니다.",
      code: "CONFIG_INVALID",
      fix: "settings",
      globalProd: true,
    });
    const maskedGlobal = await show(
      snapshot({
        active: dcode(null),
        selected: selectedOf(dcode(null), maskedFingerprintErr),
        prodAllowlist: prodLists({ "erp-dcode": PROD_LIST }),
        legacy: { pending: [], conflicts: ["prodDatabases"], error: null },
      }),
      SAVE_REQUESTS,
      { settings: SETTINGS },
    );
    await maskedGlobal.view.press({ role: "button", text: "erp-gg 설정 열기" });
    assert.equal(maskedGlobal.view.valueOf({ type: "Select", label: "프로젝트" }), "erp-gg", "제목이 마스킹돼도 globalProd 표식으로 erp-gg로 연결한다");
    assert.equal(maskedGlobal.view.find({ type: "Collapsible", label: "운영 DB 접속" })?.props.open, true);
    assertClean(maskedGlobal.view);
  });

  test("편집 칸은 지금 설정 값으로 채우고, 운영 설정 글에 남은 비밀번호는 패널에 싣지 않는다", async () => {
    const { view } = await openSettings(withProd());
    assert.equal(valueOfLabel(view, "Tomcat 7 홈"), "C:\\fake\\tomcat");
    assert.equal(valueOfLabel(view, "JDK 8 홈"), "");
    assert.equal(valueOfLabel(view, "운영 DB 접속"), STRIPPED);
    assert.equal(JSON.stringify(view.tree()).includes("fake-legacy-pass"), false);
    assert.equal(view.find({ type: "Field", label: "JDK 8 홈" })?.props.description, "자동 탐지: C:\\Program Files\\Java\\jdk1.8.0_202", "빈 칸에는 자동 탐지 결과를 보인다");
    assert.match(String(view.find({ type: "Field", label: "Tomcat 7 홈" })?.props.description), /비우면 자동 탐지/, "값이 있는 칸은 탐지 방법을 보인다");
    assert.ok(view.find({ type: "Text", text: "erp-gg 고친 칸 없음" }));
    assert.equal(view.find({ role: "button", text: "저장" })?.disabled, true, "바꾼 것이 없으면 저장할 수 없다");
    assertClean(view);
  });

  test("저장은 1단계 뒤 이 패널에 온 토큰으로 값과 비밀번호 변경을 보내고, 성공하면 알린다", async () => {
    const { view, host } = await openSettings(withProd());
    await view.type(field("Tomcat 7 홈"), "C:\\fake\\tomcat7", { replace: true });
    await view.type(field("HYPERTEXERP 비밀번호"), "fake-new-pass");
    assert.equal(view.find({ type: "Badge", text: "바꿀 예정" })?.props.tone, "accent");
    assert.ok(view.find({ type: "Text", text: "erp-gg 고친 칸 2개" }), "저장 근처에 고친 칸 수를 보인다");
    await view.press({ role: "button", text: "저장" });
    assert.equal(requestsOf(host, "runner.armSettings").length, 1);
    assert.deepEqual(requestsOf(host, "runner.saveSettings"), [], "토큰이 오기 전에는 저장하지 않는다");
    await announceSave(view, host, "other-token", "someone-else");
    assert.deepEqual(requestsOf(host, "runner.saveSettings"), [], "이 패널이 기다리지 않는 토큰은 쓰지 않는다");
    await announceSave(view, host);
    assert.deepEqual(requestsOf(host, "runner.saveSettings"), [
      {
        token: "save-token",
        project: "erp-gg",
        changes: { tomcatHome: "C:\\fake\\tomcat7" },
        base: { tomcatHome: "C:\\fake\\tomcat" },
        passwords: { HYPERTEXERP: "fake-new-pass" },
        prodView: STRIPPED,
      },
    ]);
    assert.ok(view.find({ type: "Callout", text: /erp-gg 설정을 저장했습니다/ }));
    assert.equal(valueOfLabel(view, "HYPERTEXERP 비밀번호"), "", "저장한 비밀번호는 칸에 남기지 않는다");
    assertClean(view);
  });

  test("형식이 틀리면 칸마다 이유와 줄 번호를 보이고 고치던 값은 그대로 둔다", async () => {
    const refused = {
      ok: false,
      code: "SETTINGS_INVALID",
      message: "형식이 틀린 칸이 있어 아무것도 저장하지 않았습니다.",
      fields: {
        tomcatHome: "Tomcat 7 홈: 절대 경로가 필요합니다(예: C:\\Program Files\\…).",
        prodDatabases: "erp-gg 운영 DB 접속 2번째 줄의 형식이 JNDI이름=host:port:SID|계정이 아닙니다.",
      },
    };
    const { view, host } = await openSettings(withProd(), { ...SAVE_REQUESTS, "runner.saveSettings": refused });
    await view.type(field("Tomcat 7 홈"), "tomcat", { replace: true });
    await view.type(field("운영 DB 접속"), "\nbroken");
    await view.press({ role: "button", text: "저장" });
    await announceSave(view, host);
    assert.ok(view.find({ type: "Callout", label: "저장하지 못했습니다", text: /아무것도 저장하지 않았습니다/ }));
    assert.match(String(view.find({ type: "Field", label: "접속 줄" })?.props.error), /2번째 줄의 형식이 JNDI이름=host:port:SID\|계정이 아닙니다/, "틀린 칸 바로 아래에 줄 번호를 보인다");
    assert.match(String(view.find({ type: "Field", label: "Tomcat 7 홈" })?.props.error), /Tomcat 7 홈: 절대 경로가 필요합니다/);
    assert.equal(view.find({ type: "Input", ...field("Tomcat 7 홈") })?.props.invalid, true);
    assert.equal(view.find({ type: "Textarea", ...field("운영 DB 접속") })?.props.invalid, true);
    assert.equal(valueOfLabel(view, "Tomcat 7 홈"), "tomcat");
    assert.equal(view.find({ role: "button", text: "저장" })?.disabled, false, "고쳐서 다시 저장할 수 있다");
  });

  test("저장된 비밀번호는 다시 보이지 않고 저장 여부만 보이며, 지우기를 보낸다", async () => {
    const { view, host } = await openSettings(withProd());
    assert.equal(view.find({ type: "Badge", text: "저장됨" })?.props.tone, "success");
    const input = view.find({ type: "Input", ...field("HYPERTEXERP 비밀번호") });
    assert.deepEqual([input?.props.type, view.valueOf(input!)], ["password", ""]);
    await view.press({ role: "button", text: "지우기" });
    assert.ok(view.find({ type: "Badge", text: "지울 예정" }));
    await view.press({ role: "button", text: "저장" });
    await announceSave(view, host);
    assert.deepEqual((requestsOf(host, "runner.saveSettings")[0] as { passwords: unknown }).passwords, { HYPERTEXERP: null });
  });

  test("비밀번호가 없으면 자동으로 펼치고 없음으로 보이며, 운영 줄을 더하면 그 이름의 비밀번호 칸이 생긴다", async () => {
    const blocked = missingPasswords("erp-gg 운영 접속 1건의 비밀번호가 보관함에 없어 운영 DB로 기동할 수 없습니다. 설정 탭에서 erp-gg을(를) 고르고 입력하세요.");
    const { view } = await show(withProd({ protection: "os-keyring", saved: [false], blocked }), SAVE_REQUESTS, { tab: "settings", settings: SETTINGS });
    const prod = view.find({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(prod?.props.open, true, "비밀번호가 없으면 운영 DB 접속 구역을 자동으로 펼친다");
    assert.equal(prod?.props.description, "운영 접속 1건 · 비밀번호 0/1");
    assert.equal(view.find({ type: "Badge", text: "없음" })?.props.tone, "warning");
    assert.ok(view.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할 수 없습니다", text: /1건의 비밀번호가 보관함에 없어/ }));
    await view.type(field("운영 DB 접속"), "\nFACTORY=prod-db2.fake.example:1522:PROD2|fake-u");
    assert.ok(view.find({ type: "Input", ...field("FACTORY 비밀번호") }));
  });

  test("보관함을 쓸 수 없으면 설정 탭에 이유를 보이고 비밀번호 칸과 실행 탭의 운영 기동 버튼을 막는다", async () => {
    const state = scenarios["prod-keyring-unavailable"];
    const { view } = await show(state, SAVE_REQUESTS, { settings: SETTINGS });
    const prodStart = view.find({ role: "button", text: "운영 DB로 기동" });
    assert.equal(prodStart?.disabled, true);
    assert.match(String(prodStart?.props.tooltip), /암호화 보관함\(OS 키링\)을 쓸 수 없어/);
    const why = view.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할 수 없습니다", text: /OS 키링/ });
    assert.ok(why && why.path < prodStart!.path, "운영 기동을 막는 이유는 버튼 위에 보인다");
    assert.equal(view.find({ role: "button", text: "기동" })?.disabled, false, "개발 기동은 막지 않는다");
    await view.press({ role: "button", text: "erp-gg 설정 열기" });
    assert.equal(view.valueOf({ type: "Tabs" }), "settings");
    assert.ok(view.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할 수 없습니다", text: /OS 키링/ }));
    assert.equal(view.find({ type: "Input", ...field("HYPERTEXERP 비밀번호") })?.disabled, true);
    assertClean(view);
  });

  test("되돌리기는 고치던 값과 비밀번호 변경을 지금 설정 값으로 되돌린다", async () => {
    const { view, host } = await openSettings(withProd());
    await view.type(field("JDK 8 홈"), "C:\\fake\\jdk8");
    await view.type(field("HYPERTEXERP 비밀번호"), "fake-x");
    await view.press({ role: "button", text: "되돌리기" });
    assert.equal(valueOfLabel(view, "JDK 8 홈"), "");
    assert.equal(valueOfLabel(view, "HYPERTEXERP 비밀번호"), "");
    assert.equal(view.find({ role: "button", text: "저장" })?.disabled, true);
    assert.deepEqual(requestsOf(host, "runner.armSettings"), []);
  });

  test("worker가 저장 1단계를 거절하면 이유를 보이고 다시 누를 수 있다", async () => {
    const refused = { ok: false, code: "INVALID_INPUT", message: "요청 형식이 올바르지 않습니다." };
    const { view } = await openSettings(withProd(), { ...SAVE_REQUESTS, "runner.armSettings": refused });
    await view.type(field("JDK 8 홈"), "C:\\fake\\jdk8");
    await view.press({ role: "button", text: "저장" });
    assert.ok(view.find({ type: "Callout", label: "저장하지 못했습니다", text: /요청 형식/ }));
    assert.equal(view.find({ role: "button", text: "저장" })?.disabled, false);
  });
  test("고치는 동안 다른 화면에서 바뀐 칸은 새 값을 따르고, 저장에는 고친 칸만 보낸다", async () => {
    const { view, host } = await openSettings(withProd());
    await view.type(field("Tomcat 7 홈"), "C:\\fake\\tomcat7", { replace: true });
    // Orca 설정 화면에서 다른 칸을 바꾼 것과 같다.
    await settings.set("erp-gg.jdk8Home", "C:\\fake\\jdk8-other");
    await view.settled();
    assert.equal(valueOfLabel(view, "JDK 8 홈"), "C:\\fake\\jdk8-other", "고치지 않은 칸은 새 값을 따른다");
    assert.equal(valueOfLabel(view, "Tomcat 7 홈"), "C:\\fake\\tomcat7", "고치는 칸은 입력을 그대로 둔다");
    await view.press({ role: "button", text: "저장" });
    await announceSave(view, host);
    const sent = requestsOf(host, "runner.saveSettings")[0] as { changes: unknown; base: unknown };
    assert.deepEqual([sent.changes, sent.base], [{ tomcatHome: "C:\\fake\\tomcat7" }, { tomcatHome: "C:\\fake\\tomcat" }]);
  });

  test("저장하는 동안에는 비밀번호 칸과 지우기도 잠근다", async () => {
    const { view } = await openSettings(withProd());
    await view.type(field("HYPERTEXERP 비밀번호"), "fake-new");
    await view.press({ role: "button", text: "저장" });
    assert.equal(view.find({ type: "Input", ...field("HYPERTEXERP 비밀번호") })?.disabled, true);
    assert.equal(view.find({ role: "button", text: "저장하는 중" })?.disabled, true);
  });

  test("운영 접속이 아직 없어도 보관함을 쓸 수 없으면 그 이유를 보인다", async () => {
    const empty = snapshot({ active: erp(null), prodSecrets: prodSecretsOf({ "erp-gg": { protection: "unavailable", saved: [], blocked: null } }) });
    const { view } = await openSettings(empty, SAVE_REQUESTS, { ...SETTINGS, "erp-gg.prodDatabases": "" });
    assert.ok(view.find({ type: "Callout", label: "암호화 보관함을 쓸 수 없음", text: /OS 키링/ }));
    await view.type(field("운영 DB 접속"), STRIPPED);
    assert.equal(view.find({ type: "Input", ...field("HYPERTEXERP 비밀번호") })?.disabled, true);
  });
  test("고친 칸을 시작 값으로 되돌리면 다시 다른 화면의 새 값을 따른다", async () => {
    const { view } = await openSettings(withProd());
    await view.type(field("Tomcat 7 홈"), "C:\\fake\\edit", { replace: true });
    await view.type(field("Tomcat 7 홈"), "C:\\fake\\tomcat", { replace: true });
    await settings.set("erp-gg.tomcatHome", "C:\\fake\\external");
    await view.settled();
    assert.equal(valueOfLabel(view, "Tomcat 7 홈"), "C:\\fake\\external");
    assert.equal(view.find({ role: "button", text: "저장" })?.disabled, true);
  });

  test("호스트·포트에 오타가 있는 예전 줄 주석의 비밀번호도 편집 칸에 싣지 않는다", async () => {
    const typo = "# HYPERTEXERP=prod db.fake.example:15x21:PROD1|fake-u";
    const { view } = await openSettings(withProd(), SAVE_REQUESTS, { ...SETTINGS, "erp-gg.prodDatabases": `${typo}|fake-typo-pass\n# 설명 | 메모\n${STRIPPED}` });
    assert.equal(valueOfLabel(view, "운영 DB 접속"), `${typo}\n# 설명 | 메모\n${STRIPPED}`);
    assertClean(view);
  });

  test("비밀번호를 입력하는 동안 다른 화면에서 그 이름의 접속이 바뀌면 입력을 버리고 다시 입력하라고 알린다", async () => {
    const { view, host } = await openSettings(withProd());
    await view.type(field("HYPERTEXERP 비밀번호"), "fake-pass-for-a");
    await settings.set("erp-gg.prodDatabases", "HYPERTEXERP=prod-db-b.fake.example:1521:PROD1|fake-u");
    await view.settled();
    assert.equal(valueOfLabel(view, "HYPERTEXERP 비밀번호"), "");
    assert.ok(shows(view, /erp-gg의 HYPERTEXERP 운영 접속이 바뀌거나 목록에서 빠져 입력한 비밀번호를 지웠습니다/));
    assert.equal(view.find({ role: "button", text: "저장" })?.disabled, true, "보낼 변경이 남지 않는다");

    await view.type(field("HYPERTEXERP 비밀번호"), "fake-pass-for-b");
    await settings.set("erp-gg.tomcatHome", "C:\\fake\\other");
    await view.settled();
    assert.equal(valueOfLabel(view, "HYPERTEXERP 비밀번호"), "fake-pass-for-b", "접속이 그대로면 입력을 둔다");
    await view.press({ role: "button", text: "저장" });
    await announceSave(view, host);
    const sent = requestsOf(host, "runner.saveSettings")[0] as { passwords: unknown; prodView: unknown };
    assert.deepEqual([sent.passwords, sent.prodView], [{ HYPERTEXERP: "fake-pass-for-b" }, "HYPERTEXERP=prod-db-b.fake.example:1521:PROD1|fake-u"]);
  });

  test("비밀번호를 입력하는 동안 다른 화면에서 운영 접속을 모두 지워도 입력을 버린 이유를 보인다", async () => {
    const { view } = await openSettings(withProd());
    await view.type(field("HYPERTEXERP 비밀번호"), "fake-input");
    await settings.set("erp-gg.prodDatabases", "");
    await view.settled();
    assert.equal(view.find({ type: "Input", ...field("HYPERTEXERP 비밀번호") }), null);
    assert.equal(view.find({ role: "button", text: "저장" })?.disabled, true);
    assert.ok(view.find({ type: "Text", text: /erp-gg의 HYPERTEXERP 운영 접속이 바뀌거나 목록에서 빠져/ }));
  });

  test("지우기를 눌러 둔 이름은 대소문자·선행 0만 다른 같은 접속이면 그대로 두고, 다른 접속으로 바뀌면 취소한다", async () => {
    const { view } = await openSettings(withProd());
    await view.press({ role: "button", text: "지우기" });
    await settings.set("erp-gg.prodDatabases", "HYPERTEXERP=PROD-DB.FAKE.EXAMPLE:01521:prod1|fake-u");
    await view.settled();
    assert.ok(view.find({ type: "Badge", text: "지울 예정" }));
    await settings.set("erp-gg.prodDatabases", "HYPERTEXERP=prod-b.fake.example:1521:PROD1|fake-u");
    await view.settled();
    assert.equal(view.find({ type: "Badge", text: "지울 예정" }), null);
  });

  test("직접 고친 접속은 화면에 보이므로 비밀번호 입력을 그대로 둔다", async () => {
    const { view } = await openSettings(withProd());
    await view.type(field("HYPERTEXERP 비밀번호"), "fake-pass");
    await view.type(field("운영 DB 접속"), "HYPERTEXERP=prod-db-c.fake.example:1521:PROD1|fake-u", { replace: true });
    assert.equal(valueOfLabel(view, "HYPERTEXERP 비밀번호"), "fake-pass");
  });
});

describe("여러 프로젝트", () => {
  const SETTINGS = {
    "erp-gg.prodDatabases": "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u",
    "erp-ggfac.prodDatabases": "HYPERTEXERP=prod3-db.fake.example:1521:PROD3|fake-w\nCONTROL=prod-db.fake.example:1521:PROD1|fake-u",
    "erp-dcode.prodDatabases": "HYPERTEXERP=prod4-db.fake.example:1521:PROD4|fake-d",
  };
  const SAVE_REQUESTS = { "runner.armSettings": { ok: true, expiresInSeconds: 60 }, "runner.saveSettings": { ok: true } };

  test("선택기는 세 프로젝트(erp-gg, erp-ggfac, erp-dcode) 머리 아래 작업트리를 두고 erp-dcode 미지원 안내를 보이지 않는다", async () => {
    const { view } = await show(multiProject());
    const select = view.find({ type: "Select", label: "로컬 ERP 작업트리" })!;
    assert.deepEqual(select.props.options, [
      { value: "project:erp-gg", label: "erp-gg", disabled: true },
      { value: "key-erp-gg", label: "\u3000erp-gg · feat/fake [실행 중 :18080]" },
      { value: "project:erp-ggfac", label: "erp-ggfac", disabled: true },
      { value: "key-erp-ggfac", label: "\u3000fix-sys0117-save · fix/sys0117-save" },
      { value: "project:erp-dcode", label: "erp-dcode", disabled: true },
      { value: "key-erp-dcode", label: "\u3000erp-dcode · main [실행 중 :18083]" },
    ]);
    assert.equal(shows(view, /아직 지원하지/), false, "erp-dcode 미지원 안내는 없다");
    assert.equal(only(view.findAll({ type: "Card" })).props.description, "erp-ggfac · fix/sys0117-save", "카드 설명에 프로젝트 이름을 둔다");
    const refresh = view.find({ role: "button", label: "새로고침" })!;
    const row = refresh.path.slice(0, refresh.path.lastIndexOf("/"));
    assert.ok(select.path.startsWith(`${row}/`), "선택기와 새로고침은 한 줄에 있다");
    assertClean(view);
  });

  test("운영 기동 안내·요약은 고른 작업트리의 프로젝트 것만 쓴다", async () => {
    const { view } = await show(multiProject());
    assert.ok(view.find({ type: "Callout", label: "erp-ggfac 운영 DB로 기동할 수 없습니다" }));
    assert.equal(view.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할 수 없습니다" }), null);
    assert.equal(view.find({ role: "button", text: "운영 DB로 기동" })?.disabled, true);
    assert.ok(view.find({ type: "Text", text: "erp-ggfac 운영 접속 1/2" }));
    await view.press({ role: "button", text: "erp-ggfac 설정 열기" });
    assert.equal(view.valueOf({ type: "Select", label: "프로젝트" }), "erp-ggfac");
  });

  test("오류 안내는 버튼 위에 무엇·어디·어떻게와 오류 코드를 보이고, 기동을 막지 않는 DB 경고와 기록 전 실패 안내도 함께 둔다", async () => {
    const { view } = await show(scenarios["error-guide"]);
    const paths = only(view.findAll({ type: "Callout", label: "실행 경로를 정하지 못했습니다" }));
    assert.match(paths.text, /\[erp-ggfac\] WebSquare 홈 경로를 정하지 못해/);
    assert.match(paths.text, /오류 코드 CONFIG_MISSING/);
    assert.ok(view.find({ role: "button", text: "erp-ggfac 설정 열기" }));
    assert.match(view.find({ type: "Callout", label: "DB 설정 경고" })?.text ?? "", /보조 JNDI CONTROL의 Resource가 작업트리 context.xml에 없습니다/);
    const failed = view.find({ type: "Callout", text: /기록 전에 멈춤/ })!;
    assert.equal(failed.props.tone, "danger");
    assert.equal(shows(view, /orca-tomcat-runner doctor/), false, "터미널 명령을 요구하지 않는다");
    assert.ok(failed.path < view.find({ role: "button", text: "기동" })!.path, "결과 안내도 버튼보다 위에 있다");
    assertClean(view);
  });

  test("설정 탭은 고른 작업트리의 프로젝트로 열리고, 프로젝트를 바꾸면 그 프로젝트의 칸과 비밀번호를 고치며 저장은 그 프로젝트 몫만 보낸다", async () => {
    const { view, host } = await show(multiProject(), SAVE_REQUESTS, { tab: "settings", settings: SETTINGS });
    const picker = view.find({ type: "Select", label: "프로젝트" })!;
    assert.equal(view.valueOf(picker), "erp-ggfac");
    assert.deepEqual(
      (picker.props.options as { value: string; label: string }[]).map(({ label }) => label),
      [
        "erp-gg · 운영 접속 2건 · 비밀번호 2/2",
        "erp-ggfac · 운영 접속 2건 · 비밀번호 1/2",
        "erp-dcode · 운영 접속 1건 · 비밀번호 1/1",
      ],
      "프로젝트마다 상태 요약을 붙인다",
    );
    await expand(view);
    assert.equal(view.valueOf({ label: "erp-ggfac JDK 8 홈" }), "");
    assert.ok(view.find({ type: "Input", label: "erp-ggfac CONTROL 비밀번호" }));
    await view.type({ label: "erp-ggfac JDK 8 홈" }, "C:\\fake\\fac-jdk8");
    await view.type({ label: "erp-ggfac CONTROL 비밀번호" }, "fake-fac-pass");
    assert.ok(view.find({ type: "Text", text: "erp-ggfac 고친 칸 2개" }));
    await view.select({ type: "Select", label: "프로젝트" }, "erp-gg");
    await expand(view);
    assert.ok(view.find({ type: "Text", text: "erp-gg 고친 칸 없음" }), "다른 프로젝트의 고친 값은 이 프로젝트 저장에 섞이지 않는다");
    assert.equal(view.find({ type: "Input", label: "erp-gg CONTROL 비밀번호" }), null);
    await view.select({ type: "Select", label: "프로젝트" }, "erp-ggfac");
    await expand(view);
    assert.equal(view.valueOf({ label: "erp-ggfac CONTROL 비밀번호" }), "fake-fac-pass", "프로젝트를 오가도 고친 값은 남는다");
    await view.press({ role: "button", text: "저장" });
    const { requestId } = requestsOf(host, "runner.armSettings").at(-1) as { requestId: string };
    await view.post("runner.settingsArmed", { requestId, token: "t" });
    assert.deepEqual(requestsOf(host, "runner.saveSettings"), [
      {
        token: "t",
        project: "erp-ggfac",
        changes: { jdk8Home: "C:\\fake\\fac-jdk8" },
        base: { jdk8Home: "" },
        passwords: { CONTROL: "fake-fac-pass" },
        prodView: SETTINGS["erp-ggfac.prodDatabases"],
      },
    ]);
    assert.ok(view.find({ type: "Callout", text: /erp-ggfac 설정을 저장했습니다/ }));
    assertClean(view);
  });

  test("예전 설정을 erp-gg로 옮기지 못했거나 충돌하면 설정 탭에 이유와 할 일을 보인다", async () => {
    const { view } = await show(scenarios["legacy-conflict"], {}, { tab: "settings", settings: SETTINGS });
    const notice = view.find({ type: "Callout", label: "예전 설정을 erp-gg로 옮기는 중 문제가 있습니다" });
    assert.match(notice?.text ?? "", /예전 칸\(운영 DB 접속\)과 erp-gg 칸의 값이 달라 옮기지 않고, 지금은 erp-gg 칸 값을 씁니다/);
    assert.match(notice?.text ?? "", /지금은 erp-gg 칸 값을 씁니다\. 예전 칸은 Orca 설정 화면에 보이지 않습니다\. 예전 값을 erp-gg로 가져오려면 설정 탭에서 erp-gg의 그 칸을 비우고 저장하세요/);
    assert.match(notice?.text ?? "", /운영 DB 접속 칸을 비우면 erp-gg의 저장된 운영 비밀번호가 지워지므로 다시 입력해야 합니다/, "비밀번호 삭제를 미리 알린다");
    assert.doesNotMatch(notice?.text ?? "", /\(예전 값\)/, "없어진 칸을 가리키지 않는다");
  });

  test("erp-ggfac 작업트리의 인스턴스 카드도 같은 명령을 쓴다", async () => {
    const own = ggfacInstance();
    const { view, host } = await show(snapshot({ active: ggfac(own), instances: [own] }));
    assert.equal(only(view.findAll({ type: "Card" })).props.description, "erp-ggfac · fix/sys0117-save");
    await view.press({ text: "재시작" });
    assert.deepEqual(requestsOf(host, "runner.restart"), [{ workspaceKey: "key-erp-ggfac", instanceId: own.id, instanceUuid: own.instanceUuid }]);
  });

  test("erp-dcode 카드는 sfw_conf.xml의 MSSQL_TEST 판정 불가 요약·경고를 보이고 기동을 막지 않으며 같은 명령을 쓴다", async () => {
    const { view } = await show(scenarios["erp-dcode-unverified"]);
    assert.equal(only(view.findAll({ type: "Card" })).props.description, "erp-dcode · main");
    assert.ok(view.find({ text: "개발 DB(운영 목록에 없음): HYPERTEXERP · 판정 불가(개발로 봄): sfw_conf.xml의 MSSQL_TEST" }));
    assert.ok(view.find({ type: "Callout", label: "DB 설정 경고", text: /sfw_conf\.xml의 MSSQL_TEST은\(는\) 접속 형식을 판정할 수 없어/ }));
    assert.equal(view.find({ role: "button", text: "기동" })?.disabled, false);
    assert.ok(view.find({ type: "Text", text: "erp-dcode 운영 접속 1/1" }));
    assertClean(view);
    await view.unmount();

    const own = dcodeInstance();
    const running = await show(snapshot({ active: dcode(own), instances: [own] }));
    assert.equal(only(running.view.findAll({ type: "Card" })).props.description, "erp-dcode · main");
    await running.view.press({ text: "재시작" });
    assert.deepEqual(requestsOf(running.host, "runner.restart"), [{ workspaceKey: "key-erp-dcode", instanceId: own.id, instanceUuid: own.instanceUuid }]);
    assertClean(running.view);
  });

  test("erp-dcode 카드의 RENDER_FAILED 사전 진단은 버튼 위에 한국어 제목·파일·항목과 오류 코드 RENDER_FAILED를 보인다", async () => {
    const renderFailed = preflightOf({
      status: "config_issue",
      label: "설정 확인 필요",
      title: "인스턴스 경로 치환 대상을 확인하세요",
      detail:
        "[erp-dcode] 작업트리 WEB-INF/config/sfw_conf.xml에서 인스턴스 경로로 치환할 대상(누락: WORK_DIR · 중복: UPLOAD_DIR)을 정확히 하나씩 찾지 못했습니다. WEB-INF/config/sfw_conf.xml을(를) 확인하세요.",
      code: "RENDER_FAILED",
      fix: "workspace",
    });
    const { view } = await show(snapshot({ active: dcode(null), selected: selectedOf(dcode(null), renderFailed) }));
    const callout = only(view.findAll({ type: "Callout", label: "인스턴스 경로 치환 대상을 확인하세요" }));
    assert.equal(callout.props.tone, "warning");
    assert.match(callout.text, /WEB-INF\/config\/sfw_conf\.xml/);
    assert.match(callout.text, /누락: WORK_DIR/);
    assert.match(callout.text, /중복: UPLOAD_DIR/);
    assert.match(callout.text, /오류 코드 RENDER_FAILED/);
    const start = view.find({ role: "button", text: "기동" })!;
    assert.ok(callout.path < start.path, "RENDER_FAILED 안내는 버튼보다 위에 있다");
    assertClean(view);
  });

  test("설정 탭에서 erp-dcode의 경로와 비밀번호를 고쳐 저장하면 erp-dcode 몫만 보낸다", async () => {
    const { view, host } = await show(scenarios["erp-dcode-unverified"], SAVE_REQUESTS, { tab: "settings", settings: SETTINGS });
    const picker = view.find({ type: "Select", label: "프로젝트" })!;
    assert.equal(view.valueOf(picker), "erp-dcode");
    await expand(view);
    await view.type({ label: "erp-dcode JDK 8 홈" }, "C:\\fake\\dcode-jdk8");
    await view.type({ label: "erp-dcode HYPERTEXERP 비밀번호" }, "fake-dcode-pass");
    assert.ok(view.find({ type: "Text", text: "erp-dcode 고친 칸 2개" }));
    await view.press({ role: "button", text: "저장" });
    const { requestId } = requestsOf(host, "runner.armSettings").at(-1) as { requestId: string };
    await view.post("runner.settingsArmed", { requestId, token: "t-dcode" });
    assert.deepEqual(requestsOf(host, "runner.saveSettings"), [
      {
        token: "t-dcode",
        project: "erp-dcode",
        changes: { jdk8Home: "C:\\fake\\dcode-jdk8" },
        base: { jdk8Home: "" },
        passwords: { HYPERTEXERP: "fake-dcode-pass" },
        prodView: SETTINGS["erp-dcode.prodDatabases"],
      },
    ]);
    assert.ok(view.find({ type: "Callout", text: /erp-dcode 설정을 저장했습니다/ }));
    assertClean(view);
  });
});

describe("명령 결과 안내 닫기", () => {
  const FAILED = { actionId: "a1", kind: "stop" as const, workspaceKey: TARGET.workspaceKey, tone: "danger" as const, message: "끝나지 않았습니다" };

  test("패널을 열 때는 지난 안내를 지운 상태를 달라고 한다", async () => {
    const { host } = await show(scenarios.running);
    assert.deepEqual(requestsOf(host, "runner.snapshot"), [{ opened: true }]);
  });

  test("버튼을 눌렀을 때 바로 거절된 이유도 닫기(×)로 지운다", async () => {
    const refused: ActionReply = { ok: false, code: "STALE_TARGET", message: "대상이 바뀌었습니다" };
    const { view } = await show(scenarios.running, { "runner.restart": refused });
    await view.press({ text: "재시작" });
    assert.ok(view.find({ type: "Callout", label: "요청을 처리하지 못했습니다" }));
    await view.press({ label: "안내 닫기" });
    assert.equal(view.find({ type: "Callout", label: "요청을 처리하지 못했습니다" }), null);
  });

  test("실행 탭에서 누른 명령의 결과는 카드에만 보이고 인스턴스 탭에 되풀이하지 않는다", async () => {
    const { view } = await show(snapshot({ active: erp(stoppedInstance()), notices: [FAILED] }));
    assert.ok(view.find({ type: "Callout", text: /끝나지 않았습니다/ }));
    await view.select({ type: "Tabs" }, "instances");
    assert.equal(view.find({ type: "Callout", text: /끝나지 않았습니다/ }), null);
  });

  test("닫기(×)를 누르면 그 안내를 worker에 지우라고 하고 답한 상태를 그린다", async () => {
    const { view, host } = await show(snapshot({ active: erp(stoppedInstance()), notices: [FAILED] }), {
      "runner.dismissNotice": snapshot({ active: erp(stoppedInstance()) }),
    });
    assert.ok(view.find({ type: "Callout", text: /끝나지 않았습니다/ }));
    await view.press({ label: "안내 닫기" });
    assert.deepEqual(requestsOf(host, "runner.dismissNotice"), [{ actionId: "a1" }]);
    assert.equal(view.find({ type: "Callout", text: /끝나지 않았습니다/ }), null);
    assertClean(view);
  });
});

describe("설정 내보내기·가져오기", () => {
  const GG = "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u";
  const FAC = "CONTROL=prod-fac.fake.example:1521:PROD3|fake-f";
  const SETTINGS = {
    "erp-gg.tomcatHome": "C:\\fake\\tomcat",
    "erp-gg.jdk8Home": "C:\\fake\\jdk8",
    "erp-gg.gradleJdkHome": "C:\\fake\\jdk17",
    "erp-gg.websquareHome": "C:\\fake\\websquare_home",
    "erp-gg.prodDatabases": `# 메모 | fake-note\n#OLD=old-db.fake.example:1521:OLD|fake-old|fake-comment-pass\n${GG}|fake-legacy-pass`,
    "erp-ggfac.prodDatabases": FAC,
  };
  const SECRETS = { "prodPasswords.erp-gg": JSON.stringify({ HYPERTEXERP: { target: "prod-db.fake.example:1521:prod1|fake-u", password: "fake-vault-pass" } }) };
  const STATE = snapshot({ active: erp(stoppedInstance()) });
  const openTransfer = (options: { settings?: Record<string, string>; results?: Record<string, unknown>; requests?: Record<string, unknown> } = {}) =>
    show(STATE, options.requests ?? {}, { tab: "share", settings: options.settings ?? SETTINGS, secrets: SECRETS, results: { "files.saveAs": { status: "saved" }, ...options.results } });
  const savedFiles = (host: MockHost) => host.callsOf("files.saveAs") as { suggestedName: string; mimeType: string; data: string }[];
  const exportAs = async (view: TestPanel, scope: string) => {
    await view.select({ label: "내보낼 프로젝트" }, scope);
    await view.press({ role: "button", text: "내보내기" });
  };

  describe("내보내기", () => {
    test("전체 또는 프로젝트 하나를 골라 내보내면 files.saveAs에 형식 버전 1 JSON을 넘기고 저장됨과 제안한 파일 이름을 보인다", async () => {
      const { view, host } = await openTransfer();
      await exportAs(view, "all");
      const [all] = savedFiles(host);
      assert.equal(all?.suggestedName, "tomcat-runner-settings-all.json");
      assert.equal(all?.mimeType, "application/json");
      assert.deepEqual(JSON.parse(all!.data), {
        format: "orca-tomcat-runner.settings",
        version: 1,
        projects: {
          "erp-gg": { prodDatabases: [{ name: "HYPERTEXERP", host: "prod-db.fake.example", port: 1521, sid: "PROD1", username: "fake-u" }] },
          "erp-ggfac": { prodDatabases: [{ name: "CONTROL", host: "prod-fac.fake.example", port: 1521, sid: "PROD3", username: "fake-f" }] },
        },
      });
      assert.ok(view.find({ type: "Callout", text: /tomcat-runner-settings-all\.json.*저장했습니다/ }));

      await exportAs(view, "erp-ggfac");
      const second = savedFiles(host)[1];
      assert.equal(second?.suggestedName, "tomcat-runner-settings-erp-ggfac.json");
      assert.deepEqual(Object.keys(JSON.parse(second!.data).projects), ["erp-ggfac"]);
      assertClean(view);
    });

    test("보관함·예전 형식·주석 줄의 비밀번호와 주석 줄, 경로 4개의 키와 값은 내보내지 않는다", async () => {
      const { view, host } = await openTransfer();
      await exportAs(view, "erp-gg");
      const data = savedFiles(host)[0]!.data;
      for (const absent of ["fake-legacy-pass", "fake-comment-pass", "fake-vault-pass", "fake-old", "fake-note", "password", "copied", "tomcatHome", "jdk8Home", "gradleJdkHome", "websquareHome", "C:\\\\fake"]) {
        assert.equal(data.includes(absent), false, absent);
      }
    });

    test("취소하면 취소했다고 보이고, 저장 창을 열지 못하면 이유를 닫을 때까지 보인다", async () => {
      const cancelled = await openTransfer({ results: { "files.saveAs": { status: "cancelled" } } });
      await exportAs(cancelled.view, "all");
      assert.ok(cancelled.view.find({ type: "Callout", text: /내보내기를 취소했습니다/ }));
      await cancelled.view.unmount();

      const failing = await openTransfer({ results: { "files.saveAs": () => { throw hostError("not_permitted", "no dialog"); } } });
      mock.timers.enable({ apis: ["setTimeout"] });
      await exportAs(failing.view, "all");
      assert.ok(failing.view.find({ type: "Callout", label: "내보내지 못했습니다", text: /no dialog/ }));
      mock.timers.tick(60_000);
      await failing.view.settled();
      assert.ok(failing.view.find({ type: "Callout", label: "내보내지 못했습니다" }), "실패는 닫을 때까지 남는다");
      await failing.view.press({ label: "내보내기·가져오기 안내 닫기" });
      assert.equal(failing.view.find({ type: "Callout", label: "내보내지 못했습니다" }), null);
    });

    test("성공 안내는 10초 뒤 사라진다", async () => {
      const { view } = await openTransfer();
      mock.timers.enable({ apis: ["setTimeout"] });
      await exportAs(view, "all");
      mock.timers.tick(9_999);
      await view.settled();
      assert.ok(view.find({ type: "Callout", text: /저장했습니다/ }));
      mock.timers.tick(1);
      await view.settled();
      assert.equal(view.find({ type: "Callout", text: /tomcat-runner-settings-all\.json/ }), null);
    });

    test("운영 접속이 없는 프로젝트는 빼고, 고른 것이 모두 비었으면 파일을 만들지 않고 이유를 보인다", async () => {
      const { view, host } = await openTransfer({ settings: { "erp-gg.prodDatabases": "", "erp-ggfac.prodDatabases": FAC } });
      await exportAs(view, "all");
      assert.deepEqual(Object.keys(JSON.parse(savedFiles(host)[0]!.data).projects), ["erp-ggfac"]);
      assert.ok(view.find({ type: "Callout", text: /erp-gg은\(는\) 운영 DB 접속이 없어 파일에서 뺐습니다/ }));
      await exportAs(view, "erp-gg");
      assert.equal(savedFiles(host).length, 1, "모두 비었으면 저장 창을 열지 않는다");
      assert.ok(view.find({ type: "Callout", label: "내보내지 못했습니다", text: /내보낼 운영 DB 접속이 없어 파일을 만들지 않았습니다/ }));
    });

    test("저장하지 않은 편집은 넣지 않고 그렇다고 알린다", async () => {
      const { view, host } = await openTransfer();
      await view.select({ type: "Tabs" }, "settings");
      await expand(view, "운영 DB 접속");
      await view.type({ label: "erp-gg 운영 DB 접속" }, "\nNEW=new-db.fake.example:1521:NEW1|fake-n");
      await view.select({ type: "Tabs" }, "share");
      await exportAs(view, "erp-gg");
      assert.equal(savedFiles(host)[0]!.data.includes("NEW"), false);
      assert.ok(view.find({ type: "Callout", text: /저장하지 않은 변경은 포함되지 않습니다/ }));
    });

    test("erp-dcode 단독과 세 프로젝트 전체를 내보낼 수 있다", async () => {
      const DCODE = "HYPERTEXERP=prod4-db.fake.example:1521:PROD4|fake-d";
      const { view, host } = await openTransfer({ settings: { ...SETTINGS, "erp-dcode.prodDatabases": DCODE } });
      await exportAs(view, "erp-dcode");
      const single = savedFiles(host)[0]!;
      assert.equal(single.suggestedName, "tomcat-runner-settings-erp-dcode.json");
      assert.deepEqual(JSON.parse(single.data), {
        format: "orca-tomcat-runner.settings",
        version: 1,
        projects: {
          "erp-dcode": { prodDatabases: [{ name: "HYPERTEXERP", host: "prod4-db.fake.example", port: 1521, sid: "PROD4", username: "fake-d" }] },
        },
      });
      await exportAs(view, "all");
      assert.deepEqual(Object.keys(JSON.parse(savedFiles(host)[1]!.data).projects), ["erp-gg", "erp-ggfac", "erp-dcode"]);
      assertClean(view);
    });
  });

  describe("내용 보기", () => {
    test("내보내기와 글자 그대로 같은 내용을 패널 안에 보이고 닫을 수 있으며, 어디에도 남기지 않는다", async () => {
      const { view, host } = await openTransfer();
      const before = JSON.stringify(host.data());
      await view.select({ label: "내보낼 프로젝트" }, "all");
      await view.press({ role: "button", text: "내용 보기" });
      const shown = view.valueOf({ label: "내보낼 내용" });
      assert.equal(typeof shown, "string");
      await view.press({ role: "button", text: "내보내기" });
      assert.equal(shown, savedFiles(host)[0]!.data, "저장 창에 넘기는 내용과 같다");
      for (const absent of ["fake-legacy-pass", "fake-comment-pass", "fake-vault-pass", "tomcatHome", "C:\\\\fake"]) {
        assert.equal(String(shown).includes(absent), false, absent);
      }
      assert.equal(JSON.stringify(view.persisted).includes("prod-db.fake.example"), false, "보인 내용은 패널 기억에 두지 않는다");
      assert.equal(JSON.stringify(host.data()), before, "저장소·설정은 그대로다");
      await view.press({ role: "button", text: "내용 닫기" });
      assert.equal(view.find({ label: "내보낼 내용" }), null);
      assertClean(view);
    });

    test("288-5 내용을 연 채 프로젝트를 바꾸면 보이는 내용도 지금 내보낼 내용으로 바뀐다", async () => {
      const { view, host } = await openTransfer();
      await view.select({ label: "내보낼 프로젝트" }, "all");
      await view.press({ role: "button", text: "내용 보기" });
      await view.select({ label: "내보낼 프로젝트" }, "erp-gg");
      const shown = view.valueOf({ label: "내보낼 내용" });
      await view.press({ role: "button", text: "내보내기" });
      assert.equal(shown, savedFiles(host)[0]!.data);
      assert.deepEqual(Object.keys(JSON.parse(String(shown)).projects), ["erp-gg"]);
    });

    test("고른 프로젝트가 모두 비었으면 내용을 보이지 않고 이유를 보인다", async () => {
      const { view } = await openTransfer({ settings: { "erp-gg.prodDatabases": "", "erp-ggfac.prodDatabases": FAC } });
      await view.select({ label: "내보낼 프로젝트" }, "erp-gg");
      await view.press({ role: "button", text: "내용 보기" });
      assert.equal(view.find({ label: "내보낼 내용" }), null);
      assert.ok(view.find({ type: "Callout", label: "내보내지 못했습니다", text: /내보낼 운영 DB 접속이 없어/ }));
    });
  });
});

describe("설정 가져오기 (붙여넣기)", () => {
  const GG = [
    "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u",
    "FACTORY=prod2-db.fake.example:1522:PROD2|fake-v",
    "OLD=old-db.fake.example:1521:OLD|fake-o",
  ].join("\n");
  const FAC = "CONTROL=prod-fac.fake.example:1521:PROD3|fake-f";
  const SETTINGS = { "erp-gg.tomcatHome": "C:\\fake\\tomcat", "erp-gg.prodDatabases": GG, "erp-ggfac.prodDatabases": FAC };
  const item = (name: string, host: string, port: number, sid: string, username: string) => ({ name, host, port, sid, username });
  const fileOf = (projects: Record<string, unknown>) => JSON.stringify({ format: "orca-tomcat-runner.settings", version: 1, projects });
  const FILE = fileOf({
    "erp-gg": {
      prodDatabases: [
        item("HYPERTEXERP", "prod-db.fake.example", 1521, "PROD1", "fake-u"),
        item("FACTORY", "moved-db.fake.example", 1522, "PROD2", "fake-v"),
        item("NEW", "new-db.fake.example", 1521, "NEW1", "fake-n"),
      ],
    },
  });
  const IMPORTED = ["HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u", "FACTORY=moved-db.fake.example:1522:PROD2|fake-v", "NEW=new-db.fake.example:1521:NEW1|fake-n"].join("\n");
  const SAVED = { protection: "os-keyring" as const, saved: [true, true, false], blocked: null };
  const STATE = snapshot({ active: erp(stoppedInstance()), prodSecrets: prodSecretsOf({ "erp-gg": SAVED }) });
  const ARMED = { "runner.armSettings": { ok: true, expiresInSeconds: 60 } };

  const openImport = async (requests: Record<string, unknown> = ARMED) => {
    const shown = await show(STATE, requests, { tab: "share", settings: SETTINGS });
    await expand(shown.view, "가져오기");
    return shown;
  };
  const paste = async (view: TestPanel, text: string) => {
    await view.type({ label: "가져올 설정 파일 내용" }, text, { replace: true });
    await view.press({ role: "button", text: "미리보기" });
  };
  const rowText = (view: TestPanel, project: string, name: string) =>
    only(view.findAll({ type: "Row" }).filter(({ path }) => path.endsWith(`.import:${project}:${name}`))).text;
  const announce = (view: TestPanel, host: MockHost, token = "import-token") =>
    view.post("runner.settingsArmed", { requestId: (requestsOf(host, "runner.armSettings").at(-1) as { requestId: string }).requestId, token });

  test("붙여넣고 미리보기를 누르면 이름마다 새로 생김·바뀜·그대로·지워짐과 지워질 비밀번호를 보이고, 아무것도 저장하지 않는다", async () => {
    const { view, host } = await openImport();
    const before = JSON.stringify(host.data());
    await paste(view, FILE);
    assert.ok(view.find({ type: "Callout", label: "가져오기 미리보기 · 아직 저장하지 않았습니다" }));
    assert.match(rowText(view, "erp-gg", "HYPERTEXERP"), /그대로/);
    assert.match(rowText(view, "erp-gg", "FACTORY"), /바뀜.*저장된 비밀번호 지워짐/);
    assert.match(rowText(view, "erp-gg", "NEW"), /새로 생김/);
    assert.match(rowText(view, "erp-gg", "OLD"), /지워짐/);
    assert.equal(/비밀번호/.test(rowText(view, "erp-gg", "OLD")), false, "비밀번호가 없던 이름은 비밀번호가 지워진다고 하지 않는다");
    assert.ok(view.find({ type: "Text", text: /erp-gg 보관함에 저장된 비밀번호 1건이 지워집니다/ }));
    assert.ok(view.find({ type: "Text", text: /파일에 없는 erp-ggfac, erp-dcode은\(는\) 그대로 둡니다/ }));
    assert.deepEqual([requestsOf(host, "runner.armSettings"), requestsOf(host, "runner.importSettings")], [[], []], "미리보기만으로는 worker에 보내지 않는다");
    assert.equal(JSON.stringify(host.data()), before, "설정·보관함·저장소가 그대로다");
    assertClean(view);
  });

  test("확인하고 저장을 눌러야 1단계를 보내고, 이 패널에 온 토큰으로 원문과 미리보기 기준을 보낸다", async () => {
    const { view, host } = await openImport({
      ...ARMED,
      "runner.importSettings": async () => {
        await settings.set("erp-gg.prodDatabases", IMPORTED);
        return { ok: true };
      },
    });
    await paste(view, FILE);
    await view.press({ role: "button", text: "확인하고 저장" });
    assert.equal(requestsOf(host, "runner.armSettings").length, 1);
    await view.post("runner.settingsArmed", { requestId: "someone-else", token: "other" });
    assert.deepEqual(requestsOf(host, "runner.importSettings"), [], "이 패널이 기다리지 않는 토큰은 쓰지 않는다");
    await announce(view, host);
    assert.deepEqual(requestsOf(host, "runner.importSettings"), [{ token: "import-token", text: FILE, base: { "erp-gg": GG } }]);
    await view.post("runner.changed", snapshot({ active: erp(stoppedInstance()), prodSecrets: prodSecretsOf({ "erp-gg": { ...SAVED, saved: [true, false, false] } }) }));
    assert.ok(view.find({ type: "Callout", label: "설정을 가져왔습니다", text: /운영 비밀번호는 각자 설정 탭에서 입력하세요/ }));
    assert.equal(view.find({ type: "Callout", label: /^가져오기 미리보기/ }), null);
    assert.equal(view.persisted.plugin.settingsImport ?? null, null, "저장한 내용은 패널 기억에서 비운다");
    await view.select({ type: "Tabs" }, "settings");
    await expand(view, "운영 DB 접속");
    assert.equal(view.valueOf({ label: "erp-gg 운영 DB 접속" }), IMPORTED);
    assert.deepEqual(
      view.findAll({ type: "Badge", text: /^(저장됨|없음)$/ }).map(({ text }) => text),
      ["저장됨", "없음", "없음"],
      "비밀번호가 없는 운영 접속은 없음으로 보인다",
    );
  });

  test("취소하면 미리보기를 닫고 아무것도 보내지 않으며 붙여넣은 값을 비운다", async () => {
    const { view, host } = await openImport();
    await paste(view, FILE);
    assert.ok(view.persisted.plugin.settingsImport, "미리보기 중인 내용은 패널을 다시 열어도 남는다");
    await view.press({ role: "button", text: "취소" });
    assert.equal(view.find({ type: "Callout", label: /^가져오기 미리보기/ }), null);
    assert.equal(view.persisted.plugin.settingsImport ?? null, null);
    assert.equal(view.valueOf({ label: "가져올 설정 파일 내용" }), "");
    assert.deepEqual(requestsOf(host, "runner.armSettings"), []);
  });

  test("잘못된 내용은 미리보기 대신 무엇이 어디서 틀렸는지 보이고, 붙여넣은 값은 패널 기억·저장소·설정에 남기지 않는다", async () => {
    const { view, host } = await openImport();
    const before = JSON.stringify(host.data());
    await paste(view, fileOf({ "erp-gg": { prodDatabases: [{ ...item("HYPERTEXERP", "prod-db.fake.example", 1521, "PROD1", "fake-u"), password: "fake-file-pass" }] } }));
    const callout = view.find({ type: "Callout", label: "가져오지 못했습니다" });
    assert.match(callout?.text ?? "", /erp-gg 운영 DB 접속 1번째 항목: 비밀번호처럼 보이는 필드\(password\).*각자 설정 탭에서 입력하세요/);
    assert.equal(callout?.text.includes("fake-file-pass"), false);
    assert.equal(view.find({ type: "Callout", label: /^가져오기 미리보기/ }), null);
    assert.equal(JSON.stringify(view.persisted).includes("fake-file-pass"), false);
    assert.equal(JSON.stringify(host.data()), before);
    assert.deepEqual(requestsOf(host, "runner.armSettings"), []);

    await paste(view, "{ not json");
    assert.match(view.find({ type: "Callout", label: "가져오지 못했습니다" })?.text ?? "", /JSON 형식이 아닙니다/);
  });

  test("worker가 거절하면(미리보기 뒤 다른 화면에서 바뀜) 이유를 닫을 때까지 보이고, 다시 미리보기할 수 있게 내용을 돌려 둔다", async () => {
    const refused = { ok: false, code: "SETTINGS_CONFLICT", message: "미리보기 뒤 다른 화면에서 erp-gg 운영 DB 접속이 바뀌어 아무것도 저장하지 않았습니다. 미리보기를 다시 누르세요." };
    const { view, host } = await openImport({ ...ARMED, "runner.importSettings": refused });
    mock.timers.enable({ apis: ["setTimeout"] });
    await paste(view, FILE);
    await view.press({ role: "button", text: "확인하고 저장" });
    await announce(view, host);
    mock.timers.tick(60_000);
    await view.settled();
    assert.ok(view.find({ type: "Callout", label: "가져오지 못했습니다", text: /미리보기를 다시 누르세요/ }));
    assert.equal(view.find({ type: "Callout", label: /^가져오기 미리보기/ }), null);
    assert.equal(view.valueOf({ label: "가져올 설정 파일 내용" }), FILE);
    assert.equal(view.persisted.plugin.settingsImport ?? null, null);
  });

  test("저장은 했지만 worker가 설정을 다시 읽지 못했다고 답하면 미리보기를 닫고 닫을 때까지 보이는 실패 안내로 알린다", async () => {
    const message = "erp-gg 운영 DB 접속은 저장했지만 설정을 다시 읽지 못해 운영 DB 차단 기준(운영 지문)이 아직 바뀌지 않았을 수 있습니다. Orca를 다시 시작해 플러그인이 설정을 다시 읽게 하세요.";
    const { view, host } = await openImport({ ...ARMED, "runner.importSettings": { ok: false, code: "SETTINGS_RELOAD_FAILED", message } });
    mock.timers.enable({ apis: ["setTimeout"] });
    await paste(view, FILE);
    await view.press({ role: "button", text: "확인하고 저장" });
    await announce(view, host);
    mock.timers.tick(60_000);
    await view.settled();
    const callout = view.find({ type: "Callout", label: "저장했지만 운영 DB 차단 기준을 맞추지 못했을 수 있습니다" });
    assert.ok(callout);
    assert.ok(callout.text.includes(message));
    assert.equal(view.find({ type: "Callout", label: /^가져오기 미리보기/ }), null);
    assert.equal(view.find({ type: "Callout", label: "설정을 가져왔습니다" }), null);
    assert.equal(view.valueOf({ label: "가져올 설정 파일 내용" }), "", "이미 저장한 내용은 붙여넣기 칸에 돌려 두지 않는다");
    assert.equal(view.persisted.plugin.settingsImport ?? null, null);
  });

  test("288-1 미리보기 뒤 패널 기억·저장소·worker 요청 어디에도 입력에만 있던 표식(설정 주석 메모, 중복 멤버의 앞쪽 값)이 없다", async () => {
    const memo = `# 메모 fake-memo-marker | 담당\n${GG}`;
    const host = mockHost({
      settings: { ...SETTINGS, "erp-gg.prodDatabases": memo },
      requests: { "runner.snapshot": STATE, "runner.visibility": null, ...ARMED, "runner.importSettings": { ok: true } },
    });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "share" } } });
    await expand(view, "가져오기");
    const hidden = '{"prodDatabases":[{"name":"HIDDEN","host":"hidden-marker.fake.example","port":1521,"sid":"H","username":"fake-h"}]}';
    const pasted = FILE.replace('"projects":{', `"projects":{"erp-gg":${hidden},`);
    await paste(view, `  ${pasted}\n`);
    assert.ok(view.find({ type: "Callout", label: "가져오기 미리보기 · 아직 저장하지 않았습니다" }));
    const remembered = JSON.stringify([view.persisted, host.data().storage]);
    for (const marker of ["hidden-marker", "HIDDEN", "fake-memo-marker"]) assert.equal(remembered.includes(marker), false, marker);
    assert.equal(view.persisted.plugin.settingsImport, FILE, "검사를 통과한 정규 JSON 글 하나만 기억한다");
    await view.press({ role: "button", text: "확인하고 저장" });
    await announce(view, host);
    const sent = JSON.stringify(requestsOf(host, "runner.importSettings"));
    for (const marker of ["hidden-marker", "HIDDEN", "fake-memo-marker"]) assert.equal(sent.includes(marker), false, marker);
  });

  test("288-1 비밀번호처럼 보여 거절한 입력은 붙여넣기 칸에서도 비우고, 형식 오류는 고칠 수 있게 남긴다", async () => {
    const { view } = await openImport();
    await paste(view, fileOf({ "erp-gg": { prodDatabases: [{ ...item("HYPERTEXERP", "prod-db.fake.example", 1521, "PROD1", "fake-u"), passwd: "fake-file-pass" }] } }));
    assert.equal(view.valueOf({ label: "가져올 설정 파일 내용" }), "");
    assert.equal(shows(view, /fake-file-pass/), false);
    const broken = fileOf({ "erp-gg": { prodDatabases: [item("HYPERTEXERP", "prod-db.fake.example", 0, "PROD1", "fake-u")] } });
    await paste(view, broken);
    assert.match(view.find({ type: "Callout", label: "가져오지 못했습니다" })?.text ?? "", /포트\(port\) 형식이 틀렸습니다/);
    assert.equal(view.valueOf({ label: "가져올 설정 파일 내용" }), broken);
  });

  test("288-2 지금 운영 접속에 형식이 틀린 줄이 있으면 미리보기를 열지 않고 먼저 고치라고 알린다", async () => {
    const host = mockHost({
      settings: { ...SETTINGS, "erp-gg.prodDatabases": `${GG}\nbroken line` },
      requests: { "runner.snapshot": STATE, "runner.visibility": null, ...ARMED },
    });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "share" } } });
    await expand(view, "가져오기");
    await paste(view, FILE);
    assert.equal(view.find({ type: "Callout", label: /^가져오기 미리보기/ }), null);
    assert.match(view.find({ type: "Callout", label: "가져오지 못했습니다" })?.text ?? "", /erp-gg 운영 DB 접속 4번째 줄의 형식이 .*설정 탭에서 먼저 고친 뒤/);
    assert.equal(view.valueOf({ label: "가져올 설정 파일 내용" }), FILE);
    assert.equal(view.persisted.plugin.settingsImport ?? null, null);
  });

  const reopen = async (remembered: unknown, settingsOverride: Record<string, string> = {}, requests: Record<string, unknown> = {}) => {
    const host = mockHost({
      settings: { ...SETTINGS, ...settingsOverride },
      requests: { "runner.snapshot": STATE, "runner.visibility": null, ...ARMED, ...requests },
    });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "share", settingsImport: remembered as JsonValue } } });
    await view.settled();
    return host;
  };
  const previewShown = () => view.find({ type: "Callout", label: "가져오기 미리보기 · 아직 저장하지 않았습니다" }) !== null;

  test("패널을 다시 열면 미리보기 중이던 내용을 다시 보이고, 기억된 값이 거절 대상이면 비우고 이유를 보인다", async () => {
    await reopen(FILE);
    assert.ok(previewShown());
    assert.match(rowText(view, "erp-gg", "FACTORY"), /바뀜/);
    await view.unmount();

    const bad = fileOf({ "erp-gg": { prodDatabases: [{ ...item("HYPERTEXERP", "prod-db.fake.example", 1521, "PROD1", "fake-u"), secret: "fake-file-pass" }] } });
    await reopen(bad);
    assert.ok(view.find({ type: "Callout", label: "가져오지 못했습니다", text: /비밀번호처럼 보이는 필드\(secret\)/ }));
    assert.equal(view.persisted.plugin.settingsImport ?? null, null, "거절한 내용은 패널 기억에서 비운다");
  });

  test("재검토 288-1 예전 형식의 기억된 값(기준 글에 메모)으로 열어도 미리보기는 열리고, 패널 기억·저장소·worker 요청에 메모가 없다", async () => {
    const host = await reopen({ text: FILE, base: { "erp-gg": `# 메모 fake-memo-marker\n${GG}` } }, {}, { "runner.importSettings": { ok: true } });
    assert.ok(previewShown());
    assert.equal(view.persisted.plugin.settingsImport, FILE, "정규 JSON 글로 바꿔 기억한다");
    assert.equal(JSON.stringify([view.persisted, host.data().storage]).includes("fake-memo-marker"), false);
    await view.press({ role: "button", text: "확인하고 저장" });
    await announce(view, host);
    assert.deepEqual(requestsOf(host, "runner.importSettings"), [{ token: "import-token", text: FILE, base: { "erp-gg": GG } }], "기준 글은 지금 설정으로 만든다");
  });

  test("재검토 288-1 들여쓴 JSON이 기억된 채 열면 미리보기가 열리고 기억된 값은 정규 JSON으로 바뀐다", async () => {
    const indented = JSON.stringify(JSON.parse(FILE), null, 2);
    await reopen(indented);
    assert.ok(previewShown());
    assert.equal(view.persisted.plugin.settingsImport, FILE);
    await view.unmount();
    await reopen({ text: indented, base: { "erp-gg": "" } });
    assert.ok(previewShown(), "예전 형식이라도 글만 꺼내 같은 길로 연다");
    assert.equal(view.persisted.plugin.settingsImport, FILE);
  });

  test("재검토 288-2 기억된 미리보기가 있어도 지금 운영 접속에 형식이 틀린 줄이 있으면 확인하고 저장 없이 먼저 고치라고 알린다", async () => {
    await reopen(FILE, { "erp-gg.prodDatabases": `${GG}\nbroken line` });
    assert.equal(previewShown(), false);
    assert.equal(view.find({ role: "button", text: "확인하고 저장" }), null);
    assert.match(view.find({ type: "Callout", label: "가져오지 못했습니다" })?.text ?? "", /erp-gg 운영 DB 접속 4번째 줄의 형식이 .*설정 탭에서 먼저 고친 뒤/);
    assert.equal(view.persisted.plugin.settingsImport ?? null, null);
  });

  test("재검토 288-2 설정을 읽지 못한 동안에는 기억된 미리보기를 보이지 않고, 읽은 뒤에 같은 길로 연다", async () => {
    let failing = true;
    const host = mockHost({
      settings: SETTINGS,
      requests: { "runner.snapshot": STATE, "runner.visibility": null },
      results: {
        "settings.get": () => {
          if (failing) throw hostError("unavailable", "settings read refused");
          return { settings: SETTINGS };
        },
      },
    });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "share", settingsImport: FILE } } });
    await view.settled();
    assert.equal(previewShown(), false);
    assert.equal(view.find({ role: "button", text: "확인하고 저장" }), null);
    assert.ok(view.find({ type: "Callout", label: "설정을 읽지 못했습니다" }));
    failing = false;
    await settings.set("erp-gg.tomcatHome", "C:\\fake\\tomcat2");
    await view.settled();
    assert.ok(previewShown());
    assert.equal(view.find({ type: "Callout", label: "설정을 읽지 못했습니다" }), null);
  });

  test("재검토 288-4 원문은 한도 안이어도 정리한 글이 한도를 넘으면 미리보기를 여는 길에서 크기 안내로 거절하고 아무것도 기억하지 않는다", async () => {
    // view.type은 한 글자씩 쳐서 64 KiB면 몇 분 걸리므로 기억된 값으로 넣는다.
    const entries = (count: number) => Array.from({ length: count }, (_, index) => item(`N${index}`, "prod-db.fake.example", 10000, "PROD1", "fake-u"));
    let count = 1;
    while (fileOf({ "erp-gg": { prodDatabases: entries(count) } }).length <= 65_536) count++;
    await reopen(fileOf({ "erp-gg": { prodDatabases: entries(count) } }).replaceAll('"port":10000', '"port":1e4'));
    assert.match(view.find({ type: "Callout", label: "가져오지 못했습니다" })?.text ?? "", /정리하면 64 KiB를 넘어/);
    assert.equal(previewShown(), false);
    assert.equal(view.persisted.plugin.settingsImport ?? null, null);
  });

  test("erp-dcode 운영 DB 접속을 가져오면 미리보기와 저장에 erp-dcode만 담고 erp-gg·erp-ggfac은 그대로 둔다", async () => {
    const DCODE_OLD = "HYPERTEXERP=prod4-db.fake.example:1521:PROD4|fake-d";
    const DCODE_NEW_FILE = fileOf({
      "erp-dcode": {
        prodDatabases: [
          item("HYPERTEXERP", "prod4-db.fake.example", 1521, "PROD4", "fake-d"),
          item("DCODE_EXTRA", "prod5-db.fake.example", 1521, "PROD5", "fake-d2"),
        ],
      },
    });
    const host = mockHost({
      settings: { ...SETTINGS, "erp-dcode.prodDatabases": DCODE_OLD },
      requests: {
        "runner.snapshot": STATE,
        "runner.visibility": null,
        ...ARMED,
        "runner.importSettings": { ok: true },
      },
    });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "share" } } });
    await expand(view, "가져오기");
    await paste(view, DCODE_NEW_FILE);
    assert.ok(view.find({ type: "Callout", label: "가져오기 미리보기 · 아직 저장하지 않았습니다" }));
    assert.match(rowText(view, "erp-dcode", "HYPERTEXERP"), /그대로/);
    assert.match(rowText(view, "erp-dcode", "DCODE_EXTRA"), /새로 생김/);
    assert.ok(view.find({ type: "Text", text: /파일에 없는 erp-gg, erp-ggfac은\(는\) 그대로 둡니다/ }));
    await view.press({ role: "button", text: "확인하고 저장" });
    await announce(view, host, "dcode-import-token");
    assert.deepEqual(requestsOf(host, "runner.importSettings"), [{ token: "dcode-import-token", text: DCODE_NEW_FILE, base: { "erp-dcode": DCODE_OLD } }]);
    assert.ok(view.find({ type: "Callout", label: "설정을 가져왔습니다", text: /erp-dcode 운영 DB 접속을 파일의 목록으로 바꿨습니다/ }));
    assertClean(view);
  });

  test("재검토 288-1 기억된 값이 글이 아니면 버리고 평소 화면을 보인다", async () => {
    for (const remembered of [42, ["x"], { base: { "erp-gg": GG } }]) {
      await reopen(remembered);
      assert.equal(previewShown(), false);
      assert.equal(view.find({ type: "Callout", label: "가져오지 못했습니다" }), null);
      assert.equal(view.persisted.plugin.settingsImport ?? null, null, JSON.stringify(remembered));
      await expand(view, "가져오기");
      assert.ok(view.find({ role: "button", text: "미리보기" }));
      await view.unmount();
    }
  });

  test("검토 300-1 설정 재조회에 실패하면 공유 탭에 오류를 보이고 내보내기·내용 보기·새 미리보기를 막으며, 복구 뒤 다시 연다", async () => {
    let failing = false;
    let current = { ...SETTINGS };
    const host = mockHost({
      settings: current,
      requests: { "runner.snapshot": STATE, "runner.visibility": null },
      results: {
        "files.saveAs": { status: "saved" },
        "settings.get": () => {
          if (failing) throw hostError("unavailable", "reload failed");
          return { settings: current };
        },
      },
    });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "share" } } });
    await view.settled();
    await view.press({ role: "button", text: "내용 보기" });
    assert.ok(view.find({ label: "내보낼 내용" }));

    failing = true;
    current = { ...SETTINGS, "erp-gg.prodDatabases": "HYPERTEXERP=updated-db.fake.example:1521:PROD1|fake-u" };
    await settings.set("erp-gg.tomcatHome", "C:\\fake\\tomcat-next");
    await view.settled();

    assert.ok(view.find({ type: "Callout", label: "설정을 읽지 못했습니다", text: /reload failed/ }));
    assert.equal(view.find({ label: "내보낼 내용" }), null, "이전 값으로 만든 내보낼 내용은 숨긴다");
    assert.equal(view.find({ role: "button", text: "내보내기" })?.disabled, true);
    assert.equal(view.find({ role: "button", text: "내용 보기" })?.disabled, true);
    await expand(view, "가져오기");
    await view.type({ label: "가져올 설정 파일 내용" }, FILE, { replace: true });
    assert.equal(view.find({ role: "button", text: "미리보기" })?.disabled, true);
    assert.deepEqual(host.callsOf("files.saveAs"), []);

    failing = false;
    await settings.set("erp-gg.tomcatHome", "C:\\fake\\tomcat-recovered");
    await view.settled();
    assert.equal(view.find({ type: "Callout", label: "설정을 읽지 못했습니다" }), null);
    assert.equal(view.find({ role: "button", text: "내보내기" })?.disabled, false);
    await view.press({ role: "button", text: "내보내기" });
    const exported = (host.callsOf("files.saveAs") as { data: string }[])[0]!.data;
    assert.ok(exported.includes("updated-db.fake.example"), "복구된 최신 값만 내보낸다");
    assertClean(view);
  });

  test("재검토 300-1 설정 재조회 두 건의 응답 순서가 뒤바뀌어도 늦게 온 이전 성공이 최신 실패를 덮어쓰지 않는다", async () => {
    let calls = 0;
    let slowResolved = false;
    const staleSettings = { ...SETTINGS, "erp-gg.prodDatabases": "HYPERTEXERP=stale-db.fake.example:1521:PROD1|fake-u" };
    const host = mockHost({
      settings: SETTINGS,
      requests: { "runner.snapshot": STATE, "runner.visibility": null },
      results: {
        "files.saveAs": { status: "saved" },
        "settings.get": () => {
          calls += 1;
          if (calls === 1) return { settings: SETTINGS };
          if (calls === 2) {
            return new Promise<{ settings: Record<string, string> }>((resolve) => {
              setTimeout(() => {
                slowResolved = true;
                resolve({ settings: staleSettings });
              }, 30);
            });
          }
          throw hostError("unavailable", "latest reload failed");
        },
      },
    });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "share" } } });
    await view.settled();

    // 2번째 조회(30ms 뒤 성공)와 3번째 조회(즉시 실패)가 겹쳐 3번째가 먼저 실패한 뒤 2번째가 뒤늦게 성공하는 순서다.
    void settings.set("erp-gg.tomcatHome", "C:\\fake\\t2");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await settings.set("erp-gg.tomcatHome", "C:\\fake\\t3");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await view.settled();
    assert.equal(slowResolved, true, "느린 이전 응답이 실제로 도착한 뒤 검증한다");
    assert.ok(view.find({ type: "Callout", label: "설정을 읽지 못했습니다", text: /latest reload failed/ }), "늦게 도착한 이전 성공이 최신 실패를 지우지 않는다");
    assert.equal(view.find({ role: "button", text: "내보내기" })?.disabled, true);
    assertClean(view);
  });

  test("검토 300-5 이전 버전 조합(runnerTab=settings + settingsImport)으로 재열면 설정 탭에서 공유 탭 안내와 거절 사유를 보인다", async () => {
    const reopenOnSettings = async (remembered: JsonValue) => {
      const host = mockHost({ settings: SETTINGS, requests: { "runner.snapshot": STATE, "runner.visibility": null, ...ARMED } });
      view = await mount(panel, { host, persisted: { plugin: { runnerTab: "settings", settingsImport: remembered } } });
      await view.settled();
    };

    await reopenOnSettings(FILE);
    assert.equal(view.valueOf({ type: "Tabs" }), "settings");
    assert.ok(view.find({ type: "Callout", label: "가져오기 미리보기가 공유 탭에 열려 있습니다" }));
    await view.press({ role: "button", text: "공유 탭 열기" });
    assert.equal(view.valueOf({ type: "Tabs" }), "share");
    assert.ok(previewShown());
    assertClean(view);
    await view.unmount();

    const bad = fileOf({ "erp-gg": { prodDatabases: [{ ...item("HYPERTEXERP", "prod-db.fake.example", 1521, "PROD1", "fake-u"), secret: "fake-file-pass" }] } });
    await reopenOnSettings(bad);
    assert.equal(view.valueOf({ type: "Tabs" }), "settings");
    assert.ok(view.find({ type: "Callout", label: "가져오지 못했습니다", text: /비밀번호처럼 보이는 필드\(secret\)/ }));
    assert.equal(view.persisted.plugin.settingsImport ?? null, null);
    await view.press({ role: "button", text: "닫기" });
    assert.equal(view.find({ type: "Callout", label: "가져오지 못했습니다" }), null);
    assertClean(view);
  });
});

describe("설정·공유 탭 정보성 안내 닫기", () => {
  const TIPS = [
    { label: "설정 값 설명 닫기", text: /Orca 설정의 Tomcat Runner 플러그인 설정과 같은 값입니다/ },
    { label: "운영 DB 접속 설명 닫기", text: /운영 데이터 조회 확인용입니다/ },
    { label: "내보내기·가져오기 설명 닫기", text: /팀원에게 프로젝트별 운영 DB 접속/ },
  ];
  const SETTINGS = { "erp-gg.prodDatabases": "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u" };
  const open = async (storage: Record<string, JsonValue> = {}, state: RunnerSnapshot = scenarios["prod-running"], tab: TabKey = "settings") => {
    const host = mockHost({ settings: SETTINGS, storage, requests: { "runner.snapshot": state, "runner.visibility": null, ...HIDE_NOTICES } });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: tab } } });
    await view.settled();
    return { view, host };
  };
  const remembered = (host: MockHost) => (host.data().storage.settingsTips ?? {}) as Record<string, JsonValue>;
  const seenIds = (host: MockHost) => Object.keys(remembered(host)).map((key) => key.split(":")[0]).sort();
  const visibleTips = (shown: TestPanel) => TIPS.filter(({ text }) => shown.find({ type: "Text", text }) !== null).map(({ label }) => label);
  const tick = async (shown: TestPanel, ms: number) => {
    mock.timers.tick(ms);
    await shown.settled();
  };

  test("안내마다 닫기 버튼이 있고, 닫은 안내만 기억하며 닫으면 다시 열어도 뜨지 않는다", async () => {
    const first = await open();
    assert.deepEqual(visibleTips(first.view), [TIPS[0]!.label], "운영 DB 접속이 접혀 있으면 설정 값 설명만 보인다");
    assert.equal(first.host.data().storage.settingsTips, undefined, "보이기만 한 안내는 아직 기억하지 않는다");

    await expand(first.view, "운영 DB 접속");
    assert.deepEqual(visibleTips(first.view), [TIPS[0]!.label, TIPS[1]!.label]);
    await first.view.press({ label: TIPS[0]!.label });
    await first.view.press({ label: TIPS[1]!.label });
    assert.deepEqual(visibleTips(first.view), []);

    await first.view.select({ type: "Tabs" }, "share");
    assert.deepEqual(visibleTips(first.view), [TIPS[2]!.label]);
    await first.view.press({ label: TIPS[2]!.label });
    assert.deepEqual(visibleTips(first.view), []);

    const memory = remembered(first.host);
    assert.deepEqual(seenIds(first.host), ["prodPurpose", "sameValues", "transfer"]);
    assert.ok(Object.values(memory).every((value) => typeof value === "number"), "기억 값에는 열쇠와 숨긴 시각만 둔다");
    assert.equal(JSON.stringify(memory).includes("fake"), false);
    assertClean(first.view);
    await first.view.unmount();

    const again = await open(first.host.data().storage as Record<string, JsonValue>);
    await expand(again.view, "운영 DB 접속");
    assert.deepEqual(visibleTips(again.view), [], "다시 열어도 닫힌 채다");
    await again.view.select({ type: "Tabs" }, "share");
    assert.deepEqual(visibleTips(again.view), [], "공유 탭 안내도 닫힌 채다");
  });

  test("글이 바뀐 안내는 닫았어도 다시 뜬다: 기억 열쇠는 화면에 보인 글로 정해진다", async () => {
    const first = await open();
    const text = first.view.find({ type: "Text", text: TIPS[0]!.text })!.text;
    await first.view.press({ label: TIPS[0]!.label });
    assert.equal(typeof remembered(first.host)[panel.tipKey("sameValues", text)], "number", "보인 글로 만든 열쇠에 닫음을 기억한다");
    assert.notEqual(panel.tipKey("sameValues", text), panel.tipKey("sameValues", `${text} `), "글이 다르면 열쇠도 다르다");
    await first.view.unmount();
    const olderText = { [panel.tipKey("sameValues", "예전 안내 글")]: { firstSeen: Date.now(), dismissed: true } };
    const again = await open({ settingsTips: olderText });
    assert.ok(visibleTips(again.view).includes(TIPS[0]!.label), "다른 글에 대한 닫음은 지금 안내를 숨기지 않는다");
  });

  test("예전 판이 남긴 기억(닫음, 또는 처음 보인 시각만 있는 열쇠)은 이미 본 안내로 보고 숨긴다", async () => {
    const keysFromAecc103: Record<string, { firstSeen: number } | { firstSeen: number; dismissed: true }> = {
      "sameValues:78f89636": { firstSeen: Date.now() },
      "prodPurpose:28606a9f": { firstSeen: Date.now() - 60_000, dismissed: true },
      "transfer:da013406": { firstSeen: Date.now() },
    };
    const again = await open({ settingsTips: keysFromAecc103 });
    await expand(again.view, "운영 DB 접속");
    assert.deepEqual(visibleTips(again.view), []);
    await again.view.select({ type: "Tabs" }, "share");
    assert.deepEqual(visibleTips(again.view), []);
    assertClean(again.view);
  });

  test("설명을 모두 닫아도 경고는 따로 남고, 경고는 자기 닫기 버튼으로 닫는다", async () => {
    const first = await open({}, scenarios["prod-list-empty"]);
    await expand(first.view, "운영 DB 접속");
    await first.view.press({ label: TIPS[0]!.label });
    await first.view.press({ label: TIPS[1]!.label });
    const warning = first.view.find({ type: "Callout", label: "운영 DB 접속이 비어 있어 운영 DB 차단을 할 수 없습니다" });
    assert.ok(warning, "모든 설명을 닫아도 경고는 남는다");
    assert.deepEqual(
      first.view.findAll({ role: "button", label: /닫기/ }).filter(({ path }) => path.startsWith(`${warning.path}/`)).map(({ label }) => label),
      ["운영 DB 차단 불가 경고 닫기"],
    );
  });

  test("294-2 worker 상태를 받지 못해 설정 탭을 그리지 못한 패널은 10초를 세지 않고, 그린 뒤부터 센다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    let failing = true;
    const host = mockHost({
      settings: SETTINGS,
      requests: {
        "runner.snapshot": () => {
          if (failing) throw hostError("timeout", "worker did not answer");
          return scenarios["prod-running"];
        },
        "runner.visibility": null, ...HIDE_NOTICES,
      },
    });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "settings" } } });
    await view.settled();
    await tick(view, 60_000);
    assert.equal(host.data().storage.settingsTips, undefined, "안내를 그리지 못했으면 숨기지 않는다");
    failing = false;
    await view.post("runner.changed", scenarios["prod-running"]);
    await tick(view, 9_999);
    assert.deepEqual(visibleTips(view), [TIPS[0]!.label]);
    await tick(view, 1);
    assert.deepEqual(visibleTips(view), []);
    assert.deepEqual(seenIds(host), ["sameValues"], "설정 탭에서 그린 안내만 숨긴다");
    await expand(view, "운영 DB 접속");
    await tick(view, NOTICE_TEN_SECONDS);
    await view.select({ type: "Tabs" }, "share");
    await tick(view, NOTICE_TEN_SECONDS);
    assert.deepEqual(seenIds(host), ["prodPurpose", "sameValues", "transfer"], "운영 DB 접속을 펼치고 공유 탭을 연 뒤에 세 안내 모두 숨는다");
    assertClean(view);
  });

  test("재검토 294-1 설정 읽기가 실패한 패널은 운영 DB 접속 설명을 세지 않고, 설정을 읽고 펼친 뒤에 센다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    let failing = true;
    const host = mockHost({
      settings: SETTINGS,
      requests: { "runner.snapshot": scenarios["prod-running"], "runner.visibility": null, ...HIDE_NOTICES },
      results: {
        "settings.get": () => {
          if (failing) throw hostError("unavailable", "settings read refused");
          return { settings: SETTINGS };
        },
      },
    });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "settings" } } });
    await view.settled();
    assert.ok(view.find({ type: "Callout", label: "설정을 읽지 못했습니다" }));
    assert.deepEqual(visibleTips(view), [TIPS[0]!.label]);
    await tick(view, NOTICE_TEN_SECONDS);
    assert.deepEqual(seenIds(host), ["sameValues"], "그리지 않은 운영 DB 접속 설명과 공유 탭 설명은 숨기지 않는다");
    failing = false;
    await settings.set("erp-gg.tomcatHome", "C:\\fake\\tomcat2");
    await view.settled();
    await tick(view, 60_000);
    assert.deepEqual(seenIds(host), ["sameValues"], "설정을 읽어도 운영 DB 접속이 접혀 있으면 세지 않는다");
    await expand(view, "운영 DB 접속");
    assert.deepEqual(visibleTips(view), [TIPS[1]!.label]);
    await tick(view, NOTICE_TEN_SECONDS);
    assert.deepEqual(seenIds(host), ["prodPurpose", "sameValues"], "운영 DB 접속을 펼쳐 그린 뒤 10초에 숨는다");
  });

  test("검토 300-6 가져오기 완료로 설정 탭의 프로젝트가 바뀌어 운영 DB 설명이 보이면 그때부터 10초를 센다", async () => {
    const DCODE_FILE = JSON.stringify({
      format: "orca-tomcat-runner.settings",
      version: 1,
      projects: {
        "erp-dcode": {
          prodDatabases: [{ name: "HYPERTEXERP", host: "prod4-db.fake.example", port: 1521, sid: "PROD4", username: "fake-d" }],
        },
      },
    });
    const dcodeMissingPw = snapshot({
      active: erp(stoppedInstance()),
      prodAllowlist: prodLists({
        "erp-gg": { count: 1, entries: ["HYPERTEXERP PROD ***:1521/prod1"], error: null },
        "erp-dcode": { count: 1, entries: ["HYPERTEXERP PROD ***:1521/prod4"], error: null },
      }),
      prodSecrets: prodSecretsOf({
        "erp-gg": { protection: "os-keyring", saved: [true], blocked: null },
        "erp-dcode": { protection: "os-keyring", saved: [false], blocked: missingPasswords("erp-dcode 운영 접속 1건의 비밀번호가 보관함에 없어 운영 DB로 기동할 수 없습니다.") },
      }),
    });
    mock.timers.enable({ apis: ["setTimeout"] });
    const host = mockHost({
      settings: SETTINGS,
      requests: {
        "runner.snapshot": dcodeMissingPw,
        "runner.visibility": null, ...HIDE_NOTICES,
        "runner.armSettings": { ok: true, expiresInSeconds: 60 },
        "runner.importSettings": { ok: true },
      },
    });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "share", settingsImport: DCODE_FILE } } });
    await view.settled();
    await view.press({ role: "button", text: "확인하고 저장" });
    const { requestId } = requestsOf(host, "runner.armSettings").at(-1) as { requestId: string };
    await view.select({ type: "Tabs" }, "settings");
    assert.deepEqual(visibleTips(view), [TIPS[0]!.label], "erp-gg는 접혀 있어 아직 운영 DB 설명이 그려지지 않았다");
    await tick(view, 4_000);
    await view.post("runner.settingsArmed", { requestId, token: "tok-dcode" });
    assert.equal(view.valueOf({ type: "Select", label: "프로젝트" }), "erp-dcode");
    await tick(view, 6_000);
    assert.deepEqual(seenIds(host), ["sameValues"], "설정 탭을 연 때부터 센 설정 값 설명만 숨고, 공유 탭 설명은 탭을 떠나 세지 않았다");
    await tick(view, 3_999);
    assert.deepEqual(visibleTips(view), [TIPS[1]!.label], "erp-dcode로 전환돼 보인 운영 DB 설명은 9,999ms에 아직 보인다");
    await tick(view, 1);
    assert.deepEqual(seenIds(host), ["prodBlocked", "prodPurpose", "sameValues"], "전환된 때부터 10초에 운영 DB 설명과 erp-dcode 비밀번호 미등록 안내가 숨는다");
    assertClean(view);
  });
  test("가져오기 응답이 오기 전에 패널을 닫으면, 늦게 온 응답은 다시 연 패널에 결과 안내를 만들지 않는다", async () => {
    const FILE = JSON.stringify({
      format: "orca-tomcat-runner.settings",
      version: 1,
      projects: { "erp-dcode": { prodDatabases: [{ name: "HYPERTEXERP", host: "prod4-db.fake.example", port: 1521, sid: "PROD4", username: "fake-d" }] } },
    });
    let deliver: (reply: SettingsReply) => void = () => {};
    const host = mockHost({
      settings: SETTINGS,
      requests: {
        "runner.snapshot": scenarios["prod-running"],
        "runner.visibility": null,
        ...HIDE_NOTICES,
        "runner.armSettings": { ok: true, expiresInSeconds: 60 },
        "runner.importSettings": () => new Promise<SettingsReply>((resolve) => (deliver = resolve)),
      },
    });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "share", settingsImport: FILE } } });
    await view.settled();
    await view.press({ role: "button", text: "확인하고 저장" });
    const { requestId } = requestsOf(host, "runner.armSettings").at(-1) as { requestId: string };
    void view.post("runner.settingsArmed", { requestId, token: "tok-late" });
    await untilRequested(host, "runner.importSettings");
    assert.equal(requestsOf(host, "runner.importSettings").length, 1);
    await view.unmount();

    const again = mockHost({ settings: SETTINGS, requests: { "runner.snapshot": scenarios["prod-running"], "runner.visibility": null, ...HIDE_NOTICES } });
    view = await mount(panel, { host: again, persisted: { plugin: { runnerTab: "share" } } });
    await view.settled();
    deliver({ ok: true });
    await view.settled();
    assert.equal(view.find({ type: "Callout", label: "설정을 가져왔습니다" }), null);
    assertClean(view);
  });
});

describe("HTTP 포트 대역 (고급) 설정 탭 UI", () => {
  const PORT_SETTINGS = {
    "erp-gg.tomcatHome": "",
    "erp-gg.jdk8Home": "",
    "erp-gg.gradleJdkHome": "",
    "erp-gg.websquareHome": "",
    "erp-gg.httpPortRange": "",
    "erp-gg.prodDatabases": "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u",
    "erp-ggfac.httpPortRange": "",
    "erp-dcode.httpPortRange": "",
  };
  const SAVE_OK = {
    "runner.armSettings": { ok: true, expiresInSeconds: 60 },
    "runner.saveSettings": { ok: true },
  };
  const field = (label: string, project = "erp-gg") => ({ label: `${project} ${label}` });
  const announceSave = async (shown: TestPanel, host: MockHost, token = "tok-port") => {
    const { requestId } = requestsOf(host, "runner.armSettings").at(-1) as { requestId: string };
    await shown.post("runner.settingsArmed", { requestId, token });
  };

  test("프로젝트별 기본 대역 요약·placeholder를 보이고, 편집·저장·되돌리기가 고친 칸만 전송한다", async () => {
    const { view, host } = await show(scenarios["prod-running"], SAVE_OK, { tab: "settings", settings: PORT_SETTINGS });
    const section = () => view.find({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" });
    assert.equal(section()?.props.open, false);
    assert.equal(section()?.props.description, "기본 18080~18109");

    await view.select({ type: "Select", label: "프로젝트" }, "erp-ggfac");
    assert.equal(section()?.props.description, "기본 18110~18139");
    await view.select({ type: "Select", label: "프로젝트" }, "erp-dcode");
    assert.equal(section()?.props.description, "기본 18140~18169");
    await view.select({ type: "Select", label: "프로젝트" }, "erp-gg");

    await view.toggle({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" });
    assert.equal(section()?.props.open, true);
    const input = view.find({ type: "Input", ...field("HTTP 포트 대역") });
    assert.match(String(input?.props.placeholder), /비우면 기본값: 18080-18109/);

    await view.type(field("HTTP 포트 대역"), "8082-8090");
    assert.equal(section()?.props.description, "기본 18080~18109 · 고침 1", "저장 전 헤더는 현재 적용 대역과 고침 건수를 보인다");
    assert.ok(shows(view, /erp-gg 고친 칸 1개/));

    await view.press({ role: "button", text: "되돌리기" });
    assert.equal(section()?.props.description, "기본 18080~18109");
    assert.ok(shows(view, /erp-gg 고친 칸 없음/));

    await view.type(field("HTTP 포트 대역"), "8082");
    assert.equal(section()?.props.description, "기본 18080~18109 · 고침 1");
    await view.press({ role: "button", text: "저장" });
    await announceSave(view, host);
    assert.deepEqual(requestsOf(host, "runner.saveSettings"), [
      {
        token: "tok-port",
        project: "erp-gg",
        changes: { httpPortRange: "8082" },
        base: { httpPortRange: "" },
        passwords: {},
        prodView: PORT_SETTINGS["erp-gg.prodDatabases"],
      },
    ]);
    await settings.set("erp-gg.httpPortRange", "8082");
    await view.settled();
    assert.equal(section()?.props.description, "사용자 지정 8082", "저장 후에는 적용된 사용자 지정 대역을 보인다");
    await settings.set("erp-gg.httpPortRange", "8082-8090");
    await view.settled();
    assert.equal(section()?.props.description, "사용자 지정 8082~8090");
    assertClean(view);
  });

  test("잘못된 입력(shutdown/JDWP 겹침·검증 실패·저장된 형식 오류)은 오류를 보이고 자동으로 펼쳐진다", async () => {
    const savedBad = await show(
      scenarios["prod-running"],
      SAVE_OK,
      { tab: "settings", settings: { ...PORT_SETTINGS, "erp-gg.httpPortRange": "18500-18510" } },
    );
    assert.equal(savedBad.view.find({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" })?.props.open, true, "저장된 형식 오류가 있으면 자동 펼침");
    assert.equal(savedBad.view.find({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" })?.props.description, "형식 오류");
    assert.ok(savedBad.view.find({ type: "Callout", label: "erp-gg HTTP 포트 대역 형식이 틀렸습니다", text: /shutdown 18500~18599/ }));
    const options = savedBad.view.find({ type: "Select", label: "프로젝트" })?.props.options as { label: string }[];
    assert.match(options[0]!.label, /포트 대역 오류/);
    assertClean(savedBad.view);
    await savedBad.view.unmount();

    const refused = {
      ok: false,
      code: "SETTINGS_INVALID",
      message: "erp-gg에 형식이 틀린 칸이 있어 아무것도 저장하지 않았습니다.",
      fields: { httpPortRange: "erp-gg HTTP 포트 대역: 내부 예약 대역(JDWP 15005~15104)과 겹쳐 사용할 수 없습니다." },
    };
    const { view, host } = await show(
      scenarios["prod-running"],
      { ...SAVE_OK, "runner.saveSettings": refused },
      { tab: "settings", settings: PORT_SETTINGS },
    );
    await view.toggle({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" });
    await view.type(field("HTTP 포트 대역"), "15005-15010");
    assert.match(String(view.find({ type: "Field", label: "HTTP 포트 대역" })?.props.error), /JDWP 15005~15104/);
    await view.toggle({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" });
    assert.equal(view.find({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" })?.props.open, false);

    await view.press({ role: "button", text: "저장" });
    await announceSave(view, host);
    assert.equal(view.find({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" })?.props.open, true, "저장 검증 실패 시 접혀 있어도 자동 펼침");
    assert.match(String(view.find({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" })?.props.description), /오류 확인 필요/);
    assert.match(String(view.find({ type: "Field", label: "HTTP 포트 대역" })?.props.error), /JDWP 15005~15104/);
    assertClean(view);
  });

  test("타 프로젝트 대역과 겹치면 설정 탭과 실행 탭에 경고를 보이고 저장·기동은 막지 않으며, 실행 탭 설정 열기가 포트 구역을 연다", async () => {
    const overlapPreflight = preflightOf({
      portWarnings: ["erp-ggfac(18110~18139) 대역과 겹칩니다. 같은 /hypertexERP/ 경로의 브라우저 캐시·sessionStorage가 섞일 수 있습니다(저장과 기동은 허용됩니다)."],
    });
    const runOverlap = await show(
      snapshot({ active: erp(null), selected: selectedOf(erp(null), overlapPreflight) }),
      SAVE_OK,
      { settings: { ...PORT_SETTINGS, "erp-gg.httpPortRange": "18110-18120" } },
    );
    assert.ok(runOverlap.view.find({ type: "Callout", label: "HTTP 포트 대역 경고", text: /erp-ggfac\(18110~18139\) 대역과 겹칩니다/ }));
    assert.equal(runOverlap.view.find({ role: "button", text: "기동" })?.disabled, false, "타 프로젝트 겹침은 기동을 막지 않는다");
    await runOverlap.view.press({ role: "button", text: "erp-gg 설정 열기" });
    assert.equal(runOverlap.view.valueOf({ type: "Tabs" }), "settings");
    assert.equal(runOverlap.view.find({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" })?.props.open, true);
    assert.match(String(runOverlap.view.find({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" })?.props.description), /erp-ggfac 대역과 겹침/);
    assert.ok(runOverlap.view.find({ type: "Callout", label: "다른 프로젝트 HTTP 포트 대역과 겹칩니다", text: /erp-ggfac\(18110~18139\)/ }));
    assertClean(runOverlap.view);
    await runOverlap.view.unmount();

    const portErrPreflight = preflightOf({
      status: "config_issue",
      label: "설정 확인 필요",
      title: "erp-gg HTTP 포트 대역 형식이 올바르지 않습니다",
      detail: "[erp-gg] HTTP 포트 대역 설정이 올바르지 않습니다(내부 예약 대역(shutdown 18500~18599)과 겹쳐 사용할 수 없습니다.). 설정 탭에서 erp-gg을(를) 골라 고치고 저장하세요.",
      code: "CONFIG_INVALID",
      fix: "settings",
      portIssue: true,
    });
    const runErr = await show(
      snapshot({ active: erp(null), selected: selectedOf(erp(null), portErrPreflight) }),
      SAVE_OK,
      { settings: PORT_SETTINGS },
    );
    await runErr.view.press({ role: "button", text: "erp-gg 설정 열기" });
    assert.equal(runErr.view.valueOf({ type: "Tabs" }), "settings");
    assert.equal(runErr.view.find({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" })?.props.open, true, "portIssue 설정 열기는 HTTP 포트 대역 구역을 펼친다");
    assertClean(runErr.view);
  });

  test("공유 탭 내보내기 내용 보기 JSON에는 httpPortRange가 포함되지 않는다", async () => {
    const { view } = await show(
      scenarios["prod-running"],
      SAVE_OK,
      { tab: "share", settings: { ...PORT_SETTINGS, "erp-gg.httpPortRange": "8082-8090" } },
    );
    await view.press({ role: "button", text: "내용 보기" });
    const exported = view.find({ type: "Textarea", label: "내보낼 내용" })?.props.value as string;
    assert.ok(exported && exported.includes("prodDatabases"));
    assert.equal(exported.includes("httpPortRange"), false);
    assert.equal(exported.includes("8082-8090"), false);
    assertClean(view);
  });
});

describe("상태 경고·팁 닫기와 자동 숨김", () => {
  const SECOND = 1_000;
  const W_JNDI = "보조 JNDI CONTROL의 Resource가 작업트리 context.xml에 없습니다. 그 연결을 쓰는 화면은 오류가 날 수 있습니다.";
  const W_FACTORY = "context.xml의 FACTORY은(는) 접속 형식을 판정할 수 없어 운영 DB 접속과 같은지 확인하지 못했습니다. 접속: dev-db.fake.example";
  const warned = (warnings: string[], project: "erp-gg" | "erp-ggfac" = "erp-gg") => {
    const active = project === "erp-gg" ? erp(stoppedInstance()) : ggfac(null);
    return snapshot({ active, selected: selectedOf(active, preflightOf({ warnings })) });
  };
  const quiet = snapshot({ active: erp(stoppedInstance()) });

  const open = async (state: RunnerSnapshot, storage: Record<string, JsonValue> = {}, tab: TabKey = "run", requests: Record<string, unknown> = {}) => {
    const host = mockHost({ storage, requests: { "runner.snapshot": state, "runner.refresh": state, "runner.visibility": null, ...HIDE_NOTICES, ...requests } });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: tab } } });
    await view.settled();
    return { view, host };
  };
  const reopen = async (shown: Shown, state: RunnerSnapshot, tab: TabKey = "run") => {
    await shown.view.unmount();
    return open(state, shown.host.data().storage as Record<string, JsonValue>, tab);
  };
  const tick = async (shown: TestPanel, ms: number) => {
    mock.timers.tick(ms);
    await shown.settled();
  };
  const lines = (shown: TestPanel, label: string): string[] => {
    const box = shown.find({ type: "Callout", label });
    return box === null ? [] : shown.findAll({ type: "Text" }).filter(({ path }) => path.startsWith(`${box.path}/`)).map(({ text }) => text);
  };

  test("DB 설정 경고는 닫기(×)로 바로 숨고, 같은 내용은 폴링·새로고침·패널 재열기 뒤에도 다시 뜨지 않는다", async () => {
    const first = await open(warned([W_JNDI, W_FACTORY]));
    assert.deepEqual(lines(first.view, "DB 설정 경고"), [W_JNDI, W_FACTORY]);
    await first.view.press({ label: "DB 설정 경고 닫기" });
    assert.equal(first.view.find({ type: "Callout", label: "DB 설정 경고" }), null);
    await first.view.post("runner.changed", warned([W_JNDI, W_FACTORY]));
    await first.view.press({ label: "새로고침" });
    assert.equal(first.view.find({ type: "Callout", label: "DB 설정 경고" }), null, "같은 내용의 새 스냅샷에도 숨은 채다");
    const stored = JSON.stringify(first.host.data().storage.settingsTips);
    assert.equal(stored.includes("fake"), false, "기억 값에는 글·호스트를 두지 않는다");
    assert.equal(stored.includes("JNDI"), false);
    assertClean(first.view);

    const again = await reopen(first, warned([W_JNDI, W_FACTORY]));
    assert.equal(again.view.find({ type: "Callout", label: "DB 설정 경고" }), null, "다시 열어도 숨은 채다");
    assert.equal(again.view.find({ type: "Callout", label: "기동 전 점검" }), null);
  });

  test("DB 설정 경고는 그려진 지 10초에 숨고, 같은 내용의 폴링은 10초를 늦추지 않는다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const { view: shown, host } = await open(warned([W_JNDI]));
    await tick(shown, 5 * SECOND);
    await shown.post("runner.changed", warned([W_JNDI]));
    await tick(shown, 4_999);
    assert.deepEqual(lines(shown, "DB 설정 경고"), [W_JNDI], "9,999ms에는 보인다");
    await tick(shown, 1);
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null, "10초에 숨는다");
    assert.equal(Object.keys(host.data().storage.settingsTips as object).length, 1, "자동으로 숨은 내용도 기억한다");
    assertClean(shown);
  });

  test("탭을 옮기거나 패널이 가려지면 10초를 버리고, 다시 그려지면 새로 센다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const { view: shown } = await open(warned([W_JNDI]));
    await tick(shown, 8 * SECOND);
    await shown.select({ type: "Tabs" }, "instances");
    await tick(shown, 60 * SECOND);
    await shown.select({ type: "Tabs" }, "run");
    await tick(shown, 8 * SECOND);
    assert.deepEqual(lines(shown, "DB 설정 경고"), [W_JNDI], "탭을 다시 연 때부터 센다");

    await shown.setVisible(false);
    await tick(shown, 60 * SECOND);
    await shown.setVisible(true);
    await tick(shown, 9_999);
    assert.deepEqual(lines(shown, "DB 설정 경고"), [W_JNDI], "패널이 다시 보인 때부터 센다");
    await tick(shown, 1);
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null);
    assertClean(shown);
  });

  test("작업트리를 바꿔 경고가 사라지면 10초를 버리고, 돌아오면 새로 센다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const { view: shown } = await open(warned([W_JNDI]));
    await tick(shown, 8 * SECOND);
    await shown.post("runner.changed", warned([], "erp-ggfac"));
    await tick(shown, 60 * SECOND);
    await shown.post("runner.changed", warned([W_JNDI]));
    await tick(shown, 9_999);
    assert.deepEqual(lines(shown, "DB 설정 경고"), [W_JNDI]);
    await tick(shown, 1);
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null);
  });

  test("패널을 닫으면 타이머를 모두 정리해, 닫기 전 타이머가 늦게 돌아 다시 연 패널의 경고를 숨기거나 기록하지 않는다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const first = await open(warned([W_JNDI]));
    await tick(first.view, 5 * SECOND);
    const again = await reopen(first, warned([W_JNDI]));
    await tick(again.view, 5 * SECOND);
    assert.deepEqual(lines(again.view, "DB 설정 경고"), [W_JNDI], "다시 연 패널은 연 때부터 10초를 센다");
    assert.equal(again.host.data().storage.settingsTips, undefined);
    await tick(again.view, 5 * SECOND);
    assert.equal(again.view.find({ type: "Callout", label: "DB 설정 경고" }), null);
  });

  test("줄마다 숨김을 기억해 새 줄만 다시 보이고, 한 줄이 빠져도 닫은 줄은 다시 뜨지 않으며, 글이 바뀌면 다시 10초를 센다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const { view: shown } = await open(warned([W_JNDI]));
    await shown.press({ label: "DB 설정 경고 닫기" });
    await shown.post("runner.changed", warned([W_JNDI, W_FACTORY]));
    assert.deepEqual(lines(shown, "DB 설정 경고"), [W_FACTORY], "새로 더해진 줄만 보인다");
    await tick(shown, 9_999);
    assert.deepEqual(lines(shown, "DB 설정 경고"), [W_FACTORY]);
    await tick(shown, 1);
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null, "새 줄도 그려진 지 10초에 숨는다");

    await shown.post("runner.changed", warned([W_FACTORY]));
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null, "한 줄이 빠져도 숨긴 줄은 다시 뜨지 않는다");
    const changed = W_FACTORY.replace("dev-db", "dev2-db");
    await shown.post("runner.changed", warned([changed]));
    assert.deepEqual(lines(shown, "DB 설정 경고"), [changed], "글이 바뀌면 다시 보인다");
    await tick(shown, NOTICE_TEN_SECONDS);
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null);
  });

  test("기록 상한(200)보다 많은 201줄을 닫아도, 폴링과 20초가 지나도록 한 줄도 다시 뜨지 않는다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const many = Array.from({ length: 201 }, (_, index) => W_JNDI.replace("CONTROL", `CONTROL${index}`));
    const { view: shown, host } = await open(warned(many));
    assert.equal(lines(shown, "DB 설정 경고").length, 201);
    await shown.press({ label: "DB 설정 경고 닫기" });
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null, "누른 즉시 모두 숨는다");
    const sent = requestsOf(host, "runner.hideNotices") as { keys: string[] }[];
    assert.ok(sent.every(({ keys }) => keys.length <= 50), "한 요청의 열쇠 수 한도를 지켜 나눠 보낸다");
    assert.equal(new Set(sent.flatMap(({ keys }) => keys)).size, 201);
    await shown.post("runner.changed", warned(many));
    await tick(shown, 10 * SECOND);
    await shown.post("runner.changed", warned(many));
    await tick(shown, 10 * SECOND);
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null);
    assertClean(shown);
  });

  test("닫으면 worker에 새 열쇠만 보내고 패널은 저장소에 쓰지 않으며, 저장소가 다른 패널의 기록으로 바뀌어도 이 패널이 숨긴 안내는 다시 뜨지 않는다", async () => {
    const sent: { keys: string[] }[] = [];
    const worker = { "runner.hideNotices": (input: { keys: string[] }) => (sent.push(input), { ok: true }) };
    const { view: shown, host } = await open(warned([W_JNDI, W_FACTORY]), {}, "run", worker);
    await shown.press({ label: "DB 설정 경고 닫기" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.keys.length, 2);
    assert.ok(sent[0]!.keys.every((key) => /^dbWarnings:erp-gg:[0-9a-f]{8}$/.test(key)), "글·호스트 없이 열쇠만 보낸다");
    assert.deepEqual(host.callsOf("storage.set"), [], "패널은 숨김 기록을 쓰지 않는다");

    const other = { "portWarnings:erp-ggfac:0000000a": Date.now() };
    await storage.set("settingsTips", other);
    await shown.settled();
    assert.deepEqual(host.data().storage.settingsTips, other, "다른 패널의 기록에는 이 패널이 숨긴 열쇠가 없다");
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null, "저장소에서 빠져도 이 패널에서는 숨은 채다");
    await shown.post("runner.changed", warned([W_JNDI, W_FACTORY]));
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null);
    assertClean(shown);
  });

  test("숨김 기록 요청이 실패해도 이 패널에서는 숨은 채이고 오류 상자를 띄우지 않으며, 다음 숨김도 보낸다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    let calls = 0;
    const failing = {
      "runner.hideNotices": () => {
        calls++;
        throw hostError("unavailable", "storage refused");
      },
    };
    const state = snapshot({ active: erp(null), selected: selectedOf(erp(null), preflightOf({ warnings: [W_JNDI] })), workspacesTruncated: true });
    const { view: shown } = await open(state, {}, "run", failing);
    await shown.press({ label: "DB 설정 경고 닫기" });
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null);
    assert.equal(shown.find({ type: "Callout", label: "요청을 처리하지 못했습니다" }), null);
    await tick(shown, NOTICE_TEN_SECONDS);
    assert.equal(shown.find({ type: "Callout", text: /작업공간 목록이 잘려/ }), null);
    assert.equal(calls, 2);
    await shown.post("runner.changed", state);
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null);
    assert.deepEqual(shown.errors, []);
  });

  test("경고 열쇠에는 프로젝트가 들어가 다른 프로젝트의 같은 글은 숨기지 않고, 같은 프로젝트의 다른 작업트리에서는 다시 뜨지 않는다", async () => {
    const { view: shown } = await open(warned([W_JNDI]));
    await shown.press({ label: "DB 설정 경고 닫기" });
    const second = { ...erp(null), workspaceKey: "key-erp-gg-2", displayName: "erp-gg-2" };
    const otherWorktree = snapshot({ active: second, selected: selectedOf(second, preflightOf({ warnings: [W_JNDI] })) });
    await shown.post("runner.changed", otherWorktree);
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null);
    await shown.post("runner.changed", warned([W_JNDI], "erp-ggfac"));
    assert.deepEqual(lines(shown, "DB 설정 경고"), [W_JNDI]);
  });

  const GG_LIST = prodLists({ "erp-gg": { count: 1, entries: ["HYPERTEXERP PROD ***:1521/prod1"], error: null } });
  const GG_MISSING = "erp-gg 운영 접속 1건의 비밀번호가 보관함에 없어 운영 DB로 기동할 수 없습니다. 설정 탭에서 erp-gg을(를) 고르고 입력하세요.";
  const prodBlockedBy = (blocked: ProdBlock) =>
    snapshot({ active: erp(stoppedInstance()), prodAllowlist: GG_LIST, prodSecrets: prodSecretsOf({ "erp-gg": { protection: "os-keyring", saved: [false], blocked } }) });
  const closeButtonsIn = (shown: TestPanel, box: TestElement) => shown.findAll({ role: "button", label: /닫기/ }).filter(({ path }) => path.startsWith(`${box.path}/`));

  test("HTTP 포트 대역 경고는 10초 뒤 숨고 닫기(×)로도 바로 숨으며, 숨겨도 기동은 막지 않는다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const overlap = "erp-ggfac(18110~18139) 대역과 겹칩니다. 같은 /hypertexERP/ 경로의 브라우저 캐시·sessionStorage가 섞일 수 있습니다(저장과 기동은 허용됩니다).";
    const state = snapshot({ active: erp(null), selected: selectedOf(erp(null), preflightOf({ portWarnings: [overlap] })) });
    const { view: shown } = await open(state);
    assert.deepEqual(lines(shown, "HTTP 포트 대역 경고"), [overlap]);
    assert.ok(shown.find({ role: "button", label: "HTTP 포트 대역 경고 닫기" }));
    assert.ok(shown.find({ role: "button", text: "erp-gg 설정 열기" }));
    await tick(shown, 9_999);
    assert.ok(shown.find({ type: "Callout", label: "HTTP 포트 대역 경고" }));
    await tick(shown, 1);
    assert.equal(shown.find({ type: "Callout", label: "HTTP 포트 대역 경고" }), null);
    assert.equal(shown.find({ role: "button", text: "기동" })?.disabled, false);

    const other = overlap.replace("erp-ggfac(18110~18139)", "erp-dcode(18140~18169)");
    const changed = snapshot({ active: erp(null), selected: selectedOf(erp(null), preflightOf({ portWarnings: [other] })) });
    await shown.post("runner.changed", changed);
    assert.deepEqual(lines(shown, "HTTP 포트 대역 경고"), [other]);
    await shown.press({ role: "button", label: "HTTP 포트 대역 경고 닫기" });
    assert.equal(shown.find({ type: "Callout", label: "HTTP 포트 대역 경고" }), null, "닫기(×)로 바로 숨는다");
    await shown.post("runner.changed", changed);
    assert.equal(shown.find({ type: "Callout", label: "HTTP 포트 대역 경고" }), null);
    assert.equal(shown.find({ role: "button", text: "기동" })?.disabled, false);
    assertClean(shown);
  });

  test("작업공간 목록 오류와 잘림 경고는 각각 닫기(×)로 따로 숨고, 각각 10초 뒤에도 숨는다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const state = snapshot({ active: erp(null), workspacesError: "작업공간 목록을 읽지 못했습니다(fake).", workspacesTruncated: true });
    const { view: shown } = await open(state);
    await shown.press({ role: "button", label: "작업공간 목록 오류 닫기" });
    assert.equal(shown.find({ type: "Callout", text: /작업공간 목록을 읽지 못했습니다/ }), null);
    assert.ok(shown.find({ type: "Callout", text: /작업공간 목록이 잘려/ }), "다른 경고는 남는다");
    await tick(shown, NOTICE_TEN_SECONDS);
    assert.equal(shown.find({ type: "Callout", text: /작업공간 목록이 잘려/ }), null);
    await shown.post("runner.changed", state);
    assert.equal(shown.find({ type: "Callout" }), null, "같은 내용의 폴링에 다시 뜨지 않는다");
    assertClean(shown);
    await shown.unmount();

    const { view: fresh } = await open(state);
    await fresh.press({ role: "button", label: "작업공간 목록 잘림 경고 닫기" });
    assert.equal(fresh.find({ type: "Callout", text: /작업공간 목록이 잘려/ }), null);
    assert.ok(fresh.find({ type: "Callout", text: /작업공간 목록을 읽지 못했습니다/ }), "다른 경고는 남는다");
    await tick(fresh, 9_999);
    assert.ok(fresh.find({ type: "Callout", text: /작업공간 목록을 읽지 못했습니다/ }));
    await tick(fresh, 1);
    assert.equal(fresh.find({ type: "Callout" }), null, "목록 오류도 10초에 숨는다");
    assertClean(fresh);
  });

  test("운영 DB 비밀번호 미등록 안내만 닫히고, 숨겨도 운영 기동은 막힌 채 이유와 비밀번호 요약·구역 펼침이 남는다", async () => {
    const state = prodBlockedBy({ cause: "missing-passwords", message: GG_MISSING });
    const { view: shown } = await open(state);
    assert.ok(shown.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할 수 없습니다", text: /보관함에 없어/ }));
    await shown.press({ role: "button", label: "운영 DB 기동 불가 안내 닫기" });
    assert.equal(shown.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할 수 없습니다" }), null);
    const start = shown.find({ role: "button", text: "운영 DB로 기동" });
    assert.equal(start?.disabled, true, "숨김은 판정을 바꾸지 않는다");
    assert.equal(start?.props.tooltip, GG_MISSING);
    await shown.post("runner.changed", state);
    assert.equal(shown.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할 수 없습니다" }), null);

    await shown.select({ type: "Tabs" }, "settings");
    await shown.settled();
    const section = shown.find({ type: "Collapsible", label: "운영 DB 접속" });
    assert.equal(section?.props.open, true, "비밀번호가 없으면 구역은 그대로 펼친다");
    assert.match(String(section?.props.description), /비밀번호 0\/1/);
    assert.equal(shown.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할 수 없습니다" }), null, "같은 안내라 설정 탭에서도 다시 뜨지 않는다");
    assertClean(shown);
  });

  test("같은 안내가 다른 탭에서 이어 그려지면 그 탭에서 10초를 새로 센다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const title = "erp-gg 운영 DB로 기동할 수 없습니다";
    const { view: shown } = await open(prodBlockedBy(missingPasswords(GG_MISSING)));
    await tick(shown, 9 * SECOND);
    assert.ok(shown.find({ type: "Callout", label: title }));
    await shown.select({ type: "Tabs" }, "settings");
    assert.ok(shown.find({ type: "Callout", label: title }), "설정 탭에도 같은 안내가 그려진다");
    await tick(shown, 9_999);
    assert.ok(shown.find({ type: "Callout", label: title }), "설정 탭에 그려진 때부터 센다");
    await tick(shown, 1);
    assert.equal(shown.find({ type: "Callout", label: title }), null);
    assertClean(shown);
  });

  test("점검 결과가 있는 같은 프로젝트의 다른 작업트리로 바꿔 같은 경고가 끊김 없이 이어지면 그 작업트리에서 10초를 새로 센다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const { view: shown } = await open(warned([W_JNDI]));
    await tick(shown, 9 * SECOND);
    const second = { ...erp(null), workspaceKey: "key-erp-gg-2", displayName: "erp-gg-2" };
    await shown.post("runner.changed", snapshot({ active: second, selected: selectedOf(second, preflightOf({ warnings: [W_JNDI] })) }));
    assert.deepEqual(lines(shown, "DB 설정 경고"), [W_JNDI]);
    await tick(shown, 9_999);
    assert.deepEqual(lines(shown, "DB 설정 경고"), [W_JNDI], "바꾼 작업트리에 그려진 때부터 센다");
    await tick(shown, 1);
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null);
    assertClean(shown);
  });

  test("보관함을 쓸 수 없거나 예전 설정 이전이 실패해 막힌 운영 기동 이유는 닫기 없이 10초가 지나도 남는다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const vault = { cause: "vault", message: "이 PC에서는 Orca 암호화 보관함(OS 키링)을 쓸 수 없어 운영 비밀번호를 저장하지 않습니다. 운영 DB로 기동할 수 없습니다." } as const;
    const migration = { cause: "migration", message: "예전 보관함의 erp-gg 운영 비밀번호를 옮기지 못해 erp-gg 운영 DB로 기동하지 않습니다." } as const;
    for (const blocked of [vault, migration]) {
      const { view: shown } = await open(prodBlockedBy(blocked));
      await tick(shown, 60 * SECOND);
      const box = shown.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할 수 없습니다" });
      assert.ok(box, blocked.cause);
      assert.deepEqual(closeButtonsIn(shown, box), []);
      await shown.select({ type: "Tabs" }, "settings");
      await tick(shown, 60 * SECOND);
      const inSettings = shown.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할 수 없습니다" });
      assert.ok(inSettings, `설정 탭 ${blocked.cause}`);
      assert.deepEqual(closeButtonsIn(shown, inSettings), []);
      await shown.unmount();
    }
    view = null;
  });

  test("기동을 막는 판정·CLI 오류·마지막 오류·운영 DB 형식 오류·운영 DB 실행 중·두 단계 확인은 닫기 없이 10초가 지나도 남는다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const kept: [RunnerSnapshot, string][] = [
      [scenarios["bot-chat-prod-blocked"], "운영 DB 접속과 같은 DB가 있어 기동을 막습니다"],
      [snapshot({ active: erp(null), cliError: "CLI를 찾지 못했습니다(fake)" }), "Tomcat Runner CLI를 쓸 수 없습니다"],
      [scenarios.error, "Gradle 빌드가 실패했습니다"],
      [scenarios["prod-running"], "운영 DB로 실행 중"],
      [snapshot({ active: erp(null), prodAllowlist: prodLists({ "erp-gg": { count: 0, entries: [], error: "2번째 줄 형식이 틀렸습니다(fake)." } }) }), "erp-gg 운영 DB 접속 형식이 틀렸습니다"],
    ];
    for (const [state, title] of kept) {
      const { view: shown } = await open(state);
      await tick(shown, 60 * SECOND);
      const box = shown.find({ type: "Callout", label: title });
      assert.ok(box, title);
      assert.deepEqual(closeButtonsIn(shown, box), [], title);
      await shown.unmount();
    }

    const host = mockHost({
      requests: {
        "runner.snapshot": snapshot({ active: erp(stoppedInstance()), prodAllowlist: GG_LIST }),
        "runner.visibility": null, ...HIDE_NOTICES,
        "runner.armProd": { ok: true, targets: ["HYPERTEXERP PROD ***:1521/prod1"], kept: [], expiresInSeconds: 60 },
      },
    });
    view = await mount(panel, { host });
    await view.press({ role: "button", text: "운영 DB로 기동" });
    const { requestId } = requestsOf(host, "runner.armProd").at(-1) as { requestId: string };
    await view.post("runner.prodArmed", { requestId, workspaceKey: "key-erp-gg", kind: "start", instanceUuid: null, token: "tok", targets: ["HYPERTEXERP PROD ***:1521/prod1"], kept: [], expiresInSeconds: 60 });
    await tick(view, 60 * SECOND);
    const confirm = view.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할까요?" });
    assert.ok(confirm);
    assert.deepEqual(closeButtonsIn(view, confirm), []);
  });

  test("인스턴스 탭 정리 대상 안내는 개수로 기억해 용량 측정이 끝나도 다시 뜨지 않고, 개수가 바뀌면 다시 뜬다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const measuring = snapshot({ instances: [cleanupInstance(), cleanupInstance({ id: "dddddddddddd", workspaceKey: "key-gone-2", sizeBytes: null })] });
    const measured = snapshot({ instances: [cleanupInstance(), cleanupInstance({ id: "dddddddddddd", workspaceKey: "key-gone-2" })] });
    const { view: shown } = await open(measuring, {}, "instances");
    assert.equal(shown.find({ type: "Callout", label: /^정리 대상/ })?.props.title, "정리 대상 2개 · 240 MB (확인 중 1개 제외)");
    await shown.press({ role: "button", label: "정리 대상 안내 닫기" });
    assert.equal(shown.find({ type: "Callout", label: /^정리 대상/ }), null);
    await shown.post("runner.changed", measured);
    assert.equal(shown.find({ type: "Callout", label: /^정리 대상/ }), null, "용량 글만 바뀐 것은 같은 안내다");
    assert.ok(shown.findAll({ role: "button", text: /^정리$/ }).length === 2, "줄의 정리 버튼은 그대로다");

    await shown.post("runner.changed", snapshot({ instances: [cleanupInstance()] }));
    assert.equal(shown.find({ type: "Callout", label: /^정리 대상/ })?.props.title, "정리 대상 1개 · 240 MB", "개수가 바뀌면 다시 보인다");
    await tick(shown, 9_999);
    assert.ok(shown.find({ type: "Callout", label: /^정리 대상/ }));
    await tick(shown, 1);
    assert.equal(shown.find({ type: "Callout", label: /^정리 대상/ }), null);
    assertClean(shown);
  });

  test("인스턴스 탭 상태 확인 실패 경고는 닫기(×)로 숨고 10초 뒤에도 숨는다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const state = snapshot({ active: erp(stoppedInstance()), readError: "state.json 2개를 읽지 못했습니다(fake)." });
    const first = await open(state, {}, "instances");
    assert.ok(first.view.find({ type: "Callout", label: "상태를 확인하지 못함", text: /확인되지 않은 인스턴스는 마지막 상태로 보입니다/ }));
    await tick(first.view, NOTICE_TEN_SECONDS);
    assert.equal(first.view.find({ type: "Callout", label: "상태를 확인하지 못함" }), null);
    await first.view.post("runner.changed", snapshot({ active: erp(stoppedInstance()), readError: "state.json 3개를 읽지 못했습니다(fake)." }));
    await first.view.press({ role: "button", label: "상태 확인 실패 경고 닫기" });
    assert.equal(first.view.find({ type: "Callout", label: "상태를 확인하지 못함" }), null);
    assertClean(first.view);
  });

  test("인스턴스 폴더 정리 확인 상자는 닫기 없이 10초가 지나도 남는다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const gone = cleanupInstance();
    const host = mockHost({ requests: { "runner.snapshot": snapshot({ instances: [gone] }), "runner.visibility": null, ...HIDE_NOTICES, "runner.armRemove": { ok: true, expiresInSeconds: 60 } } });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "instances" } } });
    await view.press({ role: "button", text: "정리" });
    const { requestId } = requestsOf(host, "runner.armRemove").at(-1) as { requestId: string };
    await view.post("runner.removeArmed", {
      workspaceKey: gone.workspaceKey,
      instanceId: gone.id,
      instanceUuid: gone.instanceUuid,
      requestId,
      token: "remove-token-1",
      workspaceName: gone.workspaceName,
      displayPath: gone.displayPath,
      sizeBytes: gone.sizeBytes,
      sizeUnknown: false,
      prodDatabase: false,
      expiresInSeconds: 60,
    });
    await tick(view, 60 * SECOND);
    const confirm = view.find({ type: "Callout", label: "인스턴스 폴더를 지울까요?" });
    assert.ok(confirm);
    assert.deepEqual(closeButtonsIn(view, confirm), []);
  });

  const PROD_SETTING = { "erp-gg.prodDatabases": "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u" };
  const openSettings = async (
    state: RunnerSnapshot,
    settingValues: Record<string, string>,
    storage: Record<string, JsonValue> = {},
    plugin: Record<string, JsonValue> = {},
    requests: Record<string, unknown> = {},
  ) => {
    const host = mockHost({ settings: settingValues, storage, requests: { "runner.snapshot": state, "runner.visibility": null, ...HIDE_NOTICES, ...requests } });
    view = await mount(panel, { host, persisted: { plugin: { runnerTab: "settings", ...plugin } } });
    await view.settled();
    return { view, host };
  };

  test("설정 탭의 운영 DB 접속 비어 있음 경고는 닫기(×)로 숨고 10초 뒤에도 숨으며, 예전 설정 이전 문제는 남는다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const title = "운영 DB 접속이 비어 있어 운영 DB 차단을 할 수 없습니다";
    const { view: shown } = await openSettings(scenarios["prod-list-empty"], {});
    await shown.press({ role: "button", label: "설정 값 설명 닫기" });
    assert.ok(shown.find({ type: "Callout", label: title }), "설명을 닫아도 경고는 따로다");
    await tick(shown, 9_999);
    assert.ok(shown.find({ type: "Callout", label: title }));
    await tick(shown, 1);
    assert.equal(shown.find({ type: "Callout", label: title }), null);
    await shown.unmount();

    const again = await openSettings(scenarios["prod-list-empty"], {});
    await again.view.press({ role: "button", label: "운영 DB 차단 불가 경고 닫기" });
    assert.equal(again.view.find({ type: "Callout", label: title }), null);
    await again.view.unmount();

    const legacy = await openSettings(scenarios["legacy-conflict"], {});
    await tick(legacy.view, 60 * SECOND);
    const box = legacy.view.find({ type: "Callout", label: "예전 설정을 erp-gg로 옮기는 중 문제가 있습니다" });
    assert.ok(box);
    assert.deepEqual(closeButtonsIn(legacy.view, box), []);
  });

  test("다른 프로젝트 포트 대역 겹침 경고는 펼친 동안만 10초를 세고, 구역을 접으면 버렸다가 다시 펼치면 새로 센다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const title = "다른 프로젝트 HTTP 포트 대역과 겹칩니다";
    const { view: shown } = await openSettings(scenarios["prod-running"], { ...PROD_SETTING, "erp-gg.httpPortRange": "18110-18120" });
    await tick(shown, 60 * SECOND);
    await expand(shown, "HTTP 포트 대역 (고급)");
    assert.ok(shown.find({ type: "Callout", label: title, text: /erp-ggfac\(18110~18139\)/ }), "접혀 있던 동안은 세지 않았다");
    assert.ok(shown.find({ role: "button", label: "HTTP 포트 대역 겹침 경고 닫기" }));
    await tick(shown, 8 * SECOND);
    await shown.toggle({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" });
    await tick(shown, 60 * SECOND);
    await shown.toggle({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" });
    await tick(shown, 9_999);
    assert.ok(shown.find({ type: "Callout", label: title }));
    await tick(shown, 1);
    assert.equal(shown.find({ type: "Callout", label: title }), null);
    assert.match(String(shown.find({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" })?.props.description), /erp-ggfac 대역과 겹침/, "접힌 머리 요약은 남는다");

    await shown.type({ label: "erp-gg HTTP 포트 대역" }, "18140-18150", { replace: true });
    assert.ok(shown.find({ type: "Callout", label: title, text: /erp-dcode/ }), "겹치는 대역이 바뀌면 다시 보인다");
    await shown.press({ role: "button", label: "HTTP 포트 대역 겹침 경고 닫기" });
    assert.equal(shown.find({ type: "Callout", label: title }), null, "닫기(×)로 바로 숨는다");
    assert.ok(shown.find({ type: "Collapsible", label: "HTTP 포트 대역 (고급)" })?.props.open, "숨김은 구역을 접지 않는다");
    assertClean(shown);
  });

  test("설정 탭의 가져오기 미리보기 안내는 가져온 글로 기억해, 같은 파일이면 다시 열어도 숨고 다른 파일이면 다시 뜬다", async () => {
    const fileOf = (host: string) =>
      JSON.stringify({ format: "orca-tomcat-runner.settings", version: 1, projects: { "erp-gg": { prodDatabases: [{ name: "HYPERTEXERP", host, port: 1521, sid: "PROD1", username: "fake-u" }] } } });
    const title = "가져오기 미리보기가 공유 탭에 열려 있습니다";
    const first = await openSettings(scenarios["prod-running"], PROD_SETTING, {}, { settingsImport: fileOf("prod-db.fake.example") });
    assert.ok(first.view.find({ type: "Callout", label: title }));
    await first.view.press({ role: "button", label: "가져오기 미리보기 안내 닫기" });
    assert.equal(first.view.find({ type: "Callout", label: title }), null);
    assert.equal(JSON.stringify(first.host.data().storage.settingsTips).includes("fake"), false);
    await first.view.select({ type: "Tabs" }, "share");
    assert.ok(first.view.find({ type: "Callout", label: /^가져오기 미리보기 · 아직 저장하지 않았습니다/ }), "숨김은 미리보기 자체를 닫지 않는다");
    const storage = first.host.data().storage as Record<string, JsonValue>;
    await first.view.unmount();

    const same = await openSettings(scenarios["prod-running"], PROD_SETTING, storage, { settingsImport: fileOf("prod-db.fake.example") });
    assert.equal(same.view.find({ type: "Callout", label: title }), null);
    await same.view.unmount();
    const other = await openSettings(scenarios["prod-running"], PROD_SETTING, storage, { settingsImport: fileOf("prod-other.fake.example") });
    assert.ok(other.view.find({ type: "Callout", label: title }));
  });

  test("저장 결과 안내는 닫기(×)와 10초 자동 숨김이 있고, 기억하지 않아 다시 저장하면 같은 글이 다시 보인다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const saved = /erp-gg 설정을 저장했습니다/;
    const SAVE = { "runner.armSettings": { ok: true, expiresInSeconds: 60 }, "runner.saveSettings": { ok: true } };
    const { view: shown, host } = await openSettings(scenarios["prod-running"], { ...PROD_SETTING, "erp-gg.tomcatHome": "C:\\fake\\tomcat" }, {}, {}, SAVE);
    await expand(shown, "실행 경로 (고급)");
    const saveAs = async (value: string) => {
      await shown.type({ label: "erp-gg Tomcat 7 홈" }, value, { replace: true });
      await shown.press({ role: "button", text: "저장" });
      const { requestId } = requestsOf(host, "runner.armSettings").at(-1) as { requestId: string };
      await shown.post("runner.settingsArmed", { requestId, token: `tok-${value}` });
    };
    await saveAs("C:\\fake\\tomcat7");
    assert.ok(shown.find({ type: "Callout", text: saved }));
    await tick(shown, 9_999);
    assert.ok(shown.find({ type: "Callout", text: saved }), "9,999ms에는 보인다");
    await tick(shown, 1);
    assert.equal(shown.find({ type: "Callout", text: saved }), null, "10초에 숨는다");

    await saveAs("C:\\fake\\tomcat8");
    assert.ok(shown.find({ type: "Callout", text: saved }), "같은 프로젝트를 다시 저장하면 같은 글이 다시 보인다");
    await shown.press({ role: "button", label: "저장 안내 닫기" });
    assert.equal(shown.find({ type: "Callout", text: saved }), null);
    await saveAs("C:\\fake\\tomcat9");
    assert.ok(shown.find({ type: "Callout", text: saved }), "닫았어도 다음 저장의 결과는 보인다");
    assert.equal(JSON.stringify(host.data().storage.settingsTips ?? {}).includes("save"), false);
    assertClean(shown);
  });

  test("저장 응답이 오기 전에 패널을 닫으면, 늦게 온 응답은 다시 연 패널에 저장 안내를 만들지 않고 그 패널의 10초도 바꾸지 않는다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const saved = /erp-gg 설정을 저장했습니다/;
    const settingValues = { ...PROD_SETTING, "erp-gg.tomcatHome": "C:\\fake\\tomcat" };
    const saveFrom = async (shown: TestPanel, host: MockHost, value: string, wait = true) => {
      await expand(shown, "실행 경로 (고급)");
      await shown.type({ label: "erp-gg Tomcat 7 홈" }, value, { replace: true });
      await shown.press({ role: "button", text: "저장" });
      const { requestId } = requestsOf(host, "runner.armSettings").at(-1) as { requestId: string };
      const posted = shown.post("runner.settingsArmed", { requestId, token: `tok-${value}` });
      if (wait) await posted;
      else await untilRequested(host, "runner.saveSettings");
    };
    const heldSave = async (value: string) => {
      let deliver: (reply: SettingsReply) => void = () => {};
      const held = {
        "runner.armSettings": { ok: true, expiresInSeconds: 60 },
        "runner.saveSettings": () => new Promise<SettingsReply>((resolve) => (deliver = resolve)),
      };
      const { view: closing, host } = await openSettings(scenarios["prod-running"], settingValues, {}, {}, held);
      await saveFrom(closing, host, value, false);
      assert.equal(requestsOf(host, "runner.saveSettings").length, 1);
      await closing.unmount();
      return (reply: SettingsReply) => deliver(reply);
    };
    const late = [await heldSave("C:\\fake\\late1"), await heldSave("C:\\fake\\late2")];

    const SAVE = { "runner.armSettings": { ok: true, expiresInSeconds: 60 }, "runner.saveSettings": { ok: true } };
    const { view: shown, host } = await openSettings(scenarios["prod-running"], settingValues, {}, {}, SAVE);
    late[0]!({ ok: true });
    await shown.settled();
    assert.equal(shown.find({ type: "Callout", text: saved }), null, "저장을 누르지 않은 패널에는 저장 안내가 없다");

    await saveFrom(shown, host, "C:\\fake\\tomcat7");
    assert.ok(shown.find({ type: "Callout", text: saved }));
    await tick(shown, 5 * SECOND);
    late[1]!({ ok: true });
    await shown.settled();
    await tick(shown, 4_999);
    assert.ok(shown.find({ type: "Callout", text: saved }));
    await tick(shown, 1);
    assert.equal(shown.find({ type: "Callout", text: saved }), null, "늦은 응답이 이 패널의 10초를 늘리지 않는다");
    assertClean(shown);
  });

  test("실패 결과와 설정·저장을 막는 오류는 10초가 지나도 남고, 막는 오류에는 닫기 버튼이 없다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const failing = await open(scenarios["error-guide"]);
    await tick(failing.view, 60 * SECOND);
    assert.ok(failing.view.find({ type: "Callout", text: /기동하지 못했습니다\(종료 코드 1/ }), "실패한 명령 결과는 닫을 때까지 남는다");
    assert.ok(failing.view.find({ type: "Callout", label: "실행 경로를 정하지 못했습니다" }));
    await failing.view.unmount();

    const startHost = mockHost({
      requests: { "runner.snapshot": quiet, "runner.visibility": null, ...HIDE_NOTICES, "runner.start": { ok: false, code: "BUSY", message: "다른 명령이 이 작업트리를 쓰는 중입니다(fake)." } },
    });
    view = await mount(panel, { host: startHost });
    await view.press({ role: "button", text: "기동" });
    await tick(view, 60 * SECOND);
    assert.ok(view.find({ type: "Callout", label: "요청을 처리하지 못했습니다", text: /쓰는 중입니다/ }), "거절 이유는 닫을 때까지 남는다");
    await view.unmount();

    const refused = { ok: false, code: "SETTINGS_INVALID", message: "erp-gg에 형식이 틀린 칸이 있어 아무것도 저장하지 않았습니다.", fields: { tomcatHome: "절대 경로를 입력하세요." } };
    const { view: shown, host } = await openSettings(
      scenarios["prod-keyring-unavailable"],
      { ...PROD_SETTING, "erp-gg.httpPortRange": "18500-18510" },
      {},
      {},
      { "runner.armSettings": { ok: true, expiresInSeconds: 60 }, "runner.saveSettings": refused, "runner.armProd": { ok: false, code: "PROD_SECRET_BLOCKED", message: "운영 기동을 막았습니다(fake)." } },
    );
    await expand(shown, "실행 경로 (고급)");
    await shown.type({ label: "erp-gg Tomcat 7 홈" }, "tomcat", { replace: true });
    await shown.press({ role: "button", text: "저장" });
    const { requestId } = requestsOf(host, "runner.armSettings").at(-1) as { requestId: string };
    await shown.post("runner.settingsArmed", { requestId, token: "tok-refused" });
    await tick(shown, 60 * SECOND);
    for (const title of ["저장하지 못했습니다", "erp-gg HTTP 포트 대역 형식이 틀렸습니다", "erp-gg 운영 DB로 기동할 수 없습니다"]) {
      const box = shown.find({ type: "Callout", label: title });
      assert.ok(box, title);
      assert.deepEqual(closeButtonsIn(shown, box), [], title);
    }
    assert.match(String(shown.find({ type: "Field", label: "Tomcat 7 홈" })?.props.error), /절대 경로/);
  });

  test("숨김 기억은 개수 상한을 넘으면 오래 숨긴 것부터 버린다", async () => {
    const old = Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`dbWarnings:erp-gg:${index.toString(16).padStart(8, "0")}`, index]));
    const { view: shown, host } = await open(warned([W_JNDI]), { settingsTips: old });
    await shown.press({ label: "DB 설정 경고 닫기" });
    const memory = host.data().storage.settingsTips as Record<string, number>;
    const kept = Object.keys(memory);
    assert.ok(kept.length < 400, `상한이 있다(${kept.length})`);
    assert.equal(kept.includes("dbWarnings:erp-gg:00000000"), false, "가장 오래 숨긴 열쇠부터 버린다");
    assert.ok(kept.includes(`dbWarnings:erp-gg:${(399).toString(16).padStart(8, "0")}`));
    assert.ok(Object.values(memory).some((value) => value > 400), "방금 숨긴 열쇠는 남는다");
    await shown.post("runner.changed", warned([W_JNDI]));
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null);
  });
});

describe("닫힌 패널의 늦은 응답", () => {
  type Held<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };
  const hold = <T,>(): Held<T> => {
    let resolve: (value: T) => void = () => {};
    let reject: (error: unknown) => void = () => {};
    const promise = new Promise<T>((ok, fail) => ((resolve = ok), (reject = fail)));
    return { promise, resolve, reject };
  };
  const LATE = "늦게 온 fake 실패";
  const failureBox = (shown: TestPanel) => shown.find({ type: "Callout", label: "요청을 처리하지 못했습니다" });

  for (const outcome of ["성공", "실패"] as const) {
    test(`저장 뒤 다시 읽은 설정이 패널을 닫은 뒤 ${outcome === "성공" ? "성공으로" : "실패로"} 오면 새 패널의 입력·경고·오류·숨김 기록을 바꾸지 않는다`, async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      const values = { "erp-gg.tomcatHome": "C:\\fake\\tomcat", "erp-gg.httpPortRange": "" };
      const second = hold<{ settings: Record<string, JsonValue> }>();
      let reads = 0;
      const first = mockHost({
        settings: values,
        requests: {
          "runner.snapshot": scenarios.stopped,
          "runner.visibility": null,
          ...HIDE_NOTICES,
          "runner.armSettings": { ok: true, expiresInSeconds: 60 },
          "runner.saveSettings": { ok: true },
        },
        results: { "settings.get": () => ((reads += 1) === 1 ? { settings: values } : second.promise) },
      });
      const closing = await mount(panel, { host: first, persisted: { plugin: { runnerTab: "settings" } } });
      await closing.settled();
      await expand(closing, "실행 경로 (고급)");
      await closing.type({ label: "erp-gg Tomcat 7 홈" }, "C:\\fake\\tomcat7", { replace: true });
      await closing.press({ role: "button", text: "저장" });
      const { requestId } = requestsOf(first, "runner.armSettings").at(-1) as { requestId: string };
      void closing.post("runner.settingsArmed", { requestId, token: "tok-late-read" });
      await until(() => reads === 2);
      assert.equal(reads, 2, "저장 뒤 두 번째 읽기가 나갔다");
      await closing.unmount();

      const host = mockHost({ settings: values, requests: { "runner.snapshot": scenarios.stopped, "runner.visibility": null, ...HIDE_NOTICES } });
      view = await mount(panel, { host, persisted: { plugin: { runnerTab: "settings" } } });
      await view.settled();
      await settings.set("erp-gg.httpPortRange", "8084");
      await view.settled();
      await expand(view, "HTTP 포트 대역 (고급)");
      assert.equal(host.callsOf("settings.get").length, 2, "새 패널도 두 번째 읽기까지 마쳤다");
      assert.equal(view.valueOf({ label: "erp-gg HTTP 포트 대역" }), "8084");

      if (outcome === "성공") second.resolve({ settings: { ...values, "erp-gg.httpPortRange": "18110" } });
      else second.reject(hostError("unavailable", LATE));
      await view.settled();
      assert.equal(view.valueOf({ label: "erp-gg HTTP 포트 대역" }), "8084", "닫힌 패널의 읽기가 입력값을 덮지 않는다");
      assert.equal(view.find({ type: "Callout", label: "다른 프로젝트 HTTP 포트 대역과 겹칩니다" }), null);
      assert.equal(shows(view, /설정을 읽지 못했습니다/), false);
      assert.equal(view.find({ type: "Callout", text: /설정을 저장했습니다/ }), null);
      mock.timers.tick(NOTICE_TEN_SECONDS);
      await view.settled();
      const hidden = (requestsOf(host, "runner.hideNotices") as { keys: string[] }[]).flatMap(({ keys }) => keys);
      assert.deepEqual(hidden.filter((key) => key.startsWith("portOverlap")), [], "그리지 않은 겹침 경고를 숨김으로 기록하지 않는다");
      assertClean(view);
    });
  }

  test("패널을 닫은 뒤 온 새로고침 스냅샷은 새 패널에 옛 경고를 그리거나 10초 타이머를 걸지 않는다", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const W = "보조 JNDI CONTROL의 Resource가 작업트리 context.xml에 없습니다. 그 연결을 쓰는 화면은 오류가 날 수 있습니다.";
    const active = erp(stoppedInstance());
    const warned = snapshot({ active, selected: selectedOf(active, preflightOf({ warnings: [W] })) });
    const late = hold<RunnerSnapshot>();
    const first = mockHost({ requests: { "runner.snapshot": scenarios.stopped, "runner.refresh": () => late.promise, "runner.visibility": null, ...HIDE_NOTICES } });
    const closing = await mount(panel, { host: first });
    await closing.settled();
    void closing.press({ role: "button", label: "새로고침" });
    await untilRequested(first, "runner.refresh");
    await closing.unmount();

    const { view: shown, host } = await show(scenarios.stopped);
    late.resolve(warned);
    await shown.settled();
    assert.equal(shown.find({ type: "Callout", label: "DB 설정 경고" }), null);
    mock.timers.tick(NOTICE_TEN_SECONDS);
    await shown.settled();
    assert.deepEqual(requestsOf(host, "runner.hideNotices"), []);
    assertClean(shown);
  });

  const notice = { actionId: "a1", kind: "stop" as const, workspaceKey: "key-erp-gg", tone: "danger" as const, message: "끝나지 않았습니다" };
  const ACTIONS: { name: string; state: RunnerSnapshot; tab?: TabKey; request: string; act: (shown: TestPanel) => Promise<void> }[] = [
    { name: "send(기동)", state: scenarios.stopped, request: "runner.start", act: (shown) => shown.press({ role: "button", text: "기동" }) },
    { name: "choose(작업트리 고르기)", state: scenarios["bot-chat-picker"], request: "runner.selectWorkspace", act: (shown) => shown.select({ type: "Select" }, "key-erp-gg-main") },
    {
      name: "armProd(운영 DB로 기동)",
      state: snapshot({ active: erp(stoppedInstance()), prodAllowlist: prodLists({ "erp-gg": { count: 1, entries: ["운영 조회 PROD ***:1521/prod1"], error: null } }) }),
      request: "runner.armProd",
      act: (shown) => shown.press({ role: "button", text: "운영 DB로 기동" }),
    },
    { name: "armRemove(정리)", state: scenarios.cleanup, tab: "instances", request: "runner.armRemove", act: (shown) => shown.press(shown.findAll({ role: "button", text: /^정리$/ })[0]!) },
    { name: "dismissNotice(안내 닫기)", state: snapshot({ active: erp(stoppedInstance()), notices: [notice] }), request: "runner.dismissNotice", act: (shown) => shown.press({ label: "안내 닫기" }) },
    { name: "openUrl(브라우저 열기)", state: scenarios.running, request: "shell.openExternal", act: (shown) => shown.press({ text: "브라우저 열기 ↗" }) },
  ];
  for (const { name, state, tab = "run", request, act } of ACTIONS) {
    test(`패널을 닫은 뒤 온 ${name}의 실패는 새 패널에 실패 안내를 만들지 않는다`, async () => {
      const late = hold<never>();
      const pending = () => late.promise;
      const first = mockHost({
        requests: { "runner.snapshot": state, "runner.visibility": null, ...HIDE_NOTICES, ...(request.startsWith("runner.") ? { [request]: pending } : {}) },
        results: request.startsWith("runner.") ? {} : { [request]: pending },
      });
      const closing = await mount(panel, { host: first, persisted: { plugin: { runnerTab: tab } } });
      await closing.settled();
      void act(closing);
      const sent = () => (request.startsWith("runner.") ? requestsOf(first, request).length : first.callsOf(request).length) > 0;
      await until(sent);
      assert.ok(sent(), `${request}가 나갔다`);
      await closing.unmount();

      const { view: shown } = await show(scenarios.stopped);
      late.reject(hostError("unavailable", LATE));
      await shown.settled();
      assert.equal(failureBox(shown), null);
      assert.equal(shows(shown, new RegExp(LATE)), false);
      assertClean(shown);
    });
  }

  test("패널을 닫은 뒤 온 운영 기동 확인은 새 패널에 두 단계 확인 상자를 열지 않는다", async () => {
    const state = snapshot({ active: erp(stoppedInstance()), prodAllowlist: prodLists({ "erp-gg": { count: 1, entries: ["운영 조회 PROD ***:1521/prod1"], error: null } }) });
    const first = mockHost({
      requests: { "runner.snapshot": state, "runner.visibility": null, ...HIDE_NOTICES, "runner.armProd": { ok: true, targets: ["운영 조회 PROD ***:1521/prod1"], kept: [], expiresInSeconds: 60 } },
    });
    const closing = await mount(panel, { host: first });
    await closing.settled();
    await closing.press({ role: "button", text: "운영 DB로 기동" });
    const { requestId } = requestsOf(first, "runner.armProd").at(-1) as { requestId: string };
    await closing.unmount();

    const { view: shown } = await show(state);
    await shown.post("runner.prodArmed", { requestId, workspaceKey: "key-erp-gg", kind: "start", instanceUuid: null, token: "late-token", targets: ["운영 조회 PROD ***:1521/prod1"], kept: [], expiresInSeconds: 60 });
    assert.equal(shown.find({ type: "Callout", label: "erp-gg 운영 DB로 기동할까요?" }), null);
    assertClean(shown);
  });
});
