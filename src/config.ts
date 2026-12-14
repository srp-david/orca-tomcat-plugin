import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ALLOWLIST_FILE,
  HTTP_PORT_RANGE_ENV,
  PANEL_LAUNCH_DIR,
  PANEL_LAUNCH_ENV,
  PROD_DATABASES_ENV,
  PROD_FINGERPRINTS_ENV,
  PROD_FINGERPRINTS_FILE,
  PROD_FINGERPRINTS_PENDING_FILE,
  SETTINGS_PROJECT_ENV,
  TOOL_KEYS,
  TOOL_PATH_ENV,
  parseHttpPortRange,
  type DoctorEnvironment,
  type ErpType,
  type HttpPortRange,
  type LegacyDevListSource,
  type ToolKey,
  type ToolPathCheck,
} from "../plugin/src/contract.ts";
import { OtrError } from "./errors.ts";
import { envValue, resolveToolPaths, type Env } from "./tool-paths.ts";
import { escapeXmlAttribute } from "./xml.ts";

/** 플러그인 설정의 운영 DB 접속. 운영 지문의 원천이면서, 운영 기동 때 같은 이름의 JNDI Resource에 넣을 접속 정보다. */
export interface ProdDatabase {
  name: string;
  type: "oracle";
  host: string;
  port: number;
  sid: string;
  username: string;
  password: string;
}

export type ToolPaths = Record<ToolKey, string>;

export interface Config extends ToolPaths {
  /** 프로젝트별 사용자 지정 HTTP 포트 대역. 비어 있으면 null(프로젝트 기본 대역 사용). */
  httpPortRange: HttpPortRange | null;
  /** 플러그인이 넘긴 운영 DB 항목. 파일에서는 읽지 않는다. 없으면 빈 배열이다. */
  prodDatabases: ProdDatabase[];
  /** 모든 프로젝트 운영 접속의 지문. 운영 허용 근거가 아니라, 작업트리 DB 설정이 운영을 가리키면 막는 데만 쓴다. */
  prodFingerprints: ReadonlySet<string>;
}

type RawConfig = Readonly<Record<string, unknown>>;

const CONFIG_FILE = "config.json";
const PROD_SETTING = "플러그인 설정(운영 DB 접속)";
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
  throw new OtrError("CONFIG_INVALID", `${file}의 ${key}: ${reason}`, { file, key, kind: "config" });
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

/** 빈 줄과 `#` 주석 줄을 뺀, 번호가 붙은 줄. */
function settingLines(text: string): { line: string; number: number }[] {
  return text
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.trim(), number: index + 1 }))
    .filter(({ line }) => line !== "" && !line.startsWith("#"));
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

/**
 * 남아 있지만 쓰지 않는 예전 개발 DB 허용 목록(팀 파일, config.json의 allowedDevDatabases). erp-gg만 본다.
 * 내용은 읽지 않고 있는지만 본다. 기동 판정에는 쓰지 않는다.
 */
function legacyDevLists(home: string, config: RawConfig | null, erpType: ErpType): LegacyDevListSource[] {
  if (erpType !== LEGACY_PROJECT) return [];
  return [
    ...(fs.lstatSync(path.join(home, ALLOWLIST_FILE), { throwIfNoEntry: false }) !== undefined ? [ALLOWLIST_FILE] : []),
    ...(config?.allowedDevDatabases !== undefined ? [CONFIG_FILE] : []),
  ];
}

/** 운영 목록은 플러그인이 넘긴 자식 환경 변수에서만 읽는다. config.json·팀 파일은 보지 않는다. 비었으면 null이다. */
function loadProdAllowlist(env: Env): ProdDatabase[] | null {
  const text = envValue(env, PROD_DATABASES_ENV) ?? "";
  return settingLines(text).length === 0 ? null : parseProdLines(text, PROD_SETTING);
}

