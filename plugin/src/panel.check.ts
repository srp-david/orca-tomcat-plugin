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
  "erp-gg.httpPortRange": "",
  "erp-gg.prodDatabases": "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u\nFACTORY=prod2-db.fake.example:1521:PROD2|fake-v",
  "erp-ggfac.tomcatHome": "",
  "erp-ggfac.jdk8Home": "",
  "erp-ggfac.gradleJdkHome": "",
  "erp-ggfac.websquareHome": "",
  "erp-ggfac.httpPortRange": "",
  "erp-ggfac.prodDatabases": "HYPERTEXERP=prod3-db.fake.example:1521:PROD3|fake-w\nCONTROL=prod-db.fake.example:1521:PROD1|fake-u",
  "erp-dcode.tomcatHome": "",
  "erp-dcode.jdk8Home": "",
  "erp-dcode.gradleJdkHome": "",
  "erp-dcode.websquareHome": "",
  "erp-dcode.httpPortRange": "",
  "erp-dcode.prodDatabases": "HYPERTEXERP=prod4-db.fake.example:1521:PROD4|fake-d",
};

const scene = (
  snapshot: RunnerSnapshot,
  tab: "run" | "instances" | "settings" | "share" = "run",
  remembered: Record<string, JsonValue> = {},
  settingsOverride: Record<string, JsonValue> = {},
) => ({
  requests: {
    "runner.snapshot": snapshot,
    "runner.refresh": snapshot,
    "runner.selectWorkspace": snapshot,
    "runner.visibility": null,
  },
  settings: { ...SETTINGS, ...settingsOverride },
  ...(tab === "run" ? {} : { persisted: { plugin: { runnerTab: tab, ...remembered } } }),
});

const entry = (name: string, host: string, sid: string, username: string) => ({ name, host, port: 1521, sid, username });
const importFile = (prodDatabases: JsonValue[]) =>
  JSON.stringify({ format: "orca-tomcat-runner.settings", version: 1, projects: { "erp-gg": { prodDatabases } } });
const importing = (text: string) => ({ settingsImport: text });
const IMPORT_PREVIEW = importing(
  importFile([
    entry("HYPERTEXERP", "prod-db.fake.example", "PROD1", "fake-u"),
    entry("FACTORY", "moved-db.fake.example", "PROD2", "fake-v"),
    entry("NEW", "new-db.fake.example", "NEW1", "fake-n"),
  ]),
);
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
  "db-unverified": scene(scenarios["db-unverified"]),
  "erp-dcode-unverified": scene(scenarios["erp-dcode-unverified"]),
  "settings-tab-erp-dcode": scene(scenarios["erp-dcode-unverified"], "settings"),
  "settings-tab-custom-port-range": scene(scenarios["prod-running"], "settings", {}, { "erp-gg.httpPortRange": "8082-8090" }),
  "settings-tab-port-range-error": scene(scenarios["prod-running"], "settings", {}, { "erp-gg.httpPortRange": "18500-18510" }),
  "share-tab-export": scene(scenarios["prod-running"], "share"),
  "share-tab-import-preview": scene(scenarios["prod-running"], "share", IMPORT_PREVIEW),
  "share-tab-import-error": scene(scenarios["prod-running"], "share", IMPORT_ERROR),
});
