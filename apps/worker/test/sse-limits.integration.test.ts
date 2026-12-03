// Integration tests (final review, worker lane): how many watch event streams (SSE) one session and one client may hold open, on
// the real Worker and Challenge Lab Durable Object in local workerd (Miniflare). Replay evidence is SYNTHETIC; client addresses are
// from the benchmarking range 198.18.0.0/15. Nothing here is a live result.
import { afterEach, describe, expect, it } from 'vitest';
import { exports } from 'cloudflare:workers';
import { env, runInDurableObject } from 'cloudflare:test';
import { SSE_RETRY_AFTER_SEC, SSE_STREAMS_PER_CLIENT, SSE_STREAMS_PER_SESSION } from '../src/core';
import { sessionIdFor } from '../src/sessions';

const ORIGIN = 'https://meku-sentinel.mekusi-team.workers.dev';
const SELF = (exports as unknown as { default: Fetcher }).default;
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`${ORIGIN}${path}`, init);
const auth = (t: string, extra: Record<string, string> = {}) => ({ headers: { authorization: `Bearer ${t}`, ...extra } });
const replay = () => env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-replay-v1'));

const opened: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
const started: Array<{ token: string; id: string }> = [];
afterEach(async () => {
  for (const r of opened.splice(0)) await r.cancel().catch(() => undefined);
  for (const w of started.splice(0)) await call(`/api/v1/replay/watches/${w.id}`, { method: 'DELETE', ...auth(w.token) });
});

async function token(ip: string): Promise<string> {
  const r = await call('/api/v1/sessions', { method: 'POST', headers: { 'cf-connecting-ip': ip } });
  const b = (await r.json()) as { sessionToken?: string };
  expect(r.status, JSON.stringify(b)).toBe(201);
  return b.sessionToken!;
}
async function labWatch(t: string): Promise<string> {
  const r = await call('/api/v1/replay/watches', { method: 'POST', body: JSON.stringify({ scenario: 'baseline-pass' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` } });
  const b = (await r.json()) as { watch: { watchId: string } };
  expect(r.status, JSON.stringify(b)).toBe(201);
  started.push({ token: t, id: b.watch.watchId });
  return b.watch.watchId;
}
const events = (t: string, id: string, lastEventId?: number) => call(`/api/v1/replay/watches/${id}/events`, auth(t, lastEventId === undefined ? {} : { 'last-event-id': String(lastEventId) }));
/** The watch's latest event: a stream resumed from it is idle (nothing left to write), so only its client going away can end it. */
async function head(t: string, id: string): Promise<number> {
  const b = (await (await call(`/api/v1/replay/watches/${id}`, auth(t))).json()) as { watch: { lastEventSeq: number } };
  return b.watch.lastEventSeq;
}

/**
 * Expects an open stream (200, first frame received) and keeps its reader so the test can close it. With `idle`, the stream resumes
 * from the watch's latest event, so the server has nothing left to write to it; otherwise its backlog is still being written.
 */
async function stream(t: string, id: string, idle = false): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const r = await events(t, id, idle ? await head(t, id) : undefined);
  expect(r.status).toBe(200);
  expect(r.headers.get('content-type')).toMatch(/^text\/event-stream/);
  const reader = r.body!.getReader();
  opened.push(reader);
  const dec = new TextDecoder();
  let text = '';
  while (!text.includes(': connected')) {
    const c = await reader.read();
    if (c.done) throw new Error(`stream ended before it connected: ${text}`);
    text += dec.decode(c.value, { stream: true });
  }
  return reader;
}
async function refused(t: string, id: string, what: RegExp): Promise<void> {
  const r = await events(t, id);
  expect(r.status).toBe(429);
  expect(r.headers.get('retry-after')).toBe(String(SSE_RETRY_AFTER_SEC));
  expect(r.headers.get('cache-control')).toBe('no-store');
  const b = (await r.json()) as { error: { code: string; message: string; retryable: boolean; requestId: string } };
  expect(b.error).toMatchObject({ code: 'QUOTA_EXCEEDED', retryable: true, requestId: r.headers.get('x-request-id') });
  expect(b.error.message).toMatch(what);
}
/** Open streams the Lab Durable Object counts for a session (its in-memory slots). */
const slots = async (t: string) => {
  const sid = await sessionIdFor(t);
  return runInDurableObject(replay(), (raw) => (raw as unknown as { streamsBySession: Map<string, number> }).streamsBySession.get(sid) ?? 0);
};
/** Closes a stream from the client side and waits (bounded, well under the 15 s keepalive) until the server freed its slot. */
async function close(reader: ReadableStreamDefaultReader<Uint8Array>, t: string, expected: number): Promise<void> {
  await reader.cancel();
  for (let i = 0; i < 100 && (await slots(t)) !== expected; i++) await new Promise((r) => setTimeout(r, 20));
  expect(await slots(t)).toBe(expected);
}

describe('open event streams are limited per session and per client (release review SECURITY-3)', () => {
  it(`per session: a third concurrent stream is refused with 429; closing an idle stream frees its slot at once`, async () => {
    expect([SSE_STREAMS_PER_SESSION, SSE_STREAMS_PER_CLIENT]).toEqual([2, 4]);
    const t = await token('198.18.110.1');
    const w1 = await labWatch(t);
    const w2 = await labWatch(t);
    const a = await stream(t, w1, true);
    await stream(t, w1, true);
    expect(await slots(t)).toBe(2);
    await refused(t, w1, /per session/);
    await refused(t, w2, /per session/); // the limit is per session, not per watch
    expect(await slots(t)).toBe(2); // a refused stream holds no slot
    await close(a, t, 1);
    await stream(t, w2);
    await refused(t, w1, /per session/);
  });

  it('per client: the sessions of one client address share 4 streams; a client at another address is not affected; a stream whose write fails frees its slot', async () => {
    const [t1, t2, t3] = [await token('198.18.111.1'), await token('198.18.111.1'), await token('198.18.111.1')];
    const other = await token('198.18.112.1');
    const [w1, w2, w3, wo] = [await labWatch(t1), await labWatch(t2), await labWatch(t3), await labWatch(other)];
    const first = await stream(t1, w1);
    await stream(t1, w1);
    await stream(t2, w2);
    await stream(t2, w2);
    await refused(t3, w3, /per client address/);
    expect(await slots(t3)).toBe(0);
    await stream(other, wo);
    await close(first, t1, 1);
    await stream(t3, w3);
    await refused(t3, w3, /per client address/);
  });
});
