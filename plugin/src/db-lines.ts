import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PROD_FINGERPRINTS_FILE, PROD_FINGERPRINTS_PENDING_FILE } from "./contract.ts";
import type { ProdAllowlistView } from "./protocol.ts";

/**
 * 플러그인 설정의 운영 DB 항목(한 줄에 `JNDI이름=host:port:SID|계정|비밀번호`)을 패널에 보일 만큼만 읽는다.
 * 판정과 접속 설정 생성은 CLI가 다시 한다. 호스트·계정·비밀번호는 어디에도 싣지 않는다.
 */
const LINE = /^([^=]+)=([^:=\s]+):(\d{1,5}):([^:=\s|]+)\|([^|\s]+)\|(.+)$/;
const HOST = /^[A-Za-z0-9._-]+$/;
const SID = /^[A-Za-z0-9_$#]+$/;
const SAFE_NAME = /^[A-Za-z][\w/-]{0,63}$/;
const HEX_RUN = /[0-9a-f]{32,}/i;

/** 확인 화면에 한 줄씩 다 보일 수 있는 최대 건수. 넘으면 운영 기동 확인을 만들지 않는다. */
export const PROD_SHOWN_LIMIT = 20;

type Entry = { name: string; host: string; port: number; sid: string; username: string; password: string };
type Parsed = { entries: Entry[]; error: null } | { entries: []; error: string };

function parseLines(text: string): Parsed {
  const entries: Entry[] = [];
  const lines = text
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.trimStart(), number: index + 1 }))
    .filter(({ line }) => line !== "" && !line.startsWith("#"));
  for (const { line, number } of lines) {
    const [, rawName, host, port, sid, username, password] = LINE.exec(line) ?? [];
    const name = rawName?.trim() ?? "";
    const valid = SAFE_NAME.test(name) && HOST.test(host ?? "") && Number(port) >= 1 && Number(port) <= 65535 && SID.test(sid ?? "");
    if (!valid) return { entries: [], error: `${number}번째 줄의 형식이 JNDI이름=host:port:SID|계정|비밀번호가 아닙니다.` };
    entries.push({ name, host: host!, port: Number(port), sid: sid!, username: username!, password: password! });
  }
  const names = entries.map(({ name }) => name);
  if (names.some((name, index) => names.indexOf(name) !== index)) return { entries: [], error: "같은 JNDI 이름이 두 번 있습니다." };
  return { entries, error: null };
}

/** 이름이 목록의 어느 호스트·계정·비밀번호든 담고 있으면(대소문자 무시) 이름째 가린다. */
function shownName(name: string, hosts: readonly string[]): string {
  if (!SAFE_NAME.test(name) || HEX_RUN.test(name)) return "(이름 숨김)";
  const lower = name.toLowerCase();
  return hosts.some((host) => lower.includes(host)) ? "(이름 숨김)" : name;
}

/** SID가 목록의 어느 호스트·계정·비밀번호든 담고 있으면(대소문자 무시) SID째 가린다. CLI 가드와 같은 규칙이다. */
function shownSid(sid: string, hosts: readonly string[]): string {
  const lower = sid.toLowerCase();
  return hosts.some((value) => lower.includes(value)) ? "***" : lower;
}

/**
 * 운영 확인 목록. 이름·SID 칸에 운영 항목의 호스트·계정·비밀번호나 다른 알려진 호스트(개발 설정·팀 파일, worker가 넘김)가
 * 글자 일부로라도 들어 있으면 그 칸을 숨긴다. 모드·포트는 그대로 둔다.
 */
export function prodAllowlistView(text: string, knownHosts: readonly string[] = []): ProdAllowlistView | null {
  const parsed = parseLines(text);
  if (parsed.error !== null) return { count: 0, entries: [], error: parsed.error };
  if (parsed.entries.length === 0) return null;
  const hosts = [
    ...parsed.entries.flatMap(({ host, username, password }) => [host, username, password]),
    ...knownHosts.filter((host) => !/^(127\.0\.0\.1|0\.0\.0\.0|localhost)$/i.test(host)),
  ]
    .filter((value) => value !== "")
    .map((value) => value.toLowerCase());
  const entries = parsed.entries.map(({ name, port, sid }) => `${shownName(name, hosts)} PROD ***:${port}/${shownSid(sid, hosts)}`);
  return { count: entries.length, entries: entries.slice(0, PROD_SHOWN_LIMIT), error: null };
}

/**
 * 운영 목록 각 항목의 지문을 쉼표로 이은 값. CLI(src/config.ts의 databaseFingerprint)와 같은 규칙이다.
 * 형식이 틀린 목록은 지문을 만들 수 없어 null이다.
 */
export function prodFingerprints(text: string): string | null {
  const parsed = parseLines(text);
  if (parsed.error !== null) return null;
  return parsed.entries
    .map(({ host, port, sid }) => createHash("sha256").update(`${host.toLowerCase()}:${port}:${sid.toLowerCase()}`).digest("hex"))
    .join(",");
}

/**
 * CLI를 직접 불러도 개발 목록에 섞인 운영 대상을 막도록 지문을 OTR_HOME에 남긴다. 원문과 호스트는 쓰지 않는다.
 * 운영 목록 형식이 틀리면 invalid로 남겨 CLI가 DB 접속을 판정하지 않게 한다.
 */
export function writeProdFingerprints(otrRoot: string, text: string): void {
  const fingerprints = prodFingerprints(text);
  const body = {
    schemaVersion: 1,
    prodFingerprints: fingerprints === null || fingerprints === "" ? [] : fingerprints.split(","),
    invalid: fingerprints === null,
  };
  // CLI(managed-path.ts)와 같이 링크된 홈에는 쓰지 않는다. 링크 대상 폴더의 파일이 바뀌기 때문이다.
  const isLink = (target: string) => fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  if (isLink(otrRoot)) throw new Error("OTR_HOME이 링크여서 운영 DB 지문 파일을 쓰지 않았습니다.");
  fs.mkdirSync(otrRoot, { recursive: true });
  const file = path.join(otrRoot, PROD_FINGERPRINTS_FILE);
  const pending = path.join(otrRoot, PROD_FINGERPRINTS_PENDING_FILE);
  if (isLink(file) || isLink(pending)) throw new Error("운영 DB 지문 파일 자리가 링크여서 쓰지 않았습니다.");
  // 갱신 중 표시를 먼저 남긴다. 바꿔치기가 실패하면 표시가 남아 CLI가 이전 지문을 믿지 않는다.
  fs.writeFileSync(pending, "");
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(body)}\n`, { flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  fs.rmSync(pending);
}

/**
 * 새 지문을 게시하지 못했을 때의 마지막 수단. 바꿔치기(rename) 대신 그 자리에 덮어써 invalid로 표시해,
 * CLI를 직접 불러도 이전 지문을 믿지 않고 DB 접속 판정을 멈추게 한다. 링크면 쓰지 않는다.
 */
export function markProdFingerprintsUnpublished(otrRoot: string): void {
  const file = path.join(otrRoot, PROD_FINGERPRINTS_FILE);
  for (const target of [otrRoot, file]) {
    if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true) throw new Error("링크여서 쓰지 않았습니다.");
  }
  fs.writeFileSync(file, `${JSON.stringify({ schemaVersion: 1, prodFingerprints: [], invalid: true })}\n`);
}
