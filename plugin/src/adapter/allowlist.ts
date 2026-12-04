import { win32 } from "node:path";

export type RunnerCommand =
  | { kind: "start"; workspacePath: string; debug: boolean }
  | { kind: "restart"; workspacePath: string }
  | { kind: "sync"; workspacePath: string }
  | { kind: "stop"; instanceId: string }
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

const RUNNER: Shapes<RunnerCommand> = {
  start: {
    fields: { workspacePath: isLocalPath, debug: (value) => typeof value === "boolean" },
    args: ({ workspacePath, debug }) => ["start", "--workspace", workspacePath, ...(debug ? ["--debug"] : [])],
  },
  restart: {
    fields: { workspacePath: isLocalPath },
    args: ({ workspacePath }) => ["restart", "--workspace", workspacePath],
  },
  sync: {
    fields: { workspacePath: isLocalPath },
    args: ({ workspacePath }) => ["sync", "--workspace", workspacePath, "--json"],
  },
  stop: {
    fields: { instanceId: matches(/^[0-9a-f]{12}$/) },
    args: ({ instanceId }) => ["stop", "--id", instanceId, "--json"],
  },
  doctor: {
    fields: { workspacePath: isLocalPath },
    args: ({ workspacePath }) => ["doctor", "--workspace", workspacePath, "--json"],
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
