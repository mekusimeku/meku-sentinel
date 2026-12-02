/**
 * Bounded, uncached JSON GET used by the independent verifier. Every failure mode collapses to a typed
 * `{ ok: false }` so the caller can fail closed. Results are never cached here or anywhere in this package.
 */
import type { FetchLike } from '@sentinel/contracts';

export type FetchFailure = 'NETWORK' | 'TIMEOUT' | 'HTTP' | 'CONTENT_TYPE' | 'TOO_LARGE' | 'JSON';
export type FetchJsonResult = { ok: true; value: unknown } | { ok: false; failure: FetchFailure };

const JSON_CT = /^application\/json\s*(;.*)?$/i;

async function readBounded(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = res.headers.get('content-length');
  if (declared !== null && /^\d{1,15}$/.test(declared) && Number(declared) > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value as Uint8Array;
    total += chunk.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

/**
 * GET `url` with `cache: 'no-store'`, no redirect following, an abort signal and a hard deadline that is enforced
 * even if the injected fetch ignores the signal. Requires HTTP 200 + application/json + valid UTF-8 JSON <= maxBytes.
 */
export async function fetchJsonNoStore(fetchImpl: FetchLike, url: string, timeoutMs: number, maxBytes: number): Promise<FetchJsonResult> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'TIMEOUT'>((resolve) => {
    timer = setTimeout(() => { ctl.abort(); resolve('TIMEOUT'); }, timeoutMs);
  });
  const work = (async (): Promise<FetchJsonResult> => {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        cache: 'no-store',
        redirect: 'manual',
        signal: ctl.signal,
      });
    } catch {
      return { ok: false, failure: ctl.signal.aborted ? 'TIMEOUT' : 'NETWORK' };
    }
    try {
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, failure: 'HTTP' };
      }
      if (!JSON_CT.test((res.headers.get('content-type') ?? '').trim())) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, failure: 'CONTENT_TYPE' };
      }
      const bytes = await readBounded(res, maxBytes);
      if (bytes === null) return { ok: false, failure: 'TOO_LARGE' };
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        return { ok: false, failure: 'JSON' };
      }
      try {
        return { ok: true, value: JSON.parse(text) as unknown };
      } catch {
        return { ok: false, failure: 'JSON' };
      }
    } catch {
      return { ok: false, failure: ctl.signal.aborted ? 'TIMEOUT' : 'NETWORK' };
    }
  })();
  work.catch(() => undefined);
  try {
    const r = await Promise.race([work, deadline]);
    return r === 'TIMEOUT' ? { ok: false, failure: 'TIMEOUT' } : r;
  } finally {
    clearTimeout(timer);
  }
}
