import fs from "node:fs";
import path from "node:path";
import { parseEnvelope, type RunnerClient, type RunnerExit } from "./adapter/runner-client.ts";
import { clampComposed, clampList, MAX_FACT_BYTES } from "./budget.ts";
import { isMaskedName, maskTarget } from "./output-mask.ts";
import {
  ALLOWLIST_FILE,
  DB_SOURCES,
  HTTP_PORT_RANGE_ERRORS,
  httpPortRangeErrorMessage,
  isDoctorEnvironment,
  RENDER_FILES,
  RENDER_ITEMS,
  TOOL_KEYS,
  type DbNotice,
  type DbTarget,
  type DoctorEnvironment,
  type ErpType,
  type ErrorCode,
  type HttpPortRangeErrorCode,
  type RenderFile,
  type RenderItem,
} from "./contract.ts";
import { environmentView } from "./environment-view.ts";
import type { Workspace } from "./monitor.ts";
import { TOOL_LABELS } from "./settings-format.ts";
import { CLI_MISMATCH, PROD_LIST_EMPTY_WARNING, type DbPreflight, type DbPreflightStatus, type EnvironmentView, type PreflightFix } from "./protocol.ts";

export interface DbPreviewInput {
  client: RunnerClient;
  otrRoot: string;
  /** 그 프로젝트의 doctor 결과를 바꾸는 플러그인 설정. 바뀌면 이전 결과를 쓰지 않는다. */
  settingsKey(project: ErpType): string;
  preflightChanged(): void;
  /** 모든 프로젝트 운영 접속이 비었는지. 비었으면 사전 진단에 "운영 DB 차단을 할 수 없음" 경고를 붙인다. */
  prodListEmpty?(): boolean;
  /** 타 프로젝트 유효 HTTP 포트 대역과 겹칠 때 사전 진단에 붙일 경고 목록 */
  portOverlapWarnings?(project: ErpType): string[];
}

export interface DbPreview {
  preflightOf(workspaceKey: string): DbPreflight;
  environmentOf(workspaceKey: string): EnvironmentView | null;
  /** 마지막 doctor가 본 작업트리 context.xml의 Resource 이름(가린 값). 진단 전이거나 이전 CLI면 null이다. */
  resourcesOf(workspaceKey: string): string[] | null;
  retargetWithoutDiagnosis(workspaceKey: string | null): void;
  check(workspace: Workspace): void;
  recheck(workspace: Workspace): void;
  dispose(): void;
}

const LABELS: Record<DbPreflightStatus, string> = {
  checking: "DB 확인 중…",
  dev_ready: "개발 DB",
  prod_blocked: "운영 DB 차단 예정",
  context_missing: "context.xml 없음",
  config_issue: "설정 확인 필요",
  cli_mismatch: "CLI 버전 확인 필요",
  unknown: "사전 진단 불가",
};

type Judged = { status: DbPreflightStatus; title: string; detail: string; fix: PreflightFix; globalProd?: true; portIssue?: true };

/**
 * CLI가 보낸 오류 문구는 싣지 않는다(다른 버전의 CLI가 호스트명이나 토큰을 문구에 남길 수 있다). 대신 오류 코드와
 * 검증한 구조(가린 JNDI 이름, 파일 이름, 칸 이름, 줄 번호)로 무엇이·어디서 틀렸고 어떻게 고치는지를 만든다.
 */
