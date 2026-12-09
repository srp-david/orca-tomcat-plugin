import {
  COMMANDS,
  ALLOW_PROD_FLAG,
  DB_LISTS_FLAG,
  EXPECT_INSTANCE_FLAG,
  isInstanceId,
  SETTINGS_SPLIT_FLAG,
  type Command,
  type CommandData,
  type Envelope,
  type InstanceState,
} from "../plugin/src/contract.ts";
import {
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_STOP_TIMEOUT_MS,
  doctor,
  remove,
  restart,
  start,
  status,
  statusAll,
  stop,
  sync,
  type Runtime,
} from "./commands.ts";
import { configuredHosts, configuredSecrets, otrHome, workspaceHosts } from "./config.ts";
import { workspaceId } from "./detector.ts";
import { errorMessage, OtrError } from "./errors.ts";
import { redact, redactEnvelope, setMaskedValues } from "./redact.ts";

const USAGE = `사용법: orca-tomcat-runner <명령> [옵션]

  doctor   [--workspace <dir>] [--json]
  start    [--workspace <dir>] [--port <n>] [--debug [port]] [--no-build] [--allow-prod] [--instance <uuid|none>]
           [--context-xml <file>] [--timeout <sec>] [--foreground] [--json]
  stop     [--workspace <dir> | --id <hash>] [--force] [--timeout <sec>] [--json]
  restart  [--workspace <dir>] [--no-build] [--allow-prod] [--instance <uuid>] [--json]
  status   [--workspace <dir> | --all] [--json]
  sync     [--workspace <dir>] [--json]
  remove   --id <hash> [--instance <uuid>] [--json]

  remove는 작업트리 폴더가 없고 Tomcat이 중지된 인스턴스의 폴더(OTR_HOME\\instances\\<hash>)만 지웁니다.

  --workspace를 생략하면 현재 폴더를 씁니다.
  --split-settings·--db-lists는 Orca 플러그인이 붙이는 호환 표시입니다(doctor·start·restart·sync). 동작은 바뀌지 않습니다.
  --instance(start·restart)는 플러그인이 확인한 인스턴스 기록이 그대로일 때만 실행합니다.
  --allow-prod(start·restart)는 플러그인이 운영 DB 목록을 넘긴 실행에서만 운영 접속을 허용합니다.

  DB 가드: 작업트리 context.xml·sfw_conf.xml의 접속이 모든 프로젝트 운영 DB 접속(플러그인이 남긴 지문)과 같으면 막고,
  그 밖의 접속(판정할 수 없는 형식 포함)은 개발 DB로 보고 띄웁니다. 운영 DB 접속이 하나도 없으면 직접 실행한
  start·restart·sync는 막습니다(Tomcat 패널 설정 탭에 운영 DB 접속을 적으세요).
`;

type OptionKind = "flag" | "value" | "optional";
const OPTIONS: Record<Command, Record<string, OptionKind>> = {
  doctor: { workspace: "value", json: "flag", [SETTINGS_SPLIT_FLAG]: "flag", [DB_LISTS_FLAG]: "flag" },
  start: {
    [SETTINGS_SPLIT_FLAG]: "flag",
    [DB_LISTS_FLAG]: "flag",
    [EXPECT_INSTANCE_FLAG]: "value",
    [ALLOW_PROD_FLAG]: "flag",
    workspace: "value",
    port: "value",
    debug: "optional",
    "no-build": "flag",
    "context-xml": "value",
    timeout: "value",
    foreground: "flag",
    json: "flag",
  },
  stop: { workspace: "value", id: "value", force: "flag", timeout: "value", json: "flag" },
  restart: {
    workspace: "value",
    "no-build": "flag",
    json: "flag",
    [SETTINGS_SPLIT_FLAG]: "flag",
    [DB_LISTS_FLAG]: "flag",
    [ALLOW_PROD_FLAG]: "flag",
    [EXPECT_INSTANCE_FLAG]: "value",
  },
  status: { workspace: "value", all: "flag", json: "flag" },
  sync: { workspace: "value", json: "flag", [SETTINGS_SPLIT_FLAG]: "flag", [DB_LISTS_FLAG]: "flag" },
  remove: { id: "value", [EXPECT_INSTANCE_FLAG]: "value", json: "flag" },
};

type ParsedOptions = Map<string, string | true>;

/** --instance 값. start는 기록이 없었다는 뜻의 none도 받는다. */
function expectedInstance(options: ParsedOptions, allowNone: boolean): string | null {
  const value = text(options, EXPECT_INSTANCE_FLAG);
  if (value === null || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) || (allowNone && value === "none")) {
    return value;
  }
  throw usageError(allowNone ? "--instance는 인스턴스 UUID나 none이어야 합니다." : "--instance는 인스턴스 UUID여야 합니다.");
}

