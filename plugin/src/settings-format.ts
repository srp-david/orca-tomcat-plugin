import {
  ERP_TYPES,
  HTTP_PORT_BANDS,
  TOOL_KEYS,
  formatHttpPortRange,
  parseHttpPortRange,
  rangesOverlap,
  type ErpType,
  type HttpPortRange,
  type ToolKey,
} from "./contract.ts";

/**
 * 설정 탭과 worker가 함께 쓰는 설정 글 형식. node 모듈을 쓰지 않아 패널에서도 불러 쓴다.
 *
 * 운영 DB 설정 한 줄은 `JNDI이름=host:port:SID|계정`이다. 비밀번호는 Orca 암호화 보관함에만 둔다.
 * 예전 형식(`…|계정|비밀번호`)도 읽어, worker가 처음 읽을 때 보관함으로 옮기고 설정에서는 지운다.
 * CLI에는 worker가 보관함의 비밀번호를 붙인 예전 형식으로 넘긴다(src/config.ts의 parseProdLines).
 */
const PROD_LINE = /^([^=]+)=([^:=\s]+):(\d{1,5}):([^:=\s|]+)\|([^|\s]+)(?:\|(.+))?$/;
const HOST = /^[A-Za-z0-9._-]+$/;
const SID = /^[A-Za-z0-9_$#]+$/;
const JNDI_NAME = /^[A-Za-z][\w/-]{0,63}$/;
const USERNAME = /^[^|\s]+$/;

export const PROD_FORMAT = "JNDI이름=host:port:SID|계정";

export type ProdEntry = { name: string; host: string; port: number; sid: string; username: string };
export type ProdField = keyof ProdEntry;

export function prodFieldProblem({ name, host, port, sid, username }: ProdEntry): ProdField | null {
  if (!JNDI_NAME.test(name)) return "name";
  if (!HOST.test(host)) return "host";
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "port";
  if (!SID.test(sid)) return "sid";
  if (!USERNAME.test(username)) return "username";
  return null;
}

export type ProdLine = {
  name: string;
  host: string;
  port: number;
  sid: string;
  username: string;
  /** 설정 글에 남은 예전 형식의 비밀번호. 새 형식이면 null이다. */
  password: string | null;
  /** 설정 글의 줄 번호(1부터) */
  line: number;
};

export type ParsedProd = { entries: ProdLine[]; error: null } | { entries: []; error: string };

type Numbered = { line: string; number: number };

/** 비밀번호가 줄 끝까지라 끝 공백은 지우지 않는다(앞 공백과 빈 줄·주석 줄만 뺀다). CLI와 같다. */
function prodLines(text: string): Numbered[] {
  return text
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.trimStart(), number: index + 1 }))
    .filter(({ line }) => line.trim() !== "" && !line.startsWith("#"));
}

function parseProdLine(line: string, number: number): ProdLine | null {
  // 새 형식은 계정에서 끝나므로, 줄 끝 공백이 붙은 새 형식도 받는다. 예전 형식은 줄 끝 공백까지 비밀번호다.
  const [, rawName, host, port, sid, username, password] = PROD_LINE.exec(line) ?? PROD_LINE.exec(line.trimEnd()) ?? [];
  if (rawName === undefined || host === undefined || sid === undefined || username === undefined) return null;
  const entry = { name: rawName.trim(), host, port: Number(port), sid, username };
  if (prodFieldProblem(entry) !== null) return null;
  return { ...entry, password: password ?? null, line: number };
}

/** 오류 문구에는 줄 번호만 싣고 줄 내용(호스트·계정)은 옮기지 않는다. */
export function parseProdSetting(text: string): ParsedProd {
  const entries: ProdLine[] = [];
  for (const { line, number } of prodLines(text)) {
    const entry = parseProdLine(line, number);
    if (entry === null) return { entries: [], error: `${number}번째 줄의 형식이 ${PROD_FORMAT}이 아닙니다.` };
    entries.push(entry);
  }
  const duplicate = entries.find(({ name }, index) => entries.findIndex((entry) => entry.name === name) !== index);
  if (duplicate !== undefined) {
    const first = entries.find(({ name }) => name === duplicate.name)!;
    return { entries: [], error: `${first.line}번째 줄과 ${duplicate.line}번째 줄에 같은 JNDI 이름이 있습니다.` };
  }
  return { entries, error: null };
}

/** 형식이 맞는 줄의 JNDI 이름. 다른 줄이 틀려도 맞는 줄은 모은다(설정 탭의 비밀번호 칸). */
export function prodNames(text: string): string[] {
  return [...prodTargets(text).keys()];
}

/**
 * 보관함 비밀번호를 묶는 접속 대상(소문자 host:port:sid|계정). 이름이 같아도 대상이 바뀌면 예전 비밀번호를 쓰지 않는다.
 * 보관함은 암호화돼 있어 대상 원문을 함께 둔다.
 */
