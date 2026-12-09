import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ALLOWLIST_FILE,
  DEV_DATABASES_ENV,
  PROD_DATABASES_ENV,
  PROD_FINGERPRINTS_ENV,
  PROD_FINGERPRINTS_FILE,
  PROD_FINGERPRINTS_PENDING_FILE,
  SETTINGS_PROJECT_ENV,
  TOOL_KEYS,
  TOOL_PATH_ENV,
  type AllowlistSource,
  type AllowlistSummary,
  type ConfigProblemKind,
  type DoctorEnvironment,
  type ErpType,
  type LowerAllowlistSource,
  type ToolKey,
  type ToolPathCheck,
} from "../plugin/src/contract.ts";
import { OtrError } from "./errors.ts";
import { envValue, resolveToolPaths, type Env } from "./tool-paths.ts";
import { escapeXmlAttribute } from "./xml.ts";

export interface AllowedDatabase {
  name: string;
  type: "oracle";
  host: string;
  port: number;
  sid: string;
}

/** 플러그인 설정의 운영 DB 항목. 허용 목록이면서, 운영 기동 때 같은 이름의 JNDI Resource에 넣을 접속 정보다. */
export interface ProdDatabase extends AllowedDatabase {
  username: string;
  password: string;
}

export type ToolPaths = Record<ToolKey, string>;

export interface Config extends ToolPaths {
  allowedDevDatabases: AllowedDatabase[];
  /** 플러그인이 넘긴 운영 DB 항목. 파일에서는 읽지 않는다. 없으면 빈 배열이다. */
  prodDatabases: ProdDatabase[];
  /** 플러그인이 넘긴 운영 목록 지문. 운영 허용 근거가 아니라, 개발 목록에도 있는 운영 대상을 막는 데만 쓴다. */
  prodFingerprints: ReadonlySet<string>;
  /** 기동은 막지 않지만 사용자가 알아야 하는 설정 상태 */
  warnings: string[];
}

type RawConfig = Readonly<Record<string, unknown>>;

const CONFIG_FILE = "config.json";
const DEV_SETTING = "플러그인 설정(개발 DB 허용 목록)";
const PROD_SETTING = "플러그인 설정(운영 DB 허용 목록)";
const FINGERPRINTS = { kind: "fingerprints" } as const;
const HOST = /^[A-Za-z0-9._-]+$/;
const SID = /^[A-Za-z0-9_$#]+$/;

export function otrHome(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.OTR_HOME || path.join(os.homedir(), ".orca-tomcat-runner"));
}

export function javaExe(jdkHome: string): string {
  return path.join(jdkHome, "bin", "java.exe");
}

function invalid(file: string, key: string, reason: string): never {
  const kind: ConfigProblemKind = file === CONFIG_FILE ? "config" : "dev";
  throw new OtrError("CONFIG_INVALID", `${file}의 ${key}: ${reason}`, { file, key, kind });
}

/**
 * 항목이 없으면 null. 항목은 있는데 읽지 못하면(끊긴 링크, 폴더, 권한) 없는 것으로 보지 않고 막는다.
 * JSON.parse 오류 문구에는 원문 일부(호스트)가 섞일 수 있어 옮기지 않는다.
 */
function readJsonObject(home: string, file: string): Record<string, unknown> | null {
  const full = path.join(home, file);
  let text: string;
  try {
    text = fs.readFileSync(full, "utf8");
  } catch (error) {
    const absent = (error as NodeJS.ErrnoException).code === "ENOENT" && fs.lstatSync(full, { throwIfNoEntry: false }) === undefined;
    if (absent) return null;
    return invalid(file, "(전체)", "파일을 읽을 수 없습니다.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return invalid(file, "(전체)", "JSON으로 읽을 수 없습니다.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return invalid(file, "(전체)", "객체가 필요합니다.");
  const raw = parsed as Record<string, unknown>;
  if (raw.schemaVersion !== 1) return invalid(file, "schemaVersion", "1만 지원합니다.");
  return raw;
}

/** config.json은 CLI만 쓰는 사람의 하위 호환용이라 없어도 된다. */
export function readConfigFile(home: string): RawConfig | null {
  return readJsonObject(home, CONFIG_FILE);
}

function parseDatabase(file: string, value: unknown, index: number): AllowedDatabase {
  const key = `allowedDevDatabases[${index}]`;
  const entry = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const { name, type, host, port, sid } = entry;
  if (typeof name !== "string") return invalid(file, `${key}.name`, "문자열이 필요합니다.");
  if (type !== "oracle") return invalid(file, `${key}.type`, "oracle만 지원합니다.");
  if (typeof host !== "string" || !HOST.test(host)) return invalid(file, `${key}.host`, "호스트 형식이 아닙니다.");
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    return invalid(file, `${key}.port`, "1~65535 정수가 필요합니다.");
  }
  if (typeof sid !== "string" || !SID.test(sid)) return invalid(file, `${key}.sid`, "SID 형식이 아닙니다.");
  return { name, type, host, port, sid };
}

/** 빈 줄과 `#` 주석 줄을 뺀, 번호가 붙은 줄. */
function settingLines(text: string): { line: string; number: number }[] {
  return text
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.trim(), number: index + 1 }))
    .filter(({ line }) => line !== "" && !line.startsWith("#"));
}

