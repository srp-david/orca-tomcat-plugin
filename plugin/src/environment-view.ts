import { clampComposed, clampList, clampPath, MAX_FACT_BYTES } from "./budget.ts";
import { isMaskedName, maskTarget } from "./output-mask.ts";
import {
  ALLOWLIST_FILE,
  type AllowlistEntry,
  type AllowlistSummary,
  type DoctorEnvironment,
  type PathSource,
  type ToolKey,
  type ToolPathCheck,
} from "./contract.ts";
import type { EnvironmentItem, EnvironmentView } from "./protocol.ts";

export const TOOL_LABELS: Record<ToolKey, string> = {
  tomcatHome: "Tomcat 7 홈",
  jdk8Home: "JDK 8 홈",
  gradleJdkHome: "JDK 17 홈 (Gradle)",
  websquareHome: "WebSquare 홈",
};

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

/** CLI가 보낸 자유 문구(detail)는 싣지 않고 구조화된 값으로 글을 만든다. */
function pathValue({ key, path, source, ok, candidates }: ToolPathCheck): string {
  if (ok && path !== null) return `${clampPath(path, PATH_BYTES)} · ${SOURCE_LABELS[source]}`;
  if (source === "setting" || source === "config.json") {
    if (path === null) return `${SOURCE_LABELS[source]}에서 경로를 읽지 못했습니다(문자열이 아니거나 파일이 깨짐)`;
    return `${SOURCE_LABELS[source]} 값을 쓸 수 없습니다(절대 경로가 아니거나 필수 파일이 없음): ${clampPath(path, PATH_BYTES)}`;
  }
  if (candidates.length === 1) {
    return `자동 탐지 후보의 release에서 버전을 확인하지 못해 고르지 않았습니다: ${clampPath(candidates[0]!, PATH_BYTES)}`;
  }
  if (candidates.length > 1) {
    return `자동 탐지 후보 ${candidates.length}개라 고르지 않았습니다: ${clampList(candidates.map((candidate) => clampPath(candidate, PATH_BYTES)))}`;
  }
  return key === "websquareHome" ? "자동 탐지하지 않습니다" : "자동 탐지 후보가 없습니다";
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
    paths: paths.map((check) => item(TOOL_LABELS[check.key], pathValue(check), check.ok)),
    allowlist: item("개발 DB 허용 목록", allowlistValue(allowlist), allowlist.ok),
    ignored: allowlist.ok ? allowlist.ignored : [],
  };
}
