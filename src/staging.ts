import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DCODE_SFW_PATH_VARIABLES,
  type DcodeSfwPathVariable,
  type KnownErpType,
  type RenderItem,
} from "../plugin/src/contract.ts";
import type { VerifiedSfwConf } from "./db-guard.ts";
import { errorMessage, OtrError } from "./errors.ts";
import { resolveUnlinkedPath, forceRealDirectory, removeLinksIn } from "./managed-path.ts";
import { renameWithRetry } from "./state.ts";
import {
  decodeXml,
  escapeXmlAttribute,
  escapeXmlText,
  normalizeAsciiXmlDeclaration,
  tokenizeXml,
  wrapXmlCdata,
  type XmlAttribute,
  type XmlToken,
} from "./xml.ts";

export interface SyncResult {
  copied: number;
  skipped: number;
  removed: number;
}

/**
 * source: 원본과 항상 같게 맞추고, 원본에 없으면 지운다.
 * seed:   앱이 기동 중에 쓰는 곳. 원본이 더 새로울 때만 덮어쓰고 지우지 않는다.
 * ignore: 이 동기화가 관리하지 않는다.
 */
type Policy = "source" | "seed" | "ignore";

const SEED_DIRECTORIES = ["upload", "doc", "ui/js/language", "web-inf/xfw", "web-inf/log"];
const IGNORED = ["web-inf/classes", "web-inf/lib", "web-inf/config/sfw_conf.xml"];
const NEVER_DEPLOYED = new Set(["meta-inf/context.xml"]);
const SERVLET_API = "servlet-api-2.4.jar";
const MTIME_TOLERANCE_MS = 2;

function isWithin(rel: string, directory: string): boolean {
  return rel === directory || rel.startsWith(`${directory}/`);
}

function policyOf(relative: string, erpType?: KnownErpType): Policy {
  const rel = relative.replaceAll("\\", "/").toLowerCase();
  if (erpType === "erp-dcode" && rel === "web-inf/web.xml") return "ignore";
  if (/^\.otr-[^/]*\.txt$/.test(rel) || IGNORED.some((directory) => isWithin(rel, directory))) return "ignore";
  if (isWithin(rel, "doc/template")) return "source";
  return SEED_DIRECTORIES.some((directory) => isWithin(rel, directory)) ? "seed" : "source";
}

function copyPreservingMtime(source: string, target: string, stat: fs.Stats): void {
  fs.copyFileSync(source, target);
  fs.utimesSync(target, stat.atimeMs / 1000, stat.mtimeMs / 1000);
}

function replaceFile(target: string, fill: (partial: string) => void): void {
  const partial = path.join(path.dirname(target), `.otr-${randomUUID()}.part`);
  fs.closeSync(fs.openSync(partial, "wx"));
  try {
    fill(partial);
    renameWithRetry(partial, target);
  } catch (error) {
    fs.rmSync(partial, { force: true });
    throw error;
  }
}

/** seed는 mtime이 원본보다 새로우면 앱이 쓴 것으로 보므로, 중단된 복사본이 남지 않게 이름을 바꿔 넣는다. */
function copySeed(source: string, target: string, stat: fs.Stats): void {
  replaceFile(target, (partial) => copyPreservingMtime(source, partial, stat));
}

function listDirectory(directory: string): Map<string, fs.Dirent> {
  const entries = fs.existsSync(directory) ? fs.readdirSync(directory, { withFileTypes: true }) : [];
  return new Map(entries.map((entry) => [entry.name.toLowerCase(), entry]));
}

function rejectLink(entry: fs.Dirent): void {
  if (!entry.isFile() && !entry.isDirectory()) {
    throw new OtrError("STAGING_FAILED", "원본 안의 링크는 배포하지 않습니다.", {
      path: path.join(entry.parentPath, entry.name),
    });
  }
}

/** 하위 링크를 그대로 복제하면 복사본에 쓸 때 원본이 바뀌므로 링크를 만나면 거부한다. */
function copyTree(source: string, target: string): void {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of listDirectory(source).values()) {
    rejectLink(entry);
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else copyPreservingMtime(from, to, fs.statSync(from));
  }
}

function childPath(rel: string, name: string): string {
  return rel === "" ? name : `${rel}/${name}`;
}