function usageError(message: string): OtrError {
  return new OtrError("INVALID_ARGUMENT", message);
}

function parseCommand(value: string | undefined): Command {
  const command = COMMANDS.find((candidate) => candidate === value);
  if (command === undefined) throw usageError("명령은 doctor, start, stop, restart, status, sync, remove 중 하나여야 합니다.");
  return command;
}

function parseOptions(command: Command, args: string[]): ParsedOptions {
  const spec = new Map(Object.entries(OPTIONS[command]));
  const parsed: ParsedOptions = new Map();
  for (let at = 0; at < args.length; at++) {
    const [, name, inline] = /^--([a-z-]+)(?:=(.*))?$/s.exec(args[at]!) ?? [];
    const kind = name === undefined ? undefined : spec.get(name);
    if (name === undefined || kind === undefined) throw usageError(`${command}에서 쓸 수 없는 인자입니다: ${args[at]}`);
    if (parsed.has(name)) throw usageError(`--${name}을(를) 두 번 지정했습니다.`);
    const next = args[at + 1];
    if (inline !== undefined) {
      if (kind === "flag" || inline === "") throw usageError(`--${name}의 값이 올바르지 않습니다.`);
      parsed.set(name, inline);
    } else if (kind === "value") {
      if (next === undefined || next.startsWith("--")) throw usageError(`--${name}에는 값이 필요합니다.`);
      parsed.set(name, next);
      at++;
    } else if (kind === "optional" && next !== undefined && !next.startsWith("--")) {
      parsed.set(name, next);
      at++;
    } else {
      parsed.set(name, true);
    }
  }
  return parsed;
}

function integer(options: ParsedOptions, name: string, min: number, max: number): number | null {
  const raw = options.get(name);
  if (raw === undefined || raw === true) return null;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max) {
    throw usageError(`--${name}은(는) ${min}~${max} 정수여야 합니다.`);
  }
  return value;
}

function text(options: ParsedOptions, name: string): string | null {
  const value = options.get(name);
  return typeof value === "string" ? value : null;
}

interface Outcome {
  data: CommandData[Command];
  warnings: string[];
  waitForJvmExit?: (() => Promise<void>) | null;
}

async function run(runtime: Runtime, command: Command, options: ParsedOptions): Promise<Outcome> {
  const workspace = text(options, "workspace") ?? process.cwd();
  const timeoutMs = (fallback: number) => (integer(options, "timeout", 1, 3600) ?? fallback / 1000) * 1000;
  switch (command) {
    case "doctor":
      return doctor(runtime, { workspace });
    case "start":
      return start(runtime, {
        workspace,
        port: integer(options, "port", 1024, 65535) ?? "auto",
        debug: options.get("debug") === true ? "auto" : (integer(options, "debug", 1024, 65535) ?? "off"),
        build: !options.has("no-build"),
        contextXml: text(options, "context-xml"),
        timeoutMs: timeoutMs(DEFAULT_START_TIMEOUT_MS),
        foreground: options.has("foreground"),
        allowProd: options.has(ALLOW_PROD_FLAG),
        expectInstance: expectedInstance(options, true),
      });
    case "stop": {
      const id = text(options, "id");
      if (id !== null && options.has("workspace")) throw usageError("--workspace와 --id는 함께 쓸 수 없습니다.");
      if (id !== null && !isInstanceId(id)) throw usageError("--id는 12자리 16진수여야 합니다.");
      return stop(runtime, {
        id: id ?? workspaceId(workspace),
        force: options.has("force"),
        timeoutMs: timeoutMs(DEFAULT_STOP_TIMEOUT_MS),
      });
    }
    case "restart":
      return restart(runtime, {
        workspace,
        build: !options.has("no-build"),
        allowProd: options.has(ALLOW_PROD_FLAG),
        expectInstance: expectedInstance(options, false),
      });
    case "status":
      if (options.has("all") && options.has("workspace")) throw usageError("--workspace와 --all은 함께 쓸 수 없습니다.");
      return options.has("all") ? statusAll(runtime) : status(runtime, { workspace });
    case "sync":
      return sync(runtime, { workspace });
    case "remove": {
      const id = text(options, "id");
      if (id === null || !isInstanceId(id)) throw usageError("remove에는 12자리 16진수 --id가 필요합니다.");
      return remove(runtime, { id, expectInstance: expectedInstance(options, false) });
    }
  }
}

