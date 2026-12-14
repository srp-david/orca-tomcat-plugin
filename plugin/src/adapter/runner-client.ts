import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  HTTP_PORT_RANGE_ENV,
  isEnvelope,
  PANEL_LAUNCH_DIR,
  PANEL_LAUNCH_ENV,
  PROD_DATABASES_ENV,
  PROD_FINGERPRINTS_ENV,
  SETTINGS_PROJECT_ENV,
  TOOL_KEYS,
  TOOL_PATH_ENV,
  type Envelope,
  type ErpType,
  type ToolKey,
} from "../contract.ts";
import { prodFingerprints } from "../db-lines.ts";
import { parseProdSetting } from "../settings-format.ts";
import { runnerArgs, type RunnerCommand } from "./allowlist.ts";
import { childEnv, type Env } from "./child-env.ts";
import type { CliLocation } from "./cli-locator.ts";

const MAX_STDOUT_BYTES = 1024 * 1024;
const DOCTOR_TIMEOUT_MS = 10_000;

export type Spawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface RunnerExit {
  code: number | null;
  stdout: string | null;
  spawnError: string | null;
  timedOut: boolean;
}

export interface Timers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

export type LaunchResult = { ok: true; exit: Promise<RunnerExit> } | { ok: false; code: string; message: string };

export interface RunnerClient {
  /**
   * project는 대상 작업트리(또는 인스턴스)의 프로젝트다. 그 프로젝트의 경로만 CLI에 넘긴다.
   * prodDatabases는 사람이 패널에서 확인한 그 프로젝트의 운영 목록이다. 운영 start·restart에만 주고, 지금 설정을 다시 읽지 않는다.
   * panelLaunch는 패널에서 사람이 누른 실행일 때만 true다. 그때만 일회용 패널 표를 붙인다(운영 목록이 비었을 때 CLI가 이 표로만 띄운다).
   */
  launch(command: RunnerCommand, project: ErpType, prodDatabases?: string | null, panelLaunch?: boolean): LaunchResult;
}

export interface RunnerClientInput {
  locate(): CliLocation;
  spawn: Spawn;
  env: Env;
  home: string;
  /** worker가 state.json을 읽는 홈. CLI가 다른 홈을 고르지 않도록 그대로 넘긴다. */
  otrRoot: string;
  /** 플러그인 설정. 빈 값도 넘겨 Orca 환경에 남은 같은 이름의 변수가 CLI에 닿지 않게 한다. */
  settings(): RunnerSettings;
  clock: Timers;
  /** DB 정책 명령을 보내면 안 되는 이유(운영 지문 파일을 못 씀 등). 없으면 null이다. */
  policyBlocked?(): string | null;
}

export interface ProjectRunnerSettings {
  toolPaths: Readonly<Record<ToolKey, string>>;
  httpPortRange: string;
  prodDatabases: string;
}

export interface RunnerSettings {
  projects: Readonly<Record<ErpType, ProjectRunnerSettings>>;
  /** 아직 erp-gg 칸으로 옮기지 못한 예전 운영 접속 칸의 원문. 지문에만 넣는다(settings-store.ts). */
  legacyProd?: string;
}

/** 예전 운영 접속 칸의 이름. 형식이 틀려 지문을 만들지 못할 때 고칠 곳으로 보인다. */
export const LEGACY_PROD_LABEL = "예전 운영 DB 접속 칸(prodDatabases)";

/**
 * 운영 지문 합집합의 원천. 모든 프로젝트의 운영 접속과, 아직 옮기지 못한 예전 운영 접속 칸이다.
 * 파일 게시(worker.ts)와 CLI 환경 변수가 같은 원천을 쓴다.
 */
export function prodFingerprintSources(settings: RunnerSettings): { label: string; text: string }[] {
  const sources = (Object.keys(settings.projects) as ErpType[]).map((project) => ({ label: project, text: settings.projects[project].prodDatabases }));
  const legacy = settings.legacyProd?.trim() ?? "";
  return legacy === "" ? sources : [...sources, { label: LEGACY_PROD_LABEL, text: legacy }];
}

/**
 * 대상 프로젝트의 경로와 그 프로젝트 표시(SETTINGS_PROJECT_ENV)만 담는다. 다른 프로젝트의 값은 넘기지 않는다.
 * 운영 목록 원문은 확인된 운영 start·restart에만 담고, 그 밖의 호출에는 빈 값으로 가린다.
 * 지문은 모든 프로젝트의 합집합을 모든 호출에 담아, 작업트리 DB 설정이 어느 프로젝트의 운영 DB든 가리키면 일반 실행에서 막게 한다.
 * panelLaunch는 이번 실행의 일회용 표다(없으면 빈 값). 운영 목록이 비었을 때 CLI가 패널 실행인지 가른다.
 */
