import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TOOL_KEYS, TOOL_PATH_ENV, type PathSource, type ToolKey, type ToolPathCheck } from "../plugin/src/contract.ts";

export type Env = Readonly<Record<string, string | undefined>>;

export const SETTING_HINT = "플러그인 설정에서 지정하세요.";

const REQUIRED_FILES: Record<ToolKey, readonly string[]> = {
  tomcatHome: ["bin/bootstrap.jar", "bin/tomcat-juli.jar"],
  jdk8Home: ["bin/java.exe"],
  gradleJdkHome: ["bin/java.exe"],
  websquareHome: ["config/websquare.xml"],
};

const ORIGINS: Record<Exclude<PathSource, "detected" | "none">, string> = {
  setting: "플러그인 설정",
  "config.json": "config.json",
};

interface SearchSpot {
  parent: string;
  name: RegExp;
  /** JDK 폴더의 release 파일이 있으면 그 주 버전이 이것이어야 한다. */
  major?: number;
}

/** Windows 환경 변수 이름은 대소문자를 구별하지 않는다. */
export function envValue(env: Env, name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/** WebSquare 홈은 설치 위치가 정해져 있지 않아 찾지 않는다. */
function searchSpots(key: ToolKey, env: Env): SearchSpot[] {
  const programFiles = envValue(env, "ProgramFiles") || "C:\\Program Files";
  const userHome = envValue(env, "USERPROFILE") || os.homedir();
  switch (key) {
    case "tomcatHome":
      return [{ parent: path.join(programFiles, "Apache Software Foundation"), name: /^Tomcat 7\./i }];
    case "jdk8Home":
      return [{ parent: path.join(programFiles, "Java"), name: /^jdk1\.8/i }];
    case "gradleJdkHome":
      return [
        { parent: path.join(userHome, ".jdks"), name: /17/, major: 17 },
        { parent: path.join(programFiles, "Eclipse Adoptium"), name: /^jdk-17/i, major: 17 },
        { parent: path.join(programFiles, "Java"), name: /^jdk-17/i, major: 17 },
      ];
    case "websquareHome":
      return [];
  }
}

function invalidReason(key: ToolKey, value: unknown): string | null {
  if (typeof value !== "string" || !path.isAbsolute(value)) return "절대 경로가 필요합니다.";
  const missing = REQUIRED_FILES[key].find((file) => !fs.existsSync(path.join(value, file)));
  return missing === undefined ? null : `${missing} 파일을 찾을 수 없습니다.`;
}

type ReleaseVersion = { kind: "absent" } | { kind: "unknown" } | { kind: "major"; major: number };

/**
 * 숫자 조각을 점으로 잇고, 접미사(-ea, +9, _202, -LTS)는 구분자마다 뒤에 영숫자가 와야 한다.
 * "17."·"17 x"·"17-ea+"(빌드 번호가 잘림)는 맞지 않는다.
 */
const JAVA_VERSION = /^(\d+)((?:\.\d+)*)(?:[-+_][0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)*$/;

/**
 * release의 JAVA_VERSION="17.0.9"·"17-ea"는 17, "1.8.0_202"는 8이다.
 * release가 없으면 absent, 있는데 조회·읽기·해석하지 못하면 unknown이다.
 */
function releaseVersion(jdkHome: string): ReleaseVersion {
  const file = path.join(jdkHome, "release");
  try {
    if (fs.lstatSync(file, { throwIfNoEntry: false }) === undefined) return { kind: "absent" };
    const version = /^JAVA_VERSION="([^"]+)"/m.exec(fs.readFileSync(file, "utf8"))?.[1];
    const [, first, rest] = JAVA_VERSION.exec(version ?? "") ?? [];
    if (first === undefined) return { kind: "unknown" };
    const second = rest?.split(".")[1];
    const major = first === "1" && second !== undefined ? Number(second) : Number(first);
    return { kind: "major", major };
  } catch {
    return { kind: "unknown" };
  }
}

