import { OtrError } from "./errors.ts";

export interface XmlAttribute {
  name: string;
  value: string;
  rawValueStart: number;
  rawValueEnd: number;
}

export type XmlToken =
  | { kind: "start"; name: string; attributes: XmlAttribute[]; selfClosing: boolean; start: number; end: number }
  | { kind: "end"; name: string; start: number; end: number }
  | { kind: "text"; text: string };

const PREDEFINED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const NAME = /[A-Za-z_:][\w:.-]*/y;
const ATTRIBUTE = /\s+([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
const TAG_END = /\s*(\/?)>/y;
const END_TAG = /<\/([A-Za-z_:][\w:.-]*)\s*>/y;

function reject(reason: string): never {
  throw new OtrError("XML_REJECTED", `XML을 안전하게 해석할 수 없습니다: ${reason}`);
}

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

function indexOrReject(text: string, needle: string, from: number, what: string): number {
  const index = text.indexOf(needle, from);
  return index < 0 ? reject(`닫히지 않은 ${what}`) : index;
}

function decodeEntities(raw: string): string {
  return raw.replace(/&([^;&\s]*);?/g, (whole, body: string) => {
    if (!whole.endsWith(";")) reject("잘못된 엔티티 참조");
    const numeric = /^#(?:x([0-9a-f]{1,6})|(\d{1,7}))$/i.exec(body);
    if (numeric) {
      const code = numeric[1] ? Number.parseInt(numeric[1], 16) : Number.parseInt(numeric[2]!, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : reject("잘못된 문자 참조");
    }
    return PREDEFINED[body] ?? reject("정의되지 않은 엔티티 참조");
  });
}

/** UTF-8 바이트만 받는다. BOM은 원문 위치 계산과 재출력을 위해 남긴다. */
export function decodeXml(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    reject("UTF-8이 아님");
  }
  if (text.includes("\0")) reject("UTF-8이 아님");
  const declared = /^\uFEFF?<\?xml[^>]*?encoding\s*=\s*["']([^"']*)["']/.exec(text)?.[1];
  if (declared !== undefined && !/^(utf-?8|us-ascii)$/i.test(declared)) reject("UTF-8이 아닌 인코딩 선언");
  return text;
}

/**
 * 주석과 처리 지시를 건너뛰고 활성 토큰만 돌려준다. DTD와 엔티티 선언은 거부한다.
 * CDATA와 주석이 서로를 감쌀 수 있어 정규식 치환으로 주석을 지우면 활성 요소가 사라질 수 있다.
 */
export function tokenizeXml(text: string): XmlToken[] {
  const tokens: XmlToken[] = [];
  const open: string[] = [];
  let rootSeen = false;
  let at = text.startsWith("\uFEFF") ? 1 : 0;

  while (at < text.length) {
    if (text[at] !== "<") {
      const next = text.indexOf("<", at);
      const end = next < 0 ? text.length : next;
      const raw = text.slice(at, end);
      if (open.length > 0) tokens.push({ kind: "text", text: decodeEntities(raw) });
      else if (raw.trim() !== "") reject("루트 요소 밖의 문자");
      at = end;
    } else if (text.startsWith("<!--", at)) {
      at = indexOrReject(text, "-->", at + 4, "주석") + 3;
    } else if (text.startsWith("<![CDATA[", at)) {
      if (open.length === 0) reject("루트 요소 밖의 CDATA");
      const end = indexOrReject(text, "]]>", at + 9, "CDATA");
      tokens.push({ kind: "text", text: text.slice(at + 9, end) });
      at = end + 3;
    } else if (text.startsWith("<?", at)) {
      at = indexOrReject(text, "?>", at + 2, "처리 지시") + 2;
    } else if (text.startsWith("<!", at)) {
      reject("DTD·엔티티 선언은 허용하지 않음");
    } else if (text.startsWith("</", at)) {
      const match = matchAt(END_TAG, text, at);
      if (!match || open.pop() !== match[1]) reject("짝이 맞지 않는 닫는 태그");
      tokens.push({ kind: "end", name: match![1]!, start: at, end: END_TAG.lastIndex });
      at = END_TAG.lastIndex;
    } else {
      const start = at;
      const name = matchAt(NAME, text, at + 1)?.[0] ?? reject("잘못된 태그");
      if (open.length === 0 && rootSeen) reject("루트 요소가 둘 이상");
      rootSeen = true;
      at += 1 + name.length;
      const attributes: XmlAttribute[] = [];
      for (let match = matchAt(ATTRIBUTE, text, at); match; match = matchAt(ATTRIBUTE, text, at)) {
        const attributeName = match[1]!;
        if (attributes.some((attribute) => attribute.name === attributeName)) reject("중복 속성");
        const raw = match[2] ?? match[3]!;
        at = ATTRIBUTE.lastIndex;
        attributes.push({
          name: attributeName,
          value: decodeEntities(raw),
          rawValueStart: at - 1 - raw.length,
          rawValueEnd: at - 1,
        });
      }
      const tail = matchAt(TAG_END, text, at) ?? reject("잘못된 태그");
      at = TAG_END.lastIndex;
      const selfClosing = tail[1] === "/";
      tokens.push({ kind: "start", name, attributes, selfClosing, start, end: at });
      if (!selfClosing) open.push(name);
    }
  }
  if (open.length > 0 || !rootSeen) reject("닫히지 않은 요소");
  return tokens;
}

/** 탭·줄바꿈은 문자 참조로 쓴다. 그대로 두면 XML 파서(Tomcat 포함)가 속성값 정규화로 공백으로 바꾼다. */
export function escapeXmlAttribute(value: string): string {
  return value.replace(
    /[&<>"'\t\n\r]/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;", "\t": "&#x9;", "\n": "&#xA;", "\r": "&#xD;" })[char]!,
  );
}

export function escapeXmlText(value: string): string {
  return value.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!);
}

export function wrapXmlCdata(value: string): string {
  return `<![CDATA[${value.replaceAll("]]>", "]]]]><![CDATA[>")}]]>`;
}

export function normalizeAsciiXmlDeclaration(text: string): string {
  return text.replace(/^(\uFEFF?<\?xml\s[^>]*?\bencoding\s*=\s*)(["'])us-ascii\2/i, "$1$2UTF-8$2");
}
