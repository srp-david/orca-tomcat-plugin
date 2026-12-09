import { PROJECTS, isProject, type Project } from "./projects.ts";
import {
  composeProd,
  inlinePasswordLine,
  parseProdSetting,
  prodFieldProblem,
  prodTargets,
  targetOf,
  type ProdEntry,
  type ProdField,
} from "./settings-format.ts";

/**
 * 팀원에게 나눠 줄 설정 파일(운영 DB 접속만). node 모듈을 쓰지 않아 패널(내보내기·미리보기)과 worker(저장 전 재검사)가 함께 쓴다.
 * 운영 비밀번호와 경로 4개는 넣지 않는다. 비밀번호는 각자 보관함에, 경로는 PC마다 다르다.
 */
export const SETTINGS_FILE_FORMAT = "orca-tomcat-runner.settings";
export const SETTINGS_FILE_VERSION = 1;
/** 붙여넣은 내용은 신뢰하지 않는다. 이보다 크면(UTF-8 바이트) 읽지 않는다. */
export const IMPORT_LIMIT_BYTES = 64 * 1024;

/** 항목의 칸(이 순서로 검사한다)과 오류 문구에 쓰는 이름 */
const FIELD_NAMES = new Map<ProdField, string>([
  ["name", "JNDI 이름"],
  ["host", "호스트"],
  ["port", "포트"],
  ["sid", "SID"],
  ["username", "계정"],
]);
const ENTRY_FIELDS: readonly ProdField[] = [...FIELD_NAMES.keys()];
const SECRET_KEY = /password|passwd|passphrase|pwd|secret|token|credential|비밀번호|암호/i;
const SECRET_WORD = /(^|[^a-z])pw([^a-z]|$)/i;
const NO_PASSWORDS = "비밀번호는 파일에 넣지 않습니다. 각자 설정 탭에서 입력하세요.";

export type ExportFile = { json: string | null; notes: string[] };

/** 저장된 운영 접속 글로 내보낼 파일을 만든다. 빈 프로젝트·형식이 틀린 프로젝트는 빼고 그 이유를 notes에 담는다. 남는 것이 없으면 json이 null이다. */
export function buildExport(prodTexts: Partial<Record<Project, string>>): ExportFile {
  const projects: Partial<Record<Project, { prodDatabases: ProdEntry[] }>> = {};
  const notes: string[] = [];
  for (const project of PROJECTS) {
    const text = prodTexts[project];
    if (text === undefined) continue;
    const parsed = parseProdSetting(text);
    if (parsed.error !== null) notes.push(`${project} 운영 DB 접속 ${parsed.error} 이 프로젝트는 내보내지 않았습니다.`);
    else if (parsed.entries.length === 0) notes.push(`${project}은(는) 운영 DB 접속이 없어 파일에서 뺐습니다.`);
    else projects[project] = { prodDatabases: parsed.entries.map(({ name, host, port, sid, username }) => ({ name, host, port, sid, username })) };
  }
  if (Object.keys(projects).length === 0) return { json: null, notes: [...notes, "내보낼 운영 DB 접속이 없어 파일을 만들지 않았습니다."] };
  const file = { format: SETTINGS_FILE_FORMAT, version: SETTINGS_FILE_VERSION, projects };
  return { json: `${JSON.stringify(file, null, 2)}\n`, notes };
}

/** 가져올 한 프로젝트. text는 그 프로젝트 운영 접속 칸에 쓸 글이다. */
export type ImportedProject = { project: Project; entries: ProdEntry[]; text: string };
export type ParsedImport = { ok: true; projects: ImportedProject[] } | { ok: false; error: string };

type Path = readonly (string | number)[];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** 오류 문구에 싣는 이름(알 수 없는 프로젝트·필드). 40자까지만, 제어 문자는 빼고 보인다. */
const clip = (key: string): string => {
  const plain = key.replace(/[\u0000-\u001f\u007f]/g, "?");
  return plain.length > 40 ? `${plain.slice(0, 40)}…` : plain;
};

