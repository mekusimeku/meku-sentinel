// Unit tests (final review, worker lane): the deploy staging relay's cost bounds and token check (release review SECURITY-6), with
// an in-memory KV fake that counts every read and write. Tokens and chunk bodies are SYNTHETIC placeholders ("not-real").
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, sha256Hex } from '@sentinel/contracts';
import type { Env } from '../../apps/worker/src/env';
import { CHUNK_TRUST_MS, CHUNK_TTL_S, EXPECTED_CACHE_MS, StagingRelay } from '../../apps/worker/src/staging';

/** KV fake: counts every read and write, honours `expirationTtl` against the (fake) clock and keeps `metadata`. */
class CountingKv {
  readonly data = new Map<string, string>();
  readonly meta = new Map<string, { metadata: unknown; expiresAt: number | null }>();
  readonly reads: string[] = [];
  readonly puts: string[] = [];
  private live(key: string): string | null {
    const m = this.meta.get(key);
    if (m?.expiresAt != null && Date.now() >= m.expiresAt) { this.data.delete(key); this.meta.delete(key); }
    return this.data.get(key) ?? null;
  }
  async get(key: string): Promise<string | null> { this.reads.push(key); return this.live(key); }
  async getWithMetadata(key: string): Promise<{ value: string | null; metadata: unknown }> {
    this.reads.push(key);
    const value = this.live(key);
    return { value, metadata: value === null ? null : (this.meta.get(key)?.metadata ?? null) };
  }
  async put(key: string, value: string, o: { expirationTtl?: number; metadata?: unknown } = {}): Promise<void> {
    this.puts.push(key);
    this.data.set(key, value);
    this.meta.set(key, { metadata: o.metadata ?? null, expiresAt: o.expirationTtl ? Date.now() + o.expirationTtl * 1000 : null });
  }
}

const TOKEN = 'stage-token-not-real-0123456789abcdef';
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const BODY = 'export default {}; // synthetic chunk';
const junk = (i: number) => i.toString(16).padStart(64, 'e');

let kv: CountingKv;
let env: Env;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  kv = new CountingKv();
  env = { DEPLOY_STAGING: kv as unknown as KVNamespace } as Env;
});
afterEach(() => vi.useRealTimers());

const put = (relay: StagingRelay, hash: string, body: string, token: string | null = TOKEN) =>
  relay.put(env, new Request(`https://relay.test/__stage/${hash}`, { method: 'PUT', body, headers: token === null ? {} : { 'x-stage-token': token } }), hash);
/** Status the Worker answers with: 204 from the relay, or the HTTP status of the ApiError it throws. */
async function status(p: Promise<Response>): Promise<number> {
  try {
    return (await p).status;
  } catch (e) {
    if (e instanceof ApiError) return e.status;
    throw e;
  }
}
const record = (o: Record<string, unknown> = {}) => kv.data.set('expected', JSON.stringify({ hashes: [], until: T0 + 3_600_000, token: TOKEN, ...o }));

