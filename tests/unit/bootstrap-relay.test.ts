// Unit tests (final review, worker lane, round 3): the one-time bootstrap relay (scripts/deploy/bootstrap-worker.js) follows the
// same chunk rule as apps/worker/src/staging.ts: a stored chunk is written again once its KV copy may expire before the deploy that
// needs it. In-memory KV fake with a fake clock; tokens and chunk bodies are SYNTHETIC placeholders ("not-real").
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '@sentinel/contracts';
import { CHUNK_TRUST_MS, CHUNK_TTL_S } from '../../apps/worker/src/staging';

type BootstrapWorker = { fetch(req: Request, env: { DEPLOY_STAGING: KVNamespace }): Promise<Response> };
// Plain JavaScript without type declarations: imported by URL so TypeScript does not resolve it.
const bootstrap = async () => ((await import(/* @vite-ignore */ new URL('../../scripts/deploy/bootstrap-worker.js', import.meta.url).href)) as { default: BootstrapWorker }).default;

/** KV fake: records reads and writes, honours `expirationTtl` against the (fake) clock and keeps `metadata`. */
class Kv {
  readonly data = new Map<string, { value: string; metadata: unknown; expiresAt: number | null }>();
  readonly reads: string[] = [];
  readonly puts: Array<{ key: string; metadata: unknown; ttl: number | undefined }> = [];
  private live(key: string) {
    const e = this.data.get(key);
    if (e?.expiresAt != null && Date.now() >= e.expiresAt) this.data.delete(key);
    return this.data.get(key) ?? null;
  }
  async get(key: string): Promise<string | null> { this.reads.push(key); return this.live(key)?.value ?? null; }
  async getWithMetadata(key: string): Promise<{ value: string | null; metadata: unknown }> {
    this.reads.push(key);
    const e = this.live(key);
    return { value: e?.value ?? null, metadata: e ? e.metadata : null };
  }
  async put(key: string, value: string, o: { expirationTtl?: number; metadata?: unknown } = {}): Promise<void> {
    this.puts.push({ key, metadata: o.metadata ?? null, ttl: o.expirationTtl });
    this.data.set(key, { value, metadata: o.metadata ?? null, expiresAt: o.expirationTtl ? Date.now() + o.expirationTtl * 1000 : null });
  }
}

const TOKEN = 'stage-token-not-real-0123456789abcdef';
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const BODY = 'export default {}; // synthetic bootstrap chunk';

let kv: Kv;
let hash: string;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  kv = new Kv();
  hash = await sha256Hex(BODY);
  kv.data.set('expected', { value: JSON.stringify({ hashes: [hash], until: T0 + 3_600_000, token: TOKEN }), metadata: null, expiresAt: null });
});
afterEach(() => vi.useRealTimers());

const put = async (token: string | null = TOKEN) => (await bootstrap()).fetch(
  new Request(`https://relay.test/__stage/${hash}`, { method: 'PUT', body: BODY, headers: token === null ? {} : { 'x-stage-token': token } }),
  { DEPLOY_STAGING: kv as unknown as KVNamespace },
);
const chunkPuts = () => kv.puts.filter((p) => p.key === `chunk-${hash}`);
/** Moves the clock and the record's validity window together (a later deploy writes a new record). */
const later = (ms: number) => {
  vi.setSystemTime(T0 + ms);
  kv.data.set('expected', { value: JSON.stringify({ hashes: [hash], until: T0 + ms + 3_600_000, token: TOKEN }), metadata: null, expiresAt: null });
};

describe('bootstrap relay: chunk writes follow the 23 h rule of src/staging.ts (final-review round 3)', () => {
  it('uses the same trust window and TTL as the Worker relay', () => {
    expect([CHUNK_TRUST_MS, CHUNK_TTL_S]).toEqual([82_800_000, 86_400]);
  });

  it('writes a new chunk with metadata { at } and skips a copy younger than 23 h', async () => {
    expect((await put()).status).toBe(204);
    expect(chunkPuts()).toEqual([{ key: `chunk-${hash}`, metadata: { at: T0 }, ttl: CHUNK_TTL_S }]);
    later(CHUNK_TRUST_MS - 1);
    expect((await put()).status).toBe(204);
    expect(chunkPuts()).toHaveLength(1);
  });

  it('writes again a copy that is 23 h old, renewing its TTL, so it outlives the deploy that needs it', async () => {
    await put();
    later(CHUNK_TRUST_MS);
    expect((await put()).status).toBe(204);
    expect(chunkPuts()).toEqual([
      { key: `chunk-${hash}`, metadata: { at: T0 }, ttl: CHUNK_TTL_S },
      { key: `chunk-${hash}`, metadata: { at: T0 + CHUNK_TRUST_MS }, ttl: CHUNK_TTL_S },
    ]);
    later(CHUNK_TTL_S * 1000 + 60_000); // past the first copy's expiry: the renewed copy is still there
    expect((await kv.get(`chunk-${hash}`))).toBe(BODY);
  });

  it('writes again a copy without metadata (written by an older relay)', async () => {
    kv.data.set(`chunk-${hash}`, { value: BODY, metadata: null, expiresAt: T0 + 60_000 });
    expect((await put()).status).toBe(204);
    expect(chunkPuts()).toEqual([{ key: `chunk-${hash}`, metadata: { at: T0 }, ttl: CHUNK_TTL_S }]);
  });

  it('still refuses a request without a well-formed token before any KV read, and a wrong token with 403', async () => {
    expect((await put(null)).status).toBe(404);
    expect(kv.reads).toEqual([]);
    expect((await put('wrong-token-not-real-0123456789abcdef')).status).toBe(403);
    expect(chunkPuts()).toEqual([]);
  });
});