/** 오류가 난 자리. 프로젝트 이름·칸 이름을 앞에 두고, 항목은 번호로만 보인다. */
function where(path: Path): string {
  const [top, project, list, index, ...rest] = path;
  if (top === undefined) return "파일 맨 위";
  if (project === undefined) return String(top);
  const head = top === "projects" ? clip(String(project)) : [top, project].map(String).join(".");
  if (list === undefined) return head;
  const listed = list === "prodDatabases" ? `${head} 운영 DB 접속` : `${head} ${clip(String(list))}`;
  if (index === undefined) return listed;
  const item = typeof index === "number" ? `${listed} ${index + 1}번째 항목` : `${listed} ${clip(String(index))}`;
  return [item, ...rest.map((part) => clip(String(part)))].join(" ");
}

/** 비밀번호처럼 보이는 필드 이름을 어느 깊이에서든 찾는다. 값은 보지 않고 싣지도 않는다. */
function secretKey(value: unknown, path: Path): string | null {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = secretKey(item, [...path, index]);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY.test(key) || SECRET_WORD.test(key)) return `${where(path)}: 비밀번호처럼 보이는 필드(${clip(key)})가 있어 읽지 않았습니다. ${NO_PASSWORDS}`;
    const found = secretKey(item, [...path, key]);
    if (found !== null) return found;
  }
  return null;
}

function unknownKey(record: Record<string, unknown>, allowed: readonly string[], path: Path): string | null {
  const extra = Object.keys(record).find((key) => !allowed.includes(key));
  return extra === undefined ? null : `${where(path)}: 알 수 없는 필드(${clip(extra)})가 있습니다.`;
}

function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** 항목 하나를 기존 운영 줄 규칙으로 검사한다. 맞으면 그 항목, 틀리면 오류 문구다. */
function readEntry(item: unknown, path: Path): ProdEntry | string {
  const at = where(path);
  if (!isRecord(item)) return `${at}이 객체가 아닙니다.`;
  const unknown = unknownKey(item, ENTRY_FIELDS, path);
  if (unknown !== null) return unknown;
  for (const field of ENTRY_FIELDS) {
    const label = `${FIELD_NAMES.get(field)}(${field})`;
    if (!(field in item)) return `${at}에 ${label} 칸이 없습니다.`;
    if (field === "port" ? typeof item[field] !== "number" : typeof item[field] !== "string") {
      return field === "port" ? `${at}의 ${label}는 정수여야 합니다.` : `${at}의 ${label}은(는) 문자열이어야 합니다.`;
    }
  }
  const entry = item as ProdEntry;
  // 기존 줄 검사로 거른다: 칸에 끼워 넣은 `|` 뒤 값은 예전 형식 비밀번호로 본다.
  if (inlinePasswordLine(composeLines([entry])) !== null) return `${at}: 비밀번호처럼 보이는 값(| 뒤 값)이 있어 읽지 않았습니다. ${NO_PASSWORDS}`;
  const bad = prodFieldProblem(entry);
  if (bad !== null) return `${at}의 ${FIELD_NAMES.get(bad)}(${bad}) 형식이 틀렸습니다.`;
  return { name: entry.name, host: entry.host, port: entry.port, sid: entry.sid, username: entry.username };
}

const composeLines = (entries: readonly ProdEntry[]) => composeProd(entries.map((entry, index) => ({ ...entry, password: null, line: index + 1 })), () => null);

function readProject(project: Project, value: unknown): ImportedProject | string {
  const path = ["projects", project];
  if (!isRecord(value) || !Array.isArray(value.prodDatabases)) return `${project}: prodDatabases 목록이 없습니다.`;
  const unknown = unknownKey(value, ["prodDatabases"], path);
  if (unknown !== null) return unknown;
  if (value.prodDatabases.length === 0) return `${project} 운영 DB 접속이 비어 있습니다. 운영 접속이 없는 프로젝트는 파일에 넣지 않습니다.`;
  const entries: ProdEntry[] = [];
  for (const [index, item] of value.prodDatabases.entries()) {
    const entry = readEntry(item, [...path, "prodDatabases", index]);
    if (typeof entry === "string") return entry;
    const first = entries.findIndex(({ name }) => name === entry.name);
    if (first >= 0) return `${project} 운영 DB 접속 ${first + 1}번째 항목과 ${index + 1}번째 항목의 JNDI 이름이 같습니다.`;
    entries.push(entry);
  }
  return { project, entries, text: composeLines(entries) };
}

