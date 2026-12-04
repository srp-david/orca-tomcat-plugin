import { win32 } from "node:path";
import { envValue, pathFolders, type Env } from "./child-env.ts";
import { absoluteFileNamed } from "./cli-locator.ts";

export interface OrcaExeInput {
  env: Env;
  home: string;
  /** worker의 process.execPath. Orca 앱 실행 파일이다. */
  execPath: string;
  isRegularFile: (file: string) => boolean;
}

export function findOrcaExe({ env, home, execPath, isRegularFile }: OrcaExeInput): string | null {
  const localAppData = envValue(env, "LOCALAPPDATA") || win32.join(home, "AppData", "Local");
  const folders = [
    win32.join(win32.dirname(execPath), "resources", "bin"),
    win32.join(localAppData, "Programs", "orca", "resources", "bin"),
    ...pathFolders(env),
  ];
  return (
    folders
      .map((folder) => absoluteFileNamed(win32.join(folder, "orca.exe"), "orca.exe"))
      .find((file) => file !== null && isRegularFile(file)) ?? null
  );
}
