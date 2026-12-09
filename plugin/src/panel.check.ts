import { defineCheck } from "orca/testing";
import { scenarios } from "./panel.fixtures.ts";
import type { JsonValue } from "orca";
import type { RunnerSnapshot } from "./protocol.ts";

/** 설정 탭이 읽는 프로젝트별 플러그인 설정. 가짜 호스트만 쓰고, 운영 비밀번호는 설정에 두지 않는다. */
const SETTINGS = {
  "erp-gg.tomcatHome": "",
  "erp-gg.jdk8Home": "C:\\fake\\jdk1.8",
  "erp-gg.gradleJdkHome": "",
  "erp-gg.websquareHome": "",
  "erp-gg.prodDatabases": "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u\nFACTORY=prod2-db.fake.example:1521:PROD2|fake-v",
  "erp-ggfac.tomcatHome": "",
  "erp-ggfac.jdk8Home": "",
  "erp-ggfac.gradleJdkHome": "",
  "erp-ggfac.websquareHome": "",
  "erp-ggfac.prodDatabases": "HYPERTEXERP=prod3-db.fake.example:1521:PROD3|fake-w\nCONTROL=prod-db.fake.example:1521:PROD1|fake-u",
};

const scene = (snapshot: RunnerSnapshot, tab: "run" | "instances" | "settings" = "run", remembered: Record<string, JsonValue> = {}) => ({
  requests: {
    "runner.snapshot": snapshot,
    "runner.refresh": snapshot,
    "runner.selectWorkspace": snapshot,
    "runner.visibility": null,
  },
  settings: SETTINGS,
  ...(tab === "run" ? {} : { persisted: { plugin: { runnerTab: tab, ...remembered } } }),
});

const entry = (name: string, host: string, sid: string, username: string) => ({ name, host, port: 1521, sid, username });
const importFile = (prodDatabases: JsonValue[]) =>
  JSON.stringify({ format: "orca-tomcat-runner.settings", version: 1, projects: { "erp-gg": { prodDatabases } } }, null, 2);
/** 설정 탭 가져오기 미리보기 중(패널 기억). base는 미리보기에서 본 erp-gg 운영 접속 글이다. */
const importing = (text: string) => ({ settingsImport: { text, base: { "erp-gg": SETTINGS["erp-gg.prodDatabases"] } } });
const IMPORT_PREVIEW = importing(
  importFile([
    entry("HYPERTEXERP", "prod-db.fake.example", "PROD1", "fake-u"),
    entry("FACTORY", "moved-db.fake.example", "PROD2", "fake-v"),
    entry("NEW", "new-db.fake.example", "NEW1", "fake-n"),
  ]),
);
/** 비밀번호처럼 보이는 필드가 든 내용. 다시 열 때 거절하고 기억에서 비운다. */
const IMPORT_ERROR = importing(importFile([{ ...entry("HYPERTEXERP", "prod-db.fake.example", "PROD1", "fake-u"), password: "fake-file-pass" }]));

export default defineCheck({
  empty: scene(scenarios.empty),
  stopped: scene(scenarios.stopped),
  starting: scene(scenarios.starting),
  running: scene(scenarios.running),
  error: scene(scenarios.error),
  "non-erp": scene(scenarios["non-erp"]),
  "bot-chat-picker": scene(scenarios["bot-chat-picker"]),
  "bot-chat-prod-blocked": scene(scenarios["bot-chat-prod-blocked"]),
  "env-needs-setting": scene(scenarios["env-needs-setting"]),
  "prod-running": scene(scenarios["prod-running"]),
  "prod-keyring-unavailable": scene(scenarios["prod-keyring-unavailable"]),
  cleanup: scene(scenarios.cleanup),
  "instances-tab": scene(scenarios.running, "instances"),
  "instances-tab-cleanup": scene(scenarios.cleanup, "instances"),
  "settings-tab": scene(scenarios["prod-running"], "settings"),
  "settings-tab-needs-setting": scene(scenarios["env-needs-setting"], "settings"),
  "settings-tab-websquare-detected": scene(scenarios["websquare-detected"], "settings"),
  "settings-tab-keyring-unavailable": scene(scenarios["prod-keyring-unavailable"], "settings"),
  "multi-project-picker": scene(scenarios["multi-project"]),
  "multi-project-prod-blocked": scene(scenarios["multi-project-prod-blocked"]),
  "error-guide": scene(scenarios["error-guide"]),
  "instances-tab-multi-project": scene(scenarios["multi-project"], "instances"),
  "settings-tab-erp-ggfac": scene(scenarios["error-guide"], "settings"),
  "settings-tab-legacy-conflict": scene(scenarios["legacy-conflict"], "settings"),
  "prod-list-empty": scene(scenarios["prod-list-empty"]),
  "settings-tab-prod-list-empty": scene(scenarios["prod-list-empty"], "settings"),
  "legacy-dev-lists": scene(scenarios["legacy-dev-lists"]),
  "settings-tab-legacy-dev-lists": scene(scenarios["legacy-dev-lists"], "settings"),
  "settings-tab-export": scene(scenarios["prod-running"], "settings"),
  "settings-tab-import-preview": scene(scenarios["prod-running"], "settings", IMPORT_PREVIEW),
  "settings-tab-import-error": scene(scenarios["prod-running"], "settings", IMPORT_ERROR),
});
