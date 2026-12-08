import { maskDisplay } from "./output-mask.ts";
import type { InstanceSummary, RunnerSnapshot, WorkspaceOption } from "./protocol.ts";

/** Orca는 패널 이벤트 하나를 256KiB까지 받는다. */
const SNAPSHOT_BYTES = 200 * 1024;
const ACTIVITY_BYTES = 24 * 1024;
const WORKSPACES_BYTES = 48 * 1024;
const MAX_ROWS = 50;
export const MAX_WORKSPACES = 50;

export const MAX_LABEL_BYTES = 256;
export const MAX_DISPLAY_PATH_BYTES = 512;
/** Orca는 KeyValue의 값을 1,024자까지 받는다. UTF-8 바이트 수는 글자 수보다 작을 수 없다. */
export const MAX_FACT_BYTES = 1024;
export const MAX_MESSAGE_BYTES = 2 * 1024;
export const MAX_URL_BYTES = 2 * 1024;
const OMITTED_SUFFIX_BYTES = 32;

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** 제어 문자는 JSON에서 여섯 배로 늘어나므로 공백으로 바꾼 뒤 잰다. */
function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").toWellFormed();
}

function takeBytes(chars: Iterable<string>, maxBytes: number): string[] {
  const kept: string[] = [];
  let used = Buffer.byteLength("…", "utf8");
  for (const char of chars) {
    used += Buffer.byteLength(char, "utf8");
    if (used > maxBytes) break;
    kept.push(char);
  }
  return kept;
}

/**
 * 표시용 원본을 가린 뒤 제어 문자를 바꾸고 자른다. 순서가 바뀌면 탭이 든 비밀번호가 바뀌거나
 * 잘린 경계에 걸린 값이 등록값과 달라져 남는다.
 */
export function clampText(raw: string, maxBytes: number): string {
  return clampComposed(maskDisplay(raw), maxBytes);
}

/** 이미 가린 부품으로 조립한 문구를 다듬는다. 다시 가리면 조립한 머리말(DEV ***:)이 지워질 수 있다. */
export function clampComposed(raw: string, maxBytes: number): string {
  const text = printable(raw);
  return Buffer.byteLength(text, "utf8") <= maxBytes ? text : `${takeBytes(text, maxBytes).join("")}…`;
}

/** 경로는 끝부분이 파일과 워크트리를 가른다. 가린 뒤에 다듬는다. */
export function clampPath(raw: string, maxBytes: number): string {
  const text = printable(maskDisplay(raw));
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  return `…${takeBytes([...text].reverse(), maxBytes).reverse().join("")}`;
}

export function clampList(entries: readonly string[]): string {
  const whole = entries.join(", ");
  if (Buffer.byteLength(whole, "utf8") <= MAX_FACT_BYTES) return whole;
  const shown: string[] = [];
  let used = OMITTED_SUFFIX_BYTES;
  for (const entry of entries) {
    used += Buffer.byteLength(entry, "utf8") + 2;
    if (used > MAX_FACT_BYTES) break;
    shown.push(entry);
  }
  return `${shown.join(", ")} 외 ${entries.length - shown.length}건`;
}

function withinBytes<T>(items: readonly T[], maxBytes: number): T[] {
  let used = 0;
  return items.filter((item) => {
    const size = jsonBytes(item) + 1;
    if (used + size > maxBytes) return false;
    used += size;
    return true;
  });
}

function currentFirst<T extends { workspaceKey: string }>(items: readonly T[], current: string | null): T[] {
  const isCurrent = (item: T) => item.workspaceKey === current;
  return [...items.filter(isCurrent), ...items.filter((item) => !isCurrent(item))];
}

function fitOptionsKeepingChosen(options: readonly WorkspaceOption[], current: string | null): WorkspaceOption[] {
  const fitted = withinBytes(options.slice(0, MAX_WORKSPACES), WORKSPACES_BYTES);
  const chosen = options.find(({ workspaceKey }) => workspaceKey === current);
  if (chosen === undefined || fitted.includes(chosen)) return fitted;
  return [...fitted.slice(0, -1), chosen];
}

export function fitSnapshot(content: RunnerSnapshot, rows: readonly InstanceSummary[]): RunnerSnapshot {
  const current = content.selected?.workspaceKey ?? null;
  const base: RunnerSnapshot = {
    ...content,
    workspaces: fitOptionsKeepingChosen(content.workspaces, current),
    pending: withinBytes(currentFirst(content.pending, current), ACTIVITY_BYTES),
    notices: withinBytes(currentFirst(content.notices, current), ACTIVITY_BYTES),
    instances: [],
  };
  return { ...base, instances: withinBytes(rows.slice(0, MAX_ROWS), SNAPSHOT_BYTES - jsonBytes(base)) };
}
