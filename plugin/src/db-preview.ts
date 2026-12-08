import fs from "node:fs";
import path from "node:path";
import { parseEnvelope, type RunnerClient, type RunnerExit } from "./adapter/runner-client.ts";
import { clampComposed, clampList, MAX_FACT_BYTES } from "./budget.ts";
import { isMaskedName, maskTarget } from "./output-mask.ts";
import { ALLOWLIST_FILE, isDoctorEnvironment, type DbTarget, type ErrorCode } from "./contract.ts";
import { environmentView } from "./environment-view.ts";
import type { Workspace } from "./monitor.ts";
import { CLI_MISMATCH, type DbPreflight, type DbPreflightStatus, type EnvironmentView } from "./protocol.ts";

export interface DbPreviewInput {
  client: RunnerClient;
  otrRoot: string;
  /** doctor 결과를 바꾸는 플러그인 설정. 바뀌면 이전 결과를 쓰지 않는다. */
  settingsKey(): string;
  preflightChanged(): void;
}

export interface DbPreview {
  preflightOf(workspaceKey: string): DbPreflight;
  environmentOf(workspaceKey: string): EnvironmentView | null;
  retargetWithoutDiagnosis(workspaceKey: string | null): void;
  check(workspace: Workspace): void;
  recheck(workspace: Workspace): void;
  dispose(): void;
}

const LABELS: Record<DbPreflightStatus, string> = {
  checking: "DB 확인 중…",
  dev_ready: "DEV 준비됨",
  prod_blocked: "운영 DB 차단 예정",
  context_missing: "context.xml 없음",
  config_issue: "DB 설정 확인 필요",
  cli_mismatch: "CLI 버전 확인 필요",
  unknown: "사전 진단 불가",
};

/** 배지에는 CLI가 보낸 오류 문구를 싣지 않는다. 다른 버전의 CLI가 호스트명이나 토큰을 문구에 남길 수 있다. */
const FAILURES: Partial<Record<ErrorCode, [DbPreflightStatus, string]>> = {
  PROD_DB_BLOCKED: ["prod_blocked", "DEV 허용 목록 밖의 DB 접속이 있어 기동하면 CLI가 막습니다."],
  CONTEXT_XML_MISSING: ["context_missing", "src/main/webapp/META-INF/context.xml이 없습니다."],
  CONFIG_MISSING: ["config_issue", `DEV DB 허용 목록(${ALLOWLIST_FILE})이 없습니다.`],
  CONFIG_INVALID: ["config_issue", "config.json, 개발 DB 허용 목록, 운영 DB 접속의 값이 올바르지 않습니다."],
  SFW_CONF_MISSING: ["config_issue", "WEB-INF/config/sfw_conf.xml이 없습니다."],
  XML_REJECTED: ["config_issue", "DB 설정 XML을 안전하게 해석할 수 없습니다."],
  URL_UNRECOGNIZED: ["config_issue", "대상을 판정할 수 없는 DB 접속 정의가 있습니다."],
  DEFAULT_JNDI_MISSING: ["config_issue", "context.xml에 기본 JNDI Resource가 없습니다."],
  INVALID_ARGUMENT: ["cli_mismatch", CLI_MISMATCH],
};

const LAUNCH_FAILURES: Record<string, string> = {
  CLI_NOT_FOUND: "CLI(orca-tomcat-runner.mjs)를 찾지 못했습니다. 설정의 CLI 경로를 확인하세요.",
  NODE_NOT_FOUND: "Node.js(node.exe)를 찾지 못했습니다. 설정의 Node.js 경로를 확인하세요.",
  PROD_FINGERPRINTS_UNPUBLISHED: "운영 DB 지문 파일을 쓰지 못해 DB 점검을 하지 않았습니다. OTR_HOME 폴더 권한을 확인하세요.",
};

/**
 * CLI의 db-guard가 만드는 요약 모양. 그 밖의 문자열은 가린 값인지 알 수 없어 싣지 않는다.
 * SID는 민감값을 담아 `***`로 가려져 올 수 있으므로 `*`도 받는다.
 */