function removeOrphan(
  target: string,
  rel: string,
  entry: fs.Dirent,
  result: SyncResult,
  erpType?: KnownErpType,
): void {
  if (policyOf(rel, erpType) === "ignore") return;
  if (entry.isDirectory()) {
    for (const [name, child] of listDirectory(target)) {
      removeOrphan(path.join(target, child.name), childPath(rel, name), child, result, erpType);
    }
    if (policyOf(rel, erpType) === "source" && fs.readdirSync(target).length === 0) fs.rmdirSync(target);
    return;
  }
  if (policyOf(rel, erpType) === "seed" && !entry.isSymbolicLink()) return;
  fs.rmSync(target);
  result.removed++;
}

function syncDirectory(
  source: string,
  target: string,
  rel: string,
  result: SyncResult,
  erpType?: KnownErpType,
): void {
  fs.mkdirSync(target, { recursive: true });
  const sourceEntries = listDirectory(source);
  const targetEntries = listDirectory(target);
  for (const rejected of [...sourceEntries.keys()]) {
    const childRel = childPath(rel, rejected);
    if (NEVER_DEPLOYED.has(childRel) || policyOf(childRel, erpType) === "ignore") sourceEntries.delete(rejected);
  }

  for (const [name, entry] of targetEntries) {
    const childRel = childPath(rel, name);
    const targetPath = path.join(target, entry.name);
    const sourceEntry = sourceEntries.get(name);
    if (entry.isSymbolicLink() && policyOf(childRel, erpType) !== "ignore") fs.rmSync(targetPath);
    else if (sourceEntry === undefined) removeOrphan(targetPath, childRel, entry, result, erpType);
    else if (sourceEntry.isDirectory() !== entry.isDirectory()) fs.rmSync(targetPath, { recursive: true });
  }

  for (const [name, entry] of sourceEntries) {
    const childRel = childPath(rel, name);
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    rejectLink(entry);
    if (entry.isDirectory()) {
      syncDirectory(sourcePath, targetPath, childRel, result, erpType);
      continue;
    }
    const sourceStat = fs.statSync(sourcePath);
    const targetStat = fs.statSync(targetPath, { throwIfNoEntry: false });
    const newerBy = targetStat === undefined ? Infinity : sourceStat.mtimeMs - targetStat.mtimeMs;
    const isSeed = policyOf(childRel, erpType) === "seed";
    const upToDate =
      targetStat !== undefined &&
      (isSeed
        ? newerBy <= MTIME_TOLERANCE_MS
        : Math.abs(newerBy) <= MTIME_TOLERANCE_MS && sourceStat.size === targetStat.size);
    if (upToDate) {
      result.skipped++;
      continue;
    }
    (isSeed ? copySeed : copyPreservingMtime)(sourcePath, targetPath, sourceStat);
    result.copied++;
  }
}

function stagingStep<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof OtrError) throw error;
    throw new OtrError("STAGING_FAILED", `배포 파일을 만들지 못했습니다: ${errorMessage(error)}`);
  }
}

function writeManagedFile(directory: string, filename: string, bytes: Uint8Array): SyncResult {
  const target = path.join(directory, filename);
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (existing?.isFile() && fs.readFileSync(target).equals(bytes)) return { copied: 0, skipped: 1, removed: 0 };
  if (existing !== undefined && !existing.isFile()) fs.rmSync(target, { recursive: true });
  replaceFile(target, (partial) => fs.writeFileSync(partial, bytes));
  return { copied: 1, skipped: 0, removed: 0 };
}

/** 화면·JSP·쿼리 등 webapp 파일만 맞춘다. 실행 중인 JVM이 잡고 있는 클래스와 jar는 바꾸지 않는다. */
export function syncWebapp(workspacePath: string, appDir: string, erpType?: KnownErpType): SyncResult {
  return stagingStep(() => {
    const result: SyncResult = { copied: 0, skipped: 0, removed: 0 };
    const source = resolveUnlinkedPath(workspacePath, "src", "main", "webapp");
    forceRealDirectory(path.dirname(appDir), path.basename(appDir));
    syncDirectory(source, appDir, "", result, erpType);
    return result;
  });
}

export function deploySfwConf(appDir: string, { bytes }: VerifiedSfwConf): SyncResult {
  return stagingStep(() => {
    const directory = forceRealDirectory(path.dirname(appDir), path.basename(appDir), "WEB-INF", "config");
    return writeManagedFile(directory, "sfw_conf.xml", bytes);
  });
}

