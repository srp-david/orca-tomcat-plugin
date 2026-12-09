import { randomUUID } from "node:crypto";
import type { JsonValue } from "orca";
import type { OrcaWorkerApi } from "orca/worker";
import { TOOL_KEYS } from "./contract.ts";
import {
  EDITABLE_KEYS,
  composeProd,
  devSettingError,
  inlinePasswordLine,
  isToolKey,
  parseProdSetting,
  passwordProblem,
  prodNames,
  prodSecretCandidates,
  prodTargets,
  stripProdPasswords,
  targetOf,
  toolPathError,
  type EditableKey,
  type ProdLine,
  type SettingsField,
  type SettingsValues,
  TOOL_LABELS,
} from "./settings-format.ts";
import type { ProdSecretsView, SecretProtection, SettingsArmed, SettingsConfirmation, SettingsReply } from "./protocol.ts";

/**
 * 운영 비밀번호를 JNDI 이름별로 담은 JSON 하나를 이 키로 보관함에 둔다. 값마다 저장할 때의 접속 대상
 * (settings-format.ts의 targetOf)을 함께 둬, 이름이 같아도 대상이 바뀐 줄에는 붙이지 않는다.
 */
export const PASSWORDS_KEY = "prodPasswords";

/** 보관함 한 항목 */
export type StoredPassword = { target: string; password: string };
type Stored = Record<string, StoredPassword>;

/** 설정 저장 토큰은 1단계 뒤 이 시간 안에, 그 패널에서 한 번만 쓸 수 있다. */
export const SETTINGS_CONFIRM_SECONDS = 60;

const UNAVAILABLE =
  "이 PC에서는 Orca 암호화 보관함(OS 키링)을 쓸 수 없어 운영 비밀번호를 저장하지 않습니다. 운영 DB로 기동할 수 없습니다.";
const UNKNOWN = "Orca 암호화 보관함의 상태를 확인하지 못해 운영 DB로 기동하지 않습니다. Orca를 다시 시작한 뒤 확인하세요.";
const UNREADABLE = "암호화 보관함에서 운영 비밀번호를 읽지 못해 운영 DB로 기동하지 않습니다.";
const PENDING =
  "설정에 아직 옮기지 못한 운영 비밀번호가 있어 운영 DB 접속과 비밀번호를 저장하지 않았습니다. 설정 탭 위쪽의 이유를 해결하거나 Orca 설정에서 고치세요.";
/** 이전 중 다른 화면이 운영 접속을 계속 바꾸면 이만큼만 다시 계산하고 다음 변경 알림에 맡긴다. */
const MIGRATE_TRIES = 3;

/** settings.get이 돌려준 값. 설정 화면과 설정 탭이 같은 값을 쓴다. */
export type RawSettings = Record<string, JsonValue>;

export interface LoadedSettings {
  /** 운영 설정 글은 보관함으로 옮긴 뒤의 값이다. */
  values: RawSettings;
  /**
   * CLI가 읽는 운영 목록. 보관함의 비밀번호를 붙였다. 형식이 틀리면 설정 글 그대로다.
   * 확인된 운영 start·restart에만 CLI에 넘긴다.
   */
  prodDatabases: string;
  /** 출력에서 가릴 운영 계정·비밀번호. 형식 검사와 상관없이 보관함 값과 설정 글의 값을 모두 담는다. */
  maskSecrets: string[];
  prodSecrets: ProdSecretsView;
}

export interface SettingsStoreInput {
  orca: Pick<OrcaWorkerApi, "settings" | "secrets" | "host">;
  now(): number;
  log(message: string): void;
  /** 저장 토큰을 1단계를 요청한 패널에만 보낸다. 요청 응답에는 싣지 않는다. */
  announce(armed: SettingsArmed, panelId: string): void;
  /** 저장(성공·실패 모두) 뒤 설정을 다시 읽고 doctor를 다시 돌린다. */
  saved(): Promise<void>;
}

export interface SettingsStore {
  /** 설정과 보관함을 읽는다. 설정에 예전 형식의 비밀번호가 있으면 보관함으로 옮기고 설정에서 지운다. 한 번에 하나씩 돈다. */
  load(): Promise<LoadedSettings>;
  arm(input: unknown, panelId: string): SettingsConfirmation | SettingsReply;
  save(input: unknown, panelId: string): Promise<SettingsReply>;
}