/**
 * 플러그인 설정의 목록. 한 줄에 `이름=host:port:SID`(Oracle SID 접속만). 틀린 줄이 하나라도 있으면 막는다.
 * 오류 문구에는 줄 번호만 싣고 줄 내용(호스트)은 옮기지 않는다.
 */
export function parseDatabaseLines(text: string, label: string): AllowedDatabase[] {
  return settingLines(text).map(({ line, number }) => {
    const match = /^([^=]+)=([^:=\s]+):(\d{1,5}):([^:=\s]+)$/.exec(line);
    const [, rawName, host, port, sid] = match ?? [];
    const name = rawName?.trim();
    const valid =
      name !== undefined &&
      name !== "" &&
      host !== undefined &&
      HOST.test(host) &&
      Number(port) >= 1 &&
      Number(port) <= 65535 &&
      sid !== undefined &&
      SID.test(sid);
    if (!valid) {
      throw new OtrError("CONFIG_INVALID", `${label} ${number}번째 줄: 형식은 이름=host:port:SID입니다.`, { line: number, kind: "dev" });
    }
    return { name: name!, type: "oracle", host: host!, port: Number(port), sid: sid! };
  });
}

const JNDI_NAME = /^[A-Za-z][\w/-]{0,63}$/;
const PROD_LINE = /^([^=]+)=([^:=\s]+):(\d{1,5}):([^:=\s|]+)\|([^|\s]+)\|(.+)$/;

/**
 * 운영 DB 설정. 한 줄에 `JNDI이름=host:port:SID|계정|비밀번호`. 비밀번호는 줄 끝까지(| 포함)다.
 * 이름은 작업트리 context.xml의 Resource 이름과 같아야 한다. 오류 문구에는 줄 번호만 싣는다.
 */
export function parseProdLines(text: string, label: string): ProdDatabase[] {
  // 비밀번호가 줄 끝까지이므로 끝 공백은 지우지 않는다(앞 공백과 빈 줄·주석 줄만 뺀다).
  const lines = text
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.replace(/^\s+/, ""), number: index + 1 }))
    .filter(({ line }) => line.trim() !== "" && !line.startsWith("#"));
  const entries = lines.map(({ line, number }) => {
    const [, rawName, host, port, sid, username, password] = PROD_LINE.exec(line) ?? [];
    const name = rawName?.trim() ?? "";
    const valid =
      JNDI_NAME.test(name) &&
      host !== undefined &&
      HOST.test(host) &&
      Number(port) >= 1 &&
      Number(port) <= 65535 &&
      sid !== undefined &&
      SID.test(sid) &&
      username !== undefined &&
      password !== undefined;
    if (!valid) {
      throw new OtrError("CONFIG_INVALID", `${label} ${number}번째 줄: 형식은 JNDI이름=host:port:SID|계정|비밀번호입니다.`, {
        line: number,
        kind: "prod",
      });
    }
    return { name, type: "oracle" as const, host: host!, port: Number(port), sid: sid!, username: username!, password: password! };
  });
  const names = entries.map(({ name }) => name);
  const duplicated = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicated !== undefined) throw new OtrError("CONFIG_INVALID", `${label}: 같은 JNDI 이름이 두 번 있습니다.`, { kind: "prod" });
  return entries;
}

