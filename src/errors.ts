import { explainSystemError, type ErrorCode } from "../plugin/src/contract.ts";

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

/** 운영체제 오류(EBUSY 등)면 한국어 설명을 앞에 붙인다. 러너가 만든 오류(OtrError)는 그대로다. */
export function errorMessage(error: unknown): string {
  if (error instanceof OtrError) return error.message;
  const message = error instanceof Error ? error.message : String(error);
  return explainSystemError(message, (error as { code?: unknown } | null)?.code);
}
