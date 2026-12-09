import fs from "node:fs";
import { win32 } from "node:path";
import type { HostResult } from "orca/host";
import type { OrcaWorkerApi } from "orca/worker";
import { clampPath, clampText, MAX_DISPLAY_PATH_BYTES, MAX_LABEL_BYTES } from "./budget.ts";
import { isErpType, KNOWN_ERP_TYPES, type ErpType, type KnownErpType } from "./contract.ts";
import type { ActiveWorkspace } from "./protocol.ts";
import { workspaceKeyOf } from "./workspace-key.ts";

type Row = HostResult<"workspace.list">["workspaces"][number];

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

/** CLI(src/detector.ts)와 같은 규칙으로 알아본 ERP 프로젝트. 아니면 null이다. 지원 여부는 부르는 쪽이 isErpType으로 가린다. */
function erpProjectOf(workspacePath: string): KnownErpType | null {
  try {
    const settings = fs.readFileSync(win32.join(workspacePath, "settings.gradle"), "utf8");
    const name = settings.match(/^\s*rootProject\.name\s*=\s*['"]([^'"]+)['"]/m)?.[1];
    const known = (KNOWN_ERP_TYPES as readonly string[]).includes(name ?? "");
    return known && REQUIRED_FILES.every((file) => fs.existsSync(win32.join(workspacePath, file))) ? (name as KnownErpType) : null;
  } catch {
    return null;
  }
}

export async function readFocusedId(host: OrcaWorkerApi["host"]): Promise<string | null> {
  return (await host.call("workspace.readContext"))?.workspaceId ?? null;
}

/** 패널에서 고를 수 있는 이 컴퓨터의 ERP 작업트리. 경로는 worker 안에만 두고 선택기 옵션과 selected에는 싣지 않는다. */
export type LocalErp = { workspaceKey: string; workspacePath: string; erpType: ErpType; displayName: string; branch: string | null };

/** 알아보지만 아직 기동하지 않는 프로젝트의 작업트리. 선택기에 고를 수 없게만 보인다. */
export type LaterErp = { project: Exclude<KnownErpType, ErpType>; displayName: string; branch: string | null };

export type Located = {
  active: ActiveWorkspace;
  erps: LocalErp[];
  later: LaterErp[];
  truncated: boolean;
  contextError: unknown;
  listError: unknown;
};

function localErps(rows: readonly Row[]): { erps: LocalErp[]; later: LaterErp[] } {
  const found = new Map<string, LocalErp>();
  const later = new Map<string, LaterErp>();
  for (const row of rows) {
    if (!isLocal(row)) continue;
    const workspacePath = physicalPath(row.path);
    const workspaceKey = workspaceKeyOf(workspacePath);
    if (found.has(workspaceKey) || later.has(workspaceKey)) continue;
    const project = erpProjectOf(workspacePath);
    if (project === null) continue;
    const labels = {
      displayName: clampText(row.name, MAX_LABEL_BYTES),
      branch: row.branch === null ? null : clampText(row.branch, MAX_LABEL_BYTES) || null,
    };
    if (isErpType(project)) found.set(workspaceKey, { workspaceKey, workspacePath, erpType: project, ...labels });
    else later.set(workspaceKey, { project, ...labels });
  }
  return { erps: [...found.values()], later: [...later.values()] };
}

export async function locateWorkspaces(
  host: OrcaWorkerApi["host"],
  noteFocus: (workspaceId: string | null) => void,
): Promise<Located> {
  let context: HostResult<"workspace.readContext"> = null;
  let contextError: unknown = null;
  try {
    context = await host.call("workspace.readContext");
    noteFocus(context?.workspaceId ?? null);
  } catch (error) {
    contextError = error;
  }
  try {
    const { workspaces, truncated } = await host.call("workspace.list");
    const active = contextError === null ? activeOf(context, workspaces, truncated) : NO_WORKSPACE;
    return { active, ...localErps(workspaces), truncated, contextError, listError: null };
  } catch (listError) {
    return { active: NO_WORKSPACE, erps: [], later: [], truncated: false, contextError, listError };
  }
}

function activeOf(
  context: HostResult<"workspace.readContext">,
  workspaces: readonly Row[],
  truncated: boolean,
): ActiveWorkspace {
  if (context?.workspaceId === undefined) return NO_WORKSPACE;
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
  const unsupported = (kind: "remote" | "non-erp" | "later"): ActiveWorkspace => ({
    kind,
    workspacePath: clampPath(row.path, MAX_DISPLAY_PATH_BYTES),
    workspaceKey: null,
    ...labels,
    erpType: null,
    instance: null,
  });
  if (!isLocal(row)) return unsupported("remote");
  const workspacePath = physicalPath(row.path);
  const project = erpProjectOf(workspacePath);
  if (project === null) return unsupported("non-erp");
  if (!isErpType(project)) return unsupported("later");
  return { kind: "erp", workspacePath, workspaceKey: workspaceKeyOf(workspacePath), ...labels, erpType: project, instance: null };
}