export interface Allowlist {
  source: Exclude<AllowlistSource, "none">;
  entries: AllowedDatabase[];
  /** 위 출처에 목록이 있어 쓰지 않은 아래 출처 */
  ignored: LowerAllowlistSource[];
  warnings: string[];
}

function ignoredWarning(source: Allowlist["source"], ignored: LowerAllowlistSource[]): string[] {
  if (ignored.length === 0) return [];
  const used = source === "setting" ? "플러그인 설정의 개발 DB 허용 목록" : source;
  return [`${ignored.join("·")}의 개발 DB 허용 목록은 쓰지 않고 ${used}만 씁니다. 혼동하지 않도록 쓰지 않는 쪽을 지우세요.`];
}

/**
 * 개발 DB 허용 목록은 플러그인 설정 → 팀 파일(allowed-dev-databases.json) → config.json 순서다.
 * 위에 목록이 있으면 아래는 쓰지 않고 경고한다. 위가 틀렸거나 비었으면 아래로 넘어가지 않고 막는다.
 * config.json을 읽지 못했으면(configError) 그 파일을 봐야 할 때 그 오류로 막는다.
 * 운영 성격의 항목이 파일에 있어도 여기서는 개발 목록으로만 읽는다(운영 허용 근거가 되지 않는다).
 */
function loadAllowlist(home: string, env: Env, config: RawConfig | null, configError: OtrError | null, erpType: ErpType): Allowlist {
  const setting = envValue(env, DEV_DATABASES_ENV) ?? "";
  if (erpType !== LEGACY_PROJECT) {
    // 팀 파일·config.json은 erp-gg의 목록이다. 다른 프로젝트는 그 프로젝트의 플러그인 설정만 쓴다.
    if (settingLines(setting).length === 0) {
      throw new OtrError(
        "CONFIG_MISSING",
        `${erpType}의 개발 DB 허용 목록이 없습니다. Tomcat 패널 설정 탭에서 ${erpType}을(를) 고르고 개발 DB 허용 목록을 입력하세요.`,
        { kind: "dev" },
      );
    }
    return { source: "setting", entries: parseDatabaseLines(setting, `${erpType} ${DEV_SETTING}`), ignored: [], warnings: [] };
  }
  const teamExists = fs.lstatSync(path.join(home, ALLOWLIST_FILE), { throwIfNoEntry: false }) !== undefined;
  const legacy = config?.allowedDevDatabases;
  if (settingLines(setting).length > 0) {
    const ignored: LowerAllowlistSource[] = [
      ...(teamExists ? [ALLOWLIST_FILE] : []),
      ...(legacy !== undefined ? [CONFIG_FILE] : []),
    ];
    return { source: "setting", entries: parseDatabaseLines(setting, DEV_SETTING), ignored, warnings: ignoredWarning("setting", ignored) };
  }
  const team = readJsonObject(home, ALLOWLIST_FILE);
  if (team === null && configError !== null) throw configError;
  const source: Allowlist["source"] = team === null ? CONFIG_FILE : ALLOWLIST_FILE;
  const list = team === null ? legacy : team.allowedDevDatabases;
  const ignored: LowerAllowlistSource[] = team !== null && legacy !== undefined ? [CONFIG_FILE] : [];
  if (team === null && legacy === undefined) {
    throw new OtrError(
      "CONFIG_MISSING",
      `DEV DB 허용 목록이 없습니다. 플러그인 설정에 입력하거나 팀에서 받은 ${ALLOWLIST_FILE}을(를) ${home}에 넣으세요.`,
      { path: path.join(home, ALLOWLIST_FILE), kind: "dev" },
    );
  }
  if (!Array.isArray(list) || list.length === 0) return invalid(source, "allowedDevDatabases", "하나 이상 필요합니다.");
  return {
    source,
    entries: list.map((entry, index) => parseDatabase(source, entry, index)),
    ignored,
    warnings: ignoredWarning(source, ignored),
  };
}

/** 운영 목록은 플러그인이 넘긴 자식 환경 변수에서만 읽는다. config.json·팀 파일은 보지 않는다. 비었으면 null이다. */
function loadProdAllowlist(env: Env): ProdDatabase[] | null {
  const text = envValue(env, PROD_DATABASES_ENV) ?? "";
  return settingLines(text).length === 0 ? null : parseProdLines(text, PROD_SETTING);
}