/** 운영 대상 지문. 플러그인(db-lines.ts)과 같은 규칙이어야 한다. */
export function databaseFingerprint({ host, port, sid }: Pick<ProdDatabase, "host" | "port" | "sid">): string {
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
    throw new OtrError("CONFIG_INVALID", "플러그인 설정의 운영 DB 접속 형식이 틀려 DB 접속을 판정하지 않습니다. Tomcat 패널 설정 탭에서 고치세요.", FINGERPRINTS);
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

/** HTTP 포트 대역 설정(OTR_HTTP_PORT_RANGE). 비어 있으면 null(기본 대역), 형식이 틀리면 CONFIG_INVALID다. */
function loadHttpPortRange(env: Env): HttpPortRange | null {
  const raw = envValue(env, HTTP_PORT_RANGE_ENV) ?? "";
  const parsed = parseHttpPortRange(raw);
  if (!parsed.ok) {
    throw new OtrError("CONFIG_INVALID", `HTTP 포트 대역(${HTTP_PORT_RANGE_ENV}): ${parsed.message}`, {
      kind: "ports",
      key: "httpPortRange",
      reason: parsed.code,
    });
  }
  return parsed.range;
}

/** 설정 파일을 한 번만 읽은 결과. 환경 점검 요약과 DB 가드 입력이 같은 읽기에서 나온다. */
export interface Setup {
  configError: OtrError | null;
  paths: ToolPathCheck[];
  httpPortRange: HttpPortRange | null | OtrError;
  ignoredDevLists: LegacyDevListSource[];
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

/** config.json·프로젝트 표시 없는 설정 환경 변수가 속하는 프로젝트(여러 프로젝트를 지원하기 전의 값). */
export const LEGACY_PROJECT: ErpType = "erp-gg";

/** 프로젝트마다 따로 두는 설정 환경 변수. 운영 지문은 모든 프로젝트의 합집합이라 넣지 않는다. */
const PROJECT_ENV = [...TOOL_KEYS.map((key) => TOOL_PATH_ENV[key]), HTTP_PORT_RANGE_ENV, PROD_DATABASES_ENV];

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
 * 경로·운영 목록·config.json이 틀려도 던지지 않는다. 판정은 쓰는 쪽이 한다. 프로젝트 표시가 작업트리와 다를 때만 던진다.
 * workspacePath는 WebSquare 홈을 탐지할 작업트리다. null이면 작업트리 실행 설정을 보지 않는다.
 */
export function readSetup(home: string, erpType: ErpType, source: Env = process.env, workspacePath: string | null = null): Setup {
  const env = projectEnv(source, erpType);
  // config.json은 erp-gg의 경로다. 다른 프로젝트는 읽지 않는다(경로는 자동 탐지로 시작한다).
  const config = erpType === LEGACY_PROJECT ? caught(() => readConfigFile(home)) : null;
  const configError = config instanceof OtrError ? config : null;
  const raw = config instanceof OtrError ? null : config;
  return {
    configError,
    paths: resolveToolPaths(env, raw, configError === null ? null : configError.message, workspacePath),
    httpPortRange: caught(() => loadHttpPortRange(env)),
    ignoredDevLists: legacyDevLists(home, raw, erpType),
    prod: caught(() => loadProdAllowlist(env)),
    prodFingerprints: caught(() => loadProdFingerprints(home, env)),
  };
}

export function environmentOf(setup: Setup): DoctorEnvironment {
  return {
    paths: setup.paths,
    ignoredDevLists: setup.ignoredDevLists,
    prodCount: Array.isArray(setup.prod) ? setup.prod.length : null,
    prodFingerprints: setup.prodFingerprints instanceof OtrError ? null : setup.prodFingerprints.size,
  };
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

export function requireHttpPortRange({ httpPortRange }: Setup): HttpPortRange | null {
  if (httpPortRange instanceof OtrError) throw httpPortRange;
  return httpPortRange;
}

export function requireProdAllowlist({ prod }: Setup): ProdDatabase[] {
  if (prod instanceof OtrError) throw prod;
  return prod ?? [];
}

/**
 * 운영 판정에 쓰는 지문: 모든 프로젝트 지문(파일·환경)과 이번 실행에 넘어온 이 프로젝트 운영 접속의 합집합.
 * start·sync·doctor가 같은 집합으로 막도록 여기서 한 번에 만든다.
 */
export function requireProdFingerprints(setup: Setup): ReadonlySet<string> {
  if (setup.prodFingerprints instanceof OtrError) throw setup.prodFingerprints;
  return new Set([...setup.prodFingerprints, ...requireProdAllowlist(setup).map(databaseFingerprint)]);
}

export function loadToolPaths(home: string, erpType: ErpType, env: Env = process.env, workspacePath: string | null = null): ToolPaths {
  return requireToolPaths(readSetup(home, erpType, env, workspacePath));
}

export function loadConfig(home: string, erpType: ErpType, env: Env = process.env, workspacePath: string | null = null): Config {
  const setup = readSetup(home, erpType, env, workspacePath);
  return {
    ...requireToolPaths(setup),
    httpPortRange: requireHttpPortRange(setup),
    prodDatabases: requireProdAllowlist(setup),
    prodFingerprints: requireProdFingerprints(setup),
  };
}

/** 모든 프로젝트 운영 접속이 비어 운영 DB를 알아볼 기준이 없을 때 패널 기동에 붙이는 경고 */
export const PROD_GUARD_EMPTY_WARNING = "운영 DB 접속이 비어 있어 운영 DB 차단을 할 수 없습니다. Tomcat 패널 설정 탭에 운영 DB 접속을 적으세요.";

/**
 * 플러그인 worker가 이번 실행에 넘긴 일회용 표(PANEL_LAUNCH_ENV)를 쓴다. 맞는 표 파일이 있으면 지우고 true다.
 * 값은 64자리 16진수이고, 표 파일은 그 값의 SHA-256 이름이다. 링크·폴더는 표로 보지 않는다.
 */
export function consumePanelLaunch(home: string, env: Env = process.env): boolean {
  const value = (envValue(env, PANEL_LAUNCH_ENV) ?? "").trim();
  if (!/^[0-9a-f]{64}$/.test(value)) return false;
  const file = path.join(home, PANEL_LAUNCH_DIR, createHash("sha256").update(value).digest("hex"));
  if (fs.lstatSync(path.join(home, PANEL_LAUNCH_DIR), { throwIfNoEntry: false })?.isDirectory() !== true) return false;
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() !== true) return false;
  try {
    fs.rmSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 운영 지문이 하나도 없으면 운영 DB를 알아볼 기준이 없다. 패널이 보낸 실행(일회용 표)만 경고와 함께 띄우고,
 * 에이전트·CLI 직접 실행은 막는다. 지문이 있으면 아무것도 하지 않는다. 표가 있으면 판정과 상관없이 한 번 쓴다.
 */
export function requireProdGuard(home: string, prodFingerprints: ReadonlySet<string>, env: Env = process.env): string[] {
  const panel = consumePanelLaunch(home, env);
  if (prodFingerprints.size > 0) return [];
  if (panel) return [PROD_GUARD_EMPTY_WARNING];
  throw new OtrError(
    "CONFIG_MISSING",
    "모든 프로젝트의 운영 DB 접속이 비어 있어 운영 DB를 알아볼 기준이 없으므로, 에이전트·CLI 직접 실행은 막았습니다. Tomcat 패널 설정 탭에서 프로젝트를 고르고 운영 DB 접속을 적은 뒤 다시 실행하세요(패널에서 누른 기동은 경고 후 띄웁니다).",
    { kind: "prod" },
  );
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
 * 남은 예전 개발 목록 파일(쓰지 않지만 호스트는 가린다)과 플러그인이 넘긴 운영 목록을 본다.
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
  const fromSettings = hostsInLines(envValue(env, PROD_DATABASES_ENV) ?? "");
  return [...fromFiles, ...fromSettings];
}

const LOCAL_HOST = /^(?:127\.0\.0\.1|0\.0\.0\.0|localhost|::1)$/i;
const MSSQL_HOST = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function readBraced(text: string, start: number): { value: string; next: number } {
  let value = "";
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "}") {
      if (text[i + 1] === "}") {
        value += "}";
        i += 2;
      } else {
        return { value, next: i + 1 };
      }
    } else {
      value += text[i]!;
      i += 1;
    }
  }
  return { value, next: i };
}

function unwrapMssqlValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return trimmed;
  const { value, next } = readBraced(trimmed, 0);
  return `${value}${trimmed.slice(next)}`.trim();
}

function extractMssqlHost(raw: string): string | null {
  let value = unwrapMssqlValue(raw);
  if (value === "") return null;
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close < 0) return null;
    const ipv6 = value.slice(1, close).trim();
    return ipv6 === "" || LOCAL_HOST.test(ipv6) || !/^[0-9A-Fa-f:]+$/.test(ipv6) ? null : ipv6;
  }
  const sep = value.search(/[\\:,\s"']/);
  if (sep >= 0) value = value.slice(0, sep);
  value = value.trim();
  return MSSQL_HOST.test(value) && !LOCAL_HOST.test(value) ? value : null;
}

function readMssqlUrlTail(text: string, start: number): string {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\r" || ch === "\n" || ch === "<" || ch === ">") break;
    i += 1;
  }
  return text.slice(start, i);
}

