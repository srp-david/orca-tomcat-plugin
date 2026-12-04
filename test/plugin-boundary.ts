import path from "node:path";

interface Token {
  kind: "word" | "string" | "template" | "regex" | "punct" | "reference";
  text: string;
}

const WORDS_BEFORE_REGEX = new Set(
  "return typeof case in of delete void throw new instanceof else do await yield default extends".split(" "),
);

const WORD_CHAR = /[\p{ID_Continue}$\\#\u200c\u200d]/u;

function startsRegex(previous: Token | undefined, beforePrevious: Token | undefined): boolean {
  if (previous === undefined) return true;
  if (previous.kind === "word") return WORDS_BEFORE_REGEX.has(previous.text);
  if (previous.kind !== "punct") return false;
  // JSX의 `</Tag>`와 `/>`를 정규식으로 보지 않는다. 화살표 뒤의 `>`만 예외다.
  if (previous.text === ">") return beforePrevious?.text === "=";
  return !")]}<".includes(previous.text);
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;

  /** 줄 안에서 닫히지 않는 따옴표는 JSX 글자다. */
  function quoted(quote: string): void {
    let end = at + 1;
    while (end < source.length && source[end] !== quote && source[end] !== "\n") end += source[end] === "\\" ? 2 : 1;
    const closed = source[end] === quote;
    tokens.push(closed ? { kind: "string", text: source.slice(at + 1, end) } : { kind: "punct", text: quote });
    at = closed ? end + 1 : at + 1;
  }

  function template(): void {
    const start = at++;
    const inner: [number, number][] = [];
    tokens.push({ kind: "template", text: "" });
    const self = tokens.length - 1;
    while (at < source.length && source[at] !== "`") {
      if (source[at] === "\\") at += 2;
      else if (source.startsWith("${", at)) {
        const from = at;
        at += 2;
        code("}");
        inner.push([from, at]);
      } else at++;
    }
    at++;
    let literal = "";
    let cursor = start + 1;
    for (const [from, to] of inner) {
      literal += source.slice(cursor, from);
      cursor = to;
    }
    tokens[self] = { kind: "template", text: literal + source.slice(cursor, at - 1) };
  }

  function regex(): boolean {
    let end = at + 1;
    let inClass = false;
    for (; end < source.length && source[end] !== "\n"; end++) {
      if (source[end] === "\\") end++;
      else if (source[end] === "[") inClass = true;
      else if (source[end] === "]") inClass = false;
      else if (source[end] === "/" && !inClass) {
        tokens.push({ kind: "regex", text: source.slice(at, end + 1) });
        at = end + 1;
        return true;
      }
    }
    return false;
  }

  function code(closing: string | null): void {
    let depth = 0;
    while (at < source.length) {
      const char = source[at]!;
      if (source.startsWith("//", at)) {
        const end = source.indexOf("\n", at);
        const comment = source.slice(at, end === -1 ? undefined : end);
        if (/^\/\/\/\s*<reference\b/.test(comment)) tokens.push({ kind: "reference", text: comment });
        at = end === -1 ? source.length : end;
      } else if (source.startsWith("/*", at)) {
        const end = source.indexOf("*/", at + 2);
        at = end === -1 ? source.length : end + 2;
      } else if (char === '"' || char === "'") quoted(char);
      else if (char === "`") template();
      else if (char === "/" && startsRegex(tokens.at(-1), tokens.at(-2)) && regex()) continue;
      else if (WORD_CHAR.test(char)) {
        const start = at;
        while (at < source.length && WORD_CHAR.test(source[at]!)) at++;
        tokens.push({ kind: "word", text: source.slice(start, at) });
      } else if (/\s/.test(char)) at++;
      else {
        if (char === "{") depth++;
        if (char === "}" && depth-- === 0 && closing === "}") {
          at++;
          return;
        }
        tokens.push({ kind: "punct", text: char });
        at++;
      }
    }
  }

  code(null);
  return tokens;
}

type Reference = { kind: "specifier"; specifier: string } | { kind: "opaque"; text: string };

function declarationSpecifier(tokens: readonly Token[], start: number): string | null {
  let depth = 0;
  for (let at = start; at < tokens.length; at++) {
    const token = tokens[at]!;
    if (token.text === "{" && token.kind === "punct") depth++;
    else if (token.text === "}" && token.kind === "punct") depth--;
    else if (depth > 0) continue;
    else if (token.kind === "word" && token.text === "from" && tokens[at + 1]?.kind === "string") return tokens[at + 1]!.text;
    else if (token.kind === "string" && tokens[at - 1]?.kind === "word" && tokens[at - 1]!.text === "as") continue;
    else if (token.kind !== "word" && !(token.kind === "punct" && "*,".includes(token.text))) return null;
  }
  return null;
}

function importReference(tokens: readonly Token[], at: number): Reference | null {
  const next = tokens[at + 1];
  const opaque = (count: number): Reference => ({
    kind: "opaque",
    text: tokens.slice(at, at + count).map(({ text }) => text).join(" "),
  });
  if (next?.kind === "string") return { kind: "specifier", specifier: next.text };
  if (next?.text === "." && next.kind === "punct") return tokens[at + 2]?.text === "meta" ? null : opaque(4);
  if (next?.text === "(" && next.kind === "punct") {
    const [argument, afterArgument, afterComma] = tokens.slice(at + 2, at + 5);
    const closes = (token: Token | undefined) => token?.kind === "punct" && token.text === ")";
    const trailingComma = afterArgument?.kind === "punct" && afterArgument.text === "," && closes(afterComma);
    const single = argument?.kind === "string" && (closes(afterArgument) || trailingComma);
    return single ? { kind: "specifier", specifier: argument.text } : opaque(6);
  }
  const specifier = declarationSpecifier(tokens, at + 1);
  return specifier === null ? opaque(6) : { kind: "specifier", specifier };
}

function exportReference(tokens: readonly Token[], at: number): Reference | null {
  const first = tokens[at + 1]?.text === "type" ? tokens[at + 2] : tokens[at + 1];
  if (first?.kind !== "punct" || !"*{".includes(first.text)) return null;
  const specifier = declarationSpecifier(tokens, at + 1);
  return specifier === null ? null : { kind: "specifier", specifier };
}

function references(source: string): Reference[] {
  const tokens = tokenize(source);
  return tokens.flatMap((token, at): Reference[] => {
    if (token.kind === "reference") return [{ kind: "opaque", text: token.text }];
    if (token.kind !== "word") return [];
    if (token.text.includes("\\") || /^(?:require|createRequire)$/.test(token.text)) return [{ kind: "opaque", text: token.text }];
    const isMember = tokens[at - 1]?.kind === "punct" && tokens[at - 1]!.text === "." && tokens[at - 2]?.text !== ".";
    const isKey = tokens[at + 1]?.kind === "punct" && tokens[at + 1]!.text === ":";
    if (isMember || isKey) return [];
    const found =
      token.text === "import" ? importReference(tokens, at) : token.text === "export" ? exportReference(tokens, at) : null;
    return found === null ? [] : [found];
  });
}

function decoded(specifier: string): string | null {
  try {
    return decodeURIComponent(specifier);
  } catch {
    return null;
  }
}

function isAllowed(pluginRoot: string, file: string, specifier: string): boolean {
  if (/^(?:node:|orca(?:\/|$))/.test(specifier)) return true;
  const relative = decoded(specifier);
  // 소스의 백슬래시는 이스케이프라서 실제 경로를 글자로 알 수 없다.
  if (relative === null || specifier.includes("\\") || !/^\.{1,2}(?:\/|$)/.test(relative)) return false;
  const target = path.resolve(path.dirname(file), relative);
  return target.startsWith(`${path.resolve(pluginRoot)}${path.sep}`);
}

export function refusedReferences(pluginRoot: string, file: string, source: string): string[] {
  return references(source)
    .filter((found) => found.kind === "opaque" || !isAllowed(pluginRoot, file, found.specifier))
    .map((found) => (found.kind === "opaque" ? found.text : found.specifier));
}

export function contractReferences(source: string): string[] {
  const parentPaths = tokenize(source)
    .filter(({ kind, text }) => (kind === "string" || kind === "template") && text.includes(".."))
    .map(({ text }) => text);
  const all = references(source).map((found) => (found.kind === "opaque" ? found.text : found.specifier));
  return [...all, ...parentPaths, ...(source.match(/\.\.[\\/]/g) ?? [])];
}
