import { clampComposed, clampList, clampPath, MAX_FACT_BYTES } from "./budget.ts";
import { isMaskedName, maskTarget } from "./output-mask.ts";
import {
  ALLOWLIST_FILE,
  type AllowlistEntry,
  type AllowlistSummary,
  type DetectOrigin,
  type DetectProblem,
  type DoctorEnvironment,
  type PathSource,
  type ToolPathCheck,
  WEBSQUARE_HOME_ENV,
  WEBSQUARE_RUN_CONFIG,
} from "./contract.ts";
import type { EnvironmentItem, EnvironmentView } from "./protocol.ts";
import { TOOL_LABELS } from "./settings-format.ts";

const SOURCE_LABELS: Record<PathSource, string> = {
  setting: "플러그인 설정",
  "config.json": "config.json",
  detected: "자동 탐지",
  none: "없음",
};

/**
 * CLI의 가린 요약 모양. 이름과 대상을 따로 거른다. 점이 든 이름은 호스트일 수 있어 싣지 않는다.
 * SID는 민감값과 겹친 부분이 `***`로 가려져 올 수 있으므로 `*`도 받는다.
 */
const SAFE_TARGET = /^DEV \*\*\*:\d{1,5}\/[a-z0-9_$#*]{1,64}$/;
const SAFE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} _/-]{0,63}$/u;
const HEX_RUN = /[0-9a-f]{32,}/i;
const PATH_BYTES = MAX_FACT_BYTES / 2;

const item = (label: string, value: string, ok: boolean): EnvironmentItem => ({
  label,
  value: clampComposed(value, MAX_FACT_BYTES),
  ok,
});

const ORIGIN_LABELS: Record<DetectOrigin, string> = {
  "run-config": WEBSQUARE_RUN_CONFIG,
  env: `${WEBSQUARE_HOME_ENV} 환경 변수`,
};

const PROBLEM_LABELS: Record<DetectProblem, string> = {
  "no-run-config": `${WEBSQUARE_RUN_CONFIG}이 없고 ${WEBSQUARE_HOME_ENV} 환경 변수도 없습니다`,
  "no-property": `${WEBSQUARE_RUN_CONFIG}에 -DWEBSQUARE_HOME이 없고 ${WEBSQUARE_HOME_ENV} 환경 변수도 없습니다`,
  unreadable: "파일을 읽거나 해석하지 못했습니다",
  ambiguous: "-DWEBSQUARE_HOME 값이 여러 개라 고르지 않았습니다",
  "unresolved-macro": "풀 수 없는 IntelliJ 매크로가 있습니다",
  "not-absolute": "절대 경로가 아닙니다",
  "folder-missing": "폴더가 없습니다",
  "marker-missing": "config\\websquare.xml이 없어 WebSquare 홈이 아닙니다",
};

/** 탐지 실패 이유. 출처가 있으면 그 출처에서 찾은 값과 함께 보인다. */
function problemText({ path, origin, problem, candidates }: ToolPathCheck & { problem: DetectProblem }): string {
  if (origin === undefined) return PROBLEM_LABELS[problem];
  if (problem === "ambiguous" && candidates.length > 0) {
    return `${ORIGIN_LABELS[origin]}의 ${PROBLEM_LABELS[problem]}: ${clampList(candidates.map((candidate) => clampPath(candidate, PATH_BYTES)))}`;
  }
  const found = path === null ? "" : `(${clampPath(path, PATH_BYTES)})`;
  return `${ORIGIN_LABELS[origin]}의 값${found}: ${PROBLEM_LABELS[problem]}`;
}

/** 자동 탐지가 고르지 못한 이유 */
function detectFailure(check: ToolPathCheck): string {
  const { problem, candidates } = check;
  if (problem !== undefined) return `자동 탐지 실패: ${problemText({ ...check, problem })}`;
  if (candidates.length === 1) {
    return `자동 탐지 후보의 release에서 버전을 확인하지 못해 고르지 않았습니다: ${clampPath(candidates[0]!, PATH_BYTES)}`;
  }
  if (candidates.length > 1) {
    return `자동 탐지 후보 ${candidates.length}개라 고르지 않았습니다: ${clampList(candidates.map((candidate) => clampPath(candidate, PATH_BYTES)))}`;
  }
  return "자동 탐지 후보가 없습니다";
}

/** CLI가 보낸 자유 문구(detail)는 싣지 않고 구조화된 값으로 글을 만든다. */
function pathValue(check: ToolPathCheck): string {
  const { path, source, ok, origin } = check;
  if (ok && path !== null) return `${clampPath(path, PATH_BYTES)} · ${SOURCE_LABELS[source]}${origin === undefined ? "" : `(${ORIGIN_LABELS[origin]})`}`;
  if (source === "setting" || source === "config.json") {
    if (path === null) return `${SOURCE_LABELS[source]}에서 경로를 읽지 못했습니다(문자열이 아니거나 파일이 깨짐)`;
    return `${SOURCE_LABELS[source]} 값을 쓸 수 없습니다(절대 경로가 아니거나 필수 파일이 없음): ${clampPath(path, PATH_BYTES)}`;
  }
  return detectFailure(check);
}

/** 설정 칸이 비었을 때 칸 설명으로 보일 자동 탐지 결과. 설정·config.json 값을 쓰면 없다. */
function autoText(check: ToolPathCheck): string | undefined {
  const { path, source, ok, origin } = check;
  if (source === "detected" && ok && path !== null) {
    return `자동 탐지: ${clampPath(path, PATH_BYTES)}${origin === undefined ? "" : ` (출처: ${ORIGIN_LABELS[origin]})`}`;
  }
  if (source === "none") return `${detectFailure(check)}. 절대 경로를 입력하세요`;
  return undefined;
}

/** 원래 구조에서 모드·포트를 검증하고 SID만 가린 대상, 가린 이름으로 조립한다. 이름이 가려졌으면 이름만 숨긴다. */
function entryText({ name, target: raw }: AllowlistEntry): string {
  const target = maskTarget(raw);
  if (!SAFE_TARGET.test(target) || HEX_RUN.test(target)) return "(형식 확인 불가)";
  const safeName = !isMaskedName(name) && SAFE_NAME.test(name) && !HEX_RUN.test(name);
  return safeName ? `${name} ${target}` : `(이름 숨김) ${target}`;
}

function allowlistValue({ source, ok, count, entries }: AllowlistSummary): string {
  if (!ok) {
    return source === "none"
      ? `없음 · 플러그인 설정에 입력하거나 팀에서 받은 ${ALLOWLIST_FILE}을(를) .orca-tomcat-runner 폴더에 넣으세요`
      : `${source === "setting" ? "플러그인 설정의 개발 DB 허용 목록" : source} 내용이 올바르지 않거나 읽을 수 없습니다`;
  }
  const from = source === "setting" ? "플러그인 설정" : source;
  return `${count}건 · ${from} · ${clampList(entries.map(entryText))}`;
}

export function environmentView({ paths, allowlist }: DoctorEnvironment): EnvironmentView {
  return {
    paths: paths.map((check) => {
      const auto = autoText(check);
      const shown = item(TOOL_LABELS[check.key], pathValue(check), check.ok);
      return auto === undefined ? shown : { ...shown, auto: clampComposed(auto, MAX_FACT_BYTES) };
    }),
    allowlist: item("개발 DB 허용 목록", allowlistValue(allowlist), allowlist.ok),
    ignored: allowlist.ok ? allowlist.ignored : [],
  };
}
