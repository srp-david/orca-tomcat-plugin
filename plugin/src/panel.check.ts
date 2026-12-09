import { defineCheck } from "orca/testing";
import { scenarios } from "./panel.fixtures.ts";
import type { RunnerSnapshot } from "./protocol.ts";

const scene = (snapshot: RunnerSnapshot) => ({
  requests: {
    "runner.snapshot": snapshot,
    "runner.refresh": snapshot,
    "runner.selectWorkspace": snapshot,
    "runner.visibility": null,
  },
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
  cleanup: scene(scenarios.cleanup),
});