export function targetOf({ host, port, sid, username }: Pick<ProdLine, "host" | "port" | "sid" | "username">): string {
  return `${host.toLowerCase()}:${port}:${sid.toLowerCase()}|${username}`;
}

/** 형식이 맞는 줄마다 이름과 접속 대상. 다른 줄이 틀려도 맞는 줄은 모은다. 같은 이름이 또 나오면 첫 줄을 쓴다. */
export function prodTargets(text: string): Map<string, string> {
  const targets = new Map<string, string>();
  for (const { line, number } of prodLines(text)) {
    const entry = parseProdLine(line, number);
    if (entry !== null && !targets.has(entry.name)) targets.set(entry.name, targetOf(entry));
  }
  return targets;
}

/**
 * 주석 처리한 예전 운영 줄 모양: `이름=접속 대상|계정|비밀번호`이고 접속 대상에 `:`가 하나라도 있다. 이름·호스트·포트·SID에
 * 오타(빈칸, `=`, 문자 섞인 포트 등)가 있어도 이 모양이면 접속 주석으로 보고 계정·비밀번호를 찾는다(비밀번호가 화면·가림·줄 검사에서
 * 빠지지 않게). `# 설명 | 메모`처럼 할당이 없거나 `# mode=manual | retry=2`처럼 첫 `|` 앞에 `:`가 없는 설명 주석은 그대로 둔다.
 */
const LEGACY_COMMENT = /^[^=|]+=[^|]*:[^|]*\|([^|]+)\|(.+)$/;