const SAFE_NAME = /^[A-Za-z][\w/-]{0,63}$/;
const SAFE_TARGET = /^DEV \*\*\*:\d{1,5}\/[A-Za-z0-9_$#*]{1,64}$/;
const HEX_RUN = /[0-9a-f]{32,}/i;

const CHECKING = preflight("checking", "");

function preflight(status: DbPreflightStatus, detail: string): DbPreflight {
  // detail은 고정 문구나 가린 부품으로 조립한 요약뿐이다.
  return { status, label: LABELS[status], detail: clampComposed(detail, MAX_FACT_BYTES) };
}

/** 이름이 가려졌거나(`***`) 모양이 다르면 이름만 숨기고, 검증된 대상(모드·포트·가린 SID)은 보인다. */
function summaryText(dbSummary: readonly DbTarget[]): string {
  return clampList(
    dbSummary.map(({ name, target: raw }) => {
      const target = maskTarget(raw);
      if (!SAFE_TARGET.test(target) || HEX_RUN.test(target)) return "(형식 확인 불가)";
      const safeName = !isMaskedName(name) && SAFE_NAME.test(name) && !HEX_RUN.test(name);
      return safeName ? `${name} · ${target}` : `(이름 숨김) · ${target}`;
    }),
  );
}

function fingerprintOf(workspacePath: string, otrRoot: string, settingsKey: string): string {
  const files = [
    path.win32.join(workspacePath, "src", "main", "webapp", "META-INF", "context.xml"),
    path.win32.join(workspacePath, "src", "main", "webapp", "WEB-INF", "config", "sfw_conf.xml"),
    path.join(otrRoot, "config.json"),
    path.join(otrRoot, ALLOWLIST_FILE),
  ];
  const stats = files.map((file) => {
    try {
      const { mtimeMs, size } = fs.statSync(file);
      return [mtimeMs, size];
    } catch {
      return null;
    }
  });
  return JSON.stringify([stats, settingsKey]);
}

interface Diagnosis {
  preflight: DbPreflight;
  environment: EnvironmentView | null;
}

const only = (preflight: DbPreflight): Diagnosis => ({ preflight, environment: null });

function judge({ code, stdout, spawnError, timedOut }: RunnerExit): Diagnosis {
  if (timedOut) return only(preflight("unknown", "doctor가 10초 안에 끝나지 않았습니다."));
  if (spawnError !== null) return only(preflight("unknown", "doctor를 실행하지 못했습니다."));
  const envelope = parseEnvelope(stdout);
  if (envelope === null) return only(preflight("unknown", `doctor 결과를 읽지 못했습니다(종료 코드 ${code ?? "없음"}).`));
  if (envelope.ok) {
    if (envelope.command !== "doctor" || !("checks" in envelope.data)) return only(preflight("unknown", "doctor 결과가 아닙니다."));
    return {
      preflight: preflight("dev_ready", summaryText(envelope.data.dbSummary) || "확인한 DB 접속이 없습니다."),
      environment: environmentView(envelope.data.environment),
    };
  }
  const { code: failure, details } = envelope.error;
  const [status, detail] = FAILURES[failure] ?? ["unknown", `doctor가 ${failure} 오류로 끝났습니다.`];
  const environment = details?.environment;
  return { preflight: preflight(status, detail), environment: isDoctorEnvironment(environment) ? environmentView(environment) : null };
}

export function createDbPreview({ client, otrRoot, settingsKey, preflightChanged }: DbPreviewInput): DbPreview {
  /** settings는 진단을 시작할 때의 설정·가림 목록 키. 지금 키와 다르면 그 표시 문자열은 쓰지 않는다. */
  const results = new Map<string, { fingerprint: string; settings: string } & Diagnosis>();
  const running = new Map<string, { fingerprint: string; againGeneration: number | null; generation: number }>();
  let currentSelection: { workspaceKey: string | null; generation: number } = { workspaceKey: null, generation: 0 };
  let disposed = false;

  async function diagnose(workspacePath: string): Promise<Diagnosis> {
    const launched = client.launch({ kind: "doctor", workspacePath });
    if (!launched.ok) return only(preflight("unknown", LAUNCH_FAILURES[launched.code] ?? "doctor를 실행할 수 없습니다."));
    return judge(await launched.exit);
  }

  const fingerprint = (workspacePath: string) => fingerprintOf(workspacePath, otrRoot, settingsKey());
  /** 가림 목록이 바뀐 뒤에는 이전 doctor의 표시 문자열(사전 진단 detail, 실행 환경 카드)을 쓰지 않는다. */
  const fresh = (workspaceKey: string) => {
    const result = results.get(workspaceKey);
    return result !== undefined && result.settings === settingsKey() ? result : undefined;
  };

  /** 같은 작업트리의 doctor는 하나만 띄우고, 그동안 들어온 재확인은 끝난 뒤 한 번으로 모은다. */
  function start(workspace: Workspace, seen: string): void {
    const { workspaceKey, workspacePath } = workspace;
    results.delete(workspaceKey);
    const started = { fingerprint: seen, settings: settingsKey(), againGeneration: null as number | null, generation: currentSelection.generation };
    running.set(workspaceKey, started);
    void diagnose(workspacePath).then((result) => {
      running.delete(workspaceKey);
      if (disposed) return;
      const current = currentSelection.workspaceKey === workspaceKey;
      if (current && started.againGeneration === currentSelection.generation) {
        return start(workspace, fingerprint(workspacePath));
      }
      if (current && started.generation === currentSelection.generation) results.set(workspaceKey, { fingerprint: seen, settings: started.settings, ...result });
      preflightChanged();
    });
  }

  function retargetWithoutDiagnosis(workspaceKey: string | null): void {
    currentSelection = { workspaceKey, generation: currentSelection.generation + 1 };
  }

  function request(workspace: Workspace, cache: "use" | "ignore"): void {
    const { workspaceKey, workspacePath } = workspace;
    if (currentSelection.workspaceKey !== workspaceKey) retargetWithoutDiagnosis(workspaceKey);
    const seen = fingerprint(workspacePath);
    const run = running.get(workspaceKey);
    if (run !== undefined) {
      const stale = cache === "ignore" || run.fingerprint !== seen || run.generation !== currentSelection.generation;
      if (stale) run.againGeneration = currentSelection.generation;
      return;
    }
    if (cache === "use" && results.get(workspaceKey)?.fingerprint === seen) return;
    start(workspace, seen);
  }

  return {
    preflightOf(workspaceKey) {
      if (running.has(workspaceKey)) return CHECKING;
      return fresh(workspaceKey)?.preflight ?? CHECKING;
    },
    environmentOf(workspaceKey) {
      if (running.has(workspaceKey)) return null;
      return fresh(workspaceKey)?.environment ?? null;
    },
    retargetWithoutDiagnosis,
    check: (workspace) => request(workspace, "use"),
    recheck: (workspace) => request(workspace, "ignore"),
    dispose() {
      disposed = true;
    },
  };
}