/**
 * 붙여넣은 설정 파일 내용을 검사한다. 오류 문구에는 자리(프로젝트·칸 이름·항목 번호)만 싣고 값 원문은 싣지 않는다.
 * 검사 순서: 크기 → JSON → 비밀번호처럼 보이는 필드(어느 깊이든) → 모양·format·version → 프로젝트 → 항목.
 */
export function parseImport(raw: string): ParsedImport {
  const fail = (error: string): ParsedImport => ({ ok: false, error });
  if (raw.length > IMPORT_LIMIT_BYTES || utf8Bytes(raw) > IMPORT_LIMIT_BYTES) return fail("붙여넣은 내용이 64 KiB를 넘어 읽지 않았습니다. 내보낸 파일의 내용만 붙여넣으세요.");
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    // 파서 문구는 내용 일부를 담을 수 있어 싣지 않는다.
    return fail("붙여넣은 내용이 JSON 형식이 아닙니다. 내보낸 파일의 내용을 그대로 붙여넣으세요.");
  }
  const secret = secretKey(data, []);
  if (secret !== null) return fail(secret);
  if (!isRecord(data)) return fail("파일 맨 위가 JSON 객체가 아닙니다. 내보낸 파일의 내용을 그대로 붙여넣으세요.");
  if (data.format !== SETTINGS_FILE_FORMAT) return fail(`format이 ${SETTINGS_FILE_FORMAT}가 아닙니다. Tomcat Runner 설정 탭에서 내보낸 파일인지 확인하세요.`);
  if (data.version !== SETTINGS_FILE_VERSION) return fail(`지원하지 않는 version입니다. 이 플러그인은 version ${SETTINGS_FILE_VERSION} 파일만 읽습니다.`);
  const unknown = unknownKey(data, ["format", "version", "projects"], []);
  if (unknown !== null) return fail(unknown);
  if (!isRecord(data.projects)) return fail("projects가 없거나 객체가 아닙니다.");
  const names = Object.keys(data.projects);
  const stranger = names.find((name) => !isProject(name));
  if (stranger !== undefined) return fail(`알 수 없는 프로젝트(${clip(stranger)})입니다. ${PROJECTS.join("·")}만 가져올 수 있습니다.`);
  if (names.length === 0) return fail("projects에 가져올 프로젝트가 없습니다.");
  const projects: ImportedProject[] = [];
  for (const project of PROJECTS) {
    if (!(project in data.projects)) continue;
    const read = readProject(project, data.projects[project]);
    if (typeof read === "string") return fail(read);
    projects.push(read);
  }
  return { ok: true, projects };
}

export type ImportChange = "added" | "changed" | "same" | "removed";
/** dropsPassword: 저장하면 보관함에 저장된 그 이름의 비밀번호가 지워진다(접속 대상이 바뀌거나 목록에서 빠짐). */
export type ImportRow = { name: string; change: ImportChange; dropsPassword: boolean };

/**
 * 지금 운영 접속 글과 가져올 목록의 차이. 가져오면 목록 전체를 바꾸므로 지금만 있는 이름은 지워진다.
 * 같은지는 보관함이 비밀번호를 묶는 접속 대상(targetOf)으로 본다. saved는 보관함에 비밀번호가 있는 이름이다.
 */
export function diffImport(current: string, incoming: readonly ProdEntry[], saved: ReadonlySet<string>): ImportRow[] {
  const before = prodTargets(current);
  const names = new Set(incoming.map(({ name }) => name));
  const rows = incoming.map(({ name, ...rest }): ImportRow => {
    const target = before.get(name);
    const change: ImportChange = target === undefined ? "added" : target === targetOf(rest) ? "same" : "changed";
    return { name, change, dropsPassword: change === "changed" && saved.has(name) };
  });
  const removed = [...before.keys()].filter((name) => !names.has(name)).map((name): ImportRow => ({ name, change: "removed", dropsPassword: saved.has(name) }));
  return [...rows, ...removed];
}