const SAFE_NAME = /^[A-Za-z][\w/-]{0,63}$/;
const SAFE_TARGET = /^DEV \*\*\*:\d{1,5}\/[A-Za-z0-9_$#*]{1,64}$/;
const SAFE_KEY = /^[A-Za-z][\w.[\]]{0,63}$/;
const HEX_RUN = /[0-9a-f]{32,}/i;

const CHECKING = preflight({ status: "checking", title: "", detail: "", fix: null }, null);

function preflight({ status, title, detail, fix, globalProd, portIssue }: Judged, code: string | null, warnings: string[] = []): DbPreflight {
  // 모든 글은 고정 문구나 검증한 부품으로 조립한 것이다.
  return {
    status,
    label: LABELS[status],
    title: clampComposed(title, MAX_FACT_BYTES),
    detail: clampComposed(detail, MAX_FACT_BYTES),
    code,
    fix,
    ...(globalProd ? { globalProd } : {}),
    ...(portIssue ? { portIssue } : {}),
    warnings: warnings.map((warning) => clampComposed(warning, MAX_FACT_BYTES)),
  };
}

/** 이름이 가려졌거나(`***`) 모양이 다르면 이름을 숨긴다. */
function safeName(name: unknown): string {
  return typeof name === "string" && !isMaskedName(name) && SAFE_NAME.test(name) && !HEX_RUN.test(name) ? name : "(이름 숨김)";
}

const sourceOf = (source: unknown): string =>
  (DB_SOURCES as readonly unknown[]).includes(source) ? (source as string) : "DB 설정 파일";

function summaryText(dbSummary: readonly DbTarget[]): string {
  const verified = dbSummary.filter(({ target }) => {
    const shown = maskTarget(target);
    return SAFE_TARGET.test(shown) && !HEX_RUN.test(shown);
  });
  const unverified = dbSummary.filter((entry) => !verified.includes(entry));
  const names = (entries: readonly DbTarget[]) => clampList(entries.map(({ name }) => safeName(name)));
  const unverifiedNames = (entries: readonly DbTarget[]) =>
    clampList(entries.map(({ source, name }) => `${sourceOf(source)}의 ${safeName(name)}`));
  return [
    ...(verified.length === 0 ? [] : [`개발 DB(운영 목록에 없음): ${names(verified)}`]),
    ...(unverified.length === 0 ? [] : [`판정 불가(개발로 봄): ${unverifiedNames(unverified)}`]),
  ].join(" · ");
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** CLI 오류 details의 DB 위반 목록을 `context.xml의 HYPERTEXERP`처럼 안전한 부품으로 보인다. */
function violationsText(details: Record<string, unknown> | undefined, code: string): string | null {
  const list = Array.isArray(details?.violations) ? details.violations : [];
  const items = list.flatMap((entry) => {
    if (!isRecord(entry) || entry.code !== code) return [];
    return [`${sourceOf(entry.source)}의 ${safeName(entry.name)}`];
  });
  return items.length === 0 ? null : clampList([...new Set(items)]);
}

const lineOf = (details: Record<string, unknown> | undefined): number | null =>
  Number.isInteger(details?.line) && (details!.line as number) > 0 && (details!.line as number) < 100_000 ? (details!.line as number) : null;

function configMissing(project: ErpType, details: Record<string, unknown> | undefined): Judged {
  const kind = details?.kind;
  if (kind === "paths" || (kind === undefined && typeof details?.key === "string")) {
    const key = TOOL_KEYS.find((candidate) => candidate === details?.key);
    const label = key === undefined ? "실행 경로" : TOOL_LABELS[key];
    return {
      status: "config_issue",
      title: "실행 경로를 찾지 못했습니다",
      detail: `[${project}] ${label} 경로가 비어 있고 자동 탐지하지 못했습니다. 설정 탭에서 ${project}의 ${label}에 절대 경로를 입력하고 저장하세요.`,
      fix: "settings",
    };
  }
  return {
    status: "config_issue",
    title: "운영 DB 접속이 없습니다",
    detail: `[${project}] 운영 DB 접속이 비어 있어 실행하지 않았습니다. 설정 탭에서 프로젝트를 고르고 운영 DB 접속을 입력하세요.`,
    fix: "settings",
  };
}

function configInvalid(project: ErpType, details: Record<string, unknown> | undefined): Judged {
  const kind = details?.kind;
  const line = lineOf(details);
  const key = typeof details?.key === "string" && SAFE_KEY.test(details.key) ? details.key : null;
  const at = line === null ? "" : ` ${line}번째 줄`;
  switch (kind) {
    case "ports": {
      const reason = (HTTP_PORT_RANGE_ERRORS as readonly unknown[]).includes(details?.reason)
        ? httpPortRangeErrorMessage(details!.reason as HttpPortRangeErrorCode)
        : "1024~65535 단일 포트 또는 시작-끝 정수여야 하며 shutdown(18500~18599)·JDWP(15005~15104) 대역과 겹칠 수 없습니다.";
      return {
        status: "config_issue",
        title: `${project} HTTP 포트 대역 형식이 올바르지 않습니다`,
        detail: `[${project}] HTTP 포트 대역 설정이 올바르지 않습니다(${reason}). 설정 탭에서 ${project}을(를) 골라 고치고 저장하세요.`,
        fix: "settings",
        portIssue: true,
      };
    }
    case "prod":
      return {
        status: "config_issue",
        title: `${project} 운영 DB 접속 형식이 올바르지 않습니다`,
        detail: `[${project}] 운영 DB 접속${at}의 형식이 JNDI이름=host:port:SID|계정이 아닙니다. 설정 탭에서 ${project}을(를) 골라 고치고 저장하세요.`,
        fix: "settings",
      };
    case "config":
      return {
        status: "config_issue",
        title: "config.json이 올바르지 않습니다",
        detail: `[${project}] .orca-tomcat-runner\\config.json의 ${key ?? "내용"}이(가) 올바르지 않습니다. 파일을 고치거나 지우고, 설정 탭의 ${project} 칸에 값을 넣으세요.`,
        fix: "settings",
      };
    case "fingerprints":
      return {
        status: "config_issue",
        title: "운영 DB 지문을 확인하지 못했습니다",
        detail:
          "어느 프로젝트의 운영 DB 접속 형식이 틀렸거나 지문 파일(prod-fingerprints.json)을 읽지 못해 DB 접속을 판정하지 않습니다. 설정 탭에서 프로젝트마다 운영 DB 접속을 확인하세요.",
        fix: "settings",
        globalProd: true,
      };
    case "project":
      return {
        status: "unknown",
        title: "다른 프로젝트의 설정이 넘어갔습니다",
        detail: `[${project}] 고른 작업트리와 다른 프로젝트의 설정으로 점검해 멈췄습니다. 새로고침한 뒤 다시 점검하세요.`,
        fix: null,
      };
    default:
      return {
        status: "config_issue",
        title: "설정 값이 올바르지 않습니다",
        detail: `[${project}] config.json 또는 운영 DB 접속에 올바르지 않은 값이 있습니다. 설정 탭에서 칸별 이유를 확인하세요.`,
        fix: "settings",
      };
  }
}

const renderItemLabel = (item: RenderItem): string =>
  item === "FrameworkFilter.config" ? "FrameworkFilter의 config" : item;

function renderItems(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const valid = value.filter((entry): entry is RenderItem => (RENDER_ITEMS as readonly unknown[]).includes(entry));
  return [...new Set(valid)].map(renderItemLabel);
}

function renderFailed(project: ErpType, details: Record<string, unknown> | undefined): Judged {
  const file = (RENDER_FILES as readonly unknown[]).includes(details?.file) ? (details!.file as RenderFile) : null;
  const missing = renderItems(details?.missing);
  const duplicated = renderItems(details?.duplicated);
  const listed = renderItems(details?.items);
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`누락: ${clampList(missing)}`);
  if (duplicated.length > 0) parts.push(`중복: ${clampList(duplicated)}`);
  if (parts.length === 0 && listed.length > 0) {
    parts.push(clampList(listed));
  } else if (parts.length > 0) {
    const covered = new Set([...missing, ...duplicated]);
    const extra = listed.filter((item) => !covered.has(item));
    if (extra.length > 0) parts.push(`확인 필요: ${clampList(extra)}`);
  }
  const where = file ?? "설정 파일";
  const what = parts.length === 0 ? "대상" : `대상(${parts.join(" · ")})`;
  const guide = file === null
    ? "작업트리 설정 파일(WEB-INF/web.xml, WEB-INF/config/sfw_conf.xml)을 확인하세요."
    : `${file}을(를) 확인하세요.`;
  return {
    status: "config_issue",
    title: "인스턴스 경로 치환 대상을 확인하세요",
    detail: `[${project}] 작업트리 ${where}에서 인스턴스 경로로 치환할 ${what}을 정확히 하나씩 찾지 못했습니다. ${guide}`,
    fix: "workspace",
  };
}

/** doctor 실패 봉투를 판정한다. 지원하지 않는 코드는 코드만 보이고 다시 점검하게 한다. */
function describeFailure(code: ErrorCode, details: Record<string, unknown> | undefined, project: ErpType): Judged {
  switch (code) {
    case "PROD_DB_BLOCKED": {
      const where = violationsText(details, "PROD_DB_BLOCKED") ?? "DB 설정 파일의 접속";
      return {
        status: "prod_blocked",
        title: "운영 DB 접속과 같은 DB가 있어 기동을 막습니다",
        detail: `[${project}] 작업트리 ${where}이(가) 운영 DB 접속(모든 프로젝트의 운영 접속)과 같은 DB를 가리킵니다. 작업트리 context.xml을 개발 DB로 바꾼 뒤 새로고침하세요. 운영 데이터 조회 확인이 목적이면 '운영 DB로 기동'을 쓰세요.`,
        fix: "workspace",
      };
    }
    case "URL_UNRECOGNIZED": {
      const where = violationsText(details, "URL_UNRECOGNIZED") ?? "DB 설정 파일의 접속";
      return {
        status: "config_issue",
        title: "운영으로 바꿀 접속을 확인할 수 없습니다",
        detail: `[${project}] 작업트리 ${where}이(가) url·username·password만 쓰는 Oracle host:port:SID 정의가 아니어서 운영으로 바꾸지 않았습니다. 작업트리 context.xml의 그 Resource 정의를 확인하세요.`,
        fix: "workspace",
      };
    }
    case "CONTEXT_XML_MISSING":
      return {
        status: "context_missing",
        title: "context.xml 파일이 없습니다",
        detail: `[${project}] 작업트리에 src/main/webapp/META-INF/context.xml이 없습니다. 메인 checkout의 개발용 context.xml을 복사하거나 context.xml.example을 참고해 만든 뒤 새로고침하세요.`,
        fix: "workspace",
      };
    case "DEFAULT_JNDI_MISSING":
      return {
        status: "config_issue",
        title: "기본 JNDI 설정이 빠져 있습니다",
        detail: `[${project}] 작업트리 context.xml에 sfw_conf.xml의 기본 연결(보통 HYPERTEXERP)과 이름이 같은 Resource가 없습니다. context.xml을 확인하세요.`,
        fix: "workspace",
      };
    case "SFW_CONF_MISSING":
      return {
        status: "config_issue",
        title: "sfw_conf.xml 파일이 없습니다",
        detail: `[${project}] 작업트리에 src/main/webapp/WEB-INF/config/sfw_conf.xml이 없습니다. 작업트리 파일을 확인하세요.`,
        fix: "workspace",
      };
    case "XML_REJECTED": {
      const targets = project === "erp-dcode" ? "context.xml, sfw_conf.xml 또는 web.xml" : "context.xml 또는 sfw_conf.xml";
      return {
        status: "config_issue",
        title: "설정 XML을 해석할 수 없습니다",
        detail: `[${project}] 작업트리의 ${targets}에 안전하게 해석할 수 없는 내용(DOCTYPE, 외부 참조 등)이 있습니다. 파일을 확인하세요.`,
        fix: "workspace",
      };
    }
    case "RENDER_FAILED":
      return renderFailed(project, details);
    case "CONFIG_MISSING":
      return configMissing(project, details);
    case "CONFIG_INVALID":
      return configInvalid(project, details);
    case "UNSUPPORTED_YET":
      return {
        status: "cli_mismatch",
        title: `설정의 CLI가 ${project}을(를) 지원하지 않습니다`,
        detail: `[${project}] 설정의 CLI가 이 프로젝트를 모르는 이전 버전입니다. 설정의 CLI 경로(cliPath)를 이 저장소의 최신 CLI로 바꾸세요.`,
        fix: "cli",
      };
    case "UNSUPPORTED_WORKSPACE":
      return {
        status: "unknown",
        title: "ERP 작업트리로 알아보지 못했습니다",
        detail: `[${project}] CLI가 이 폴더를 ERP 작업트리로 알아보지 못했습니다(settings.gradle의 rootProject.name, WEB-INF/web.xml, gradle-wrapper.jar 확인). 새로고침해 다시 점검하세요.`,
        fix: "workspace",
      };
    case "INVALID_ARGUMENT":
      return { status: "cli_mismatch", title: "CLI 버전을 확인하세요", detail: CLI_MISMATCH, fix: "cli" };
    default:
      return {
        status: "unknown",
        title: "기동 전 점검이 실패했습니다",
        detail: `[${project}] 점검(doctor)이 오류로 끝났습니다. 새로고침해 다시 점검하세요. 계속되면 아래 오류 코드로 문의하세요.`,
        fix: null,
      };
  }
}

const LAUNCH_FAILURES: Record<string, Judged> = {
  CLI_NOT_FOUND: {
    status: "unknown",
    title: "Tomcat Runner CLI를 찾지 못했습니다",
    detail: "CLI(orca-tomcat-runner.mjs)를 찾지 못했습니다. Orca 설정의 Tomcat Runner 플러그인 설정에서 CLI 경로(cliPath)를 확인하세요.",
    fix: "cli",
  },
  NODE_NOT_FOUND: {
    status: "unknown",
    title: "Node.js를 찾지 못했습니다",
    detail: "Node.js 24(node.exe)를 찾지 못했습니다. Orca 설정의 Tomcat Runner 플러그인 설정에서 Node.js 경로(nodePath)를 확인하세요.",
    fix: "cli",
  },
  PROD_FINGERPRINTS_UNPUBLISHED: {
    status: "unknown",
    title: "운영 DB 지문 파일을 쓰지 못했습니다",
    detail: "운영 DB 지문 파일을 쓰지 못해 DB 점검을 하지 않았습니다. .orca-tomcat-runner 폴더 권한을 확인하세요. 플러그인이 30초마다 다시 씁니다.",
    fix: null,
  },
  PROD_LIST_INVALID: {
    status: "config_issue",
    title: "운영 DB 접속 형식이 틀린 프로젝트가 있습니다",
    detail: "모든 프로젝트의 운영 DB를 막는 지문을 만들 수 없어 DB 점검을 하지 않았습니다. 설정 탭에서 프로젝트마다 운영 DB 접속을 확인하세요.",
    fix: "settings",
    globalProd: true,
  },
};

/** 기동을 막지 않는 DB 설정 경고. CLI의 구조(dbNotices)로만 만든다. */
function noticeText({ code, name, source }: DbNotice): string | null {
  if (code === "SECONDARY_JNDI_MISSING") {
    return `보조 JNDI ${safeName(name)}의 Resource가 작업트리 context.xml에 없습니다. 그 연결을 쓰는 화면은 오류가 날 수 있습니다.`;
  }
  if (code === "DB_UNVERIFIED") {
    if ((DB_SOURCES as readonly unknown[]).includes(source)) {
      return `${source}의 ${safeName(name)}은(는) 접속 형식을 판정할 수 없어 운영 DB 접속과 같은지 확인하지 못했습니다. 개발 DB로 보고 띄웁니다. 운영 DB가 아닌지 작업트리 DB 설정을 확인하세요.`;
    }
    return `${safeName(name)}의 접속 형식을 판정할 수 없어 운영 DB 접속과 같은지 확인하지 못했습니다. 개발 DB로 보고 띄웁니다. 운영 DB가 아닌지 작업트리 DB 설정을 확인하세요.`;
  }
  return null;
}

/** doctor가 성공해도 경로를 정하지 못했으면 start가 막힌다. 그 사실을 판정에 담는다. */
function unresolvedPaths(environment: DoctorEnvironment, project: ErpType): Judged | null {
  const unresolved = environment.paths.filter(({ ok }) => !ok).map(({ key }) => TOOL_LABELS[key]);
  if (unresolved.length === 0) return null;
  return {
    status: "config_issue",
    title: "실행 경로를 정하지 못했습니다",
    detail: `[${project}] ${unresolved.join(", ")} 경로를 정하지 못해 기동하면 CLI가 막습니다. 설정 탭에서 ${project}의 경로를 절대 경로로 입력하고 저장하세요.`,
    fix: "settings",
  };
}

function fingerprintOf(workspacePath: string, otrRoot: string, settingsKey: string): string {
  const files = [
    path.win32.join(workspacePath, "src", "main", "webapp", "META-INF", "context.xml"),
    path.win32.join(workspacePath, "src", "main", "webapp", "WEB-INF", "web.xml"),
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
  resources: string[] | null;
}

const only = (preflight: DbPreflight): Diagnosis => ({ preflight, environment: null, resources: null });

/** CLI가 가린 Resource 이름 목록. 모양이 다른 이름은 숨김으로 바꾼다. */
function resourcesFrom(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((name) => typeof name === "string") ? value.map(safeName) : null;
}

function judge({ code, stdout, spawnError, timedOut }: RunnerExit, project: ErpType): Diagnosis {
  const stopped = (title: string, detail: string) => only(preflight({ status: "unknown", title, detail, fix: null }, null));
  if (timedOut) return stopped("기동 전 점검이 끝나지 않았습니다", "점검(doctor)이 10초 안에 끝나지 않았습니다. 새로고침해 다시 점검하세요.");
  if (spawnError !== null) return stopped("기동 전 점검을 실행하지 못했습니다", "점검(doctor)을 실행하지 못했습니다. 설정의 CLI·Node.js 경로를 확인하세요.");
  const envelope = parseEnvelope(stdout);
  if (envelope === null) {
    return stopped("기동 전 점검 결과를 읽지 못했습니다", `점검(doctor) 결과를 읽지 못했습니다(종료 코드 ${code ?? "없음"}). 설정의 CLI가 이 플러그인과 같은 버전인지 확인하세요.`);
  }
  if (envelope.ok) {
    if (envelope.command !== "doctor" || !("checks" in envelope.data)) return stopped("기동 전 점검 결과가 아닙니다", "점검(doctor) 결과가 아닌 응답을 받았습니다. 새로고침하세요.");
    const { dbSummary, environment, dbNotices, contextResources } = envelope.data;
    const summary = summaryText(dbSummary) || "확인한 DB 접속이 없습니다.";
    const warnings = (dbNotices ?? []).flatMap((notice) => noticeText(notice) ?? []);
    const paths = unresolvedPaths(environment, project);
    const judged: Judged = paths === null
      ? { status: "dev_ready", title: "개발 DB로 기동할 수 있습니다", detail: summary, fix: null }
      : { ...paths, detail: `${paths.detail} DB 접속: ${summary}` };
    return {
      preflight: preflight(judged, paths === null ? null : "CONFIG_MISSING", warnings),
      environment: environmentView(environment),
      resources: resourcesFrom(contextResources),
    };
  }
  const { code: failure, details } = envelope.error;
  const environment = details?.environment;
  return {
    preflight: preflight(describeFailure(failure, details, project), failure),
    environment: isDoctorEnvironment(environment) ? environmentView(environment) : null,
    resources: resourcesFrom(details?.contextResources),
  };
}

export function createDbPreview({
  client,
  otrRoot,
  settingsKey,
  preflightChanged,
  prodListEmpty = () => false,
  portOverlapWarnings = () => [],
}: DbPreviewInput): DbPreview {
  /** settings는 진단을 시작할 때의 그 프로젝트 설정·가림 목록 키. 지금 키와 다르면 그 표시 문자열은 쓰지 않는다. */
  const results = new Map<string, { fingerprint: string; settings: string; project: ErpType } & Diagnosis>();
  const running = new Map<string, { fingerprint: string; againGeneration: number | null; generation: number }>();
  let currentSelection: { workspaceKey: string | null; generation: number } = { workspaceKey: null, generation: 0 };
  let disposed = false;

  async function diagnose({ workspacePath, erpType }: Workspace): Promise<Diagnosis> {
    const launched = client.launch({ kind: "doctor", workspacePath }, erpType);
    if (!launched.ok) {
      const known = LAUNCH_FAILURES[launched.code];
      const judged = known ?? { status: "unknown", title: "기동 전 점검을 실행할 수 없습니다", detail: "점검(doctor)을 실행할 수 없습니다. 새로고침해 다시 점검하세요.", fix: null };
      return only(preflight(judged, launched.code));
    }
    return judge(await launched.exit, erpType);
  }

  const fingerprint = ({ workspacePath, erpType }: Workspace) => fingerprintOf(workspacePath, otrRoot, settingsKey(erpType));
  /** 설정·가림 목록이 바뀐 뒤에는 이전 doctor의 표시 문자열(사전 진단 글, 실행 환경 카드)을 쓰지 않는다. */
  const fresh = (workspaceKey: string) => {
    const result = results.get(workspaceKey);
    return result !== undefined && result.settings === settingsKey(result.project) ? result : undefined;
  };

  /** 같은 작업트리의 doctor는 하나만 띄우고, 그동안 들어온 재확인은 끝난 뒤 한 번으로 모은다. */
  function start(workspace: Workspace, seen: string): void {
    const { workspaceKey, erpType } = workspace;
    results.delete(workspaceKey);
    const started = { fingerprint: seen, settings: settingsKey(erpType), againGeneration: null as number | null, generation: currentSelection.generation };
    running.set(workspaceKey, started);
    void diagnose(workspace).then((result) => {
      running.delete(workspaceKey);
      if (disposed) return;
      const current = currentSelection.workspaceKey === workspaceKey;
      if (current && started.againGeneration === currentSelection.generation) {
        return start(workspace, fingerprint(workspace));
      }
      if (current && started.generation === currentSelection.generation) {
        results.set(workspaceKey, { fingerprint: seen, settings: started.settings, project: erpType, ...result });
      }
      preflightChanged();
    });
  }

  function retargetWithoutDiagnosis(workspaceKey: string | null): void {
    currentSelection = { workspaceKey, generation: currentSelection.generation + 1 };
  }

  function request(workspace: Workspace, cache: "use" | "ignore"): void {
    const { workspaceKey } = workspace;
    if (currentSelection.workspaceKey !== workspaceKey) retargetWithoutDiagnosis(workspaceKey);
    const seen = fingerprint(workspace);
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
      const entry = fresh(workspaceKey);
      if (entry === undefined) return CHECKING;
      const found = entry.preflight;
      // 운영 목록 상태·타 프로젝트 포트 겹침 경고는 진단 결과와 따로 지금 설정으로 붙인다(저장 뒤 진단이 끝나기 전에도 맞게).
      const portWarnings = portOverlapWarnings(entry.project).map((warning) => clampComposed(warning, MAX_FACT_BYTES));
      const withProd = prodListEmpty() ? { ...found, warnings: [PROD_LIST_EMPTY_WARNING, ...found.warnings] } : found;
      return portWarnings.length === 0 ? withProd : { ...withProd, portWarnings };
    },
    resourcesOf(workspaceKey) {
      if (running.has(workspaceKey)) return null;
      return fresh(workspaceKey)?.resources ?? null;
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