interface XmlElement {
  name: string;
  attributes: XmlAttribute[];
  selfClosing: boolean;
  start: number;
  openEnd: number;
  closeStart: number;
  end: number;
  children: XmlElement[];
  text: string;
}

function parseXmlTree(tokens: XmlToken[]): XmlElement {
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;
  for (const token of tokens) {
    if (token.kind === "start") {
      const element: XmlElement = {
        name: token.name,
        attributes: token.attributes,
        selfClosing: token.selfClosing,
        start: token.start,
        openEnd: token.end,
        closeStart: token.end,
        end: token.end,
        children: [],
        text: "",
      };
      if (stack.length > 0) stack[stack.length - 1]!.children.push(element);
      else root = element;
      if (!token.selfClosing) stack.push(element);
    } else if (token.kind === "end") {
      const closed = stack.pop()!;
      closed.closeStart = token.start;
      closed.end = token.end;
    } else if (stack.length > 0) {
      stack[stack.length - 1]!.text += token.text;
    }
  }
  return root!;
}

interface TextReplacement {
  start: number;
  end: number;
  value: string;
}

function replaceElementBody(text: string, element: XmlElement, body: string): TextReplacement {
  if (!element.selfClosing) return { start: element.openEnd, end: element.closeStart, value: body };
  const open = text.slice(element.start, element.end - 2).trimEnd();
  return { start: element.start, end: element.end, value: `${open}>${body}</${element.name}>` };
}

function applyReplacements(text: string, replacements: TextReplacement[]): Buffer {
  const ordered = [...replacements].sort((left, right) => left.start - right.start);
  let cursor = 0;
  let output = "";
  for (const replacement of ordered) {
    output += text.slice(cursor, replacement.start) + replacement.value;
    cursor = replacement.end;
  }
  output += text.slice(cursor);
  return Buffer.from(normalizeAsciiXmlDeclaration(output), "utf8");
}

function toPosixAppDir(appDir: string): string {
  return appDir.replaceAll("\\", "/").replace(/\/+$/, "");
}

export function renderDcodeWebXml(original: Uint8Array, appDir: string): Buffer {
  const text = decodeXml(original);
  const root = parseXmlTree(tokenizeXml(text));
  const targets: XmlElement[] = [];
  const filters = root.name === "web-app" ? root.children.filter((child) => child.name === "filter") : [];
  for (const filter of filters) {
    const isFrameworkFilter = filter.children.some(
      (child) =>
        child.name === "filter-class" &&
        child.children.length === 0 &&
        child.text.trim() === "com.sfw.context.FrameworkFilter",
    );
    if (!isFrameworkFilter) continue;
    for (const initParam of filter.children) {
      if (initParam.name !== "init-param") continue;
      const isConfig = initParam.children.some(
        (child) => child.name === "param-name" && child.children.length === 0 && child.text.trim() === "config",
      );
      if (!isConfig) continue;
      for (const child of initParam.children) {
        if (child.name === "param-value") targets.push(child);
      }
    }
  }
  if (targets.length !== 1) {
    const item: RenderItem = "FrameworkFilter.config";
    const message =
      targets.length === 0
        ? "WEB-INF/web.xml에서 FrameworkFilter의 config 설정을 찾지 못했습니다."
        : "WEB-INF/web.xml에 FrameworkFilter의 config 설정이 둘 이상 있습니다.";
    throw new OtrError("RENDER_FAILED", message, {
      file: "WEB-INF/web.xml",
      items: [item],
      ...(targets.length === 0 ? { missing: [item] } : { duplicated: [item] }),
    });
  }
  const appPosix = toPosixAppDir(appDir);
  return applyReplacements(text, [replaceElementBody(text, targets[0]!, escapeXmlText(`${appPosix}/WEB-INF/`))]);
}

/** S-Framework 1.0 SFWEngin은 각 variable의 getLastChild().getTextContent()만 읽으므로 ]]> 포함 경로는 분할 CDATA 대신 단일 텍스트 노드로 쓴다. */
function serializeSfwVariable(value: string): string {
  return value.includes("]]>") ? escapeXmlText(value) : wrapXmlCdata(value);
}

