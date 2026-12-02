/**
 * Deploy staging relay (content-addressed, manifest-authorized). Lets the build machine hand bundle chunks to Cloudflare
 * without credentials: a chunk is accepted ONLY if (1) its SHA-256 is on the expected list that an authenticated
 * Cloudflare API call wrote into the staging KV namespace (valid <= 1 h), and (2) the body hashes to exactly that value.
 * Unknown hashes => 404, mismatching bodies => 400. Values expire after 1 day. It never affects decisions or receipts.
 */
import { ApiError, sha256Hex } from '@sentinel/contracts';
import type { Env } from './env';

const MAX_CHUNK_BYTES = 64 * 1024;

export async function stageChunk(env: Env, req: Request, hash: string): Promise<Response> {
  const kv = env.DEPLOY_STAGING;
  if (!kv) throw new ApiError('NOT_FOUND', 'not found');
  const raw = await kv.get('expected');
  let ok = false;
  if (raw && raw.length < 16_384) {
    try {
      const e = JSON.parse(raw) as { hashes?: unknown; until?: unknown };
      ok = Array.isArray(e.hashes) && e.hashes.includes(hash) && typeof e.until === 'number' && Date.now() <= e.until;
    } catch { ok = false; }
  }
  if (!ok) throw new ApiError('NOT_FOUND', 'not found');
  const len = req.headers.get('content-length');
  if (len && (!/^\d{1,7}$/.test(len) || Number(len) > MAX_CHUNK_BYTES)) throw new ApiError('PAYLOAD_TOO_LARGE', 'chunk too large');
  const body = await req.text();
  if (body.length > MAX_CHUNK_BYTES) throw new ApiError('PAYLOAD_TOO_LARGE', 'chunk too large');
  if ((await sha256Hex(body)) !== hash) throw new ApiError('INVALID_REQUEST', 'chunk hash mismatch');
  await kv.put(`chunk-${hash}`, body, { expirationTtl: 86_400 });
  return new Response(null, { status: 204 });
}