/** 운영 대상 지문. 플러그인(db-lines.ts)과 같은 규칙이어야 한다. */
export function databaseFingerprint({ host, port, sid }: Pick<AllowedDatabase, "host" | "port" | "sid">): string {
  return createHash("sha256").update(`${host.toLowerCase()}:${port}:${sid.toLowerCase()}`).digest("hex");
}

const isFingerprint = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** 플러그인이 남긴 지문 파일. 없으면 빈 목록이고, 읽지 못하거나 틀렸으면 판정하지 않는다. */
function fingerprintsFromFile(home: string): string[] {
  if (fs.lstatSync(path.join(home, PROD_FINGERPRINTS_PENDING_FILE), { throwIfNoEntry: false }) !== undefined) {
    throw new OtrError(
      "CONFIG_INVALID",
      "플러그인이 운영 DB 지문을 갱신하지 못해 DB 접속을 판정하지 않습니다. 지문 파일을 연 프로그램을 닫고 플러그인 설정을 다시 저장하세요.",
      FINGERPRINTS,
    );
  }
  const file = path.join(home, PROD_FINGERPRINTS_FILE);
  if (fs.lstatSync(file, { throwIfNoEntry: false }) === undefined) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    throw new OtrError("CONFIG_INVALID", `${PROD_FINGERPRINTS_FILE}을(를) 읽지 못해 DB 접속을 판정하지 않습니다.`, FINGERPRINTS);
  }
  const { schemaVersion, prodFingerprints, invalid } = (raw ?? {}) as Record<string, unknown>;
  if (schemaVersion !== 1 || !Array.isArray(prodFingerprints) || !prodFingerprints.every(isFingerprint) || typeof invalid !== "boolean") {
    throw new OtrError("CONFIG_INVALID", `${PROD_FINGERPRINTS_FILE}의 형식이 틀려 DB 접속을 판정하지 않습니다.`, FINGERPRINTS);
  }
  if (invalid) {
    throw new OtrError("CONFIG_INVALID", "플러그인 설정의 운영 DB 허용 목록 형식이 틀려 DB 접속을 판정하지 않습니다. 설정에서 고치세요.", FINGERPRINTS);
  }
  return prodFingerprints as string[];
}

/** 플러그인이 넘긴 지문과 플러그인이 남긴 지문 파일을 합친다. 둘 다 막는 데만 쓴다. */
function loadProdFingerprints(home: string, env: Env): ReadonlySet<string> {
  const text = (envValue(env, PROD_FINGERPRINTS_ENV) ?? "").trim();
  const fromEnv = text === "" ? [] : text.split(",");
  if (!fromEnv.every(isFingerprint)) {
    throw new OtrError("CONFIG_INVALID", "플러그인이 넘긴 운영 DB 지문의 형식이 틀려 DB 접속을 판정하지 않습니다.", FINGERPRINTS);
  }
  return new Set([...fromEnv, ...fingerprintsFromFile(home)]);
}

/** 설정 파일을 한 번만 읽은 결과. 환경 점검 요약과 DB 가드 입력이 같은 읽기에서 나온다. */
export interface Setup {
  configError: OtrError | null;
  paths: ToolPathCheck[];
  allowlist: Allowlist | OtrError;
  /** 허용 목록을 실패로 보일 때의 출처 */
  allowlistSource: AllowlistSource;
  /** 플러그인이 넘긴 운영 목록. 넘기지 않았으면 null이다. */
  prod: ProdDatabase[] | OtrError | null;
  prodFingerprints: ReadonlySet<string> | OtrError;
}

function caught<T>(run: () => T): T | OtrError {
  try {
    return run();
  } catch (error) {
    if (error instanceof OtrError) return error;
    throw error;
  }
}

function failedSource(home: string, env: Env, raw: RawConfig | null, configError: OtrError | null, erpType: ErpType): AllowlistSource {
  if (settingLines(envValue(env, DEV_DATABASES_ENV) ?? "").length > 0) return "setting";
  if (erpType !== LEGACY_PROJECT) return "none";
  if (fs.lstatSync(path.join(home, ALLOWLIST_FILE), { throwIfNoEntry: false }) !== undefined) return ALLOWLIST_FILE;
  return configError !== null || raw?.allowedDevDatabases !== undefined ? CONFIG_FILE : "none";
}

/** 팀 파일·config.json·프로젝트 표시 없는 설정 환경 변수가 속하는 프로젝트(여러 프로젝트를 지원하기 전의 값). */
export const LEGACY_PROJECT: ErpType = "erp-gg";

