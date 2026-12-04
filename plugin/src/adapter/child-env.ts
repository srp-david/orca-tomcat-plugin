import { win32 } from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;

const NOT_INHERITED = new Set(["ELECTRON_RUN_AS_NODE", "ORCA_ENVIRONMENT", "ORCA_PAIRING_CODE", "NODE_OPTIONS"]);

export function childEnv(source: Env, home: string, override: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = { ...override };
  const present = new Set(Object.keys(override));
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || NOT_INHERITED.has(name.toUpperCase()) || Object.hasOwn(override, name.toUpperCase())) continue;
    env[name] = value;
    present.add(name.toUpperCase());
  }
  const userFolderDefaults = {
    USERPROFILE: home,
    APPDATA: win32.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: win32.join(home, "AppData", "Local"),
  };
  for (const [name, value] of Object.entries(userFolderDefaults)) if (!present.has(name)) env[name] = value;
  return env;
}

/** Windows 환경 변수 이름은 대소문자를 구별하지 않는다. */
export function envValue(env: Env, name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

export function pathFolders(env: Env): string[] {
  return (envValue(env, "PATH") ?? "").split(";").map((folder) => folder.replaceAll('"', ""));
}
