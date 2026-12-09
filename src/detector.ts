import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isErpType, type ErpType, type KnownErpType } from "../plugin/src/contract.ts";
import { OtrError } from "./errors.ts";

export interface Workspace {
  id: string;
  /** 디스크의 실제 대소문자를 따르는 경로. Tomcat docBase가 대소문자를 검사한다. */
  path: string;
  erpType: ErpType;
}

/** erp-dcode는 S-Framework 1.0(절대 경로 설정·log4j)이라 다음 단계에서 지원한다. */
const KNOWN_ERPS: ReadonlySet<string> = new Set<KnownErpType>(["erp-gg", "erp-ggfac", "erp-dcode"]);
const REQUIRED_FILES = ["src/main/webapp/WEB-INF/web.xml", "gradle/wrapper/gradle-wrapper.jar"];

export function canonicalPath(dir: string): string {
  const resolved = path.resolve(dir);
  return fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved;
}

export function workspaceId(dir: string): string {
  const key = canonicalPath(dir).replaceAll("\\", "/").toLowerCase();
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

function rootProjectName(dir: string): string | null {
  const file = path.join(dir, "settings.gradle");
  if (!fs.existsSync(file)) return null;
  return /^\s*rootProject\.name\s*=\s*['"]([^'"]+)['"]/m.exec(fs.readFileSync(file, "utf8"))?.[1] ?? null;
}

export function detectWorkspace(dir: string): Workspace {
  const workspacePath = canonicalPath(dir);
  const name = rootProjectName(workspacePath);
  const missing = REQUIRED_FILES.filter((file) => !fs.existsSync(path.join(workspacePath, file)));
  if (name === null || !KNOWN_ERPS.has(name) || missing.length > 0) {
    throw new OtrError("UNSUPPORTED_WORKSPACE", "지원하는 ERP 워크트리가 아닙니다.", { path: workspacePath });
  }
  if (!isErpType(name)) {
    throw new OtrError("UNSUPPORTED_YET", `${name}은(는) 아직 지원하지 않습니다(다음 단계에서 지원). 지금은 erp-gg, erp-ggfac만 기동합니다.`, {
      path: workspacePath,
      detected: name,
    });
  }
  return { id: workspaceId(workspacePath), path: workspacePath, erpType: name };
}