/** 프로젝트마다 따로 두는 설정 환경 변수. 운영 지문은 모든 프로젝트의 합집합이라 넣지 않는다. */
const PROJECT_ENV = [...TOOL_KEYS.map((key) => TOOL_PATH_ENV[key]), DEV_DATABASES_ENV, PROD_DATABASES_ENV];

/**
 * 이 작업트리의 프로젝트에 쓸 설정 환경 변수. 플러그인은 대상 작업트리의 프로젝트 값만 넘기고 SETTINGS_PROJECT_ENV에 그 프로젝트를 적는다.
 * 적힌 프로젝트가 작업트리와 다르면 막는다. 적지 않았으면(CLI를 직접 부름) erp-gg의 값으로 보고, 다른 프로젝트에는 쓰지 않는다.
 */
export function projectEnv(env: Env, erpType: ErpType): Env {
  const marker = (envValue(env, SETTINGS_PROJECT_ENV) ?? "").trim();
  if (marker !== "" && marker !== erpType) {
    throw new OtrError(
      "CONFIG_INVALID",
      `플러그인이 넘긴 설정은 다른 프로젝트(${/^[a-z][a-z0-9-]{0,31}$/.test(marker) ? marker : "알 수 없음"})의 것인데 이 작업트리는 ${erpType}입니다. 패널에서 새로고침한 뒤 다시 실행하세요.`,
      { kind: "project" },
    );
  }
  if (marker === erpType || erpType === LEGACY_PROJECT) return env;
  const scoped = new Set(PROJECT_ENV);
  return Object.fromEntries(Object.entries(env).filter(([name]) => !scoped.has(name.toUpperCase())));
}

/**
 * 경로·허용 목록·config.json이 틀려도 던지지 않는다. 판정은 쓰는 쪽이 한다. 프로젝트 표시가 작업트리와 다를 때만 던진다.
 * workspacePath는 WebSquare 홈을 탐지할 작업트리다. null이면 작업트리 실행 설정을 보지 않는다.
 */
export function readSetup(home: string, erpType: ErpType, source: Env = process.env, workspacePath: string | null = null): Setup {
  const env = projectEnv(source, erpType);
  // config.json은 erp-gg의 경로·목록이다. 다른 프로젝트는 읽지 않는다(경로는 자동 탐지로 시작한다).
  const config = erpType === LEGACY_PROJECT ? caught(() => readConfigFile(home)) : null;
  const configError = config instanceof OtrError ? config : null;
  const raw = config instanceof OtrError ? null : config;
  const allowlist = caught(() => loadAllowlist(home, env, raw, configError, erpType));
  return {
    configError,
    paths: resolveToolPaths(env, raw, configError === null ? null : configError.message, workspacePath),
    allowlist,
    allowlistSource: allowlist instanceof OtrError ? failedSource(home, env, raw, configError, erpType) : allowlist.source,
    prod: caught(() => loadProdAllowlist(env)),
    prodFingerprints: caught(() => loadProdFingerprints(home, env)),
  };
}

function summarizeAllowlist({ allowlist, allowlistSource }: Setup): AllowlistSummary {
  if (allowlist instanceof OtrError) {
    return { source: allowlistSource, ok: false, count: 0, entries: [], ignored: [], detail: allowlist.message };
  }
  const { source, entries, ignored } = allowlist;
  return {
    source,
    ok: true,
    count: entries.length,
    entries: entries.map(({ name, port, sid }) => ({ name, target: `DEV ***:${port}/${sid.toLowerCase()}` })),
    ignored,
    detail: source,
  };
}

export function environmentOf(setup: Setup): DoctorEnvironment {
  const prodCount = Array.isArray(setup.prod) ? setup.prod.length : null;
  return { paths: setup.paths, allowlist: summarizeAllowlist(setup), prodCount };
}

export function requireToolPaths({ configError, paths }: Setup): ToolPaths {
  if (configError !== null) throw configError;
  const failed = paths.find((check) => !check.ok);
  if (failed !== undefined) {
    throw new OtrError(failed.source === "none" ? "CONFIG_MISSING" : "CONFIG_INVALID", failed.detail, {
      key: failed.key,
      kind: "paths",
      ...(failed.candidates.length === 0 ? {} : { candidates: failed.candidates }),
    });
  }
  return Object.fromEntries(paths.map((check) => [check.key, check.path])) as ToolPaths;
}

