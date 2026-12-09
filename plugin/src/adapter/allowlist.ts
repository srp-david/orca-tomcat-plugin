import { win32 } from "node:path";
import { ALLOW_PROD_FLAG, DB_LISTS_FLAG, EXPECT_INSTANCE_FLAG } from "../contract.ts";

export type RunnerCommand =
  /** prod는 패널에서 사람이 운영 기동을 확인한 한 번에만 true다. 운영 목록과 --allow-prod가 함께 붙는다. */
  /** expectInstance는 운영 기동 확인 때 본 기록의 UUID(없었으면 "none")다. CLI가 잠금 안에서 대조한다. 일반 기동은 null. */
  | { kind: "start"; workspacePath: string; debug: boolean; prod: boolean; expectInstance: string | null }
  /** instanceUuid는 worker가 확인한 인스턴스다. CLI가 잠금 안에서 다시 대조한다. */
  | { kind: "restart"; workspacePath: string; instanceUuid: string; prod: boolean }
  | { kind: "sync"; workspacePath: string }
  | { kind: "stop"; instanceId: string }
  /** 패널에서 사람이 두 번 확인한 정리 대상 하나. CLI가 잠금 안에서 UUID·작업트리·JVM을 다시 대조한다. */
  | { kind: "remove"; instanceId: string; instanceUuid: string }
  | { kind: "doctor"; workspacePath: string };

export type OrcaCommand = { kind: "plugin.list" } | { kind: "plugin.open"; key: string };

export type ArgsResult = { ok: true; args: string[] } | { ok: false; reason: string };

type Shape<C extends { kind: string }> = {
  fields: { [F in Exclude<keyof C, "kind">]: (value: unknown) => boolean };
  args: (command: C) => string[];
};
type Shapes<C extends { kind: string }> = { [K in C["kind"]]: Shape<Extract<C, { kind: K }>> };

function isLocalPath(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /^[A-Za-z]:\\[^"<>|?*\u0000-\u001f]*$/.test(value) &&
    win32.normalize(value) === value
  );
}

const matches = (pattern: RegExp) => (value: unknown) => typeof value === "string" && pattern.test(value);

/** 설정 DB 목록·운영 지문을 읽지 않는 이전 CLI가 DB 정책을 쓰는 명령을 받지 않게 한다. 중지에는 붙이지 않는다. */
const DB_LISTS = `--${DB_LISTS_FLAG}`;
const ALLOW_PROD = `--${ALLOW_PROD_FLAG}`;
const isBoolean = (value: unknown) => typeof value === "boolean";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const RUNNER: Shapes<RunnerCommand> = {
  start: {
    fields: {
      workspacePath: isLocalPath,
      debug: isBoolean,
      prod: isBoolean,
      expectInstance: (value) => value === null || value === "none" || matches(UUID)(value),
    },
    args: ({ workspacePath, debug, prod, expectInstance }) => [
      "start",
      "--workspace",
      workspacePath,
      ...(debug ? ["--debug"] : []),
      DB_LISTS,
      ...(expectInstance === null ? [] : [`--${EXPECT_INSTANCE_FLAG}`, expectInstance]),
      ...(prod ? [ALLOW_PROD] : []),
    ],
  },
  restart: {
    fields: { workspacePath: isLocalPath, instanceUuid: matches(UUID), prod: isBoolean },
    args: ({ workspacePath, instanceUuid, prod }) => [
      "restart",
      "--workspace",
      workspacePath,
      DB_LISTS,
      `--${EXPECT_INSTANCE_FLAG}`,
      instanceUuid,
      ...(prod ? [ALLOW_PROD] : []),
    ],
  },
  sync: {
    fields: { workspacePath: isLocalPath },
    args: ({ workspacePath }) => ["sync", "--workspace", workspacePath, "--json", DB_LISTS],
  },
  stop: {
    fields: { instanceId: matches(/^[0-9a-f]{12}$/) },
    args: ({ instanceId }) => ["stop", "--id", instanceId, "--json"],
  },
  remove: {
    fields: { instanceId: matches(/^[0-9a-f]{12}$/), instanceUuid: matches(UUID) },
    args: ({ instanceId, instanceUuid }) => ["remove", "--id", instanceId, `--${EXPECT_INSTANCE_FLAG}`, instanceUuid, "--json"],
  },
  doctor: {
    fields: { workspacePath: isLocalPath },
    args: ({ workspacePath }) => ["doctor", "--workspace", workspacePath, "--json", DB_LISTS],
  },
};

export const PLUGIN_KEY = /^[a-z0-9][a-z0-9._-]{0,80}\.tomcat-runner$/;

const ORCA: Shapes<OrcaCommand> = {
  "plugin.list": { fields: {}, args: () => ["plugin", "list", "--json"] },
  "plugin.open": {
    fields: { key: matches(PLUGIN_KEY) },
    args: ({ key }) => ["plugin", "open", key, "--panel", "runner", "--json"],
  },
};

function argsOf<C extends { kind: string }>(shapes: Shapes<C>, command: C): ArgsResult {
  const { kind, ...values } = (command ?? {}) as Record<string, unknown>;
  if (typeof kind !== "string" || !Object.hasOwn(shapes, kind)) return { ok: false, reason: "허용하지 않은 명령입니다." };
  const { fields, args } = shapes[kind as C["kind"]] as unknown as Shape<{ kind: string }>;
  const checks = Object.entries(fields as Record<string, (value: unknown) => boolean>);
  const exact = Object.keys(values).length === checks.length && checks.every(([name, valid]) => valid(values[name]));
  if (!exact) return { ok: false, reason: `${kind}: 허용하지 않은 인자 형태입니다.` };
  return { ok: true, args: args({ kind, ...values }) };
}

export function runnerArgs(command: RunnerCommand): ArgsResult {
  return argsOf<RunnerCommand>(RUNNER, command);
}

export function orcaArgs(command: OrcaCommand): ArgsResult {
  return argsOf<OrcaCommand>(ORCA, command);
}