/** 이름이 맞는 항목만 본다. 정션·디렉터리 링크도 대상이 실제 디렉터리면 후보이고, 조회 실패는 그 항목만 뺀다. */
function matchingFolders(parent: string, name: RegExp): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    if (!name.test(entry.name)) return [];
    if (entry.isDirectory()) return [entry.name];
    if (!entry.isSymbolicLink()) return [];
    try {
      return fs.statSync(path.join(parent, entry.name)).isDirectory() ? [entry.name] : [];
    } catch {
      return [];
    }
  });
}

/** 같은 설치를 가리키는 별칭(정션)은 하나로 합친다. */
function installKey(dir: string): string {
  try {
    return fs.realpathSync.native(dir).toLowerCase();
  } catch {
    return dir.toLowerCase();
  }
}

function given(key: ToolKey, value: unknown, source: keyof typeof ORIGINS): ToolPathCheck {
  const reason = invalidReason(key, value);
  const origin = ORIGINS[source];
  if (reason !== null) {
    const shown = typeof value === "string" ? value : null;
    return { key, path: shown, source, ok: false, detail: `${origin}의 ${key}: ${reason}`, candidates: [] };
  }
  return { key, path: path.normalize(value as string), source, ok: true, detail: origin, candidates: [] };
}

/** 후보가 둘 이상이면 고르지 않는다. 추측으로 다른 JDK·Tomcat을 쓰는 것보다 설정을 요구하는 편이 안전하다. */
function detect(key: ToolKey, env: Env): ToolPathCheck {
  const spots = searchSpots(key, env);
  if (spots.length === 0) {
    return { key, path: null, source: "none", ok: false, detail: `${key}는 자동 탐지하지 않습니다. ${SETTING_HINT}`, candidates: [] };
  }
  const candidates = spots.flatMap(({ parent, name, major }) =>
    matchingFolders(parent, name)
      .map((folder) => path.join(parent, folder))
      .filter((dir) => invalidReason(key, dir) === null)
      .flatMap((dir) => {
        if (major === undefined) return [{ dir, verified: true }];
        const version = releaseVersion(dir);
        if (version.kind === "major") return version.major === major ? [{ dir, verified: true }] : [];
        return [{ dir, verified: version.kind === "absent" }];
      }),
  );
  const unique = [...new Map(candidates.map((candidate) => [installKey(candidate.dir), candidate])).values()];
  const found = unique.map(({ dir }) => dir);
  if (unique.length === 1 && unique[0]!.verified) {
    return { key, path: found[0]!, source: "detected", ok: true, detail: "자동 탐지", candidates: [] };
  }
  if (found.length === 0) {
    return { key, path: null, source: "none", ok: false, detail: `${key} 자동 탐지 후보가 없습니다. ${SETTING_HINT}`, candidates: [] };
  }
  if (found.length === 1) {
    return {
      key,
      path: null,
      source: "none",
      ok: false,
      detail: `${key} 자동 탐지 후보의 release에서 버전을 확인하지 못해 고르지 않았습니다. ${SETTING_HINT}`,
      candidates: found,
    };
  }
  return {
    key,
    path: null,
    source: "none",
    ok: false,
    detail: `${key} 자동 탐지 후보가 ${found.length}개라 고르지 않았습니다. ${SETTING_HINT}`,
    candidates: found,
  };
}

/**
 * 플러그인 설정(자식 환경 변수) → config.json → 자동 탐지 순서다. 앞에서 값이 주어지면 틀려도 뒤로 넘어가지 않는다.
 * config.json의 키가 없거나 빈 문자열일 때만 설정하지 않은 것으로 본다. config.json을 읽지 못했으면(configProblem)
 * 그 키가 있었는지 알 수 없으므로 탐지로 넘어가지 않는다.
 */
export function resolveToolPaths(
  env: Env,
  config: Readonly<Record<string, unknown>> | null,
  configProblem: string | null = null,
): ToolPathCheck[] {
  return TOOL_KEYS.map((key) => {
    const setting = (envValue(env, TOOL_PATH_ENV[key]) ?? "").trim();
    if (setting !== "") return given(key, setting, "setting");
    if (configProblem !== null) {
      return { key, path: null, source: "config.json", ok: false, detail: configProblem, candidates: [] };
    }
    const configured = config?.[key];
    if (configured !== undefined && configured !== "") return given(key, configured, "config.json");
    return detect(key, env);
  });
}
