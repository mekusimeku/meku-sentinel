// Integration tests (final review, worker lane): anonymous routes of the real Worker in local workerd (Miniflare).
// Providers are SYNTHETIC fakes (test/fake-providers.mjs); nothing here is a live result.
import { beforeEach, describe, expect, it } from 'vitest';
import { exports } from 'cloudflare:workers';
import { env, runInDurableObject } from 'cloudflare:test';

const ORIGIN = 'https://meku-sentinel.mekusi-team.workers.dev';
const SELF = (exports as unknown as { default: Fetcher }).default;
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`${ORIGIN}${path}`, init);
const live = () => env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-live-v1'));
const scenario = (s: Record<string, unknown>) => fetch('https://fake-control.test/scenario', { method: 'POST', body: JSON.stringify(s) });
const providerCalls = async () => ((await (await fetch('https://fake-control.test/calls')).json()) as { calls: string[] }).calls;

beforeEach(async () => {
  await scenario({ scenario: 'healthy', reserve1: '1646298.18', reserve2: '498020.30' });
  await runInDurableObject(live(), (_i, state) => {
    for (const t of ['circuits', 'counters']) { try { state.storage.sql.exec(`DELETE FROM ${t}`); } catch { /* not created yet */ } }
    try { state.storage.sql.exec("DELETE FROM meta WHERE key IN ('kill_switch', 'demo_longtail', 'demo_longtail_refreshing_until')"); } catch { /* not created yet */ }
  });
});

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
