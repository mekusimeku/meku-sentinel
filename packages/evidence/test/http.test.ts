/**
 * UNIT tests (no network): bounded HTTP helper with a fake fetch, fake clock and fake sleep.
 * Covers retries, Retry-After, size caps (declared and streamed), timeout, budget denial, no-retry statuses,
 * redirect refusal, host allowlist, API-key header confinement and the overall collection deadline.
 */
import { describe, expect, it } from 'vitest';
import { fixedClock, type ProviderCallRecord } from '@sentinel/contracts';
import { backoffDelay, checkUrl, MIN_ATTEMPT_MS, parseRetryAfter, requestJson, RETRY_CAP_MS, type HttpEnv, type HttpRequest } from '../src/http';

type Script = Array<(init: RequestInit | undefined) => Promise<Response> | Response>;

function env(script: Script, over: Partial<HttpEnv> = {}) {
  const clock = fixedClock(1_800_000_000_000);
  const reserves: string[] = [];
  const reports: Array<[string, string, number | null] | [string, string, number | null, { circuit?: boolean }]> = [];
  const sleeps: number[] = [];
  let i = 0;
  const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
  const e: HttpEnv = {
    fetch: async (url, init) => {
      seen.push({ url, init });
      const step = script[Math.min(i, script.length - 1)];
      i++;
      if (!step) throw new Error('no script');
      return step(init);
    },
    clock,
    budget: {
      async reserve(p) {
        reserves.push(p);
        return { ok: true };
      },
      report(p, o, s, opts) {
        reports.push(opts === undefined ? [p, o, s] : [p, o, s, opts]);
      },
    },
    priority: 'interactive',
    allowedHosts: new Set(['pro-api.coingecko.com', 'rpc.example.com']),
    timeoutMs: 30,
    maxRetries: 2,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.advance(ms);
    },
    random: () => 0.5,
    ...over,
  };
  return { e, reserves, reports, sleeps, seen, clock, attempts: () => i };
}

const req = (over: Partial<HttpRequest> = {}): HttpRequest => ({
  provider: 'COINGECKO_REST',
  route: 'GET /onchain/networks/solana/tokens/{mint}',
  url: 'https://pro-api.coingecko.com/api/v3/onchain/networks/solana/tokens/x',
  method: 'GET',
  headers: { accept: 'application/json' },
  maxBodyBytes: 1024,
  ...over,
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers });

describe('requestJson (unit, fake fetch)', () => {
  it('returns parsed JSON and records one attempt with the route template only', async () => {
    const t = env([json({ ok: 1 })]);
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ provider: 'COINGECKO_REST', route: 'GET /onchain/networks/solana/tokens/{mint}', httpStatus: 200, outcome: 'OK' });
    expect(JSON.stringify(calls)).not.toContain('https://');
    expect(t.reserves).toEqual(['COINGECKO_REST']);
    expect(t.reports).toEqual([['COINGECKO_REST', 'OK', 200]]);
    expect(t.seen[0]?.init?.redirect).toBe('manual');
  });

  it('retries 500 then succeeds; reserves budget before every attempt', async () => {
    const t = env([json({}, 500), json({}, 503), json({ ok: true })]);
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r.ok).toBe(true);
    expect(calls.map((c) => c.outcome)).toEqual(['HTTP_ERROR', 'HTTP_ERROR', 'OK']);
    expect(t.reserves).toHaveLength(3);
    expect(t.reports.map((x) => x[1])).toEqual(['HTTP_ERROR', 'HTTP_ERROR', 'OK']);
    expect(t.sleeps).toHaveLength(2);
    for (const s of t.sleeps) expect(s).toBeLessThanOrEqual(RETRY_CAP_MS);
  });

  it('never exceeds 2 retries (3 attempts) even when configured higher', async () => {
    const t = env([json({}, 503)], { maxRetries: 9 });
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r.ok).toBe(false);
    expect(t.attempts()).toBe(3);
    expect(calls).toHaveLength(3);
  });

  it.each([400, 401, 403, 404])('does not retry HTTP %i', async (status) => {
    const t = env([json({}, status), json({ ok: 1 })]);
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.httpStatus).toBe(status);
    expect(t.attempts()).toBe(1);
    expect(t.sleeps).toEqual([]);
  });

  it('honours Retry-After (seconds) and caps at 4 s; refuses to retry when the server asks for longer', async () => {
    const a = env([json({}, 429, { 'retry-after': '2' }), json({ ok: 1 })]);
    expect((await requestJson(a.e, req(), [])).ok).toBe(true);
    expect(a.sleeps).toEqual([2000]);

    const b = env([json({}, 429, { 'retry-after': '30' }), json({ ok: 1 })]);
    const r = await requestJson(b.e, req(), []);
    expect(r.ok).toBe(false);
    expect(b.attempts()).toBe(1);
    expect(b.sleeps).toEqual([]);
  });

  it('parses Retry-After HTTP dates relative to the injected clock', () => {
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    expect(parseRetryAfter('Wed, 02 Dec 2026 12:00:03 GMT', now)).toBe(3000);
    expect(parseRetryAfter('garbage', now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
  });

  it('full-jitter backoff stays within [0, cap] and respects Retry-After as a floor', () => {
    expect(backoffDelay(0, null, () => 0)).toBe(0);
    expect(backoffDelay(0, null, () => 0.999)).toBeLessThan(500);
    expect(backoffDelay(5, null, () => 0.999)).toBeLessThanOrEqual(RETRY_CAP_MS);
    expect(backoffDelay(0, 1500, () => 0)).toBe(1500);
    expect(backoffDelay(0, 4001, () => 0)).toBeNull();
    expect(backoffDelay(0, null, () => Number.NaN)).toBeGreaterThanOrEqual(0);
  });

  it('TOO_LARGE when content-length exceeds the cap (no retry)', async () => {
    const t = env([() => new Response('{"a":1}', { headers: { 'content-length': '5000' } })]);
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r.ok === false && r.outcome).toBe('TOO_LARGE');
    expect(t.attempts()).toBe(1);
  });

  it('TOO_LARGE when the streamed body exceeds the cap without a content-length', async () => {
    const big = new TextEncoder().encode(`{"p":"${'x'.repeat(5000)}"}`);
    const t = env([
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              for (let i = 0; i < big.length; i += 256) c.enqueue(big.slice(i, i + 256));
              c.close();
            },
          }),
        ),
    ]);
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r.ok === false && r.outcome).toBe('TOO_LARGE');
    expect(calls[0]?.outcome).toBe('TOO_LARGE');
  });

  it('INVALID on malformed JSON and on invalid UTF-8 (no retry)', async () => {
    const t = env([() => new Response('{"a":')]);
    const r = await requestJson(t.e, req(), []);
    expect(r.ok === false && r.outcome).toBe('INVALID');
    expect(t.attempts()).toBe(1);
    const u = env([() => new Response(new Uint8Array([0x7b, 0xff, 0x7d]))]);
    const r2 = await requestJson(u.e, req(), []);
    expect(r2.ok === false && r2.outcome).toBe('INVALID');
  });

  it('TIMEOUT via AbortController, retried, recorded per attempt', async () => {
    const hang = (init: RequestInit | undefined) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    const t = env([hang, hang, json({ ok: 1 })]);
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r.ok).toBe(true);
    expect(calls.map((c) => c.outcome)).toEqual(['TIMEOUT', 'TIMEOUT', 'OK']);
  });

  it('noRetryOnTimeout: a TIMEOUT is returned at once, while a 503 is still retried', async () => {
    const hang = (init: RequestInit | undefined) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    const t = env([hang, json({ ok: 1 })]);
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req({ noRetryOnTimeout: true }), calls);
    expect(r.ok === false && r.outcome).toBe('TIMEOUT');
    expect(calls.map((c) => c.outcome)).toEqual(['TIMEOUT']);
    const t2 = env([() => new Response('busy', { status: 503 }), json({ ok: 1 })]);
    const calls2: ProviderCallRecord[] = [];
    expect((await requestJson(t2.e, req({ noRetryOnTimeout: true }), calls2)).ok).toBe(true);
    expect(calls2.map((c) => c.outcome)).toEqual(['HTTP_ERROR', 'OK']);
  });

  it('circuitExempt: every failure is reported with circuit: false, an OK is reported as usual', async () => {
    const t = env([() => new Response('busy', { status: 503 }), json({ ok: 1 })]);
    const calls: ProviderCallRecord[] = [];
    expect((await requestJson(t.e, req({ circuitExempt: true }), calls)).ok).toBe(true);
    expect(t.reports).toEqual([['COINGECKO_REST', 'HTTP_ERROR', 503, { circuit: false }], ['COINGECKO_REST', 'OK', 200]]);
    const t2 = env([() => new Response('busy', { status: 503 }), json({ ok: 1 })]);
    await requestJson(t2.e, req(), []);
    expect(t2.reports).toEqual([['COINGECKO_REST', 'HTTP_ERROR', 503], ['COINGECKO_REST', 'OK', 200]]); // default unchanged
  });

  it('TIMEOUT also covers a body that stalls after headers', async () => {
    const t = env(
      [
        (init) =>
          new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode('{"a":'));
                init?.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
              },
            }),
          ),
      ],
      { maxRetries: 0 },
    );
    const r = await requestJson(t.e, req(), []);
    expect(r.ok === false && r.outcome).toBe('TIMEOUT');
  });

  it('budget denial stops before any network call and is recorded + reported', async () => {
    const t = env([json({ ok: 1 })]);
    t.e.budget = {
      async reserve() {
        return { ok: false, reason: 'DAILY_CAP' };
      },
      report: t.e.budget.report,
    };
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r.ok === false && r.outcome).toBe('BUDGET_DENIED');
    expect(t.attempts()).toBe(0);
    expect(calls).toEqual([expect.objectContaining({ outcome: 'BUDGET_DENIED', httpStatus: null })]);
    expect(t.reports).toEqual([['COINGECKO_REST', 'BUDGET_DENIED', null]]);
  });

  // Release review HOSTED-4: the call record states the real cause of a refused gate.
  it('a disabled or unconfigured provider (no key, live off, kill switch) is recorded as DISABLED, not BUDGET_DENIED', async () => {
    for (const [reason, outcome, detail] of [
      ['DISABLED', 'DISABLED', /provider disabled or not configured/],
      ['ACCESS_ENDED', 'DISABLED', /provider access has ended/],
      ['CIRCUIT_OPEN', 'CIRCUIT_OPEN', /circuit open/],
      ['MINUTE_CAP', 'BUDGET_DENIED', /budget denied \(MINUTE_CAP\)/],
      ['DAILY_CAP', 'BUDGET_DENIED', /budget denied \(DAILY_CAP\)/],
    ] as const) {
      const t = env([json({ ok: 1 })]);
      t.e.budget = { async reserve() { return { ok: false, reason }; }, report: t.e.budget.report };
      const calls: ProviderCallRecord[] = [];
      const r = await requestJson(t.e, req(), calls);
      expect(r.ok === false && r.outcome, reason).toBe(outcome);
      expect(r.ok === false && r.detail, reason).toMatch(detail);
      expect(calls).toEqual([expect.objectContaining({ outcome, httpStatus: null, ms: 0 })]);
      expect(t.attempts()).toBe(0);
    }
  });

  it('budget denial between retries ends the request (each retry is gated)', async () => {
    const t = env([json({}, 503), json({ ok: 1 })]);
    let n = 0;
    t.e.budget = {
      async reserve() {
        n++;
        return n === 1 ? { ok: true } : { ok: false, reason: 'CIRCUIT_OPEN' };
      },
      report() {},
    };
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r.ok === false && r.outcome).toBe('CIRCUIT_OPEN');
    expect(calls.map((c) => c.outcome)).toEqual(['HTTP_ERROR', 'CIRCUIT_OPEN']);
    expect(t.attempts()).toBe(1);
  });

  it('a throwing budget gate fails closed', async () => {
    const t = env([json({ ok: 1 })]);
    t.e.budget = {
      async reserve() {
        throw new Error('store down');
      },
      report() {
        throw new Error('store down');
      },
    };
    const r = await requestJson(t.e, req(), []);
    expect(r.ok === false && r.outcome).toBe('BUDGET_DENIED');
    expect(t.attempts()).toBe(0);
  });

  it('redirects are never followed (3xx => HTTP_ERROR, no retry)', async () => {
    const t = env([() => new Response('', { status: 302, headers: { location: 'https://evil.example/' } })]);
    const r = await requestJson(t.e, req(), []);
    expect(r.ok === false && r.httpStatus).toBe(302);
    expect(t.attempts()).toBe(1);
  });

  it('refuses non-allowlisted hosts, http, credentials and odd ports before any budget/network use', async () => {
    for (const url of ['https://evil.example/x', 'http://pro-api.coingecko.com/api/v3', 'https://u:p@pro-api.coingecko.com/', 'https://pro-api.coingecko.com:8443/', 'not a url']) {
      const t = env([json({ ok: 1 })]);
      const calls: ProviderCallRecord[] = [];
      const r = await requestJson(t.e, req({ url }), calls);
      expect(r.ok === false && r.outcome).toBe('CONFIG');
      expect(t.attempts()).toBe(0);
      expect(t.reserves).toEqual([]);
      expect(calls).toEqual([]);
    }
    expect(checkUrl('https://PRO-API.coingecko.com/api/v3', new Set(['pro-api.coingecko.com']))).toBeNull();
  });

  it('never sends the CoinGecko key header to a non-CoinGecko host', async () => {
    const t = env([json({ ok: 1 })]);
    const r = await requestJson(t.e, req({ url: 'https://rpc.example.com/', headers: { 'X-CG-PRO-API-KEY': 'k' } }), []);
    expect(r.ok === false && r.outcome).toBe('CONFIG');
    expect(t.attempts()).toBe(0);
  });

  it('network errors are retried and classified NETWORK_ERROR', async () => {
    const t = env([
      () => {
        throw new TypeError('fetch failed');
      },
    ]);
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r.ok === false && r.outcome).toBe('NETWORK_ERROR');
    expect(calls).toHaveLength(3);
  });

  it('exact-number mode keeps the source text of JSON numbers', async () => {
    const t = env([() => new Response('{"v":[0.24153117016379202,1e-7,22951.72279746789]}')]);
    const r = await requestJson(t.e, req({ exactNumbers: true }), []);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const v = (r.data as { v: Array<{ source: string }> }).v.map((x) => x.source);
      expect(v).toEqual(['0.24153117016379202', '1e-7', '22951.72279746789']);
    }
  });
});

