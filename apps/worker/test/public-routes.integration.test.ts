// Integration tests (final review, worker lane): anonymous routes of the real Worker in local workerd (Miniflare).
// Providers are SYNTHETIC fakes (test/fake-providers.mjs); nothing here is a live result.
import { describe, expect, it } from 'vitest';
import { exports } from 'cloudflare:workers';
import { env, runInDurableObject } from 'cloudflare:test';
import { DEMO_CACHE_MS, DEMO_REFRESH_MARK_MS, DEMO_REFRESH_META, type SentinelCore } from '../src/core';

const ORIGIN = 'https://meku-sentinel.mekusi-team.workers.dev';
const SELF = (exports as unknown as { default: Fetcher }).default;
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`${ORIGIN}${path}`, init);

describe('static assets answer only for their own entries (release review SECURITY-5)', () => {
  it('Object.prototype member names are not assets: /constructor, /__proto__, /toString ... get the JSON 404 envelope', async () => {
    for (const path of ['/constructor', '/__proto__', '/toString', '/hasOwnProperty', '/valueOf', '/isPrototypeOf']) {
      for (const method of ['GET', 'HEAD']) {
        const r = await call(path, { method });
        expect(r.status, `${method} ${path}`).toBe(404);
        expect(r.headers.get('content-type'), `${method} ${path}`).toMatch(/^application\/json/);
        expect(r.headers.get('cache-control')).toBe('no-store');
        if (method === 'GET') {
          const body = (await r.json()) as { error: Record<string, unknown> };
          expect(body.error).toMatchObject({ code: 'NOT_FOUND', retryable: false, requestId: r.headers.get('x-request-id') });
        } else {
          await r.body?.cancel();
        }
      }
    }
    // control: a real asset is still served
    const index = await call('/');
    expect(index.status).toBe(200);
    expect(index.headers.get('content-type')).toMatch(/^text\/html/);
    await index.body?.cancel();
  });
});

// ---------- demo catalog ----------
type DemoApi = Pick<SentinelCore, 'demoMints'>;
interface DemoItem { mint: string; label: string; selection: string }
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const LONGTAIL = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'; // the fake trending list's long-tail sample
const STALE: DemoItem = { mint: 'So11111111111111111111111111111111111111112', label: 'stale sample (fixture)', selection: 'cached 16 min ago (fixture)' };
let n = 0;
function freshCore(tag: string): { stub: DurableObjectStub; api: DemoApi } {
  const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(`public-${tag}-${Date.now()}-${n++}`));
  return { stub, api: stub as unknown as DemoApi };
}
async function mints(api: DemoApi): Promise<string[]> {
  const r = await api.demoMints('live');
  if (!r.ok) throw new Error(`RPC failed: ${r.error.code}`);
  return r.value.map((m) => m.mint);
}
/** CoinGecko REST calls this instance reserved today (every provider call reserves one unit first). */
const restCalls = (stub: DurableObjectStub) => runInDurableObject(stub, (_i, state) =>
  Number((state.storage.sql.exec("SELECT COALESCE(SUM(count), 0) AS n FROM counters WHERE key = 'budget:cg_rest:day'").toArray()[0] as { n: number }).n));
const seed = (stub: DurableObjectStub, meta: Record<string, string>) => runInDurableObject(stub, (_i, state) => {
  for (const [k, v] of Object.entries(meta)) state.storage.sql.exec('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, v);
});

describe('the anonymous demo catalog refreshes single-flight (release review SECURITY-1)', () => {
  it('30 concurrent requests on a stale cache make exactly one provider call; the others get the stale list at once', async () => {
    const { stub, api } = freshCore('stale');
    await seed(stub, { demo_longtail: JSON.stringify({ at: Date.now() - DEMO_CACHE_MS - 60_000, item: STALE }) });
    const lists = await Promise.all(Array.from({ length: 30 }, () => mints(api)));
    expect(await restCalls(stub)).toBe(1);
    const fresh = lists.filter((l) => l[1] === LONGTAIL);
    const stale = lists.filter((l) => l[1] === STALE.mint);
    expect(fresh.length + stale.length).toBe(30);
    expect(fresh.length).toBeGreaterThanOrEqual(1);
    for (const l of lists) expect(l[0]).toBe(JUP);
    // the refreshed cache now serves everyone without another call
    const again = await Promise.all(Array.from({ length: 10 }, () => mints(api)));
    expect(again.every((l) => l[1] === LONGTAIL)).toBe(true);
    expect(await restCalls(stub)).toBe(1);
  });

  it('a cold cache: concurrent requests get the base list while the single refresh runs', async () => {
    const { stub, api } = freshCore('cold');
    const lists = await Promise.all(Array.from({ length: 30 }, () => mints(api)));
    expect(await restCalls(stub)).toBe(1);
    for (const l of lists) expect([[JUP], [JUP, LONGTAIL]]).toContainEqual(l);
  });

  it('a refresh marked in progress (e.g. one an object restart interrupted) blocks provider calls until its mark ends', async () => {
    const { stub, api } = freshCore('marked');
    await seed(stub, {
      demo_longtail: JSON.stringify({ at: Date.now() - DEMO_CACHE_MS - 60_000, item: STALE }),
      [DEMO_REFRESH_META]: String(Date.now() + DEMO_REFRESH_MARK_MS),
    });
    expect(await Promise.all(Array.from({ length: 5 }, () => mints(api)))).toEqual(Array.from({ length: 5 }, () => [JUP, STALE.mint]));
    expect(await restCalls(stub)).toBe(0);
    await seed(stub, { [DEMO_REFRESH_META]: String(Date.now() - 1) }); // the mark ended
    expect(await mints(api)).toEqual([JUP, LONGTAIL]);
    expect(await restCalls(stub)).toBe(1);
  });
});
