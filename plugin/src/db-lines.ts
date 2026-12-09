import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PROD_FINGERPRINTS_FILE, PROD_FINGERPRINTS_PENDING_FILE } from "./contract.ts";
import { parseProdSetting } from "./settings-format.ts";
import type { ProdAllowlistView } from "./protocol.ts";

/**
 * worker가 합친 운영 DB 목록(settings-format.ts의 composeProd)을 패널에 보일 만큼만 읽는다.
 * 판정과 접속 설정 생성은 CLI가 다시 한다. 호스트·계정·비밀번호는 어디에도 싣지 않는다.
 */
const SAFE_NAME = /^[A-Za-z][\w/-]{0,63}$/;
const HEX_RUN = /[0-9a-f]{32,}/i;

/** 확인 화면에 한 줄씩 다 보일 수 있는 최대 건수. 넘으면 운영 기동 확인을 만들지 않는다. */
export const PROD_SHOWN_LIMIT = 20;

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
  const parsed = prodEntryViews(text, knownHosts);
  if (typeof parsed === "string") return { count: 0, entries: [], error: parsed };
  if (parsed.length === 0) return null;
  const entries = parsed.map(({ entry }) => entry);
  return { count: entries.length, entries: entries.slice(0, PROD_SHOWN_LIMIT), error: null };
}

/** 운영 접속 한 건의 표시. name은 Resource 이름과 맞춰 보는 데만 쓰고 화면·응답에 싣지 않는다. */
export interface ProdEntryView {
  name: string;
  shownName: string;
  entry: string;
}

/** 운영 접속마다 가린 이름과 가린 한 줄(prodAllowlistView와 같은 규칙). 형식이 틀리면 그 오류 문구다. */
export function prodEntryViews(text: string, knownHosts: readonly string[] = []): ProdEntryView[] | string {
  const parsed = parseProdSetting(text);
  if (parsed.error !== null) return parsed.error;
  const hosts = [
    ...parsed.entries.flatMap(({ host, username, password }) => [host, username, password ?? ""]),
    ...knownHosts.filter((host) => !/^(127\.0\.0\.1|0\.0\.0\.0|localhost)$/i.test(host)),
  ]
    .filter((value) => value !== "")
    .map((value) => value.toLowerCase());
  return parsed.entries.map(({ name, port, sid }) => {
    const shown = shownName(name, hosts);
    return { name, shownName: shown, entry: `${shown} PROD ***:${port}/${shownSid(sid, hosts)}` };
  });
}

/**
 * 모든 프로젝트 운영 목록의 지문을 합쳐(중복 없이) 쉼표로 이은 값. CLI(src/config.ts의 databaseFingerprint)와 같은 규칙이다.
 * 어느 프로젝트의 운영 DB든 다른 프로젝트의 개발 목록에 섞여 통과하지 못하게, 대상 프로젝트와 상관없이 합집합을 넘긴다.
 * 한 프로젝트라도 형식이 틀리면 지문을 다 만들 수 없어 null이다.
 */
export function prodFingerprints(texts: readonly string[]): string | null {
  const found = new Set<string>();
  for (const text of texts) {
    const parsed = parseProdSetting(text);
    if (parsed.error !== null) return null;
    for (const { host, port, sid } of parsed.entries) {
      found.add(createHash("sha256").update(`${host.toLowerCase()}:${port}:${sid.toLowerCase()}`).digest("hex"));
    }
  }
  return [...found].join(",");
}

/**
 * CLI를 직접 불러도 개발 목록에 섞인 운영 대상을 막도록 모든 프로젝트의 지문을 OTR_HOME에 남긴다. 원문과 호스트는 쓰지 않는다.
 * 어느 프로젝트든 운영 목록 형식이 틀리면 invalid로 남겨 CLI가 DB 접속을 판정하지 않게 한다.
 */
export function writeProdFingerprints(otrRoot: string, texts: readonly string[]): void {
  const fingerprints = prodFingerprints(texts);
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