/** config.json이 깨졌으면 개발 목록이 다른 곳에 있어도 막는다(기동 차단 유지). */
export function requireAllowlist({ configError, allowlist }: Setup): Allowlist {
  if (configError !== null) throw configError;
  if (allowlist instanceof OtrError) throw allowlist;
  return allowlist;
}

export function requireProdAllowlist({ prod }: Setup): ProdDatabase[] {
  if (prod instanceof OtrError) throw prod;
  return prod ?? [];
}

export function requireProdFingerprints({ prodFingerprints }: Setup): ReadonlySet<string> {
  if (prodFingerprints instanceof OtrError) throw prodFingerprints;
  return prodFingerprints;
}

export function loadToolPaths(home: string, erpType: ErpType, env: Env = process.env, workspacePath: string | null = null): ToolPaths {
  return requireToolPaths(readSetup(home, erpType, env, workspacePath));
}

export function loadConfig(home: string, erpType: ErpType, env: Env = process.env, workspacePath: string | null = null): Config {
  const setup = readSetup(home, erpType, env, workspacePath);
  const allowlist = requireAllowlist(setup);
  return {
    ...requireToolPaths(setup),
    allowedDevDatabases: allowlist.entries,
    prodDatabases: requireProdAllowlist(setup),
    prodFingerprints: requireProdFingerprints(setup),
    warnings: allowlist.warnings,
  };
}

/** 줄 형식이 틀려도 host 자리로 보이는 값은 모은다. */
function hostsInLines(text: string): string[] {
  return settingLines(text).flatMap(({ line }) => {
    const host = /=\s*([^:=\s]+):/.exec(line)?.[1];
    return host === undefined ? [] : [host];
  });
}

/**
 * 설정이 깨졌어도 출력에서 호스트를 가릴 수 있게, 검증하지 않고 읽히는 만큼 모은다.
 * 두 허용 목록 파일과 플러그인이 넘긴 개발·운영 목록을 모두 보고, 운영 줄의 계정·비밀번호도 함께 돌려준다.
 */
export function configuredHosts(home: string, env: Env = process.env): string[] {
  const fromFiles = [CONFIG_FILE, ALLOWLIST_FILE].flatMap((file) => {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(home, file), "utf8").replace(/^﻿/, "")) as {
        allowedDevDatabases?: unknown;
      };
      const list = Array.isArray(raw?.allowedDevDatabases) ? (raw.allowedDevDatabases as unknown[]) : [];
      return list.flatMap((entry) => {
        const host = (entry as { host?: unknown } | null)?.host;
        return typeof host === "string" && host !== "" ? [host] : [];
      });
    } catch {
      return [];
    }
  });
  const fromSettings = [DEV_DATABASES_ENV, PROD_DATABASES_ENV].flatMap((name) => hostsInLines(envValue(env, name) ?? ""));
  return [...fromFiles, ...fromSettings];
}

/**
 * 운영 줄의 계정·비밀번호. 출력에서 글자 그대로 가린다(redact.ts setSecretValues). 줄 형식이 틀려도 | 뒤의 값은 모은다.
 * 비밀번호는 줄 끝 공백·탭까지 설정에 쓴 그대로 모은다(parseProdLines와 같이 앞 공백만 정리한다).
 */
export function configuredSecrets(env: Env = process.env): string[] {
  const lines = (envValue(env, PROD_DATABASES_ENV) ?? "")
    .split(/\r?\n/)
    .map((line) => ({ line: line.trimStart() }))
    .filter(({ line }) => line !== "" && !line.startsWith("#"));
  return lines.flatMap(({ line }) => {
    const at = line.indexOf("|");
    if (at < 0) return [];
    const rest = line.slice(at + 1);
    const split = rest.indexOf("|");
    const values = split < 0 ? [rest] : [rest.slice(0, split), rest.slice(split + 1)];
    // 한 글자 비밀번호도 출력에 남기지 않는다. 같은 글자가 다른 곳에서 함께 가려지는 것은 감수한다.
    // Tomcat 설정에 쓴 XML 이스케이프 형태로 로그에 찍혀도 가린다.
    return values.filter((value) => value !== "").flatMap((value) => [value, escapeXmlAttribute(value)]);
  });
}
