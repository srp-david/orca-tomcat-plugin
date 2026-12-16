import type { JsonValue } from "orca";
import { HIDE_REQUEST_LIMIT, isNoticeKey, type HideReply } from "./protocol.ts";

const TIPS_AND_HIDDEN_NOTICES_KEY = "settingsTips";
const HIDDEN_LIMIT = 200;

type Storage = { get(key: string): Promise<JsonValue | null>; set(key: string, value: JsonValue): Promise<void> };

const isRecord = (value: unknown): value is Record<string, JsonValue> => typeof value === "object" && value !== null && !Array.isArray(value);

type LegacyTipMemory = { firstSeen: number } | { firstSeen: number; dismissed: true };
const isLegacyTipMemory = (value: JsonValue): value is LegacyTipMemory => isRecord(value) && typeof value.firstSeen === "number";

const hiddenAt = (value: JsonValue): number => (typeof value === "number" ? value : isLegacyTipMemory(value) ? value.firstSeen : 0);

function keysOf(input: unknown): string[] | null {
  const keys = isRecord(input) ? input.keys : undefined;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > HIDE_REQUEST_LIMIT) return null;
  return keys.every(isNoticeKey) ? keys : null;
}

function oneAtATime(): <T>(run: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (run) => {
    const next = last.then(run);
    last = next.catch(() => undefined);
    return next;
  };
}

export function createNoticeMemory(storage: Storage, log: (message: string) => void = () => {}) {
  const inTurn = oneAtATime();
  const write = async (keys: readonly string[], at: number) => {
    const stored = await storage.get(TIPS_AND_HIDDEN_NOTICES_KEY);
    const entries = Object.entries({ ...(isRecord(stored) ? stored : {}), ...Object.fromEntries(keys.map((key) => [key, at])) });
    const kept = entries.length <= HIDDEN_LIMIT ? entries : entries.sort(([, a], [, b]) => hiddenAt(a) - hiddenAt(b)).slice(-HIDDEN_LIMIT);
    await storage.set(TIPS_AND_HIDDEN_NOTICES_KEY, Object.fromEntries(kept));
  };
  return {
    hide(input: unknown): Promise<HideReply> {
      const keys = keysOf(input);
      if (keys === null) return Promise.resolve({ ok: false, message: "숨길 안내 열쇠 모양이 아닙니다." });
      return inTurn(() => write(keys, Date.now())).then(
        () => ({ ok: true }),
        (error: unknown) => {
          log(`안내 숨김을 기록하지 못했습니다: ${String(error)}`);
          return { ok: false, message: "안내 숨김을 기록하지 못했습니다." };
        },
      );
    },
  };
}
