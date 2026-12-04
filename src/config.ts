import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OtrError } from "./errors.ts";

export interface AllowedDevDatabase {
  name: string;
  type: "oracle";
  host: string;
  port: number;
  sid: string;
}

export interface Config {
  tomcatHome: string;
  jdk8Home: string;
  gradleJdkHome: string;
  websquareHome: string;
  allowedDevDatabases: AllowedDevDatabase[];
}

export function otrHome(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.OTR_HOME || path.join(os.homedir(), ".orca-tomcat-runner"));
}

export function javaExe(jdkHome: string): string {
  return path.join(jdkHome, "bin", "java.exe");
}

function invalid(key: string, reason: string): never {
  throw new OtrError("CONFIG_INVALID", `config.json의 ${key}: ${reason}`, { key });
}

function toolHome(raw: Record<string, unknown>, key: string, requiredFiles: string[]): string {
  const value = raw[key];
  if (typeof value !== "string" || !path.isAbsolute(value)) return invalid(key, "절대 경로가 필요합니다.");
  for (const file of requiredFiles) {
    if (!fs.existsSync(path.join(value, file))) invalid(key, `${file} 파일을 찾을 수 없습니다.`);
  }
  return path.normalize(value);
}

function parseDatabase(value: unknown, index: number): AllowedDevDatabase {
  const key = `allowedDevDatabases[${index}]`;
  const entry = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const { name, type, host, port, sid } = entry;
  if (typeof name !== "string") return invalid(`${key}.name`, "문자열이 필요합니다.");
  if (type !== "oracle") return invalid(`${key}.type`, "oracle만 지원합니다.");
  if (typeof host !== "string" || !/^[A-Za-z0-9._-]+$/.test(host)) return invalid(`${key}.host`, "호스트 형식이 아닙니다.");
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    return invalid(`${key}.port`, "1~65535 정수가 필요합니다.");
  }
  if (typeof sid !== "string" || !/^[A-Za-z0-9_$#]+$/.test(sid)) return invalid(`${key}.sid`, "SID 형식이 아닙니다.");
  return { name, type, host, port, sid };
}

/** 설정이 깨졌어도 출력에서 호스트를 가릴 수 있게, 검증하지 않고 읽히는 만큼만 모은다. */
export function configuredHosts(home: string): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8").replace(/^\uFEFF/, "")) as {
      allowedDevDatabases?: ({ host?: unknown } | null)[];
    };
    return (raw.allowedDevDatabases ?? []).flatMap((entry) => {
      const host = entry?.host;
      return typeof host === "string" && host !== "" ? [host] : [];
    });
  } catch {
    return [];
  }
}

export function loadConfig(home: string): Config {
  const file = path.join(home, "config.json");
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new OtrError("CONFIG_MISSING", "config.json이 없습니다. README의 설정 예시를 보고 만드세요.", { path: file });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    // JSON.parse 오류 문구에는 원문 일부(호스트)가 섞일 수 있어 옮기지 않는다.
    return invalid("(전체)", "JSON으로 읽을 수 없습니다.");
  }
  if (typeof parsed !== "object" || parsed === null) return invalid("(전체)", "객체가 필요합니다.");
  const raw = parsed as Record<string, unknown>;
  if (raw.schemaVersion !== 1) return invalid("schemaVersion", "1만 지원합니다.");
  if (!Array.isArray(raw.allowedDevDatabases) || raw.allowedDevDatabases.length === 0) {
    return invalid("allowedDevDatabases", "하나 이상 필요합니다.");
  }
  return {
    tomcatHome: toolHome(raw, "tomcatHome", ["bin/bootstrap.jar", "bin/tomcat-juli.jar"]),
    jdk8Home: toolHome(raw, "jdk8Home", ["bin/java.exe"]),
    gradleJdkHome: toolHome(raw, "gradleJdkHome", ["bin/java.exe"]),
    websquareHome: toolHome(raw, "websquareHome", ["config/websquare.xml"]),
    allowedDevDatabases: raw.allowedDevDatabases.map(parseDatabase),
  };
}
