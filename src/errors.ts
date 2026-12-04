import type { ErrorCode } from "../plugin/src/contract.ts";

/** CLI 경계에서 실패 봉투로 바뀌는 예상된 오류. message와 details에는 비밀·실제 호스트를 넣지 않는다. */
export class OtrError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "OtrError";
    this.code = code;
    this.details = details;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