describe('deploy staging relay: cost bounds and the stage token (release review SECURITY-6)', () => {
  it('a PUT without a well-formed stage token is 404 before any KV call, deploy window or not', async () => {
    const relay = new StagingRelay();
    const h = await sha256Hex(BODY);
    for (const token of [null, '', 'short', 'x'.repeat(31), 'stage token not-real 0123456789abcdef', `${TOKEN}!`, `${TOKEN}.x`, 'y'.repeat(129)]) {
      for (let i = 0; i < 20; i++) expect(await status(put(relay, junk(i), 'x', token))).toBe(404);
    }
    record({ hashes: [h] });
    expect(await status(put(relay, h, BODY, null))).toBe(404);
    expect(kv.reads).toEqual([]);
    expect(kv.puts).toEqual([]);
  });

  it('with a token: the record, or its absence, costs at most one KV read per 30 s', async () => {
    const relay = new StagingRelay();
    for (let i = 0; i < 50; i++) expect(await status(put(relay, junk(i), 'x'))).toBe(404);
    expect(kv.reads).toEqual(['expected']);
    vi.setSystemTime(T0 + EXPECTED_CACHE_MS - 1);
    expect(await status(put(relay, junk(99), 'x'))).toBe(404);
    expect(kv.reads).toHaveLength(1);
    vi.setSystemTime(T0 + EXPECTED_CACHE_MS);
    record(); // a deploy window opened meanwhile: seen at the next read
    for (let i = 0; i < 50; i++) expect(await status(put(relay, junk(i), 'x'))).toBe(404); // listed nowhere
    expect(kv.reads).toEqual(['expected', 'expected']);
    expect(kv.puts).toEqual([]);
  });

  it('a record without a token (or with a malformed one) is refused: 404 even for a listed hash with its exact body', async () => {
    const h = await sha256Hex(BODY);
    for (const token of [undefined, null, 42, 'short', `${TOKEN} `]) {
      kv.data.set('expected', JSON.stringify({ hashes: [h], until: T0 + 3_600_000, ...(token === undefined ? {} : { token }) }));
      expect(await status(put(new StagingRelay(), h, BODY))).toBe(404);
    }
    expect(kv.puts).toEqual([]);
  });

  it('a wrong token is 403 and writes nothing; the right token stores a listed chunk once, never twice', async () => {
    const h = await sha256Hex(BODY);
    record({ hashes: [h] });
    const relay = new StagingRelay();
    expect(await status(put(relay, h, BODY, 'stage-token-not-real-wrong-000000000000'))).toBe(403);
    expect(await status(put(relay, h, BODY, TOKEN.slice(0, -1) + 'g'))).toBe(403);
    expect(kv.puts).toEqual([]);
    expect(await status(put(relay, h, `${BODY} tampered`))).toBe(400);
    expect(await status(put(relay, 'a'.repeat(64), 'x'))).toBe(404); // not listed
    expect(kv.puts).toEqual([]);
    expect(await status(put(relay, h, BODY))).toBe(204);
    expect(kv.puts).toEqual([`chunk-${h}`]);
    expect(kv.data.get(`chunk-${h}`)).toBe(BODY);
    // replays of the same chunk: accepted, never written again (and this isolate does not even read KV for them)
    const reads = kv.reads.length;
    for (let i = 0; i < 20; i++) expect(await status(put(relay, h, BODY))).toBe(204);
    expect(kv.puts).toHaveLength(1);
    expect(kv.reads).toHaveLength(reads);
    // another isolate finds it in KV: no second write either
    expect(await status(put(new StagingRelay(), h, BODY))).toBe(204);
    expect(kv.puts).toHaveLength(1);
  });

  it('an expired record is 404; a new deploy record (new token) is used once the cached one is 30 s old', async () => {
    const h = await sha256Hex(BODY);
    record({ hashes: [h], until: T0 + 60_000 });
    const relay = new StagingRelay();
    expect(await status(put(relay, junk(1), 'x'))).toBe(404); // caches the record
    vi.setSystemTime(T0 + 20_000);
    expect(await status(put(relay, h, BODY))).toBe(204); // within the window
    vi.setSystemTime(T0 + 60_001);
    expect(await status(put(relay, h, BODY))).toBe(404); // the record expired
    const next = 'stage-token-not-real-next-deploy-0000000';
    record({ hashes: [h], until: T0 + 3_600_000, token: next });
    expect(await status(put(relay, h, BODY, next))).toBe(404); // still the cached (expired) record
    vi.setSystemTime(T0 + 60_001 + EXPECTED_CACHE_MS);
    expect(await status(put(relay, h, BODY, TOKEN))).toBe(403); // old deploy's token
    expect(await status(put(relay, h, BODY, next))).toBe(204);
    expect(kv.puts).toEqual([`chunk-${h}`]);
  });

  it('a chunk this isolate stored more than a day ago (its KV copy expired) is written again for a later deploy', async () => {
    const h = await sha256Hex(BODY);
    record({ hashes: [h] });
    const relay = new StagingRelay();
    expect(await status(put(relay, h, BODY))).toBe(204);
    expect(kv.puts).toEqual([`chunk-${h}`]);
    // two days later, the same isolate: a new deploy (new token) whose bundle shares this chunk; its KV copy is gone
    vi.setSystemTime(T0 + 2 * 86_400_000);
    const next = 'stage-token-not-real-next-deploy-0000000';
    record({ hashes: [h], until: Date.now() + 3_600_000, token: next });
    expect(await kv.get(`chunk-${h}`)).toBeNull();
    expect(await status(put(relay, h, BODY, next))).toBe(204);
    expect(await kv.get(`chunk-${h}`)).toBe(BODY); // what assemble.js needs
    expect(kv.puts).toEqual([`chunk-${h}`, `chunk-${h}`]);
  });

  it('a stored chunk is trusted only while it outlives the deploy window: rewritten (TTL renewed) once it is 23 h old', async () => {
    const h = await sha256Hex(BODY);
    const key = `chunk-${h}`;
    expect(CHUNK_TRUST_MS).toBe(CHUNK_TTL_S * 1000 - 3_600_000); // an hour before it expires; a record's window is <= 1 h
    record({ hashes: [h] });
    const relay = new StagingRelay();
    expect(await status(put(relay, h, BODY))).toBe(204);
    // just inside the trusted age: no read, no write (this isolate remembers when it wrote it)
    vi.setSystemTime(T0 + CHUNK_TRUST_MS - 1);
    const next = 'stage-token-not-real-next-deploy-0000000';
    record({ hashes: [h], until: Date.now() + 3_600_000, token: next });
    const reads = kv.reads.length;
    expect(await status(put(relay, h, BODY, next))).toBe(204);
    expect(kv.puts).toEqual([key]);
    expect(kv.reads.slice(reads)).toEqual(['expected']); // the new record only, not the chunk
    // 23 h old: the KV copy still exists but expires within the hour, so it is written again with a fresh TTL
    vi.setSystemTime(T0 + CHUNK_TRUST_MS);
    expect(await status(put(relay, h, BODY, next))).toBe(204);
    expect(kv.puts).toEqual([key, key]);
    vi.setSystemTime(T0 + CHUNK_TTL_S * 1000 + 1); // the first copy's TTL has passed; the rewrite's has not
    expect(await kv.get(key)).toBe(BODY);
  });

  it('a chunk found in KV is trusted by its metadata age: a fresh one is not rewritten, an old one or one without metadata is', async () => {
    const h = await sha256Hex(BODY);
    const key = `chunk-${h}`;
    record({ hashes: [h] });
    // written 1 h ago by another isolate (metadata `at`): no second write
    await kv.put(key, BODY, { expirationTtl: CHUNK_TTL_S, metadata: { at: T0 - 3_600_000 } });
    expect(await status(put(new StagingRelay(), h, BODY))).toBe(204);
    expect(kv.puts).toEqual([key]);
    // written 23 h ago: expires within the hour, so it is written again
    await kv.put(key, BODY, { expirationTtl: 3_600, metadata: { at: T0 - CHUNK_TRUST_MS } });
    expect(await status(put(new StagingRelay(), h, BODY))).toBe(204);
    expect(kv.puts).toEqual([key, key, key]);
    expect(kv.meta.get(key)).toEqual({ metadata: { at: T0 }, expiresAt: T0 + CHUNK_TTL_S * 1000 });
    // written by an older relay without metadata (its age is unknown): written once more, then trusted
    await kv.put(key, BODY, { expirationTtl: 60 });
    const relay = new StagingRelay();
    expect(await status(put(relay, h, BODY))).toBe(204);
    expect(await status(put(relay, h, BODY))).toBe(204);
    expect(kv.puts).toEqual([key, key, key, key, key]);
    expect(kv.meta.get(key)?.metadata).toEqual({ at: T0 });
  });
});