export function renderDcodeSfwConf(original: Uint8Array, appDir: string): Buffer {
  const text = decodeXml(original);
  const root = parseXmlTree(tokenizeXml(text));
  const matches = new Map<DcodeSfwPathVariable, XmlElement[]>(DCODE_SFW_PATH_VARIABLES.map((name) => [name, []]));
  const variablesBlocks = root.name === "config" ? root.children.filter((child) => child.name === "variables") : [];
  for (const variables of variablesBlocks) {
    for (const child of variables.children) {
      if (child.name !== "variable") continue;
      const id = child.attributes.find((attribute) => attribute.name === "id")?.value as DcodeSfwPathVariable | undefined;
      if (id !== undefined && matches.has(id)) matches.get(id)!.push(child);
    }
  }
  const missing: RenderItem[] = [];
  const duplicated: RenderItem[] = [];
  for (const name of DCODE_SFW_PATH_VARIABLES) {
    const count = matches.get(name)!.length;
    if (count === 0) missing.push(name);
    else if (count >= 2) duplicated.push(name);
  }
  if (missing.length > 0 || duplicated.length > 0) {
    const items: RenderItem[] = [...missing, ...duplicated];
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`없음: ${missing.join(", ")}`);
    if (duplicated.length > 0) parts.push(`중복: ${duplicated.join(", ")}`);
    throw new OtrError("RENDER_FAILED", `WEB-INF/config/sfw_conf.xml의 경로 변수를 치환하지 못했습니다 (${parts.join("; ")}).`, {
      file: "WEB-INF/config/sfw_conf.xml",
      items,
      ...(missing.length > 0 ? { missing } : {}),
      ...(duplicated.length > 0 ? { duplicated } : {}),
    });
  }
  const appPosix = toPosixAppDir(appDir);
  const values: Record<DcodeSfwPathVariable, string> = {
    WORK_DIR: `${appPosix}/WEB-INF/xfw/`,
    SERVER_DIR: appPosix,
    SERVER_DOC_DIR: appPosix,
    ATTCH_DIR: appPosix,
    REPORT_DIR: `${appPosix}/report/`,
    UPLOAD_DIR: `${appPosix}/upload/`,
  };
  const replacements = DCODE_SFW_PATH_VARIABLES.map((name) =>
    replaceElementBody(text, matches.get(name)![0]!, serializeSfwVariable(values[name])),
  );
  return applyReplacements(text, replacements);
}

function readDcodeWebXml(workspacePath: string): Buffer {
  const file = resolveUnlinkedPath(workspacePath, "src", "main", "webapp", "WEB-INF", "web.xml");
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
    const item: RenderItem = "FrameworkFilter.config";
    throw new OtrError(
      "RENDER_FAILED",
      "WEB-INF/web.xml 파일이 없어 FrameworkFilter의 config 설정을 치환할 수 없습니다.",
      { file: "WEB-INF/web.xml", items: [item], missing: [item] },
    );
  }
  return fs.readFileSync(file);
}

export function prepareDcodeConfigs(
  workspacePath: string,
  sfwConf: VerifiedSfwConf,
  appDir: string,
): { webXml: Buffer; sfwConf: Buffer } {
  return {
    webXml: renderDcodeWebXml(readDcodeWebXml(workspacePath), appDir),
    sfwConf: renderDcodeSfwConf(sfwConf.bytes, appDir),
  };
}

export function deployDcodeWebXml(workspacePath: string, appDir: string, rendered?: Uint8Array): SyncResult {
  return stagingStep(() => {
    const bytes = rendered ?? renderDcodeWebXml(readDcodeWebXml(workspacePath), appDir);
    const directory = forceRealDirectory(path.dirname(appDir), path.basename(appDir), "WEB-INF");
    return writeManagedFile(directory, "web.xml", bytes);
  });
}

export function deployDcodeSfwConf(appDir: string, verified: VerifiedSfwConf): SyncResult {
  return stagingStep(() => {
    const bytes = renderDcodeSfwConf(verified.bytes, appDir);
    const directory = forceRealDirectory(path.dirname(appDir), path.basename(appDir), "WEB-INF", "config");
    return writeManagedFile(directory, "sfw_conf.xml", bytes);
  });
}