/** 주석 줄(`#`로 시작)의 계정과 비밀번호. 예전 운영 줄 모양이 아니면 null, 새 형식(비밀번호 없음)이면 password가 null이다. */
function commentSecrets(body: string): { username: string; password: string | null } | null {
  const text = body.replace(/^#+\s*/, "");
  const entry = parseProdLine(text, 0);
  if (entry !== null) return { username: entry.username, password: entry.password };
  const [, username, password] = LEGACY_COMMENT.exec(text) ?? [];
  return username === undefined || password === undefined ? null : { username: username.trim(), password };
}

/**
 * 줄에서 비밀번호가 시작하는 `|`의 자리. 없으면 -1이다. 주석 줄은 예전 운영 줄 모양(비밀번호 포함)일 때만 본다.
 * 그래야 `|`가 든 보통 설명 주석은 그대로 남는다.
 */
function passwordAt(line: string): number {
  const body = line.trimStart();
  if (body.startsWith("#") && commentSecrets(body)?.password == null) return -1;
  const first = line.indexOf("|");
  return first < 0 ? -1 : line.indexOf("|", first + 1);
}

/**
 * 줄마다 두 번째 `|`부터 끝까지 지운다. 형식이 틀린 줄이나 잠시 주석 처리한 예전 줄에 남은 비밀번호도 보이지 않게 한다
 * (보통 설명 주석은 건드리지 않는다). 패널에 보일 운영 설정 글과, 보관함으로 옮긴 뒤 설정에 다시 쓸 글이 이 결과다.
 * 주석 줄의 비밀번호는 보관함으로 옮기지 않고 버린다(주석 줄을 운영 접속으로 살리지 않는다).
 */
export function stripProdPasswords(text: string): string {
  return text
    .split(/(\r?\n)/)
    .map((part) => {
      const at = passwordAt(part);
      return at < 0 ? part : part.slice(0, at);
    })
    .join("");
}

/** 비밀번호 자리가 있는 첫 줄 번호(주석 줄 포함). 없으면 null이다. */
export function inlinePasswordLine(text: string): number | null {
  const index = text.split(/\r?\n/).findIndex((line) => passwordAt(line) >= 0);
  return index < 0 ? null : index + 1;
}

/**
 * 설정 글 어디서든(주석·틀린 줄 포함) 계정·비밀번호 자리로 보이는 값. 출력 가림에 쓴다.
 * 형식 검사와 상관없이 모으므로, 한 줄이 틀려도 다른 줄의 값이 가림에서 빠지지 않는다.
 */
export function prodSecretCandidates(text: string): string[] {
  return text
    .split(/\r?\n/)
    .flatMap((line) => {
      const body = line.trimStart();
      if (body.startsWith("#")) {
        // 주석 줄은 예전 운영 줄 모양일 때만 모은다. 형식 안내 주석의 낱말(계정 등)까지 가리지 않게 한다.
        const found = commentSecrets(body);
        return found === null ? [] : [found.username, ...(found.password === null ? [] : [found.password])];
      }
      const first = body.indexOf("|");
      if (first < 0) return [];
      const at = passwordAt(body);
      return at < 0 ? [body.slice(first + 1).trim()] : [body.slice(first + 1, at), body.slice(at + 1)];
    })
    .filter((value) => value !== "");
}

/**
 * CLI 운영 줄의 비밀번호(`.+`)가 담을 수 있고 자식 환경 변수로 넘길 수 있는 값인지. 줄바꿈 종류(\r·\n·U+2028·U+2029)와
 * NUL은 받지 않는다. 빈 값도 받지 않는다.
 */
export function passwordProblem(value: string): string | null {
  if (value === "") return "빈 비밀번호는 저장하지 않습니다. 지우려면 지우기를 누르세요.";
  if (/[\u0000\r\n\u2028\u2029]/.test(value)) return "비밀번호에 줄바꿈이나 NUL 글자를 넣을 수 없습니다.";
  return null;
}

/** CLI가 읽는 운영 목록(`JNDI이름=host:port:SID|계정|비밀번호`). 비밀번호가 없는 항목은 계정에서 끝난다. */
export function composeProd(entries: readonly ProdLine[], passwordOf: (entry: ProdLine) => string | null): string {
  return entries
    .map((entry) => {
      const base = `${entry.name}=${entry.host}:${entry.port}:${entry.sid}|${entry.username}`;
      const password = passwordOf(entry);
      return password === null ? base : `${base}|${password}`;
    })
    .join("\n");
}

/** CLI(src/tool-paths.ts)의 path.isAbsolute(Windows)와 같은 검사다. 필수 파일이 있는지는 CLI가 doctor에서 본다. */
export function toolPathError(value: string): string | null {
  if (value === "") return null;
  return /^([A-Za-z]:)?[\\/]/.test(value) ? null : "절대 경로가 필요합니다(예: C:\\Program Files\\…).";
}

/** HTTP 포트 대역 형식 오류. 비어 있거나 올바르면 null이다. */
export function httpPortRangeError(value: string): string | null {
  const parsed = parseHttpPortRange(value);
  return parsed.ok ? null : parsed.message;
}

/** 올바른 HTTP 포트 대역을 정규화(공백 제거)해 돌려준다. 틀린 값이면 앞뒤 공백만 정리한다. */
export function normalizeHttpPortRange(value: string): string {
  const parsed = parseHttpPortRange(value);
  return parsed.ok ? parsed.normalized : value.trim();
}

export type OverlappingPortProject = {
  project: ErpType;
  range: HttpPortRange;
  custom: boolean;
};

/**
 * 한 프로젝트의 유효 HTTP 포트 대역이 다른 프로젝트의 유효 대역(설정값 또는 기본 대역)과 겹치는 목록을 찾는다.
 * 본인 값이 형식 오류면 빈 목록을 돌려준다(형식 오류가 먼저다).
 */
export function overlappingHttpPortProjects(
  project: ErpType,
  rawByProject: Readonly<Record<ErpType, string>>,
): OverlappingPortProject[] {
  const mine = parseHttpPortRange(rawByProject[project]);
  if (!mine.ok) return [];
  const myRange = mine.range ?? HTTP_PORT_BANDS[project];
  const overlaps: OverlappingPortProject[] = [];
  for (const other of ERP_TYPES) {
    if (other === project) continue;
    const theirs = parseHttpPortRange(rawByProject[other]);
    if (!theirs.ok) continue;
    const theirRange = theirs.range ?? HTTP_PORT_BANDS[other];
    if (rangesOverlap(myRange, theirRange)) {
      overlaps.push({ project: other, range: theirRange, custom: theirs.range !== null });
    }
  }
  return overlaps;
}

/** 타 프로젝트 HTTP 포트 대역과 겹칠 때 패널·진단에 보이는 경고 문구 */
export function portOverlapWarningText(overlaps: readonly OverlappingPortProject[]): string | null {
  if (overlaps.length === 0) return null;
  const targets = overlaps.map(({ project, range }) => `${project}(${formatHttpPortRange(range, "~")})`).join(", ");
  return `${targets} 대역과 겹칩니다. 같은 /hypertexERP/ 경로의 브라우저 캐시·sessionStorage가 섞일 수 있습니다(저장과 기동은 허용됩니다).`;
}

/** 설정 탭에서 고치는 설정 키. 운영 비밀번호는 따로 보관함에 둔다. */
export const EDITABLE_KEYS = [...TOOL_KEYS, "httpPortRange", "prodDatabases"] as const;
export type EditableKey = (typeof EDITABLE_KEYS)[number];
export type SettingsValues = Record<EditableKey, string>;
export type SettingsField = EditableKey | "passwords";

export const TOOL_LABELS: Record<ToolKey, string> = {
  tomcatHome: "Tomcat 7 홈",
  jdk8Home: "JDK 8 홈",
  gradleJdkHome: "JDK 17 홈 (Gradle)",
  websquareHome: "WebSquare 홈",
};

/** 오류 문구에 쓰는 칸 이름 */
export const FIELD_LABELS: Record<EditableKey, string> = {
  ...TOOL_LABELS,
  httpPortRange: "HTTP 포트 대역",
  prodDatabases: "운영 DB 접속",
};

export function isToolKey(key: string): key is ToolKey {
  return (TOOL_KEYS as readonly string[]).includes(key);
}