function parseMssqlUrlHosts(urlTail: string): string[] {
  const found: string[] = [];
  let i = 0;

  if (urlTail.startsWith("//")) {
    i = 2;
    let authority = "";
    while (i < urlTail.length) {
      const ch = urlTail[i]!;
      if (ch === ";" || ch === "/" || ch === "?") break;
      if (ch === "{") {
        const braced = readBraced(urlTail, i);
        authority += `{${braced.value.replaceAll("}", "}}")}}`;
        i = braced.next;
      } else {
        authority += ch;
        i += 1;
      }
    }
    const host = extractMssqlHost(authority);
    if (host !== null) found.push(host);
    if (urlTail[i] === "/") {
      while (i < urlTail.length && urlTail[i] !== ";" && urlTail[i] !== "?") i += 1;
    }
  }

  if (urlTail[i] === ";" || urlTail[i] === "?") i += 1;
  else return found;

  while (i < urlTail.length) {
    while (i < urlTail.length && urlTail[i] === ";") i += 1;
    if (i >= urlTail.length) break;

    const keyStart = i;
    while (i < urlTail.length && urlTail[i] !== "=" && urlTail[i] !== ";") i += 1;
    if (i >= urlTail.length || urlTail[i] === ";") {
      i += 1;
      continue;
    }
    const key = urlTail.slice(keyStart, i).trim().toLowerCase();
    i += 1;

    while (i < urlTail.length && (urlTail[i] === " " || urlTail[i] === "\t")) i += 1;
    let rawValue = "";
    if (urlTail[i] === "{") {
      const braced = readBraced(urlTail, i);
      rawValue = braced.value;
      i = braced.next;
      const tailStart = i;
      while (i < urlTail.length && urlTail[i] !== ";") i += 1;
      rawValue += urlTail.slice(tailStart, i);
    } else {
      const valStart = i;
      while (i < urlTail.length && urlTail[i] !== ";") i += 1;
      rawValue = urlTail.slice(valStart, i);
    }
    if (urlTail[i] === ";") i += 1;

    if (key === "servername" || key === "server") {
      const host = extractMssqlHost(rawValue);
      if (host !== null) found.push(host);
    }
  }
  return found;
}

