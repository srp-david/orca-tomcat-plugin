import { defineCheck } from "orca/testing";
import { scenarios } from "./panel.fixtures.ts";
import type { RunnerSnapshot } from "./protocol.ts";

/** 설정 탭이 읽는 플러그인 설정. 가짜 호스트만 쓰고, 운영 비밀번호는 설정에 두지 않는다. */
const SETTINGS = {
  tomcatHome: "",
  jdk8Home: "C:\\fake\\jdk1.8",
  gradleJdkHome: "",
  websquareHome: "",
  devDatabases: "dev=dev-db.fake.example:1521:dev",
  prodDatabases: "HYPERTEXERP=prod-db.fake.example:1521:PROD1|fake-u",
};

const scene = (snapshot: RunnerSnapshot, tab: "run" | "instances" | "settings" = "run") => ({
  requests: {
    "runner.snapshot": snapshot,
    "runner.refresh": snapshot,
    "runner.selectWorkspace": snapshot,
    "runner.visibility": null,
  },
  settings: SETTINGS,
  ...(tab === "run" ? {} : { persisted: { plugin: { runnerTab: tab } } }),
});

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
  "settings-tab-keyring-unavailable": scene(scenarios["prod-keyring-unavailable"], "settings"),
});
