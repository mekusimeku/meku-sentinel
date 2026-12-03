/**
 * Deploy staging relay (content-addressed, manifest-authorized). Lets the build machine hand bundle chunks to Cloudflare
 * without Cloudflare credentials: a chunk is accepted ONLY if (1) the request carries the per-deploy stage token, (2) its SHA-256
 * is on the expected list that an authenticated Cloudflare API call wrote into the staging KV namespace together with that token
 * (record `{ hashes, until, token }`, valid <= 1 h), and (3) the body hashes to exactly that value.
 * No or malformed token => 404 before any KV call; no current record (or one without a token) or an unlisted hash => 404; wrong
 * token => 403; mismatching body => 400. Values expire after 1 day. It never affects decisions or receipts.
 *
 * Cost bounds (release review SECURITY-6): the record, or its absence, is cached in isolate memory for EXPECTED_CACHE_MS, so
 * requests cost at most one KV read per isolate per 30 s; a chunk that is already stored (by this isolate, or found in KV) is not
 * written again while it is younger than CHUNK_TRUST_MS. An older one may expire (CHUNK_TTL_S) before the deploy that needs it
 * assembles, so it is written again, which renews its TTL; KV metadata `{ at }` records when a chunk was written.
 */
import { ApiError, sha256Hex } from '@sentinel/contracts';
import type { Env } from './env';

const MAX_CHUNK_BYTES = 64 * 1024;
export const EXPECTED_CACHE_MS = 30_000;
/** The stage token: a fresh random value per deploy (e.g. `openssl rand -hex 32`), 32..128 URL-safe characters. */
export const STAGE_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
export const STAGE_TOKEN_HEADER = 'x-stage-token';
const MAX_REMEMBERED_CHUNKS = 1024;
/** A stored chunk's KV lifetime (s). */
export const CHUNK_TTL_S = 86_400;
/**
 * A stored chunk is trusted to still be in KV (and is not written again) only while it is younger than this: an hour less than its
 * TTL, so it outlives any deploy window (a record's `until` is at most 1 h ahead).
 */
export const CHUNK_TRUST_MS = CHUNK_TTL_S * 1000 - 3_600_000;

interface Expected { hashes: readonly unknown[]; until: number; token: string }

function parseExpected(raw: string | null): Expected | null {
  if (!raw || raw.length >= 16_384) return null;
  try {
    const e = JSON.parse(raw) as { hashes?: unknown; until?: unknown; token?: unknown };
    if (!Array.isArray(e.hashes) || typeof e.until !== 'number' || typeof e.token !== 'string' || !STAGE_TOKEN_RE.test(e.token)) return null;
    return { hashes: e.hashes, until: e.until, token: e.token };
  } catch {
    return null;
  }
}

/** Compares two tokens through their SHA-256 digests, without an early exit. */
async function sameToken(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0 && x.length === y.length;
}

/** One isolate's relay state: the cached expected record, and when each chunk it stored or found was written. */
export class StagingRelay {
  private cached: { at: number; record: Expected | null } | null = null;
  private readonly stored = new Map<string, number>();

  private async expected(kv: KVNamespace, now: number): Promise<Expected | null> {
    if (this.cached && now - this.cached.at < EXPECTED_CACHE_MS) return this.cached.record;
    const record = parseExpected(await kv.get('expected'));
    this.cached = { at: now, record };
    return record;
  }

  async put(env: Env, req: Request, hash: string): Promise<Response> {
    const kv = env.DEPLOY_STAGING;
    if (!kv) throw new ApiError('NOT_FOUND', 'not found');
    const token = req.headers.get(STAGE_TOKEN_HEADER);
    if (!token || !STAGE_TOKEN_RE.test(token)) throw new ApiError('NOT_FOUND', 'not found');
    const now = Date.now();
    const e = await this.expected(kv, now);
    if (!e || now > e.until) throw new ApiError('NOT_FOUND', 'not found');
    if (!(await sameToken(token, e.token))) throw new ApiError('FORBIDDEN', 'stage token does not match');
    if (!e.hashes.includes(hash)) throw new ApiError('NOT_FOUND', 'not found');
    const len = req.headers.get('content-length');
    if (len && (!/^\d{1,7}$/.test(len) || Number(len) > MAX_CHUNK_BYTES)) throw new ApiError('PAYLOAD_TOO_LARGE', 'chunk too large');
    const body = await req.text();
    if (body.length > MAX_CHUNK_BYTES) throw new ApiError('PAYLOAD_TOO_LARGE', 'chunk too large');
    if ((await sha256Hex(body)) !== hash) throw new ApiError('INVALID_REQUEST', 'chunk hash mismatch');
    const key = `chunk-${hash}`;
    // Content-addressed: a stored chunk is the same bytes, so it is not written again while it is sure to outlive this deploy.
    if (!(await this.storedRecently(kv, key, now))) {
      await kv.put(key, body, { expirationTtl: CHUNK_TTL_S, metadata: { at: now } });
      this.remember(key, now);
    }
    return new Response(null, { status: 204 });
  }

  /** True when `key` was written less than CHUNK_TRUST_MS ago, as this isolate remembers or as its KV metadata says. */
  private async storedRecently(kv: KVNamespace, key: string, now: number): Promise<boolean> {
    const mine = this.stored.get(key);
    if (mine !== undefined && now - mine < CHUNK_TRUST_MS) return true;
    const { value, metadata } = await kv.getWithMetadata<{ at?: unknown }>(key);
    const at = value !== null && typeof metadata?.at === 'number' && Number.isFinite(metadata.at) ? metadata.at : null;
    if (at === null || now - at >= CHUNK_TRUST_MS) return false; // gone, written without metadata (an older relay), or too old
    this.remember(key, at);
    return true;
  }

  private remember(key: string, at: number): void {
    if (this.stored.size >= MAX_REMEMBERED_CHUNKS && !this.stored.has(key)) this.stored.clear();
    this.stored.set(key, at);
  }
}

const relay = new StagingRelay();
export function stageChunk(env: Env, req: Request, hash: string): Promise<Response> {
  return relay.put(env, req, hash);
}