/** 출력 가림용 MSSQL JDBC URL 호스트 수집(DB 가드 판정·운영 지문에는 쓰지 않는다). */
export function mssqlHostsIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/jdbc:(?:jtds:)?sqlserver:/gi)) {
    const start = (match.index ?? 0) + match[0].length;
    found.push(...parseMssqlUrlHosts(readMssqlUrlTail(text, start)));
  }
  return [...new Set(found)];
}

function xmlTextSegments(xml: string, scanComments = true): string[] {
  const segments: string[] = [];
  let i = 0;
  while (i < xml.length) {
    if (xml.startsWith("<![CDATA[", i)) {
      const end = xml.indexOf("]]>", i + 9);
      if (end < 0) {
        segments.push(xml.slice(i + 9));
        break;
      }
      segments.push(xml.slice(i + 9, end));
      i = end + 3;
    } else if (scanComments && xml.startsWith("<!--", i)) {
      const end = xml.indexOf("-->", i + 4);
      const body = end < 0 ? xml.slice(i + 4) : xml.slice(i + 4, end);
      segments.push(...xmlTextSegments(body, false));
      if (end < 0) break;
      i = end + 3;
    } else if (xml[i] === "<") {
      i += 1;
      while (i < xml.length && xml[i] !== ">") {
        const ch = xml[i]!;
        if (ch === '"' || ch === "'") {
          const end = xml.indexOf(ch, i + 1);
          if (end < 0) {
            segments.push(xml.slice(i + 1));
            i = xml.length;
            break;
          }
          segments.push(xml.slice(i + 1, end));
          i = end + 1;
        } else {
          i += 1;
        }
      }
      if (i < xml.length && xml[i] === ">") i += 1;
    } else {
      const end = xml.indexOf("<", i);
      if (end < 0) {
        segments.push(xml.slice(i));
        break;
      }
      segments.push(xml.slice(i, end));
      i = end;
    }
  }
  return segments;
}

