import type { OrcaWorkerApi } from "orca/worker";
import { isActive, type InstanceDetail, type RunnerSnapshot } from "./protocol.ts";

type StatusView = { text: string; tone: "neutral" | "accent" | "success" | "warning" | "danger"; tooltip: string };

const MAX_TOOLTIP = 200;

function describe(instance: InstanceDetail): Omit<StatusView, "tooltip"> & { detail: string } {
  const port = `Tomcat :${instance.ports.http}${instance.ports.jdwp === null ? "" : " · dbg"}`;
  const problem = instance.lastError?.message ?? "";
  if (instance.transitioning && instance.phase === "stopping") {
    return { text: "Tomcat 중지 중…", tone: "accent", detail: "중지하는 중" };
  }
  switch (instance.status) {
    case "starting":
      return { text: "Tomcat 기동 중…", tone: "accent", detail: `기동하는 중 (${instance.phase})` };
    case "running":
    case "degraded":
      if (instance.prodDatabase) return { text: `${port} · 운영 DB`, tone: "danger", detail: "운영 DB 조회 모드로 실행 중. 확인 후 바로 중지하세요" };
      return instance.status === "running"
        ? { text: port, tone: "success", detail: `HTTP ${instance.ports.http} 실행 중` }
        : { text: port, tone: "warning", detail: "실행 중이지만 정상이 아님" };
    case "failed":
      return { text: "Tomcat 오류", tone: "danger", detail: problem };
    case "unknown":
      return { text: "Tomcat 오류", tone: "warning", detail: problem || "프로세스를 확인하지 못함" };
    case "stale":
      return { text: "Tomcat 중지", tone: "warning", detail: "기록된 프로세스가 이미 끝남" };
    case "stopped":
      return { text: "Tomcat 중지", tone: "neutral", detail: "중지됨" };
  }
}

export function statusView({ active, totals, pending, notices, cliError, readError }: RunnerSnapshot): StatusView {
  const count = totals.active;
  const total = `실행 중 ${count}개`;
  const view = (text: string, tone: StatusView["tone"], detail: string, shown = 0): StatusView => ({
    text: count > shown ? `${text} (${count})` : text,
    tone,
    tooltip: [active.displayName ?? "", detail, total, readError ?? ""].filter(Boolean).join(" · ").slice(0, MAX_TOOLTIP),
  });
  if (active.kind !== "erp") return view("Tomcat", "neutral", "");

  const { instance, workspaceKey } = active;
  const mine = pending.find((action) => action.workspaceKey === workspaceKey);
  if (mine !== undefined && mine.kind !== "sync") {
    const text = mine.kind === "stop" ? "Tomcat 중지 중…" : "Tomcat 기동 중…";
    return view(text, "accent", text.slice("Tomcat ".length), 1);
  }
  const failure = notices.find((notice) => notice.tone === "danger" && notice.workspaceKey === workspaceKey);
  const shown = instance === null ? null : describe(instance);
  const running = instance !== null && isActive(instance);
  if (!running && failure !== undefined) return view("Tomcat 오류", "danger", failure.message);
  if (!running && shown?.text !== "Tomcat 오류" && cliError !== null) return view("Tomcat 오류", "warning", cliError);
  if (shown === null) return view("Tomcat 중지", "neutral", "중지됨");
  return view(shown.text, shown.tone, shown.detail, running ? 1 : 0);
}

export interface StatusBar {
  show(snapshot: RunnerSnapshot): Promise<void>;
}

export function createStatusBar(host: OrcaWorkerApi["host"]): StatusBar {
  let shown = "";
  return {
    async show(snapshot) {
      const view = statusView(snapshot);
      const key = JSON.stringify(view);
      if (key === shown || !host.has("statusBar.update")) return;
      await host.call("statusBar.update", { id: "tomcat", ...view });
      shown = key;
    },
  };
}