const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? code : "unknown";
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const textOf = (value: JsonValue | undefined): string => (typeof value === "string" ? value : "");

const isStoredPassword = (value: unknown): value is StoredPassword =>
  isRecord(value) && typeof value.target === "string" && typeof value.password === "string";

function parsePasswords(raw: string | null): Stored | null {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Object.values(parsed).every(isStoredPassword)) return null;
    return parsed as Stored;
  } catch {
    return null;
  }
}

const refuse = (code: string, message: string, fields?: Partial<Record<SettingsField, string>>): SettingsReply =>
  fields === undefined ? { ok: false, code, message } : { ok: false, code, message, fields };

/** 합친 운영 줄이 CLI 형식으로 다시 읽히는 비밀번호만 쓴다. 아니면 없는 것으로 본다(지문·개발 명령을 깨지 않게). */
const usable = (password: string | undefined): password is string => password !== undefined && passwordProblem(password) === null;

export function createSettingsStore({ orca, now, log, announce, saved }: SettingsStoreInput): SettingsStore {
  let protection: SecretProtection = "unknown";
  /** 보관함의 운영 비밀번호. 읽지 못했으면 null이다(그 상태로는 비밀번호를 바꾸지 않는다). */
  let passwords: Stored | null = {};
  /** 설정에 아직 옮기지 못한 예전 비밀번호가 남아 있다. 그동안 설정 탭은 운영 접속 칸을 덮어쓰지 않는다. */
  let migrationPending = false;
  /** 이 worker가 설정 글·보관함에서 본 적 있는 계정·비밀번호. 바꾸거나 지운 값도 남은 기록·로그에서 계속 가린다. */
  const seenSecrets = new Set<string>();
  const remember = (stored: Stored | null) => {
    for (const { password } of Object.values(stored ?? {})) if (password !== "") seenSecrets.add(password);
  };
  let chain: Promise<unknown> = Promise.resolve();
  /** 패널마다 가장 최근의 저장 토큰 하나 */
  const tickets = new Map<string, { token: string; expiresAt: number }>();

  async function readProtection(): Promise<SecretProtection> {
    try {
      const { status } = await orca.host.call("secrets.protection", {});
      return status === "os-keyring" ? "os-keyring" : "unavailable";
    } catch (error) {
      log(`암호화 보관함 상태를 확인하지 못했습니다(${codeOf(error)}).`);
      return "unknown";
    }
  }

  async function readPasswords(): Promise<Stored | null> {
    try {
      const parsed = parsePasswords(await orca.secrets.get(PASSWORDS_KEY));
      if (parsed === null) log("암호화 보관함의 운영 비밀번호 형식이 올바르지 않습니다.");
      remember(parsed);
      return parsed;
    } catch (error) {
      log(`암호화 보관함에서 운영 비밀번호를 읽지 못했습니다(${codeOf(error)}).`);
      return null;
    }
  }

  async function writePasswords(next: Stored): Promise<void> {
    remember(next);
    if (Object.keys(next).length === 0) await orca.secrets.delete(PASSWORDS_KEY);
    else await orca.secrets.set(PASSWORDS_KEY, JSON.stringify(next));
    passwords = next;
  }

  /**
   * 예전 형식의 비밀번호를 보관함으로 옮긴다. 옮기지 못하면 그 이유(운영 기동을 막는다)를 준다.
   * 보관함에 쓰는 동안 다른 화면이 운영 접속을 바꿨으면 옛 글로 덮어쓰지 않고 바뀐 글로 다시 계산한다.
   */
  async function migrate(values: RawSettings, tries = MIGRATE_TRIES): Promise<{ values: RawSettings; error: string | null }> {
    const raw = textOf(values.prodDatabases);
    for (const value of prodSecretCandidates(raw)) seenSecrets.add(value);
    const stripped = stripProdPasswords(raw);
    migrationPending = stripped !== raw;
    if (!migrationPending) return { values, error: null };
    const parsed = parseProdSetting(raw);
    if (parsed.error !== null) {
      return {
        values,
        error: "운영 DB 접속 형식이 틀려 설정에 남은 비밀번호를 암호화 보관함으로 옮기지 못했습니다. Orca 설정에서 형식을 고치면 옮깁니다.",
      };
    }
    if (protection !== "os-keyring") {
      return { values, error: `${protection === "unavailable" ? UNAVAILABLE : UNKNOWN} 설정에 남은 운영 비밀번호는 쓰지 않으니 Orca 설정에서 지우세요.` };
    }
    if (passwords === null) return { values, error: `${UNREADABLE} 설정에 남은 운영 비밀번호도 옮기지 못했습니다.` };
    const inline = parsed.entries.filter((entry): entry is ProdLine & { password: string } => entry.password !== null);
    const broken = inline.find(({ password }) => passwordProblem(password) !== null);
    if (broken !== undefined) {
      return { values, error: `운영 DB 접속 ${broken.line}번째 줄의 비밀번호를 CLI에 넘길 수 없어 옮기지 않았습니다. Orca 설정에서 고치세요.` };
    }
    const merged: Stored = { ...passwords };
    for (const entry of inline) merged[entry.name] = { target: targetOf(entry), password: entry.password };
    try {
      if (inline.length > 0) await writePasswords(merged);
    } catch (error) {
      log(`운영 비밀번호를 암호화 보관함으로 옮기지 못했습니다(${codeOf(error)}).`);
      return { values, error: "운영 비밀번호를 암호화 보관함으로 옮기지 못해 운영 DB로 기동하지 않습니다. Orca를 다시 시작한 뒤 확인하세요." };
    }
    const latest = await orca.settings.get();
    if (textOf(latest.prodDatabases) !== raw) {
      // 보관함에 쓰는 사이 다른 화면이 운영 접속을 바꿨다. 옛 글로 덮어쓰지 않는다.
      if (tries > 1) return migrate(latest, tries - 1);
      return { values: latest, error: "운영 DB 접속이 계속 바뀌어 예전 비밀번호를 옮기지 못했습니다. 잠시 뒤 다시 확인하세요." };
    }
    try {
      await orca.settings.set("prodDatabases", stripped);
    } catch (error) {
      log(`보관함으로 옮긴 운영 비밀번호를 설정에서 지우지 못했습니다(${codeOf(error)}).`);
      return { values, error: "운영 비밀번호를 암호화 보관함에 옮겼지만 설정에서 지우지 못해 운영 DB로 기동하지 않습니다. Orca 설정에서 비밀번호 부분을 지우세요." };
    }
    migrationPending = false;
    log("설정에 있던 운영 비밀번호를 암호화 보관함으로 옮기고 설정에서 지웠습니다.");
    return { values: { ...latest, prodDatabases: stripped }, error: null };
  }

  /**
   * 형식이 맞는 목록에서 빠졌거나 접속 대상이 바뀐 이름의 비밀번호를 보관함에서 지운다. 어느 화면에서 바꿨든 같다.
   * 형식이 틀리면 건드리지 않는다. 지우지 못해도 대상이 묶여 있어 다른 접속에는 붙지 않는다.
   */
  async function prune(raw: string): Promise<void> {
    if (protection !== "os-keyring" || passwords === null || migrationPending) return;
    const parsed = parseProdSetting(raw);
    if (parsed.error !== null) return;
    const targets = new Map(parsed.entries.map((entry) => [entry.name, targetOf(entry)]));
    const current = passwords;
    const next = Object.fromEntries(Object.entries(current).filter(([name, { target }]) => targets.get(name) === target));
    if (Object.keys(next).length === Object.keys(current).length) return;
    try {
      await writePasswords(next);
    } catch (error) {
      log(`목록에서 빠진 운영 비밀번호를 보관함에서 지우지 못했습니다(${codeOf(error)}).`);
    }
  }

  function view(raw: string, migrationError: string | null): Omit<LoadedSettings, "values"> {
    const parsed = parseProdSetting(raw);
    const stored = passwords ?? {};
    /** 보관값은 지금 줄과 접속 대상이 같을 때만 쓴다. */
    const storedFor = (entry: ProdLine) => {
      const value = stored[entry.name];
      return value !== undefined && value.target === targetOf(entry) && usable(value.password) ? value.password : null;
    };
    const passwordOf = (entry: ProdLine) => (usable(entry.password ?? undefined) ? entry.password : storedFor(entry));
    const prodDatabases = parsed.error === null ? composeProd(parsed.entries, passwordOf) : raw;
    const saved = parsed.entries.map((entry) => storedFor(entry) !== null);
    const missing = saved.filter((has) => !has).length;
    const problem = migrationError;
    const blocked =
      parsed.error !== null || parsed.entries.length === 0
        ? problem
        : (problem ??
          (protection === "unavailable"
            ? UNAVAILABLE
            : protection === "unknown"
              ? UNKNOWN
              : passwords === null
                ? UNREADABLE
                : missing > 0
                  ? `비밀번호가 보관함에 없는 운영 접속이 ${missing}건 있어 운영 DB로 기동할 수 없습니다. 설정 탭에서 입력하세요.`
                  : null));
    // 한 줄이 틀려도 다른 줄·보관함의 값이 가림에서 빠지지 않게, 형식과 상관없이 모은다.
    const maskSecrets = [...new Set([...prodSecretCandidates(raw), ...seenSecrets])];
    return { prodDatabases, maskSecrets, prodSecrets: { protection, saved, blocked } };
  }

  async function read(): Promise<LoadedSettings> {
    protection = await readProtection();
    // 보관함을 쓸 수 없거나 상태를 모르면 읽지도 쓰지도 않는다(평문으로 되돌아가지 않는다).
    passwords = protection === "os-keyring" ? await readPasswords() : {};
    const migrated = await migrate(await orca.settings.get());
    const raw = textOf(migrated.values.prodDatabases);
    await prune(raw);
    return { values: migrated.values, ...view(raw, migrated.error) };
  }

  function serialized<T>(run: () => Promise<T>): Promise<T> {
    const next = chain.then(run);
    chain = next.catch(() => undefined);
    return next;
  }

  /** 토큰은 한 번만 쓴다. 다른 패널이 쓰려 했어도 그 토큰은 버린다. */
  function consume(token: unknown, panelId: string): boolean {
    if (typeof token !== "string") return false;
    const owner = [...tickets].find(([, ticket]) => ticket.token === token);
    if (owner === undefined) return false;
    tickets.delete(owner[0]);
    return owner[0] === panelId && now() <= owner[1].expiresAt;
  }

  /** 고친 칸만 검사한다. 고치지 않은 칸은 다른 화면에서 들어온 그대로 둔다. */
  function validate(
    changes: Partial<SettingsValues>,
    prodText: string,
    edits: Record<string, string | null>,
  ): Partial<Record<SettingsField, string>> {
    const fields: Partial<Record<SettingsField, string>> = {};
    for (const key of TOOL_KEYS) {
      const value = changes[key];
      const error = value === undefined ? null : toolPathError(value.trim());
      if (error !== null) fields[key] = `${TOOL_LABELS[key]}: ${error}`;
    }
    const dev = changes.devDatabases === undefined ? null : devSettingError(changes.devDatabases);
    if (dev !== null) fields.devDatabases = `개발 DB 허용 목록 ${dev}`;
    if (changes.prodDatabases !== undefined) {
      const inline = inlinePasswordLine(changes.prodDatabases);
      const prod = parseProdSetting(changes.prodDatabases);
      if (migrationPending) {
        fields.prodDatabases = PENDING;
      } else if (inline !== null) {
        fields.prodDatabases = `운영 DB 접속 ${inline}번째 줄: 비밀번호는 줄에 적지 말고 아래 비밀번호 칸에 입력하세요(주석 줄도 같습니다).`;
      } else if (prod.error !== null) {
        fields.prodDatabases = `운영 DB 접속 ${prod.error}`;
      }
    }
    const names = prodNames(prodText);
    const entries = Object.entries(edits);
    const problems = entries.flatMap(([name, value]) => {
      if (value === null) return [];
      const problem = passwordProblem(value);
      if (problem !== null) return [problem];
      return names.includes(name) ? [] : ["운영 DB 접속 목록에 없는 JNDI 이름의 비밀번호는 저장하지 않습니다."];
    });
    const problem =
      problems[0] ??
      (entries.length === 0
        ? null
        : protection !== "os-keyring"
          ? protection === "unavailable"
            ? UNAVAILABLE
            : UNKNOWN
          : passwords === null
            ? UNREADABLE
            : migrationPending
              ? PENDING
              : null);
    if (problem !== null) fields.passwords = problem;
    return fields;
  }

  type SaveInput = {
    changes: Partial<SettingsValues>;
    base: Partial<SettingsValues>;
    edits: Record<string, string | null>;
    /** 비밀번호 칸을 그린 운영 접속 글. 저장할 때의 운영 접속과 다르면 비밀번호를 붙이지 않는다. */
    prodView: string | null;
  };

  function parseSave(input: unknown): SaveInput | null {
    if (!isRecord(input) || !isRecord(input.changes) || !isRecord(input.base) || !isRecord(input.passwords)) return null;
    const { changes, base } = input;
    const keys = Object.keys(changes);
    if (!keys.every((key) => (EDITABLE_KEYS as readonly string[]).includes(key) && typeof changes[key] === "string")) return null;
    if (!keys.every((key) => typeof base[key] === "string")) return null;
    const edits = Object.entries(input.passwords);
    if (!edits.every(([, value]) => value === null || typeof value === "string")) return null;
    if (input.prodView !== undefined && typeof input.prodView !== "string") return null;
    const pick = (record: Record<string, unknown>) =>
      Object.fromEntries(keys.map((key) => [key, record[key] as string])) as Partial<SettingsValues>;
    return {
      changes: pick(changes),
      base: pick(base),
      edits: Object.fromEntries(edits) as Record<string, string | null>,
      prodView: typeof input.prodView === "string" ? input.prodView : null,
    };
  }

  /** 설정 탭이 보는 값. 운영 접속은 비밀번호를 지운 글이다. */
  const shownValue = (key: EditableKey, current: RawSettings) =>
    key === "prodDatabases" ? stripProdPasswords(textOf(current[key])) : textOf(current[key]);

  const CHANGED_ELSEWHERE = "고치는 동안 다른 화면에서 이 칸이 바뀌었습니다. 되돌리기로 새 값을 불러온 뒤 다시 고치세요.";

  async function write({ changes, base, edits, prodView }: SaveInput): Promise<SettingsReply> {
    const current = await orca.settings.get();
    const changedKeys = Object.keys(changes) as EditableKey[];
    const fields: Partial<Record<SettingsField, string>> = {};
    for (const key of changedKeys) if (shownValue(key, current) !== base[key]) fields[key] = CHANGED_ELSEWHERE;
    // 비밀번호는 칸을 그릴 때의 운영 접속에 붙인다. 그사이 다른 화면이 접속을 바꿨으면 붙이지 않는다.
    const prodText = changes.prodDatabases ?? textOf(current.prodDatabases);
    if (Object.keys(edits).length > 0 && prodView !== stripProdPasswords(prodText)) {
      fields.passwords = "비밀번호를 입력하는 동안 다른 화면에서 운영 DB 접속이 바뀌었습니다. 되돌리기로 새 값을 불러온 뒤 다시 입력하세요.";
    }
    if (Object.keys(fields).length > 0) return refuse("SETTINGS_CONFLICT", "다른 화면에서 바뀐 칸이 있어 아무것도 저장하지 않았습니다.", fields);
    const invalid = validate(changes, prodText, edits);
    if (Object.keys(invalid).length > 0) return refuse("SETTINGS_INVALID", "형식이 틀린 칸이 있어 아무것도 저장하지 않았습니다.", invalid);

    const before = passwords;
    let secretsChanged = false;
    if (protection === "os-keyring" && before !== null && !migrationPending && (changes.prodDatabases !== undefined || Object.keys(edits).length > 0)) {
      const targets = prodTargets(prodText);
      const parsed = parseProdSetting(prodText);
      // 형식이 맞는 목록에서 빠졌거나 대상이 바뀐 이름은 지운다. 목록 형식이 틀리면 남은 값을 지우지 않는다.
      const next: Stored =
        parsed.error === null
          ? Object.fromEntries(Object.entries(before).filter(([name, { target }]) => targets.get(name) === target))
          : { ...before };
      for (const [name, password] of Object.entries(edits)) {
        if (password === null) delete next[name];
        else next[name] = { target: targets.get(name)!, password };
      }
      if (JSON.stringify(next) !== JSON.stringify(before)) {
        try {
          await writePasswords(next);
          secretsChanged = true;
        } catch (error) {
          log(`운영 비밀번호를 암호화 보관함에 저장하지 못했습니다(${codeOf(error)}).`);
          return refuse("SECRET_WRITE_FAILED", "운영 비밀번호를 암호화 보관함에 저장하지 못해 아무것도 바꾸지 않았습니다.");
        }
      }
    }
    /** 보관함을 저장 전으로 되돌린다. 되돌리지 못해도 값이 접속 대상에 묶여 있어 다른 접속에는 붙지 않는다. */
    const restore = async () => {
      if (!secretsChanged || before === null) return;
      try {
        await writePasswords(before);
      } catch (error) {
        log(`보관함을 저장 전으로 되돌리지 못했습니다(${codeOf(error)}).`);
      }
    };
    if (secretsChanged && textOf((await orca.settings.get()).prodDatabases) !== textOf(current.prodDatabases)) {
      // 보관함에 쓰는 사이 다른 화면이 운영 접속을 바꿨다. 덮어쓰지 않는다.
      await restore();
      return refuse("SETTINGS_CONFLICT", "다른 화면에서 바뀐 칸이 있어 아무것도 저장하지 않았습니다.", { prodDatabases: CHANGED_ELSEWHERE });
    }
    for (const key of changedKeys) {
      const next = isToolKey(key) ? changes[key]!.trim() : changes[key]!;
      if (next === textOf(current[key])) continue;
      try {
        await orca.settings.set(key, next);
      } catch (error) {
        log(`설정을 저장하지 못했습니다(${key}, ${codeOf(error)}).`);
        await restore();
        return refuse("SETTINGS_WRITE_FAILED", "설정을 저장하지 못했습니다. 일부 칸은 저장됐을 수 있으니 다시 확인하세요.");
      }
    }
    return { ok: true };
  }

  return {
    load: () => serialized(read),
    arm(input, panelId) {
      if (!isRecord(input) || typeof input.requestId !== "string" || !/^[\w-]{1,64}$/.test(input.requestId)) {
        return refuse("INVALID_INPUT", "요청 형식이 올바르지 않습니다.");
      }
      // 패널을 알 수 없으면 토큰을 모든 패널에 보내게 되므로 만들지 않는다.
      if (typeof panelId !== "string" || panelId === "") return refuse("INVALID_INPUT", "요청 형식이 올바르지 않습니다.");
      // 지난 토큰은 버린다. 패널마다 가장 최근 것 하나만 남는다.
      for (const [owner, { expiresAt }] of tickets) if (now() > expiresAt) tickets.delete(owner);
      const token = randomUUID();
      tickets.set(panelId, { token, expiresAt: now() + SETTINGS_CONFIRM_SECONDS * 1_000 });
      announce({ requestId: input.requestId, token }, panelId);
      return { ok: true, expiresInSeconds: SETTINGS_CONFIRM_SECONDS };
    },
    async save(input, panelId) {
      if (!consume(isRecord(input) ? input.token : undefined, panelId)) {
        return refuse("SETTINGS_UNCONFIRMED", "설정 저장 확인이 없거나 시간이 지났습니다. 설정 탭에서 저장을 다시 누르세요.");
      }
      const parsed = parseSave(input);
      if (parsed === null) return refuse("INVALID_INPUT", "요청 형식이 올바르지 않습니다.");
      const reply = await serialized(() => write(parsed));
      // 실패해도 보관함·설정이 일부 바뀌었을 수 있어 다시 읽는다.
      if (reply.ok || reply.code === "SETTINGS_WRITE_FAILED") await saved();
      return reply;
    },
  };
}
