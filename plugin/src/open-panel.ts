import { PLUGIN_KEY, orcaArgs, type OrcaCommand } from "./adapter/allowlist.ts";

export type OrcaResult = { ok: boolean; stdout: string };

export interface PanelOpenerInput {
  findOrca(): string | null;
  run(file: string, args: readonly string[]): Promise<OrcaResult>;
}

const GUIDE = "오른쪽 사이드바의 Tomcat 아이콘을 누르세요.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** 설치본과 개발 폴더가 함께 있으면 지금 동작하는 쪽을 고른다. */
function ownKey(stdout: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const plugins = isRecord(parsed) && isRecord(parsed.result) ? parsed.result.plugins : null;
  if (!Array.isArray(plugins)) return null;
  const own = plugins.filter(isRecord).filter(({ pluginKey }) => typeof pluginKey === "string" && PLUGIN_KEY.test(pluginKey));
  const live = own.find(({ status }) => status === "running" || status === "idle");
  return ((live ?? own[0])?.pluginKey as string | undefined) ?? null;
}

/** Orca host API에는 패널을 여는 호출이 없고 닫기는 workspace:write가 필요하다. 그래서 CLI로 열기만 한다. */
export function createPanelOpener({ findOrca, run }: PanelOpenerInput): () => Promise<string> {
  let key: string | null = null;

  async function call(file: string, command: OrcaCommand): Promise<OrcaResult> {
    const checked = orcaArgs(command);
    return checked.ok ? run(file, checked.args) : { ok: false, stdout: "" };
  }

  return async () => {
    const orca = findOrca();
    if (orca === null) return `orca.exe를 찾지 못해 패널을 열지 못했습니다. ${GUIDE}`;
    if (key === null) {
      const list = await call(orca, { kind: "plugin.list" });
      key = list.ok ? ownKey(list.stdout) : null;
    }
    if (key !== null && (await call(orca, { kind: "plugin.open", key })).ok) return "Tomcat 패널을 열었습니다.";
    key = null;
    return `패널을 열지 못했습니다. ${GUIDE}`;
  };
}