function describeInstance(instance: InstanceState): string {
  const db = instance.dbSummary.map((entry) => `${entry.name}=${entry.target}`).join(", ");
  return [
    `${instance.id}  ${instance.status}  ${instance.url}  pid=${instance.pid ?? "-"}`,
    `  워크트리: ${instance.workspacePath}`,
    `  DB: ${db} (실제 접속은 확인하지 않음)`,
    ...(instance.dbMode === "prod" ? ["  운영 DB 조회 모드: 저장·삭제하면 운영 데이터가 바뀝니다. 확인 후 바로 중지하세요."] : []),
    `  로그: ${instance.logs.stdout}`,
    ...(instance.ports.jdwp === null ? [] : [`  디버그: 127.0.0.1:${instance.ports.jdwp}`]),
    ...(instance.lastError === null ? [] : [`  마지막 오류: ${instance.lastError.code} ${instance.lastError.message}`]),
  ].join("\n");
}

function describe(command: Command, data: CommandData[Command]): string {
  if (command === "remove") return `${(data as CommandData["remove"]).instanceDir} 인스턴스 폴더를 지웠습니다.`;
  if ("instances" in data) return data.instances.map(describeInstance).join("\n") || "인스턴스가 없습니다.";
  if ("instance" in data) return data.instance === null ? `${data.id}  ${data.status}` : describeInstance(data.instance);
  if ("copied" in data) return `복사 ${data.copied} · 건너뜀 ${data.skipped} · 정리 ${data.removed}`;
  if ("checks" in data) {
    const checks = data.checks.map((check) => `${check.ok ? "정상" : "실패"}  ${check.name}: ${check.detail}`);
    return [...checks, ...data.dbSummary.map((entry) => `  ${entry.name} (${entry.source}) ${entry.target}`)].join("\n");
  }
  return describeInstance(data);
}

function toFailure(command: Command | null, error: unknown, dbHosts: readonly string[]): Extract<Envelope, { ok: false }> {
  const known = error instanceof OtrError ? error : new OtrError("INTERNAL", errorMessage(error));
  const failure: Extract<Envelope, { ok: false }> = {
    schemaVersion: 1,
    ok: false,
    command,
    error: {
      code: known.code,
      message: known.message,
      ...(known.details === undefined ? {} : { details: known.details }),
    },
  };
  return redactEnvelope(failure, dbHosts);
}

export async function main(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  if (argv.length === 0 || argv.includes("--help")) {
    process.stdout.write(USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  const home = otrHome();
  // 남은 예전 목록·운영 접속의 호스트와, 명령 대상 작업트리 DB 설정에 든 호스트(개발 포함)를 가린다.
  const valueOf = (flag: string) => {
    const at = argv.indexOf(flag);
    return at >= 0 && at + 1 < argv.length ? argv[at + 1]! : null;
  };
  const dbHosts = [
    ...configuredHosts(home, process.env),
    ...(argv.includes("--id") ? [] : workspaceHosts(valueOf("--workspace") ?? process.cwd(), valueOf("--context-xml"))),
  ];
  // 출력·state·오류의 모든 문자열이 지나는 redact에 알려진 DB 호스트와 운영 계정·비밀번호를 한 번 등록한다.
  setMaskedValues({ hosts: dbHosts, secrets: configuredSecrets(process.env) });
  const runtime: Runtime = {
    home,
    dbHosts,
    progress: (message) => process.stderr.write(`[otr] ${redact(message, dbHosts)}\n`),
  };

  let command: Command | null = null;
  let reported = false;
  try {
    command = parseCommand(argv[0]);
    const outcome = await run(runtime, command, parseOptions(command, argv.slice(1)));
    const success = {
      schemaVersion: 1,
      ok: true,
      command,
      data: outcome.data,
      ...(outcome.warnings.length > 0 ? { warnings: outcome.warnings } : {}),
    } as Extract<Envelope, { ok: true }>;
    const envelope = redactEnvelope(success, dbHosts);
    process.stdout.write(`${json ? JSON.stringify(envelope) : describe(command, envelope.data)}\n`);
    reported = true;
    if (!json) for (const warning of envelope.warnings ?? []) process.stderr.write(`경고: ${warning}\n`);
    await outcome.waitForJvmExit?.();
    return 0;
  } catch (error) {
    const failure = toFailure(command, error, dbHosts);
    // --json stdout은 문서 하나만 낸다. 결과를 낸 뒤(포그라운드 대기 중)의 오류는 stderr로 보낸다.
    if (json && !reported) process.stdout.write(`${JSON.stringify(failure)}\n`);
    else {
      process.stderr.write(`${failure.error.code}: ${failure.error.message}\n`);
      if (failure.error.details) process.stderr.write(`${JSON.stringify(failure.error.details, null, 2)}\n`);
    }
    return failure.error.code === "INVALID_ARGUMENT" ? 2 : 1;
  }
}