describe('requestJson overall deadline (unit)', () => {
  const hang = (init: RequestInit | undefined): Promise<Response> =>
    new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });

  it('not started when less than MIN_ATTEMPT_MS remain: DEADLINE, no budget reservation, no record, no fetch', async () => {
    const t = env([() => new Response('{}')]);
    t.e.deadlineAtMs = t.clock.now() + MIN_ATTEMPT_MS - 1;
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r).toMatchObject({ ok: false, outcome: 'DEADLINE', detail: 'not started: evidence collection deadline reached', attempts: 0, fetchedAtMs: null });
    expect(t.attempts()).toBe(0);
    expect(t.reserves).toEqual([]);
    expect(t.reports).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("each attempt's timeout is clamped to the time left before the deadline", async () => {
    const t = env([hang], { timeoutMs: 60_000 });
    t.e.deadlineAtMs = t.clock.now() + 300; // fake clock does not move: the real timer must fire after ~300 ms, not 60 s
    const started = performance.now();
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r.ok === false && r.outcome).toBe('TIMEOUT');
    expect(performance.now() - started).toBeLessThan(5_000);
    // the retry would need backoff + MIN_ATTEMPT_MS beyond the 300 ms budget: not scheduled
    expect(r.ok === false && r.deadlineStopped).toBe(true);
    expect(calls).toHaveLength(1);
    expect(t.sleeps).toEqual([]);
  });

  it('retries continue while they fit before the deadline, then stop with the last failure', async () => {
    const t = env([() => new Response('', { status: 503 })]);
    t.e.deadlineAtMs = t.clock.now() + 999; // backoff 250 fits (0 + 250 + 250 <= 999); then 500 does not (250 + 500 + 250 > 999)
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(r).toMatchObject({ ok: false, outcome: 'HTTP_ERROR', httpStatus: 503, deadlineStopped: true });
    expect(calls).toHaveLength(2);
    expect(t.sleeps).toEqual([250]);
  });

  it('a retry that exactly fits is still made (boundary)', async () => {
    const t = env([() => new Response('', { status: 503 })]);
    t.e.deadlineAtMs = t.clock.now() + 1_000; // 250 + 500 + 250 = 1000: the third attempt starts with exactly 250 ms left
    const calls: ProviderCallRecord[] = [];
    const r = await requestJson(t.e, req(), calls);
    expect(calls).toHaveLength(3);
    expect(r.ok === false && r.deadlineStopped).toBeUndefined();
  });

  it('no deadline configured => unchanged (3 attempts)', async () => {
    const t = env([() => new Response('', { status: 503 })]);
    const calls: ProviderCallRecord[] = [];
    await requestJson(t.e, req(), calls);
    expect(calls).toHaveLength(3);
  });
});
