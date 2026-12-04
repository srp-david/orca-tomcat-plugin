import { defineCheck } from "orca/testing";
import { scenarios } from "./panel.fixtures.ts";
import type { RunnerSnapshot } from "./protocol.ts";

const scene = (snapshot: RunnerSnapshot) => ({
  requests: { "runner.snapshot": snapshot, "runner.refresh": snapshot, "runner.visibility": null },
});

export default defineCheck({
  empty: scene(scenarios.empty),
  stopped: scene(scenarios.stopped),
  starting: scene(scenarios.starting),
  running: scene(scenarios.running),
  error: scene(scenarios.error),
  "non-erp": scene(scenarios["non-erp"]),
});