/**
 * 작업트리 DB 설정 파일(context.xml·sfw_conf.xml, 지정한 context.xml)에 든 호스트. 개발 DB 허용 목록이 없어진 뒤에도
 * 개발 호스트가 출력·오류·로그 발췌에 남지 않게, 명령 대상 작업트리에서 읽히는 만큼 모은다. 읽지 못하면 건너뛴다.
 */
export function workspaceHosts(workspacePath: string, contextXml: string | null = null): string[] {
  const webapp = path.join(workspacePath, "src", "main", "webapp");
  const files = [path.join(webapp, "META-INF", "context.xml"), path.join(webapp, "WEB-INF", "config", "sfw_conf.xml"), ...(contextXml === null ? [] : [contextXml])];
  return files.flatMap((file) => {
    let text: string;
    try {
      text = fs.readFileSync(path.resolve(file), "utf8");
    } catch {
      return [];
    }
    // DB 가드는 XML 숫자 참조(&#46; 등)를 풀어 읽는다. 가릴 호스트도 푼 글에서 모은다.
    const oracleHosts = [text, decodeCharacterReferences(text)].flatMap((source) =>
      [
        ...[...source.matchAll(/jdbc:[^"'<>\s]*?@(?:\/\/)?([A-Za-z0-9._-]+)/gi)].map((match) => match[1]!),
        ...[...source.matchAll(/\(\s*HOST\s*=\s*([A-Za-z0-9._-]+)\s*\)/gi)].map((match) => match[1]!),
      ].filter((host) => !LOCAL_HOST.test(host)),
    );
    const mssqlHosts = xmlTextSegments(text).flatMap((segment) =>
      [segment, decodeCharacterReferences(segment)].flatMap((source) => mssqlHostsIn(source)),
    );
    return [...oracleHosts, ...mssqlHosts];
  });
}

function decodeCharacterReferences(text: string): string {
  return text.replace(/&#x([0-9a-f]{1,6});|&#([0-9]{1,7});/gi, (whole, hex: string | undefined, dec: string | undefined) => {
    const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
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
