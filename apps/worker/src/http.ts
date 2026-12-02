import { ApiError, randomId, type ApiErrorCode } from '@sentinel/contracts';

export const MAX_BODY_BYTES = 8192;

export const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'strict-transport-security': 'max-age=31536000',
};

export function newRequestId(): string { return randomId('req_', 12); }

export function withHeaders(resp: Response, requestId: string, extra: Record<string, string> = {}): Response {
  const h = new Headers(resp.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) h.set(k, v);
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  h.set('x-request-id', requestId);
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
}

export function errorResponse(e: unknown, requestId: string): Response {
  const err = e instanceof ApiError ? e : new ApiError('INTERNAL', 'internal error');
  const headers: Record<string, string> = {};
  if (err.retryAfterSec) headers['retry-after'] = String(err.retryAfterSec);
  if (err.code === 'UNAUTHORIZED') headers['www-authenticate'] = 'Bearer realm="sentinel"';
  return json(err.body(requestId), err.status, headers);
}

export function fromRpcError(error: { code: ApiErrorCode; message: string; retryAfterSec: number | null }): ApiError {
  return new ApiError(error.code, error.message, error.retryAfterSec);
}

const JSON_CT_RE = /^application\/json(\s*;\s*charset=utf-8)?$/i;

/** Streams a request body with a hard byte cap (never trusting Content-Length alone). Empty when there is no body. */
async function readBodyBytes(req: Request, maxBytes: number): Promise<Uint8Array> {
  const len = req.headers.get('content-length');
  if (len && (!/^\d{1,9}$/.test(len) || Number(len) > maxBytes)) throw new ApiError('PAYLOAD_TOO_LARGE', `body exceeds ${maxBytes} bytes`);
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel(); throw new ApiError('PAYLOAD_TOO_LARGE', `body exceeds ${maxBytes} bytes`); }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.byteLength; }
  return buf;
}

function parseJsonBytes(buf: Uint8Array): unknown {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { throw new ApiError('INVALID_REQUEST', 'body must be UTF-8'); }
  try { return JSON.parse(text); } catch { throw new ApiError('INVALID_REQUEST', 'body is not valid JSON'); }
}

/** Read a JSON body with a strict content-type and a hard byte cap (streamed, never trusting Content-Length alone). */
export async function readJson(req: Request, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const ct = req.headers.get('content-type') ?? '';
  if (!JSON_CT_RE.test(ct.trim())) throw new ApiError('UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
  if (!req.body) {
    const len = req.headers.get('content-length');
    if (len && (!/^\d{1,9}$/.test(len) || Number(len) > maxBytes)) throw new ApiError('PAYLOAD_TOO_LARGE', `body exceeds ${maxBytes} bytes`);
    throw new ApiError('INVALID_REQUEST', 'missing JSON body');
  }
  return parseJsonBytes(await readBodyBytes(req, maxBytes));
}

/**
 * For endpoints whose body must be absent or exactly `{}` (POST /api/v1/sessions). Any body that is present is read
 * (chunked included): it must be application/json and an empty object, otherwise 415/400 (unknown fields rejected).
 */
export async function readEmptyObject(req: Request, maxBytes = 64): Promise<void> {
  const buf = await readBodyBytes(req, maxBytes);
  if (buf.byteLength === 0) return;
  const ct = req.headers.get('content-type') ?? '';
  if (!JSON_CT_RE.test(ct.trim())) throw new ApiError('UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
  const v = parseJsonBytes(buf);
  if (typeof v !== 'object' || v === null || Array.isArray(v) || Object.getPrototypeOf(v) !== Object.prototype) throw new ApiError('INVALID_REQUEST', 'body must be {}');
  const keys = Object.keys(v);
  if (keys.length) throw new ApiError('INVALID_REQUEST', `body must be {}; unknown field: ${keys[0]!.slice(0, 40)}`);
}
