import type { ProdDatabase } from "./config.ts";
import { OtrError } from "./errors.ts";
import { decodeXml, escapeXmlAttribute, tokenizeXml } from "./xml.ts";

interface Edit {
  start: number;
  end: number;
  text: string;
}

/**
 * 작업트리의 개발용 context.xml을 틀로 삼아, 이름이 같은 Resource의 url·username·password만 운영 값으로 바꾼다.
 * 결과는 메모리에만 있고 작업트리 파일은 건드리지 않는다. 결과도 DB 가드를 그대로 통과해야 쓴다.
 * 운영 접속에 이름이 없는 Resource는 작업트리 값(개발) 그대로 둔다. 어느 것이 운영이고 개발인지는 가드의 요약(dbSummary)이 보인다.
 * 이름이 같은 Resource가 하나도 없으면 운영으로 바뀌는 것이 없으므로 막는다. 오류에는 값을 싣지 않는다.
 */
export function prodContextXml(template: Uint8Array, prod: readonly ProdDatabase[]): Uint8Array {
  const text = decodeXml(template);
  const edits: Edit[] = [];
  let matched = 0;
  for (const token of tokenizeXml(text)) {
    if (token.kind !== "start" || token.name !== "Resource") continue;
    const name = token.attributes.find((attribute) => attribute.name === "name")?.value;
    const entry = prod.find((candidate) => candidate.name === name);
    if (entry === undefined) continue;
    matched += 1;
    const values: Record<string, string> = {
      url: `jdbc:oracle:thin:@${entry.host}:${entry.port}:${entry.sid}`,
      username: entry.username,
      password: entry.password,
    };
    const tagEnd = token.end - (token.selfClosing ? 2 : 1);
    for (const [key, value] of Object.entries(values)) {
      const attribute = token.attributes.find((candidate) => candidate.name === key);
      edits.push(
        attribute === undefined
          ? { start: tagEnd, end: tagEnd, text: ` ${key}="${escapeXmlAttribute(value)}"` }
          : { start: attribute.rawValueStart, end: attribute.rawValueEnd, text: escapeXmlAttribute(value) },
      );
    }
  }
  if (matched === 0) {
    throw new OtrError(
      "CONFIG_INVALID",
      "운영 DB 접속과 이름이 같은 Resource가 작업트리 context.xml에 없어 운영으로 바꿀 것이 없습니다. Tomcat 패널 설정 탭의 운영 DB 접속 이름을 context.xml의 Resource 이름과 같게 적으세요.",
      { kind: "prod" },
    );
  }
  // 뒤에서부터 바꿔 앞쪽 위치가 밀리지 않게 한다. 같은 자리에 덧붙이는 속성은 나중 것부터 넣어 원래 순서를 지킨다.
  const result = edits
    .map((edit, order) => ({ ...edit, order }))
    .sort((left, right) => right.start - left.start || right.order - left.order)
    .reduce((current, edit) => current.slice(0, edit.start) + edit.text + current.slice(edit.end), text);
  return new TextEncoder().encode(result);
}
