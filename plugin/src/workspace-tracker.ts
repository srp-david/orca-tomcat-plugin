import fs from "node:fs";
import { win32 } from "node:path";
import type { HostResult } from "orca/host";
import type { OrcaWorkerApi } from "orca/worker";
import { clampPath, clampText, MAX_DISPLAY_PATH_BYTES, MAX_LABEL_BYTES } from "./budget.ts";
import type { ErpType } from "./contract.ts";
import type { ActiveWorkspace } from "./protocol.ts";
import { workspaceKeyOf } from "./workspace-key.ts";

type Row = HostResult<"workspace.list">["workspaces"][number];

const SUPPORTED: ErpType = "erp-gg";
const REQUIRED_FILES = ["src/main/webapp/WEB-INF/web.xml", "gradle/wrapper/gradle-wrapper.jar"];
export const NO_WORKSPACE: ActiveWorkspace = {
  kind: "none",
  workspacePath: null,
  workspaceKey: null,
  displayName: null,
  branch: null,
  erpType: null,
  instance: null,
};

function physicalPath(workspacePath: string): string {
  try {
    return fs.realpathSync.native(workspacePath);
  } catch {
    return win32.normalize(workspacePath);
  }
}

/** Orca는 Git 워크트리에 hostId를 늘 적는다. 적지 않는 것은 이 컴퓨터의 폴더 작업공간뿐이다. */
function isLocal({ hostId, kind, path }: Row): boolean {
  const localHost = hostId === "local" || (hostId === null && kind === "folder");
  return localHost && /^[A-Za-z]:[\\/]/.test(path);
}

function isSupportedErp(workspacePath: string): boolean {
  try {
    const settings = fs.readFileSync(win32.join(workspacePath, "settings.gradle"), "utf8");
    const name = settings.match(/^\s*rootProject\.name\s*=\s*['"]([^'"]+)['"]/m)?.[1];
    return name === SUPPORTED && REQUIRED_FILES.every((file) => fs.existsSync(win32.join(workspacePath, file)));
  } catch {
    return false;
  }
}

export async function readFocusedId(host: OrcaWorkerApi["host"]): Promise<string | null> {
  return (await host.call("workspace.readContext"))?.workspaceId ?? null;
}

export async function readActiveWorkspace(
  host: OrcaWorkerApi["host"],
  noteFocus: (workspaceId: string | null) => void,
): Promise<ActiveWorkspace> {
  const context = await host.call("workspace.readContext");
  noteFocus(context?.workspaceId ?? null);
  if (context?.workspaceId === undefined) return NO_WORKSPACE;
  const { workspaces, truncated } = await host.call("workspace.list");
  const rows = workspaces.filter(({ id }) => id === context.workspaceId);
  const labels = {
    displayName: clampText(context.displayName, MAX_LABEL_BYTES),
    branch: clampText(context.branch, MAX_LABEL_BYTES) || null,
  };
  const row = rows[0];
  if (row === undefined && truncated) {
    return { kind: "truncated", workspacePath: null, workspaceKey: null, ...labels, erpType: null, instance: null };
  }
  if (row === undefined || rows.length > 1) return NO_WORKSPACE;
  const unsupported = (kind: "remote" | "non-erp"): ActiveWorkspace => ({
    kind,
    workspacePath: clampPath(row.path, MAX_DISPLAY_PATH_BYTES),
    workspaceKey: null,
    ...labels,
    erpType: null,
    instance: null,
  });
  if (!isLocal(row)) return unsupported("remote");
  const workspacePath = physicalPath(row.path);
  if (!isSupportedErp(workspacePath)) return unsupported("non-erp");
  return { kind: "erp", workspacePath, workspaceKey: workspaceKeyOf(workspacePath), ...labels, erpType: SUPPORTED, instance: null };
}
