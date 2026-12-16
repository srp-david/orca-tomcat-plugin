import { randomUUID } from "node:crypto";
import type { JsonValue } from "orca";
import type { OrcaWorkerApi } from "orca/worker";
import { TOOL_KEYS } from "./contract.ts";
import {
  LEGACY_DEV_KEYS,
  LEGACY_KEYS,
  LEGACY_PASSWORDS_KEY,
  LEGACY_PROJECT,
  PROJECTS,
  isProject,
  passwordsKey,
  perProject,
  settingKey,
  type Project,
} from "./projects.ts";
import {
  EDITABLE_KEYS,
  FIELD_LABELS,
  composeProd,
  httpPortRangeError,
  inlinePasswordLine,
  isToolKey,
  normalizeHttpPortRange,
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
import { importBase, parseImport, type ImportedProject } from "./settings-transfer.ts";
import type {
  LegacyMigrationView,
  ProdBlock,
  ProdSecretsView,
  SecretProtection,
  SettingsArmed,
  SettingsConfirmation,
  SettingsReply,
} from "./protocol.ts";

/**
 * 운영 비밀번호를 프로젝트마다 JNDI 이름별로 담은 JSON 하나를 보관함 키 `prodPasswords.<프로젝트>`에 둔다(projects.ts).
 * 값마다 저장할 때의 접속 대상(settings-format.ts의 targetOf)을 함께 둬, 이름이 같아도 대상이 바뀐 줄에는 붙이지 않는다.
 * 프로젝트마다 JNDI 이름이 같고 운영 DB는 다르므로 한 프로젝트의 저장·정리는 다른 프로젝트 키를 건드리지 않는다.
 */
export const PASSWORDS_KEY = LEGACY_PASSWORDS_KEY;

/** 보관함 한 항목 */
/**
 * 보관함의 운영 비밀번호 한 건. copied는 예전 보관함 키에서 옮겨 온 복사본 표시다. 사람이 설정 탭에서 저장한 값에는 없다.
 * 예전 키를 다 옮기기 전에는 표시가 있는 복사본만 예전 키의 최신 값으로 바꾸고, 표시가 없는 값은 새 값으로 둔다.
 */
export type StoredPassword = { target: string; password: string; copied?: true };
type Stored = Record<string, StoredPassword>;

/** 설정 저장 토큰은 1단계 뒤 이 시간 안에, 그 패널에서 한 번만 쓸 수 있다. */
export const SETTINGS_CONFIRM_SECONDS = 60;

const UNAVAILABLE =
  "이 PC에서는 Orca 암호화 보관함(OS 키링)을 쓸 수 없어 운영 비밀번호를 저장하지 않습니다. 운영 DB로 기동할 수 없습니다.";
const UNKNOWN = "Orca 암호화 보관함의 상태를 확인하지 못해 운영 DB로 기동하지 않습니다. Orca를 다시 시작한 뒤 확인하세요.";
const UNREADABLE = "암호화 보관함에서 운영 비밀번호를 읽지 못해 운영 DB로 기동하지 않습니다.";
const PENDING =
  "설정에 아직 옮기지 못한 운영 비밀번호가 있어 운영 DB 접속과 비밀번호를 저장하지 않았습니다. 설정 탭 위쪽의 이유를 해결하거나 Orca 설정에서 고치세요.";
const VAULT_PENDING =
  "예전 보관함의 erp-gg 운영 비밀번호를 아직 옮기지 못해 비밀번호를 저장하지 않았습니다. 설정 탭 위쪽의 이유를 확인하세요.";
/**
 * 예전 보관함 키를 erp-gg 키로 다 옮겼다는 기록(플러그인 저장소). 기록이 있으면 예전 키를 다시 보지 않는다.
 * 그 뒤 예전 키가 다시 생겼다면 업데이트 전 플러그인이 쓴 값이라 옮기지 않는다.
 */
const VAULT_DONE_KEY = "legacyVaultMigrated";
/** 이전 중 다른 화면이 운영 접속을 계속 바꾸면 이만큼만 다시 계산하고 다음 변경 알림에 맡긴다. */
const MIGRATE_TRIES = 3;

/** settings.get이 돌려준 값. 설정 화면과 설정 탭이 같은 값을 쓴다. */
export type RawSettings = Record<string, JsonValue>;

/** 한 프로젝트의 설정을 worker가 쓰는 모양으로 읽은 값 */
export interface ProjectSettings {
  /** 그 프로젝트의 칸 값(운영 설정 글은 보관함으로 옮긴 뒤의 값, 비밀번호 포함 가능). 경로는 앞뒤 공백을 지우지 않은 원문이다. */
  values: SettingsValues;
  /**
   * CLI가 읽는 운영 목록. 보관함의 비밀번호를 붙였다. 형식이 틀리면 설정 글 그대로다.
   * 확인된 운영 start·restart에만 CLI에 넘긴다.
   */
  prodDatabases: string;
  prodSecrets: ProdSecretsView;
}

export interface LoadedSettings {
  /** 이전을 마친 뒤의 설정 전체 */
  values: RawSettings;
  projects: Record<Project, ProjectSettings>;
  /** 출력에서 가릴 운영 계정·비밀번호. 모든 프로젝트·예전 칸·보관함 값을 형식 검사와 상관없이 모은다. */
  maskSecrets: string[];
  /** 예전 전역 설정·보관함 키를 erp-gg로 옮기는 일의 상태 */
  legacy: LegacyMigrationView;
  /**
   * 아직 옮기지 못했거나 erp-gg 칸과 달라 남은 예전 운영 접속 칸의 원문. 옮기기 전까지도 운영 DB이므로 운영 지문 합집합에 넣는다.
   * CLI에 운영 목록으로 넘기지는 않는다.
   */
  legacyProd: string;
  /** 이 worker가 읽은 예전 개발 DB 허용 목록 글(비운 것 포함). 호스트 가림에만 쓴다. */
  legacyDevText: string;
}

export interface SettingsStoreInput {
  orca: Pick<OrcaWorkerApi, "settings" | "secrets" | "host" | "storage">;
  now(): number;
  log(message: string): void;
  /** 저장 토큰을 1단계를 요청한 패널에만 보낸다. 요청 응답에는 싣지 않는다. */
  announce(armed: SettingsArmed, panelId: string): void;
  /** 저장(성공·실패 모두) 뒤 설정을 다시 읽고 doctor를 다시 돌린다. */
  saved(): Promise<void>;
}

export interface SettingsStore {
  /** 설정과 보관함을 읽는다. 예전 칸·예전 형식의 비밀번호를 옮긴다. 한 번에 하나씩 돈다. */
  load(): Promise<LoadedSettings>;
  arm(input: unknown, panelId: string): SettingsConfirmation | SettingsReply;
  save(input: unknown, panelId: string): Promise<SettingsReply>;
  importSettings(input: unknown, panelId: string): Promise<SettingsReply>;
}

const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? code : "unknown";
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const textOf = (value: JsonValue | undefined): string => (typeof value === "string" ? value : "");

const isStoredPassword = (value: unknown): value is StoredPassword =>
  isRecord(value) && typeof value.target === "string" && typeof value.password === "string" && (value.copied === undefined || value.copied === true);

/**
 * 예전 키의 항목을 새 키에 합친다. 새 키에 사람이 저장한 값(copied 없음)이 있으면 그 값을 두고, 없거나 복사본이면 예전 값으로 둔다.
 * 지난 시도가 남긴 복사본 중 예전 키에서 빠진 이름은 지운다(예전 키에서 지운 비밀번호를 되살리지 않는다).
 * 이전을 마치면 표시를 걷어 내고(withoutCopied) 완료 기록을 남겨 그 뒤로는 합치지 않으므로, 합칠 때 표시가 남은 항목은 끝나지 않은 이전의 복사본뿐이다.
 */
function mergeLegacy(current: Stored, legacy: Stored): Stored {
  const merged: Stored = Object.fromEntries(Object.entries(current).filter(([name, entry]) => entry.copied !== true || Object.hasOwn(legacy, name)));
  for (const [name, { target, password }] of Object.entries(legacy)) {
    const existing = current[name];
    if (existing === undefined || existing.copied === true) merged[name] = { target, password, copied: true };
  }
  return merged;
}

const withoutCopied = (stored: Stored): Stored =>
  Object.fromEntries(Object.entries(stored).map(([name, { target, password }]) => [name, { target, password }]));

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

/** 한 프로젝트의 칸 값 */
export function projectValues(values: RawSettings, project: Project): SettingsValues {
  return Object.fromEntries(EDITABLE_KEYS.map((field) => [field, textOf(values[settingKey(project, field)])])) as SettingsValues;
}

const NO_LEGACY: LegacyMigrationView = { pending: [], conflicts: [], error: null };

export function createSettingsStore({ orca, now, log, announce, saved }: SettingsStoreInput): SettingsStore {
  let protection: SecretProtection = "unknown";
  /** 프로젝트별 보관함의 운영 비밀번호. 읽지 못했으면 null이다(그 상태로는 비밀번호를 바꾸지 않는다). */
  const passwords = perProject<Stored | null>(() => ({}));
  /** 설정에 아직 옮기지 못한 예전 형식 비밀번호가 남은 프로젝트. 그동안 설정 탭은 그 프로젝트의 운영 접속 칸을 덮어쓰지 않는다. */
  const migrationPending = perProject(() => false);
  /** 예전 보관함 키를 erp-gg 키로 아직 옮기지 못했다. 그동안 erp-gg 비밀번호는 바꾸지 않는다. */
  let vaultPending = false;
  let legacyProdOpen = false;
  /** 이 worker가 설정 글·보관함에서 본 적 있는 계정·비밀번호. 바꾸거나 지운 값도 남은 기록·로그에서 계속 가린다. */
  const seenSecrets = new Set<string>();
  const remember = (stored: Stored | null) => {
    for (const { password } of Object.values(stored ?? {})) if (password !== "") seenSecrets.add(password);
  };
  /** 이 worker가 읽은 예전 개발 DB 허용 목록 글. 비운 뒤에도 남은 기록·로그에서 그 호스트를 계속 가린다. */
  const seenDevTexts = new Set<string>();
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

  async function readPasswords(project: Project): Promise<Stored | null> {
    try {
      const parsed = parsePasswords(await orca.secrets.get(passwordsKey(project)));
      if (parsed === null) log(`암호화 보관함의 ${project} 운영 비밀번호 형식이 올바르지 않습니다.`);
      remember(parsed);
      return parsed;
    } catch (error) {
      log(`암호화 보관함에서 ${project} 운영 비밀번호를 읽지 못했습니다(${codeOf(error)}).`);
      return null;
    }
  }

  async function writePasswords(project: Project, next: Stored): Promise<void> {
    remember(next);
    if (Object.keys(next).length === 0) await orca.secrets.delete(passwordsKey(project));
    else await orca.secrets.set(passwordsKey(project), JSON.stringify(next));
    passwords[project] = next;
  }

  /**
   * 예전 전역 칸(경로 4개·운영 접속)을 erp-gg 칸으로 옮긴다. 예전 개발 DB 허용 목록은 쓰지 않으므로 옮기지 않는다. erp-gg 칸이 비었으면 복사하고 다시 읽어 같은지 본 뒤 예전 칸을 비운다.
   * 이미 같은 값이면 예전 칸만 비운다. 둘 다 값이 있고 다르면 아무것도 바꾸지 않고(erp-gg 칸을 쓴다) 충돌로 알린다.
   * Orca 설정에는 지우기가 없어 비운 값("")이 "지운 것"이다.
   */
  async function migrateLegacySettings(values: RawSettings): Promise<{ values: RawSettings; view: LegacyMigrationView }> {
    let current = values;
    const pending: EditableKey[] = [];
    const conflicts: EditableKey[] = [];
    let error: string | null = null;
    for (const field of LEGACY_KEYS) {
      const legacy = textOf(current[field]);
      if (field === "prodDatabases") for (const value of prodSecretCandidates(legacy)) seenSecrets.add(value);
      if (legacy === "") continue;
      const key = settingKey(LEGACY_PROJECT, field);
      try {
        const outcome = await moveLegacyField(field, key);
        if (outcome === "conflict") conflicts.push(field);
        else if (outcome === "changing") throw new Error("source_changing");
        else if (outcome === "moved") log(`예전 설정 ${field}을(를) ${key}로 옮겼습니다.`);
      } catch (cause) {
        log(`예전 설정 ${field}을(를) ${key}로 옮기지 못했습니다(${codeOf(cause)}).`);
        pending.push(field);
        error = "예전 설정을 erp-gg 칸으로 옮기지 못했습니다. 다음에 설정을 읽을 때 다시 옮깁니다(다시 입력하지 않아도 됩니다).";
      }
      current = await orca.settings.get();
    }
    return { values: current, view: { pending, conflicts, error } };
  }

  /**
   * 예전 칸 하나를 erp-gg 칸으로 옮긴다. 복사본을 다시 읽어 확인하고, 예전 칸도 다시 읽어 복사한 값 그대로일 때만 비운다.
   * 그사이 다른 화면이 예전 칸을 바꿨으면 지우지 않고 바뀐 값으로 다시 옮긴다(erp-gg 칸이 이 함수가 쓴 값일 때만).
   * Orca 설정에는 조건부 쓰기가 없어, 마지막으로 다시 읽은 뒤 비우기까지의 아주 짧은 사이는 남는다(README 남은 위험).
   */
  async function moveLegacyField(field: EditableKey, key: string): Promise<"moved" | "cleared" | "conflict" | "changing"> {
    let wrote: string | null = null;
    for (let attempt = 0; attempt < MIGRATE_TRIES; attempt++) {
      const legacy = textOf(await orca.settings.get(field));
      if (legacy === "") return "cleared";
      const target = textOf(await orca.settings.get(key));
      if (target !== "" && target !== legacy && target !== wrote) return "conflict";
      if (target !== legacy) {
        await orca.settings.set(key, legacy);
        if (textOf(await orca.settings.get(key)) !== legacy) throw new Error("copy_mismatch");
        wrote = legacy;
      }
      if (textOf(await orca.settings.get(field)) !== legacy) continue;
      await orca.settings.set(field, "");
      return wrote === null ? "cleared" : "moved";
    }
    return "changing";
  }

  /**
   * 예전 보관함 키(prodPasswords)를 erp-gg 키로 옮긴다(mergeLegacy). 새 키에 쓰고 다시 읽어 같은지 보고,
   * 예전 키도 다시 읽어 옮긴 값 그대로일 때만 지운다. 그사이 예전 키가 바뀌었으면 바뀐 값으로 다시 합친다.
   * 옮기지 못하면 예전 키를 그대로 두고 erp-gg 운영 기동을 막는 이유를 준다(다음에 읽을 때 다시 옮긴다).
   * 예전 운영 접속 칸을 아직 옮기지 못했으면(hold) 보관함은 옮기지 않고 erp-gg 비밀번호를 잠근다. 비어 있는 erp-gg 운영 접속을
   * 기준으로 옮긴 비밀번호를 정리해 원본까지 잃지 않게 하려는 것이다.
   */
  async function migrateLegacyVault(hold: boolean): Promise<{ block: string | null; notice: string | null }> {
    vaultPending = false;
    if (protection !== "os-keyring") return { block: null, notice: null };
    const done = await readVaultDone();
    if (done === "yes") return { block: null, notice: null };
    let legacyRaw: string | null;
    try {
      legacyRaw = await orca.secrets.get(LEGACY_PASSWORDS_KEY);
    } catch (cause) {
      log(`예전 보관함 키를 읽지 못했습니다(${codeOf(cause)}).`);
      vaultPending = true;
      const block = "예전 보관함의 erp-gg 운영 비밀번호를 읽지 못해 erp-gg 운영 DB로 기동하지 않습니다. Orca를 다시 시작한 뒤 확인하세요(다시 입력하지 않아도 됩니다).";
      return { block, notice: block };
    }
    if (done === "unknown") {
      // 이미 옮겼는지 모르면 옮기지 않는다(업데이트 전 플러그인이 다시 만든 예전 키로 옮긴 값을 덮지 않게).
      if (legacyRaw === null) return { block: null, notice: null };
      vaultPending = true;
      const block = "플러그인 저장소를 읽지 못해 예전 보관함의 erp-gg 운영 비밀번호를 옮기지 않았습니다. erp-gg 운영 DB로 기동하지 않으며, 다음에 설정을 읽을 때 다시 옮깁니다(다시 입력하지 않아도 됩니다).";
      return { block, notice: block };
    }
    const key = passwordsKey(LEGACY_PROJECT);
    if (legacyRaw === null) {
      // 예전 키가 없는데 끝나지 않은 이전의 복사본이 남았으면 예전 키가 지워진 것이다. 아래에서 빈 예전 키로 합쳐 복사본을 지운다.
      if (!(await hasCopies(key))) return { block: null, notice: null };
    } else if (parsePasswords(legacyRaw) === null) {
      // 읽을 수 없는 값은 옮길 것이 없다. 지우지 않고 두며, erp-gg 비밀번호는 새로 입력할 수 있게 막지 않는다.
      log("예전 보관함 키의 형식이 올바르지 않아 옮기지 않았습니다.");
      return { block: null, notice: "예전 보관함의 운영 비밀번호 형식이 올바르지 않아 옮기지 않았습니다. 설정 탭에서 erp-gg 운영 비밀번호를 다시 입력하세요." };
    }
    vaultPending = true;
    // 운영 접속 칸이 막힌 이유를 erp-gg 운영 기동 차단으로 이미 보인다. 보관함은 그 칸을 옮긴 뒤 옮긴다.
    if (hold) return { block: null, notice: null };
    const failed = "예전 보관함의 erp-gg 운영 비밀번호를 새 자리로 옮기지 못해 erp-gg 운영 DB로 기동하지 않습니다. 다음에 설정을 읽을 때 다시 옮깁니다(다시 입력하지 않아도 됩니다).";
    try {
      for (let attempt = 0; attempt < MIGRATE_TRIES; attempt++) {
        // 예전 키가 없으면(지워졌으면) 빈 목록으로 합쳐, 지운 비밀번호의 복사본을 되살리지 않는다.
        const legacy = parsePasswords(legacyRaw);
        if (legacy === null) throw new Error("source_invalid");
        remember(legacy);
        // 쓰기 직전에 새 키를 다시 읽어 합친다. 그사이 사람이 저장한 값은 덮어쓰지 않는다.
        const current = parsePasswords(await orca.secrets.get(key));
        if (current === null) throw new Error("target_unreadable");
        remember(current);
        const merged = JSON.stringify(mergeLegacy(current, legacy));
        if (merged !== JSON.stringify(current)) {
          await orca.secrets.set(key, merged);
          // 확인이 어긋나면 되돌리지 않는다. 예전 키를 두고 다음에 읽을 때 지금 새 키 내용에 다시 합친다(복사본 표시로 구분한다).
          if (JSON.stringify(parsePasswords(await orca.secrets.get(key))) !== merged) throw new Error("copy_mismatch");
        }
        const again = await orca.secrets.get(LEGACY_PASSWORDS_KEY);
        if (again === legacyRaw) {
          if (legacyRaw !== null) await orca.secrets.delete(LEGACY_PASSWORDS_KEY);
          vaultPending = false;
          log("예전 보관함 키의 운영 비밀번호를 erp-gg 키로 옮기고 예전 키를 지웠습니다.");
          await clearCopiedMarks(key);
          await markVaultDone();
          return { block: null, notice: null };
        }
        legacyRaw = again;
      }
      throw new Error("source_changing");
    } catch (cause) {
      log(`예전 보관함 키를 erp-gg 키로 옮기지 못했습니다(${codeOf(cause)}).`);
      return { block: failed, notice: failed };
    }
  }

  async function readVaultDone(): Promise<"yes" | "no" | "unknown"> {
    try {
      return (await orca.storage.get(VAULT_DONE_KEY)) === "done" ? "yes" : "no";
    } catch (cause) {
      log(`예전 보관함 이전 기록을 읽지 못했습니다(${codeOf(cause)}).`);
      return "unknown";
    }
  }

  /**
   * 다 옮긴 뒤 기록한다. 실패하면 로그만 남긴다. 다음에 읽을 때 기록을 다시 쓰는 것은 복사본 표시가 남아 있을 때뿐이다
   * (그때는 남은 복사본을 지운 뒤 기록한다). 표시를 이미 걷어 냈으면 예전 키도 복사본도 없어 기록 없이 지나간다(README 남은 위험 R11).
   */
  async function markVaultDone(): Promise<void> {
    try {
      await orca.storage.set(VAULT_DONE_KEY, "done");
    } catch (cause) {
      log(`예전 보관함 이전 기록을 남기지 못했습니다(${codeOf(cause)}).`);
    }
  }

  async function hasCopies(key: string): Promise<boolean> {
    try {
      const current = parsePasswords(await orca.secrets.get(key));
      return current !== null && Object.values(current).some(({ copied }) => copied === true);
    } catch {
      // 읽지 못하면 아래 이전 단계가 다시 읽다 실패해 막는다.
      return true;
    }
  }

  /**
   * 이전을 마친 뒤 복사본 표시를 걷어 낸다. 실패해도 완료 기록이 남으면 표시는 다시 읽지 않는다.
   * 둘 다 실패하면 다음에 읽을 때 남은 복사본을 지워진 원본의 것으로 보고 지운다(운영 기동이 막히는 쪽으로만 실패한다. README 남은 위험).
   */
  async function clearCopiedMarks(key: string): Promise<void> {
    try {
      const current = parsePasswords(await orca.secrets.get(key));
      if (current === null || !Object.values(current).some(({ copied }) => copied === true)) return;
      await orca.secrets.set(key, JSON.stringify(withoutCopied(current)));
    } catch (cause) {
      log(`erp-gg 보관함 키의 복사본 표시를 걷어 내지 못했습니다(${codeOf(cause)}).`);
    }
  }

  /**
   * 더 이상 쓰지 않는 예전 개발 DB 허용 목록 설정 값을 비운다(Orca 설정에는 지우기가 없어 빈 값이 지운 것이다). 화면에는 알리지 않고,
   * 비우지 못하면 로그만 남기고 다음에 설정을 읽을 때 다시 비운다.
   */
  async function clearLegacyDev(values: RawSettings): Promise<RawSettings> {
    let current = values;
    for (const key of LEGACY_DEV_KEYS) {
      const text = textOf(current[key]);
      if (text === "") continue;
      seenDevTexts.add(text);
      try {
        await orca.settings.set(key, "");
        current = { ...current, [key]: "" };
        log(`더 이상 쓰지 않는 예전 개발 DB 허용 목록 설정(${key})을 비웠습니다.`);
      } catch (cause) {
        log(`더 이상 쓰지 않는 예전 개발 DB 허용 목록 설정(${key})을 비우지 못했습니다(${codeOf(cause)}). 다음에 설정을 읽을 때 다시 비웁니다.`);
      }
    }
    return current;
  }

  /**
   * 한 프로젝트의 예전 형식 비밀번호를 보관함으로 옮긴다. 옮기지 못하면 그 이유(그 프로젝트의 운영 기동을 막는다)를 준다.
   * 보관함에 쓰는 동안 다른 화면이 운영 접속을 바꿨으면 옛 글로 덮어쓰지 않고 바뀐 글로 다시 계산한다.
   */
  async function migrate(
    project: Project,
    values: RawSettings,
    tries = MIGRATE_TRIES,
  ): Promise<{ values: RawSettings; error: string | null }> {
    const key = settingKey(project, "prodDatabases");
    const raw = textOf(values[key]);
    for (const value of prodSecretCandidates(raw)) seenSecrets.add(value);
    const stripped = stripProdPasswords(raw);
    migrationPending[project] = stripped !== raw;
    if (!migrationPending[project]) return { values, error: null };
    const parsed = parseProdSetting(raw);
    if (parsed.error !== null) {
      return {
        values,
        error: `${project} 운영 DB 접속 형식이 틀려 설정에 남은 비밀번호를 암호화 보관함으로 옮기지 못했습니다. 설정 탭에서 형식을 고치면 옮깁니다.`,
      };
    }
    if (protection !== "os-keyring") {
      return { values, error: `${protection === "unavailable" ? UNAVAILABLE : UNKNOWN} 설정에 남은 운영 비밀번호는 쓰지 않으니 Orca 설정에서 지우세요.` };
    }
    const stored = passwords[project];
    if (stored === null) return { values, error: `${UNREADABLE} 설정에 남은 운영 비밀번호도 옮기지 못했습니다.` };
    if (project === LEGACY_PROJECT && vaultPending) return { values, error: VAULT_PENDING };
    const inline = parsed.entries.filter((entry): entry is ProdLine & { password: string } => entry.password !== null);
    const broken = inline.find(({ password }) => passwordProblem(password) !== null);
    if (broken !== undefined) {
      return { values, error: `${project} 운영 DB 접속 ${broken.line}번째 줄의 비밀번호를 CLI에 넘길 수 없어 옮기지 않았습니다. Orca 설정에서 고치세요.` };
    }
    const merged: Stored = { ...stored };
    for (const entry of inline) merged[entry.name] = { target: targetOf(entry), password: entry.password };
    try {
      if (inline.length > 0) await writePasswords(project, merged);
    } catch (error) {
      log(`${project} 운영 비밀번호를 암호화 보관함으로 옮기지 못했습니다(${codeOf(error)}).`);
      return { values, error: "운영 비밀번호를 암호화 보관함으로 옮기지 못해 운영 DB로 기동하지 않습니다. Orca를 다시 시작한 뒤 확인하세요." };
    }
    const latest = await orca.settings.get();
    if (textOf(latest[key]) !== raw) {
      // 보관함에 쓰는 사이 다른 화면이 운영 접속을 바꿨다. 옛 글로 덮어쓰지 않는다.
      if (tries > 1) return migrate(project, latest, tries - 1);
      return { values: latest, error: "운영 DB 접속이 계속 바뀌어 예전 비밀번호를 옮기지 못했습니다. 잠시 뒤 다시 확인하세요." };
    }
    try {
      await orca.settings.set(key, stripped);
    } catch (error) {
      log(`보관함으로 옮긴 ${project} 운영 비밀번호를 설정에서 지우지 못했습니다(${codeOf(error)}).`);
      return { values, error: "운영 비밀번호를 암호화 보관함에 옮겼지만 설정에서 지우지 못해 운영 DB로 기동하지 않습니다. Orca 설정에서 비밀번호 부분을 지우세요." };
    }
    migrationPending[project] = false;
    log(`설정에 있던 ${project} 운영 비밀번호를 암호화 보관함으로 옮기고 설정에서 지웠습니다.`);
    return { values: { ...latest, [key]: stripped }, error: null };
  }

  /** 그 프로젝트의 비밀번호를 지금 바꿀 수 없는 이유. 없으면 null이다. */
  function secretsLocked(project: Project): boolean {
    return protection !== "os-keyring" || passwords[project] === null || migrationPending[project] || (project === LEGACY_PROJECT && vaultPending);
  }

  /**
   * 형식이 맞는 목록에서 빠졌거나 접속 대상이 바뀐 이름의 비밀번호를 그 프로젝트의 보관함 키에서 지운다. 어느 화면에서 바꿨든 같다.
   * 형식이 틀리면 건드리지 않는다. 지우지 못해도 대상이 묶여 있어 다른 접속에는 붙지 않는다.
   */
  async function prune(project: Project, raw: string): Promise<void> {
    const current = passwords[project];
    if (secretsLocked(project) || current === null) return;
    const parsed = parseProdSetting(raw);
    if (parsed.error !== null) return;
    const targets = new Map(parsed.entries.map((entry) => [entry.name, targetOf(entry)]));
    const next = Object.fromEntries(Object.entries(current).filter(([name, { target }]) => targets.get(name) === target));
    if (Object.keys(next).length === Object.keys(current).length) return;
    try {
      await writePasswords(project, next);
    } catch (error) {
      log(`목록에서 빠진 ${project} 운영 비밀번호를 보관함에서 지우지 못했습니다(${codeOf(error)}).`);
    }
  }

  function view(project: Project, raw: string, migrationError: string | null): Omit<ProjectSettings, "values"> {
    const parsed = parseProdSetting(raw);
    const stored = passwords[project] ?? {};
    /** 보관값은 지금 줄과 접속 대상이 같을 때만 쓴다. */
    const storedFor = (entry: ProdLine) => {
      const value = stored[entry.name];
      return value !== undefined && value.target === targetOf(entry) && usable(value.password) ? value.password : null;
    };
    const passwordOf = (entry: ProdLine) => (usable(entry.password ?? undefined) ? entry.password : storedFor(entry));
    const prodDatabases = parsed.error === null ? composeProd(parsed.entries, passwordOf) : raw;
    const saved = parsed.entries.map((entry) => storedFor(entry) !== null);
    const missing = saved.filter((has) => !has).length;
    const problem: ProdBlock | null = migrationError === null ? null : { cause: "migration", message: migrationError };
    const vault = (message: string): ProdBlock => ({ cause: "vault", message });
    const blocked =
      parsed.error !== null || parsed.entries.length === 0
        ? problem
        : (problem ??
          (protection === "unavailable"
            ? vault(UNAVAILABLE)
            : protection === "unknown"
              ? vault(UNKNOWN)
              : passwords[project] === null
                ? vault(UNREADABLE)
                : missing > 0
                  ? {
                      cause: "missing-passwords",
                      message: `${project} 운영 접속 ${missing}건의 비밀번호가 보관함에 없어 운영 DB로 기동할 수 없습니다. 설정 탭에서 ${project}을(를) 고르고 입력하세요.`,
                    }
                  : null));
    return { prodDatabases, prodSecrets: { protection, saved, blocked } };
  }

  async function read(): Promise<LoadedSettings> {
    protection = await readProtection();
    const legacySettings = await migrateLegacySettings(await orca.settings.get());
    legacyProdOpen = legacySettings.view.conflicts.includes("prodDatabases") || legacySettings.view.pending.includes("prodDatabases");
    const vault = await migrateLegacyVault(legacyProdOpen);
    // 보관함을 쓸 수 없거나 상태를 모르면 읽지도 쓰지도 않는다(평문으로 되돌아가지 않는다).
    for (const project of PROJECTS) passwords[project] = protection === "os-keyring" ? await readPasswords(project) : {};
    let values = await clearLegacyDev(legacySettings.values);
    const errors = perProject<string | null>(() => null);
    for (const project of PROJECTS) {
      const migrated = await migrate(project, values);
      values = migrated.values;
      errors[project] = migrated.error;
    }
    if (legacyProdOpen) {
      errors[LEGACY_PROJECT] ??=
        "예전 운영 DB 접속 칸(prodDatabases)에 erp-gg 운영 접속과 다른 값이 남아 erp-gg 운영 DB로 기동하지 않습니다. 설정 탭 위쪽 안내대로 정리하세요.";
    }
    if (vault.block !== null) errors[LEGACY_PROJECT] ??= vault.block;
    const projects = perProject((project): ProjectSettings => {
      const raw = textOf(values[settingKey(project, "prodDatabases")]);
      return { values: projectValues(values, project), ...view(project, raw, errors[project]) };
    });
    for (const project of PROJECTS) await prune(project, textOf(values[settingKey(project, "prodDatabases")]));
    // 한 줄이 틀려도 다른 줄·보관함·예전 칸의 값이 가림에서 빠지지 않게, 형식과 상관없이 모은다.
    const fromText = PROJECTS.flatMap((project) => prodSecretCandidates(textOf(values[settingKey(project, "prodDatabases")])));
    const maskSecrets = [...new Set([...fromText, ...prodSecretCandidates(textOf(values.prodDatabases)), ...seenSecrets])];
    const legacy = { ...legacySettings.view, error: legacySettings.view.error ?? vault.notice };
    return {
      values,
      projects,
      maskSecrets,
      legacy: legacy.pending.length + legacy.conflicts.length === 0 && legacy.error === null ? NO_LEGACY : legacy,
      legacyProd: textOf(values.prodDatabases),
      legacyDevText: [...seenDevTexts].join("\n"),
    };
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

  /** 고친 칸만 검사한다. 고치지 않은 칸은 다른 화면에서 들어온 그대로 둔다. 문구에는 프로젝트 이름과 칸 이름을 앞에 둔다. */
  function validate(
    project: Project,
    changes: Partial<SettingsValues>,
    prodText: string,
    edits: Record<string, string | null>,
  ): Partial<Record<SettingsField, string>> {
    const fields: Partial<Record<SettingsField, string>> = {};
    for (const key of TOOL_KEYS) {
      const value = changes[key];
      const error = value === undefined ? null : toolPathError(value.trim());
      if (error !== null) fields[key] = `${project} ${TOOL_LABELS[key]}: ${error}`;
    }
    if (changes.httpPortRange !== undefined) {
      const error = httpPortRangeError(changes.httpPortRange);
      if (error !== null) fields.httpPortRange = `${project} HTTP 포트 대역: ${error}`;
    }
    if (changes.prodDatabases !== undefined) {
      const inline = inlinePasswordLine(changes.prodDatabases);
      const prod = parseProdSetting(changes.prodDatabases);
      if (migrationPending[project]) {
        fields.prodDatabases = PENDING;
      } else if (inline !== null) {
        fields.prodDatabases = `${project} 운영 DB 접속 ${inline}번째 줄: 비밀번호는 줄에 적지 말고 아래 비밀번호 칸에 입력하세요(주석 줄도 같습니다).`;
      } else if (prod.error !== null) {
        fields.prodDatabases = `${project} 운영 DB 접속 ${prod.error}`;
      }
    }
    const names = prodNames(prodText);
    const entries = Object.entries(edits);
    const problems = entries.flatMap(([name, value]) => {
      if (value === null) return [];
      const problem = passwordProblem(value);
      if (problem !== null) return [`${name}: ${problem}`];
      return names.includes(name) ? [] : [`${project} 운영 DB 접속 목록에 없는 JNDI 이름(${name})의 비밀번호는 저장하지 않습니다.`];
    });
    const problem =
      problems[0] ??
      (entries.length === 0
        ? null
        : protection !== "os-keyring"
          ? protection === "unavailable"
            ? UNAVAILABLE
            : UNKNOWN
          : passwords[project] === null
            ? UNREADABLE
            : migrationPending[project]
              ? PENDING
              : project === LEGACY_PROJECT && vaultPending
                ? VAULT_PENDING
                : null);
    if (problem !== null) fields.passwords = problem;
    return fields;
  }

  type SaveInput = {
    project: Project;
    changes: Partial<SettingsValues>;
    base: Partial<SettingsValues>;
    edits: Record<string, string | null>;
    /** 비밀번호 칸을 그린 운영 접속 글. 저장할 때의 운영 접속과 다르면 비밀번호를 붙이지 않는다. */
    prodView: string | null;
  };

  function parseSave(input: unknown): SaveInput | null {
    if (!isRecord(input) || !isProject(input.project)) return null;
    if (!isRecord(input.changes) || !isRecord(input.base) || !isRecord(input.passwords)) return null;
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
      project: input.project,
      changes: pick(changes),
      base: pick(base),
      edits: Object.fromEntries(edits) as Record<string, string | null>,
      prodView: typeof input.prodView === "string" ? input.prodView : null,
    };
  }

  /** 설정 탭이 보는 값. 운영 접속은 비밀번호를 지운 글이다. */
  const shownValue = (project: Project, key: EditableKey, current: RawSettings) => {
    const value = textOf(current[settingKey(project, key)]);
    return key === "prodDatabases" ? stripProdPasswords(value) : value;
  };

  const changedElsewhere = (project: Project, key: EditableKey) =>
    `고치는 동안 다른 화면에서 ${project} ${FIELD_LABELS[key]}이(가) 바뀌었습니다. 되돌리기로 새 값을 불러온 뒤 다시 고치세요.`;

  async function write({ project, changes, base, edits, prodView }: SaveInput): Promise<SettingsReply> {
    const current = await orca.settings.get();
    const prodKey = settingKey(project, "prodDatabases");
    const changedKeys = Object.keys(changes) as EditableKey[];
    const fields: Partial<Record<SettingsField, string>> = {};
    for (const key of changedKeys) if (shownValue(project, key, current) !== base[key]) fields[key] = changedElsewhere(project, key);
    // 비밀번호는 칸을 그릴 때의 운영 접속에 붙인다. 그사이 다른 화면이 접속을 바꿨으면 붙이지 않는다.
    const prodText = changes.prodDatabases ?? textOf(current[prodKey]);
    if (Object.keys(edits).length > 0 && prodView !== stripProdPasswords(prodText)) {
      fields.passwords = `비밀번호를 입력하는 동안 다른 화면에서 ${project} 운영 DB 접속이 바뀌었습니다. 되돌리기로 새 값을 불러온 뒤 다시 입력하세요.`;
    }
    if (Object.keys(fields).length > 0) return refuse("SETTINGS_CONFLICT", `다른 화면에서 바뀐 ${project} 칸이 있어 아무것도 저장하지 않았습니다.`, fields);
    const invalid = validate(project, changes, prodText, edits);
    if (Object.keys(invalid).length > 0) return refuse("SETTINGS_INVALID", `${project}에 형식이 틀린 칸이 있어 아무것도 저장하지 않았습니다.`, invalid);

    const before = passwords[project];
    let secretsChanged = false;
    if (!secretsLocked(project) && before !== null && (changes.prodDatabases !== undefined || Object.keys(edits).length > 0)) {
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
          await writePasswords(project, next);
          secretsChanged = true;
        } catch (error) {
          log(`${project} 운영 비밀번호를 암호화 보관함에 저장하지 못했습니다(${codeOf(error)}).`);
          return refuse("SECRET_WRITE_FAILED", `${project} 운영 비밀번호를 암호화 보관함에 저장하지 못해 아무것도 바꾸지 않았습니다.`);
        }
      }
    }
    /** 보관함을 저장 전으로 되돌린다. 되돌리지 못해도 값이 접속 대상에 묶여 있어 다른 접속에는 붙지 않는다. */
    const restore = async () => {
      if (!secretsChanged || before === null) return;
      try {
        await writePasswords(project, before);
      } catch (error) {
        log(`${project} 보관함을 저장 전으로 되돌리지 못했습니다(${codeOf(error)}).`);
      }
    };
    if (secretsChanged && textOf((await orca.settings.get())[prodKey]) !== textOf(current[prodKey])) {
      // 보관함에 쓰는 사이 다른 화면이 운영 접속을 바꿨다. 덮어쓰지 않는다.
      await restore();
      return refuse("SETTINGS_CONFLICT", `다른 화면에서 바뀐 ${project} 칸이 있어 아무것도 저장하지 않았습니다.`, {
        prodDatabases: changedElsewhere(project, "prodDatabases"),
      });
    }
    // Orca SettingsApi(get·set)에는 원자적 조건부 쓰기가 없다. 각 칸 쓰기 직전에 최신 값을 다시 읽어
    // 다중 칸 저장 중 외부 변경이 끼는 구간을 최소화하며, 마지막 get→set 사이의 짧은 경쟁 구간은 남은 위험으로 문서화한다.
    let wroteAny = false;
    let prodWritten = false;
    for (const key of changedKeys) {
      const next = isToolKey(key)
        ? changes[key]!.trim()
        : key === "httpPortRange"
          ? normalizeHttpPortRange(changes[key]!)
          : changes[key]!;
      const settingName = settingKey(project, key);
      let latestRaw: string;
      try {
        latestRaw = textOf(await orca.settings.get(settingName));
      } catch (error) {
        log(`저장 전 설정을 다시 읽지 못했습니다(${settingName}, ${codeOf(error)}).`);
        if (!prodWritten) await restore();
        return refuse("SETTINGS_WRITE_FAILED", `${project} 설정을 저장하지 못했습니다. 일부 칸은 저장됐을 수 있으니 다시 확인하세요.`);
      }
      const latestShown = key === "prodDatabases" ? stripProdPasswords(latestRaw) : latestRaw;
      if (latestShown !== base[key]) {
        if (!prodWritten) await restore();
        return refuse(
          "SETTINGS_CONFLICT",
          wroteAny
            ? `저장하는 동안 다른 화면에서 ${project} ${FIELD_LABELS[key]}이(가) 바뀌어 그 칸은 덮어쓰지 않았습니다. 일부 칸은 저장됐을 수 있으니 되돌리기로 새 값을 확인하세요.`
            : `다른 화면에서 바뀐 ${project} 칸이 있어 아무것도 저장하지 않았습니다.`,
          { [key]: changedElsewhere(project, key) },
        );
      }
      if (next === latestRaw) continue;
      try {
        await orca.settings.set(settingName, next);
        wroteAny = true;
        if (key === "prodDatabases") prodWritten = true;
      } catch (error) {
        log(`설정을 저장하지 못했습니다(${settingName}, ${codeOf(error)}).`);
        await restore();
        return refuse("SETTINGS_WRITE_FAILED", `${project} 설정을 저장하지 못했습니다. 일부 칸은 저장됐을 수 있으니 다시 확인하세요.`);
      }
    }
    return { ok: true };
  }

  async function writeImport(projects: readonly ImportedProject[], base: Record<string, string>): Promise<SettingsReply> {
    const current = await orca.settings.get();
    if (projects.some(({ project }) => project === LEGACY_PROJECT) && (legacyProdOpen || vaultPending)) {
      return refuse("SETTINGS_INVALID", "예전 설정을 erp-gg로 옮기는 일이 끝나지 않아 아무것도 저장하지 않았습니다. 설정 탭 위쪽 안내를 먼저 해결하세요.");
    }
    for (const { project, text } of projects) {
      const raw = textOf(current[settingKey(project, "prodDatabases")]);
      const currentBase = importBase(project, raw);
      if (!currentBase.ok) return refuse("SETTINGS_INVALID", currentBase.problem);
      if (currentBase.base !== base[project]) {
        return refuse("SETTINGS_CONFLICT", `미리보기 뒤 다른 화면에서 ${project} 운영 DB 접속이 바뀌어 아무것도 저장하지 않았습니다. 미리보기를 다시 누르세요.`);
      }
      const problem = validate(project, { prodDatabases: text }, text, {}).prodDatabases;
      if (problem !== undefined) return refuse("SETTINGS_INVALID", `${project} 운영 DB 접속을 가져올 수 없어 아무것도 저장하지 않았습니다. ${problem}`);
    }
    const done: Project[] = [];
    for (const { project, text } of projects) {
      let reply: SettingsReply;
      try {
        reply = await write({ project, changes: { prodDatabases: text }, base: { prodDatabases: shownValue(project, "prodDatabases", current) }, edits: {}, prodView: null });
      } catch (cause) {
        log(`${project} 운영 DB 접속을 가져오는 중 설정을 읽거나 쓰지 못했습니다(${codeOf(cause)}).`);
        reply = refuse("SETTINGS_WRITE_FAILED", `${project} 운영 DB 접속을 저장하지 못했습니다. 일부 저장됐을 수 있으니 설정 탭에서 확인하세요.`);
      }
      if (!reply.ok) {
        if (done.length === 0) return reply;
        return refuse(
          "SETTINGS_WRITE_FAILED",
          `${done.join(", ")} 운영 DB 접속은 저장했고 ${project}에서 멈췄습니다(${reply.message}) 일부 저장됐을 수 있으니 설정 탭에서 확인하세요.`,
        );
      }
      done.push(project);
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
    async importSettings(input, panelId) {
      if (!consume(isRecord(input) ? input.token : undefined, panelId)) {
        return refuse("SETTINGS_UNCONFIRMED", "설정 저장 확인이 없거나 시간이 지났습니다. 설정 탭에서 확인하고 저장을 다시 누르세요.");
      }
      if (!isRecord(input) || typeof input.text !== "string" || !isRecord(input.base)) return refuse("INVALID_INPUT", "요청 형식이 올바르지 않습니다.");
      // 패널이 보낸 검사 결과는 믿지 않고 원문을 같은 순수 함수로 다시 검사한다. 거절한 원문은 어디에도 남기지 않는다.
      const parsed = parseImport(input.text);
      if (!parsed.ok) return refuse("SETTINGS_INVALID", parsed.error);
      const { base } = input;
      if (!parsed.projects.every(({ project }) => typeof base[project] === "string")) return refuse("INVALID_INPUT", "요청 형식이 올바르지 않습니다.");
      const reply = await serialized(() => writeImport(parsed.projects, base as Record<string, string>));
      if (!reply.ok && reply.code !== "SETTINGS_WRITE_FAILED") return reply;
      try {
        await saved();
        return reply;
      } catch (error) {
        log(`가져오기를 저장한 뒤 설정을 다시 읽지 못했습니다(${codeOf(error)}).`);
        // worker는 설정이 바뀔 때와 시작할 때만 설정을 읽어 운영 지문을 다시 쓴다.
        const stale =
          "설정을 다시 읽지 못해 운영 DB 차단 기준(운영 지문)이 아직 바뀌지 않았을 수 있습니다. 그동안 새로 가져온 운영 DB는 개발 기동에서 막히지 않을 수 있으니, Orca를 다시 시작해 플러그인이 설정을 다시 읽게 하세요.";
        if (!reply.ok) return refuse("SETTINGS_WRITE_FAILED", `${reply.message} 설정을 다시 읽지 못했으니 설정 탭에서 확인하세요.`);
        return refuse("SETTINGS_RELOAD_FAILED", `${parsed.projects.map(({ project }) => project).join(", ")} 운영 DB 접속은 저장했지만 ${stale}`);
      }
    },
  };
}
