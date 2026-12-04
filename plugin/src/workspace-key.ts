import { createHash } from "node:crypto";

/** 길이와 관계없이 같은 크기로 실어 보내고 대조하는 작업공간 식별자. */
export function workspaceKeyOf(physicalPath: string): string {
  const normalized = physicalPath.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
  return createHash("sha256").update(normalized).digest("hex");
}
