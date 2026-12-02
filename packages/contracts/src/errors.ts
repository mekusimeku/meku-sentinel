import type { ApiErrorBody, ApiErrorCode } from './types';

export const HTTP_STATUS: Record<ApiErrorCode, number> = {
  INVALID_REQUEST: 400,
  UNSUPPORTED_MEDIA_TYPE: 415,
  PAYLOAD_TOO_LARGE: 413,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  QUOTA_EXCEEDED: 429,
  PROVIDER_UNAVAILABLE: 503,
  BUDGET_EXHAUSTED: 503,
  KILL_SWITCH: 503,
  INTERNAL: 500,
};

const RETRYABLE: ReadonlySet<ApiErrorCode> = new Set(['RATE_LIMITED', 'QUOTA_EXCEEDED', 'PROVIDER_UNAVAILABLE', 'BUDGET_EXHAUSTED', 'INTERNAL']);

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly retryAfterSec: number | null;
  constructor(code: ApiErrorCode, message: string, retryAfterSec: number | null = null) {
    super(message);
    this.code = code;
    this.status = HTTP_STATUS[code];
    this.retryAfterSec = retryAfterSec;
  }
  body(requestId: string): ApiErrorBody {
    return { error: { code: this.code, message: this.message, requestId, retryable: RETRYABLE.has(this.code) } };
  }
}
