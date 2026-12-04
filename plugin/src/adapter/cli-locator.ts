import { lstatSync } from "node:fs";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { pathFolders, type Env } from "./child-env.ts";

const CLI_NAME = "orca-tomcat-runner.mjs";
const NODE_NAME = "node.exe";
const DEFAULT_NODE = "C:\\Program Files\\nodejs\\node.exe";

export type CliLocation =
  | { ok: true; node: string; cli: string }
  | { ok: false; code: "CLI_NOT_FOUND" | "NODE_NOT_FOUND"; message: string };

export interface LocateInput {
  cliPath: string;
  nodePath: string;
  workerUrl: string;
  env: Env;
  isRegularFile: (file: string) => boolean;
}

export function isRegularFile(file: string): boolean {
  try {
    return lstatSync(file).isFile();
  } catch {
    return false;
  }
}

export function absoluteFileNamed(candidate: string, name: string): string | null {
  if (!/^[A-Za-z]:[\\/]/.test(candidate)) return null;
  const file = win32.normalize(candidate);
  return win32.basename(file).toLowerCase() === name ? file : null;
}

function findCli({ cliPath, workerUrl, isRegularFile }: LocateInput): string | null {
  const repository = win32.resolve(win32.dirname(fileURLToPath(workerUrl, { windows: true })), "..", "..");
  const candidate = cliPath === "" ? win32.join(repository, "bin", CLI_NAME) : absoluteFileNamed(cliPath, CLI_NAME);
  return candidate !== null && isRegularFile(candidate) ? candidate : null;
}

/** worker의 process.execPath는 Orca.exe(Electron)이므로 후보에 넣지 않는다. */
function findNode({ nodePath, env, isRegularFile }: LocateInput): string | null {
  const candidates =
    nodePath === "" ? [...pathFolders(env).map((folder) => win32.join(folder, NODE_NAME)), DEFAULT_NODE] : [nodePath];
  return (
    candidates
      .map((candidate) => absoluteFileNamed(candidate, NODE_NAME))
      .find((candidate) => candidate !== null && isRegularFile(candidate)) ?? null
  );
}

export function locateCli(input: LocateInput): CliLocation {
  const cli = findCli(input);
  if (cli === null) {
    return {
      ok: false,
      code: "CLI_NOT_FOUND",
      message:
        input.cliPath === ""
          ? `${CLI_NAME}를 찾지 못했습니다. 설정의 CLI 경로에 절대 경로를 넣으세요.`
          : `설정의 CLI 경로가 ${CLI_NAME} 파일의 절대 경로가 아닙니다.`,
    };
  }
  const node = findNode(input);
  if (node === null) {
    return {
      ok: false,
      code: "NODE_NOT_FOUND",
      message:
        input.nodePath === ""
          ? "node.exe를 찾지 못했습니다. 설정의 Node.js 경로에 절대 경로를 넣으세요."
          : "설정의 Node.js 경로가 node.exe 파일의 절대 경로가 아닙니다.",
    };
  }
  return { ok: true, node, cli };
}