/**
 * Node spawn은 환경 변수 값에 NUL(\u0000)이 있으면 자식 실행 전에 ERR_INVALID_ARG_VALUE를 던진다.
 * stop·remove에는 빈 값을 넘겨 중지·정리가 막히지 않게 하고, 그 밖의 명령은 NUL만 비유효 치환문자(\uFFFD)로 바꿔
 * CLI가 CONFIG_INVALID(kind=ports, reason=format)와 경로 점검을 정상 반환하게 한다.
 */
function safePortRangeEnv(raw: string, needsPortRange: boolean): string {
  if (!needsPortRange) return "";
  return raw.includes("\u0000") ? raw.replaceAll("\u0000", "\uFFFD") : raw;
}

function settingsEnv(
  project: ErpType,
  settings: ProjectRunnerSettings,
  fingerprints: string,
  prodDatabases: string,
  panelLaunch: string,
  needsPortRange: boolean,
): Record<string, string> {
  return {
    ...Object.fromEntries(TOOL_KEYS.map((key) => [TOOL_PATH_ENV[key], settings.toolPaths[key]])),
    [HTTP_PORT_RANGE_ENV]: safePortRangeEnv(settings.httpPortRange, needsPortRange),
    [PROD_DATABASES_ENV]: prodDatabases,
    [PROD_FINGERPRINTS_ENV]: fingerprints,
    [PANEL_LAUNCH_ENV]: panelLaunch,
    [SETTINGS_PROJECT_ENV]: project,
  };
}

/** 운영 지문을 만들 수 없으면(운영 목록 형식 오류) DB 접속을 바꾸는 명령은 보내지 않는다. 패널 실행이면 이 명령들에 일회용 패널 표도 붙인다. */
const needsFingerprints = ({ kind }: RunnerCommand) => kind === "start" || kind === "restart" || kind === "sync";

/**
 * 일회용 패널 실행 표(contract.ts의 PANEL_LAUNCH_ENV). 임의 값은 자식 환경에만 넘기고, 파일에는 그 SHA-256 이름만 남긴다.
 * CLI가 표 파일을 지워 한 번만 쓴다. 남은 표는 자식이 끝난 뒤 worker가 지운다. 링크된 자리에는 만들지 않는다.
 */
function issuePanelLaunch(otrRoot: string): { value: string; file: string } | null {
  const isLink = (target: string) => fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  const dir = path.join(otrRoot, PANEL_LAUNCH_DIR);
  try {
    if (isLink(otrRoot) || isLink(dir)) return null;
    fs.mkdirSync(dir, { recursive: true });
    const value = randomBytes(32).toString("hex");
    const file = path.join(dir, createHash("sha256").update(value).digest("hex"));
    fs.writeFileSync(file, "", { flag: "wx" });
    return { value, file };
  } catch {
    return null;
  }
}

const isProd = (command: RunnerCommand) => (command.kind === "start" || command.kind === "restart") && command.prod;