export function syncLibs(workspacePath: string, appDir: string): SyncResult {
  return stagingStep(() => {
    const result: SyncResult = { copied: 0, skipped: 0, removed: 0 };
    const sources = [
      resolveUnlinkedPath(workspacePath, "src", "main", "webapp", "WEB-INF", "lib"),
      resolveUnlinkedPath(workspacePath, "libs"),
    ];
    const jars = new Map<string, string>();
    for (const directory of sources) {
      for (const [name, entry] of listDirectory(directory)) {
        if (!name.endsWith(".jar") || name === SERVLET_API) continue;
        rejectLink(entry);
        jars.set(name, path.join(directory, entry.name));
      }
    }
    const target = forceRealDirectory(path.dirname(appDir), path.basename(appDir), "WEB-INF", "lib");
    for (const [name, entry] of listDirectory(target)) {
      if (jars.has(name) && entry.isFile()) continue;
      fs.rmSync(path.join(target, entry.name), { recursive: true });
      result.removed++;
    }
    for (const source of jars.values()) {
      const targetPath = path.join(target, path.basename(source));
      const sourceStat = fs.statSync(source);
      const targetStat = fs.statSync(targetPath, { throwIfNoEntry: false });
      if (
        targetStat !== undefined &&
        targetStat.size === sourceStat.size &&
        Math.abs(targetStat.mtimeMs - sourceStat.mtimeMs) <= MTIME_TOLERANCE_MS
      ) {
        result.skipped++;
        continue;
      }
      copyPreservingMtime(source, targetPath, sourceStat);
      result.copied++;
    }
    return result;
  });
}

/** 삭제·이름 변경된 클래스와 낡은 JSP 캐시가 남지 않게 매 기동마다 새로 채운다. */
export function replaceClasses(workspacePath: string, appDir: string, workDir: string): void {
  const classes = resolveUnlinkedPath(workspacePath, "build", "classes", "java", "main");
  const resources = resolveUnlinkedPath(workspacePath, "build", "resources", "main");
  if (!fs.existsSync(classes)) {
    throw new OtrError("BUILD_OUTPUT_MISSING", "build/classes/java/main이 없습니다. --no-build 없이 다시 시작하세요.");
  }
  stagingStep(() => {
    const webInf = forceRealDirectory(path.dirname(appDir), path.basename(appDir), "WEB-INF");
    const target = path.join(webInf, "classes");
    fs.rmSync(target, { recursive: true, force: true });
    for (const source of [classes, resources]) {
      if (fs.existsSync(source)) copyTree(source, target);
    }
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.mkdirSync(workDir, { recursive: true });
  });
}

export function renderWebsquareXml(original: Uint8Array, uploadDir: string): Buffer {
  const text = decodeXml(original);
  const values = tokenizeXml(text)
    .filter((token) => token.kind === "start")
    .filter((token) => token.name === "baseDir")
    .map((token) => token.attributes.find((attribute) => attribute.name === "value"));
  const [value] = values;
  if (values.length !== 1 || value === undefined) {
    throw new OtrError("RENDER_FAILED", "websquare.xml에서 활성 baseDir를 정확히 하나 찾지 못했습니다.");
  }
  return Buffer.from(text.slice(0, value.rawValueStart) + escapeXmlAttribute(uploadDir) + text.slice(value.rawValueEnd));
}

/** 인스턴스끼리 로그와 잠금 파일이 섞이지 않도록 WEBSQUARE_HOME을 인스턴스마다 둔다. */
export function stageWebsquareHome(sourceHome: string, targetHome: string, uploadDir: string): void {
  stagingStep(() => {
    const instanceDir = path.dirname(targetHome);
    const sources = ["config", "license"].map((directory) => resolveUnlinkedPath(sourceHome, directory));
    forceRealDirectory(instanceDir, path.basename(targetHome));
    removeLinksIn(instanceDir, targetHome);
    for (const source of sources) {
      const target = path.join(targetHome, path.basename(source));
      fs.rmSync(target, { recursive: true, force: true });
      if (fs.existsSync(source)) copyTree(source, target);
    }
    const config = path.join(targetHome, "config", "websquare.xml");
    fs.writeFileSync(config, renderWebsquareXml(fs.readFileSync(config), uploadDir + path.sep));
    const appDir = path.dirname(uploadDir);
    forceRealDirectory(path.dirname(appDir), path.basename(appDir), path.basename(uploadDir));
  });
}