export function parseEnvelope(stdout: string | null): Envelope | null {
  if (stdout === null) return null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    return isEnvelope(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * start·restart는 파이프를 잇지 않는다. worker가 먼저 끝나면 CLI가 진행 문구를 쓰다 EPIPE로 죽고 JVM만 남는다.
 * stop·sync·doctor·remove는 일을 다 끝낸 뒤 결과 문서 하나만 stdout에 쓰므로 stdout만 잇는다.
 */
function pipesStdout({ kind }: RunnerCommand): boolean {
  return kind === "stop" || kind === "sync" || kind === "doctor" || kind === "remove";
}

/** doctor는 읽기만 하는 진단이라 기다릴 시간을 정해 두고, 넘기면 그 자식만 끝낸다. */
function timeoutOf({ kind }: RunnerCommand): number | null {
  return kind === "doctor" ? DOCTOR_TIMEOUT_MS : null;
}

export function createRunnerClient({
  locate,
  spawn,
  env,
  home,
  otrRoot,
  settings,
  clock,
  policyBlocked = () => null,
}: RunnerClientInput): RunnerClient {
  return {
    launch(command, project, prodDatabases = null, panelLaunch = false) {
      const checked = runnerArgs(command);
      if (!checked.ok) return { ok: false, code: "REJECTED", message: checked.reason };
      const loaded = settings();
      const all = loaded.projects;
      if (!Object.hasOwn(all, project)) return { ok: false, code: "REJECTED", message: "지원하지 않는 프로젝트입니다." };
      const current = all[project];
      const prod = isProd(command);
      if (prod && (prodDatabases === null || prodDatabases.trim() === "")) {
        return { ok: false, code: "PROD_LIST_EMPTY", message: "확인한 운영 DB 접속이 없어 운영 DB로 기동하지 않았습니다." };
      }
      if (!prod && prodDatabases !== null) return { ok: false, code: "REJECTED", message: "운영 목록은 운영 기동에만 넘깁니다." };
      const parsedProd = prod ? parseProdSetting(prodDatabases!) : null;
      if (parsedProd !== null && (parsedProd.error !== null || parsedProd.entries.some(({ password }) => password === null))) {
        return { ok: false, code: "PROD_PASSWORD_MISSING", message: "비밀번호가 없거나 형식이 틀린 운영 접속이 있어 운영 DB로 기동하지 않았습니다." };
      }
      // 중지와 정리는 DB 접속을 만들지 않으므로 운영 지문 게시 실패로 막지 않는다.
      const blocked = command.kind === "stop" || command.kind === "remove" ? null : policyBlocked();
      if (blocked !== null) return { ok: false, code: "PROD_FINGERPRINTS_UNPUBLISHED", message: blocked };
      const sources = prodFingerprintSources(loaded);
      const fingerprints = prodFingerprints(sources.map(({ text }) => text));
      if (fingerprints === null && needsFingerprints(command)) {
        const broken = sources.filter(({ text }) => prodFingerprints([text]) === null).map(({ label }) => label);
        const project = broken.find((label) => label !== LEGACY_PROD_LABEL);
        const fix =
          project !== undefined
            ? `설정 탭에서 ${project}을(를) 골라 고친 뒤 다시 누르세요.`
            : "예전 칸은 Orca 설정 화면에 보이지 않습니다. 예전 값을 erp-gg로 가져오려면 설정 탭에서 erp-gg 운영 DB 접속을 비우고 저장한 뒤 고치세요. 운영 DB 접속 칸을 비우면 erp-gg의 저장된 운영 비밀번호가 지워지므로 다시 입력해야 합니다.";
        return {
          ok: false,
          code: "PROD_LIST_INVALID",
          message: `${broken.join(", ")}의 운영 DB 접속 형식이 틀려 실행하지 않았습니다(모든 프로젝트의 운영 DB를 막는 데 씁니다). ${fix}`,
        };
      }
      const location = locate();
      if (!location.ok) return location;
      // 패널 실행이 아니거나 표를 만들지 못하면 빈 값으로 보낸다. 운영 목록이 있으면 아무 영향이 없고, 비었으면 CLI가 직접 실행처럼 막는다(안전한 쪽).
      const ticket = panelLaunch && needsFingerprints(command) ? issuePanelLaunch(otrRoot) : null;
      const exit = new Promise<RunnerExit>((resolve) => {
        const chunks: Buffer[] = [];
        const piped = pipesStdout(command);
        const timeoutMs = timeoutOf(command);
        let size = 0;
        let timer: unknown = null;
        let settled = false;
        const settle = (result: RunnerExit) => {
          if (settled) return;
          settled = true;
          clock.clearTimeout(timer);
          try {
            if (ticket !== null) fs.rmSync(ticket.file, { force: true });
          } catch {
            // 남은 표는 값이 자식 환경에만 있었으므로 다른 실행이 쓸 수 없다.
          }
          resolve(result);
        };
        const done = (code: number | null, spawnError: string | null) =>
          settle({ code, stdout: piped ? Buffer.concat(chunks).toString("utf8") : null, spawnError, timedOut: false });
        try {
          const needsPortRange = command.kind !== "stop" && command.kind !== "remove";
          const child = spawn(location.node, [location.cli, ...checked.args], {
            cwd: home,
            env: childEnv(env, home, {
              OTR_HOME: otrRoot,
              ...settingsEnv(project, current, fingerprints ?? "", prod ? prodDatabases! : "", ticket?.value ?? "", needsPortRange),
            }),
            detached: true,
            shell: false,
            windowsHide: true,
            stdio: piped ? ["ignore", "pipe", "ignore"] : "ignore",
          });
          child.on("error", (error) => done(null, error.message));
          child.on("close", (code) => done(code, null));
          child.stdout?.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size <= MAX_STDOUT_BYTES) chunks.push(chunk);
          });
          child.unref();
          if (timeoutMs !== null) {
            timer = clock.setTimeout(() => {
              child.kill();
              settle({ code: null, stdout: null, spawnError: null, timedOut: true });
            }, timeoutMs);
          }
        } catch (error) {
          done(null, String(error));
        }
      });
      return { ok: true, exit };
    },
  };
}
