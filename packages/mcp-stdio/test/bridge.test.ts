/**
 * UNIT tests (environment: in-process, injected fake fetch; no network) for the stdio bridge in packages/mcp-stdio:
 * configuration hardening, guest-session handling, REST error mapping, and the SDK server wired to an in-memory
 * official client (InMemoryTransport). All API payloads are synthetic.
 */
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { OPAQUE_ID_RE } from '@sentinel/contracts';
import { describe, expect, it } from 'vitest';
import { buildServer, configFromEnv, ID, parseBaseUrl, readCapped, SentinelApi, type BridgeConfig } from '../src/server';

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const BASE = 'https://sentinel.example.test';

function fakeFetch(routes: (method: string, path: string, headers: Headers, body: J | null) => { status: number; body?: unknown; headers?: Record<string, string> }) {
  const log: Array<{ method: string; path: string; auth: string | null; body: J | null }> = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as J) : null;
    const method = init?.method ?? 'GET';
    expect(init?.redirect).toBe('error');
    log.push({ method, path: url.pathname, auth: headers.get('authorization'), body });
    const r = routes(method, url.pathname, headers, body);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json', ...r.headers } });
  }) as typeof fetch;
  return { f, log };
}

const cfg = (f: typeof fetch, token: string | null = null): BridgeConfig => ({ baseUrl: BASE, sessionToken: token, timeoutMs: 5000, fetch: f });

const receipt = {
  payload: {
    version: 1, receiptId: 'rcp_00000000000000000001', issuer: BASE, audience: 'sentinel-demo', environment: 'live', intentHash: 'c'.repeat(64),
    policyHash: 'a'.repeat(64), evidenceDigest: 'b'.repeat(64), revision: 1, decision: 'ALLOW', issuedAt: '2026-12-02T12:00:00.000Z',
    expiresAt: '2026-12-02T12:01:00.000Z', kid: 'live-20261202-AbCdEfGh', alg: 'Ed25519',
  },
  signature: 'S'.repeat(86),
};
const assessment = {
  schemaVersion: 1, assessmentId: 'asm_00000000000000000001', environment: 'live', createdAt: '2026-12-02T12:00:00.000Z', requestId: 'req-stdio-0001',
  intent: { chain: 'solana', mint: 'So11111111111111111111111111111111111111112', side: 'ACQUIRE', usdNotional: '100', policyId: 'demo-conservative-v1' },
  intentHash: 'c'.repeat(64), policy: { id: 'demo-conservative-v1', version: 1, hash: 'a'.repeat(64) }, decision: 'ALLOW', reasons: [], coverage: { valid: 8, required: 8 },
  metrics: [], evidence: { facts: [{ id: 'f1', source: 'CG_REST' }, { id: 'f2', source: 'SOLANA_RPC' }], digest: 'b'.repeat(64), attribution: { text: 'synthetic', links: [] } },
  agent: {}, receipt, subject: { revision: 1, watchId: null }, providerCalls: [], timings: {}, limitations: [],
};
const intent = { chain: 'solana', mint: 'So11111111111111111111111111111111111111112', side: 'ACQUIRE', usdNotional: '100', policyId: 'demo-conservative-v1', requestId: 'req-stdio-0001' };

describe('configuration', () => {
  it('defaults to the hosted origin and only allows https (http for loopback)', () => {
    expect(parseBaseUrl(undefined)).toBe('https://meku-sentinel.mekusi-team.workers.dev');
    expect(parseBaseUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(parseBaseUrl('https://x.example/')).toBe('https://x.example');
    for (const bad of ['http://x.example', 'https://x.example/api', 'https://u:p@x.example', 'https://x.example/?a=1', 'ftp://x.example', 'javascript:alert(1)']) {
      expect(() => parseBaseUrl(bad), bad).toThrow();
    }
  });

  it('validates the token format and the timeout range', () => {
    expect(configFromEnv({ SENTINEL_SESSION_TOKEN: 'tok_SYNTHETIC_abcdef' }).sessionToken).toBe('tok_SYNTHETIC_abcdef');
    expect(configFromEnv({}).sessionToken).toBeNull();
    expect(() => configFromEnv({ SENTINEL_SESSION_TOKEN: 'has space inside' })).toThrow();
    expect(configFromEnv({ SENTINEL_TIMEOUT_MS: '5' }).timeoutMs).toBe(30000);
    expect(configFromEnv({ SENTINEL_TIMEOUT_MS: '9000' }).timeoutMs).toBe(9000);
  });
});

describe('SentinelApi', () => {
  it('creates one guest session lazily, reuses it, and renews once after a 401', async () => {
    let n = 0;
    let expired = false;
    const { f, log } = fakeFetch((method, path, headers) => {
      if (path === '/api/v1/sessions') return { status: 201, body: { sessionToken: `tok_guest_SYNTH_${++n}`, expiresAt: 'x', limits: {} } };
      if (expired && headers.get('authorization') === 'Bearer tok_guest_SYNTH_1') return { status: 401, body: { error: { code: 'UNAUTHORIZED', message: 'expired', requestId: 'r', retryable: false } } };
      return { status: 200, body: { assessment } };
    });
    const api = new SentinelApi(cfg(f));
    expect((await api.call('GET', '/api/v1/assessments/asm_1')).ok).toBe(true);
    expect((await api.call('GET', '/api/v1/assessments/asm_1')).ok).toBe(true);
    expect(log.filter((l) => l.path === '/api/v1/sessions')).toHaveLength(1);
    expired = true;
    expect((await api.call('GET', '/api/v1/assessments/asm_1')).ok).toBe(true);
    expect(log.filter((l) => l.path === '/api/v1/sessions')).toHaveLength(2);
    expect(log.at(-1)!.auth).toBe('Bearer tok_guest_SYNTH_2');
  });

  it('concurrent first calls share ONE guest session, so an owner-scoped watch stays reachable and stoppable', async () => {
    // Owner-scoped synthetic REST: a watch is visible only to the token that created it (like the real service).
    const owners = new Map<string, string>();
    let n = 0;
    let releaseSession!: () => void;
    const sessionGate = new Promise<void>((r) => (releaseSession = r));
    const log: Array<{ method: string; path: string; auth: string | null }> = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? 'GET';
      const auth = new Headers(init?.headers).get('authorization');
      log.push({ method, path, auth });
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (path === '/api/v1/sessions') {
        const tok = `tok_guest_SYNTH_${++n}`;
        await sessionGate; // keep the first creation in flight while the other calls arrive
        return json(201, { sessionToken: tok, expiresAt: 'x', limits: {} });
      }
      if (method === 'POST' && path === '/api/v1/watches') {
        owners.set('wch_SYNTHETIC0000000001', auth!);
        return json(201, { watch: { watchId: 'wch_SYNTHETIC0000000001' }, assessment });
      }
      const m = /^\/api\/v1\/watches\/([^/]+)$/.exec(path);
      if (m) return owners.get(m[1]!) === auth ? json(200, { watch: { watchId: m[1] } }) : json(404, { error: { code: 'NOT_FOUND', message: 'watch not found', requestId: 'r', retryable: false } });
      return json(200, { assessment });
    }) as typeof fetch;
    const api = new SentinelApi(cfg(f));
    const all = Promise.all([
      api.call('POST', '/api/v1/watches', { intent }),
      api.call('GET', '/api/v1/assessments/asm_00000000000000000001'),
      api.call('GET', '/api/v1/watches/wch_SYNTHETIC0000000001'),
    ]);
    await new Promise((r) => setTimeout(r, 10));
    releaseSession();
    const [started, got] = await all;
    expect(started.ok && got.ok).toBe(true);
    expect(log.filter((l) => l.path === '/api/v1/sessions')).toHaveLength(1);
    expect(new Set(log.filter((l) => l.path !== '/api/v1/sessions').map((l) => l.auth))).toEqual(new Set(['Bearer tok_guest_SYNTH_1']));
    // the watch created concurrently is still owned by the bridge's only session: status and stop succeed
    expect((await api.call('GET', '/api/v1/watches/wch_SYNTHETIC0000000001')).ok).toBe(true);
    expect((await api.call('DELETE', '/api/v1/watches/wch_SYNTHETIC0000000001')).ok).toBe(true);
    expect(api.token).toBe('tok_guest_SYNTH_1');
  });

  it('concurrent 401s renew the guest session once and keep the renewed token', async () => {
    let n = 0;
    let expiredToken: string | null = null;
    const { f, log } = fakeFetch((_method, path, headers) => {
      if (path === '/api/v1/sessions') return { status: 201, body: { sessionToken: `tok_guest_SYNTH_${++n}`, expiresAt: 'x', limits: {} } };
      if (headers.get('authorization') === `Bearer ${expiredToken}`) return { status: 401, body: { error: { code: 'UNAUTHORIZED', message: 'expired', requestId: 'r', retryable: false } } };
      return { status: 200, body: { assessment } };
    });
    const api = new SentinelApi(cfg(f));
    expect((await api.call('GET', '/api/v1/assessments/asm_00000000000000000001')).ok).toBe(true);
    expiredToken = 'tok_guest_SYNTH_1';
    const rs = await Promise.all(Array.from({ length: 4 }, () => api.call('GET', '/api/v1/assessments/asm_00000000000000000001')));
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(log.filter((l) => l.path === '/api/v1/sessions')).toHaveLength(2); // the first one plus exactly one renewal
    expect(api.token).toBe('tok_guest_SYNTH_2');
    expect(log.slice(-4).every((l) => l.auth === 'Bearer tok_guest_SYNTH_2')).toBe(true);
  });

  it('a 401 that arrives after a concurrent renewal does not discard the renewed token', async () => {
    let n = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => (releaseSlow = r));
    const sessionPosts: string[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const auth = new Headers(init?.headers).get('authorization');
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (path === '/api/v1/sessions') {
        sessionPosts.push(path);
        return json(201, { sessionToken: `tok_guest_SYNTH_${++n}`, expiresAt: 'x', limits: {} });
      }
      if (auth === 'Bearer tok_guest_SYNTH_1') {
        if (path === '/slow') await slowGate; // this 401 is delivered only after the other call has renewed and succeeded
        return json(401, { error: { code: 'UNAUTHORIZED', message: 'expired', requestId: 'r', retryable: false } });
      }
      return json(200, { assessment });
    }) as typeof fetch;
    const api = new SentinelApi(cfg(f));
    api.token = 'tok_guest_SYNTH_1'; // an already-created guest session that has just expired server-side
    n = 1;
    const slow = api.call('GET', '/slow');
    expect((await api.call('GET', '/fast')).ok).toBe(true); // 401 -> renewal to tok 2 -> 200
    expect(api.token).toBe('tok_guest_SYNTH_2');
    releaseSlow();
    expect((await slow).ok).toBe(true); // its late 401 (for tok 1) must retry with tok 2, not create a third session
    expect(sessionPosts).toHaveLength(1);
    expect(api.token).toBe('tok_guest_SYNTH_2');
  });

  it('a failed session creation is shared by every waiter and not cached', async () => {
    let ok = false;
    const { f, log } = fakeFetch((_m, path) => {
      if (path !== '/api/v1/sessions') return { status: 200, body: { assessment } };
      return ok ? { status: 201, body: { sessionToken: 'tok_guest_SYNTH_ok', expiresAt: 'x', limits: {} } } : { status: 429, body: { error: { code: 'RATE_LIMITED', message: 'slow', requestId: 'r', retryable: true } } };
    });
    const api = new SentinelApi(cfg(f));
    const fails = await Promise.all([api.call('GET', '/x'), api.call('GET', '/y')]);
    expect(fails.map((r) => !r.ok && r.error.code)).toEqual(['RATE_LIMITED', 'RATE_LIMITED']);
    expect(log.filter((l) => l.path === '/api/v1/sessions')).toHaveLength(1);
    ok = true;
    expect((await api.call('GET', '/x')).ok).toBe(true);
    expect(log.filter((l) => l.path === '/api/v1/sessions')).toHaveLength(2);
  });

  it('enforces the response size cap while streaming (bytes, not UTF-16 units) and before reading a declared oversize body', async () => {
    let pulls = 0;
    // 8 MiB in 64 KiB chunks (bounded so a regression to "buffer everything" fails the assertion instead of exhausting memory)
    const endless = () =>
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (++pulls > 128) return c.close();
          c.enqueue(new Uint8Array(64 * 1024).fill(0x20));
        },
      }, { highWaterMark: 0 });
    const api = new SentinelApi(cfg((async () => new Response(endless(), { status: 200 })) as typeof fetch, 'tok_user_SYNTHETIC'));
    const r = await api.call('GET', '/api/v1/assessments/asm_00000000000000000001');
    expect(r).toEqual({ ok: false, error: { code: 'INVALID_RESPONSE', message: 'SENTINEL API response exceeds 2097152 bytes', retryable: false, retryAfterSec: null } });
    expect(pulls).toBeLessThanOrEqual(2 * 1024 * 1024 / (64 * 1024) + 3); // stopped right after the cap, not read to the end
    let touched = false;
    const declared = new SentinelApi(cfg((async () => {
      const body = new ReadableStream<Uint8Array>({ pull() { touched = true; } }, { highWaterMark: 0 }); // pull() only on read
      return new Response(body, { status: 200, headers: { 'content-length': String(3 * 1024 * 1024) } });
    }) as typeof fetch, 'tok_user_SYNTHETIC'));
    const d = await declared.call('GET', '/x');
    expect(!d.ok && d.error.code).toBe('INVALID_RESPONSE');
    expect(touched).toBe(false);
    // byte counting with a multi-byte character split across chunks
    const e = new TextEncoder().encode('\u00e9'.repeat(600)); // 1200 bytes, 600 UTF-16 units
    const chunked = () => new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(e.subarray(0, 501)); c.enqueue(e.subarray(501)); c.close(); } }));
    await expect(readCapped(chunked(), 1000)).rejects.toThrow(/too large/);
    expect(await readCapped(chunked(), 1200)).toBe('\u00e9'.repeat(600));
    // the verify path maps it the same way
    const v = await new SentinelApi(cfg((async () => new Response(endless(), { status: 200 })) as typeof fetch, 'tok_user_SYNTHETIC')).verifyViaHostedMcp({});
    expect(!v.ok && v.error.code).toBe('INVALID_RESPONSE');
  });

  it('never renews a user-provided token and maps REST errors (code, retryable, Retry-After)', async () => {
    const { f, log } = fakeFetch((_m, path) => {
      if (path === '/api/v1/assessments') return { status: 429, body: { error: { code: 'RATE_LIMITED', message: 'slow down', requestId: 'r', retryable: true } }, headers: { 'retry-after': '12' } };
      return { status: 401, body: { error: { code: 'UNAUTHORIZED', message: 'bad token', requestId: 'r', retryable: false } } };
    });
    const api = new SentinelApi(cfg(f, 'tok_user_SYNTHETIC'));
    const r = await api.call('POST', '/api/v1/assessments', intent);
    expect(r).toEqual({ ok: false, error: { code: 'RATE_LIMITED', message: 'slow down', retryable: true, retryAfterSec: 12 } });
    const u = await api.call('GET', '/api/v1/assessments/x');
    expect(u.ok === false && u.error.code).toBe('UNAUTHORIZED');
    expect(log.some((l) => l.path === '/api/v1/sessions')).toBe(false);
  });

  it('maps network failures and non-JSON errors without leaking details', async () => {
    const down = new SentinelApi(cfg((async () => { throw new TypeError('connect ECONNREFUSED 10.0.0.1'); }) as typeof fetch, 'tok_user_SYNTHETIC'));
    const r = await down.call('GET', '/api/v1/assessments/x');
    expect(r).toEqual({ ok: false, error: { code: 'PROVIDER_UNAVAILABLE', message: 'SENTINEL API unreachable', retryable: true, retryAfterSec: null } });
    const html = new SentinelApi(cfg((async () => new Response('<html>oops</html>', { status: 502 })) as typeof fetch, 'tok_user_SYNTHETIC'));
    const h = await html.call('GET', '/api/v1/assessments/x');
    expect(h.ok === false && h.error).toMatchObject({ code: 'HTTP_502', retryable: true });
  });
});

describe('SDK server over the official in-memory client', () => {
  async function connect(f: typeof fetch) {
    const server = buildServer(new SentinelApi(cfg(f, 'tok_user_SYNTHETIC')));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'unit', version: '1' });
    await client.connect(ct);
    return client;
  }

  it('lists six strict tools and bridges sentinel_assess with provenance and summary', async () => {
    const { f, log } = fakeFetch(() => ({ status: 201, body: { assessment } }));
    const client = await connect(f);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['sentinel_assess', 'sentinel_get_assessment', 'sentinel_watch_start', 'sentinel_watch_status', 'sentinel_watch_stop', 'sentinel_receipt_verify']);
    for (const t of tools) expect((t.inputSchema as J).additionalProperties).toBe(false);
    const r = await client.callTool({ name: 'sentinel_assess', arguments: { intent } });
    expect(r.isError).toBeFalsy();
    expect((r.structuredContent as J).provenance.factSources).toEqual({ CG_REST: 1, SOLANA_RPC: 1 });
    const text = (r.content as J[])[0]!.text as string;
    expect(text).toContain('ALLOW');
    expect(text).toContain('rcp_00000000000000000001');
    expect(text).toContain('Market data: CoinGecko onchain API; chain data: Solana mainnet RPC');
    expect(log[0]).toMatchObject({ method: 'POST', path: '/api/v1/assessments', auth: 'Bearer tok_user_SYNTHETIC', body: intent });
    await client.close();
  });

  it('rejects invalid arguments before any network call and reports API errors as isError', async () => {
    const { f, log } = fakeFetch(() => ({ status: 404, body: { error: { code: 'NOT_FOUND', message: 'assessment not found', requestId: 'r', retryable: false } } }));
    const client = await connect(f);
    const bad = await client.callTool({ name: 'sentinel_assess', arguments: { intent: { ...intent, mint: 'nope' } } });
    expect(bad.isError).toBe(true);
    expect(log).toHaveLength(0);
    const nf = await client.callTool({ name: 'sentinel_get_assessment', arguments: { assessmentId: 'asm_00000000000000000009' } });
    expect(nf.isError).toBe(true);
    expect((nf.structuredContent as J).error.code).toBe('NOT_FOUND');
    expect(log[0]!.path).toBe('/api/v1/assessments/asm_00000000000000000009');
    await client.close();
  });

  it('rejects an API payload of unexpected shape instead of passing it through', async () => {
    const { f } = fakeFetch(() => ({ status: 201, body: { assessment: { ...assessment, decision: 'YOLO' } } }));
    const client = await connect(f);
    const r = await client.callTool({ name: 'sentinel_assess', arguments: { intent } });
    expect(r.isError).toBe(true);
    expect((r.structuredContent as J).error.code).toBe('INVALID_RESPONSE');
    await client.close();
  });

  it('validates ids with the contracts OPAQUE_ID_RE format', async () => {
    expect(ID.source).toBe(OPAQUE_ID_RE.source);
    const { f, log } = fakeFetch(() => ({ status: 200, body: { assessment } }));
    const client = await connect(f);
    const { tools } = await client.listTools();
    for (const name of ['sentinel_get_assessment', 'sentinel_watch_status', 'sentinel_watch_stop']) {
      const props = (tools.find((t) => t.name === name)!.inputSchema as J).properties;
      expect(Object.values(props as J)[0].pattern, name).toBe(OPAQUE_ID_RE.source);
    }
    for (const bad of ['abcdefgh12345678', 'asm_short', 'ASM_0000000000000000']) {
      expect((await client.callTool({ name: 'sentinel_get_assessment', arguments: { assessmentId: bad } })).isError, bad).toBe(true);
    }
    expect(log).toHaveLength(0);
    await client.close();
  });

  it('every successful summary carries the provenance note; a stopped watch never reads as a current decision', async () => {
    const PROV = 'Market data: CoinGecko onchain API; chain data: Solana mainnet RPC';
    const DISC = 'SENTINEL never trades';
    // Like the real REST API: an ACTIVE watch with a CURRENT receipt names its decision; a stopped watch keeps naming its last
    // receipt (now REVOKED) but no longer reports a decision for it.
    const watch = (lifecycle: string) => ({
      watchId: 'wch_SYNTHETIC0000000001', environment: 'live', lifecycle, degraded: false, expiresAt: '2026-12-02T12:15:00.000Z', revision: 1, checks: 1,
      currentReceiptId: receipt.payload.receiptId, currentDecision: lifecycle === 'ACTIVE' ? 'ALLOW' : null,
      currentReceiptState: lifecycle === 'ACTIVE' ? 'CURRENT' : 'REVOKED', currentReceiptExpiresAt: receipt.payload.expiresAt,
    });
    let verdict: J = { proceed: true, refusals: [], checkedAt: '2026-12-02T12:00:10.000Z', receiptId: receipt.payload.receiptId, decision: 'ALLOW', details: [] };
    const { f } = fakeFetch((method, path) => {
      if (path === '/mcp') return { status: 200, body: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'x' }], structuredContent: verdict } } };
      if (path === '/api/v1/watches') return { status: 201, body: { watch: watch('ACTIVE'), assessment } };
      if (path.startsWith('/api/v1/watches/')) {
        // like the real REST API: a stopped watch keeps its last receipt fields and GET still returns that (revoked) receipt
        if (method === 'DELETE') return { status: 200, body: { watch: watch('STOPPED') } };
        return { status: 200, body: { watch: watch('STOPPED'), currentReceipt: receipt, events: [{ seq: 1, type: 'WATCH_STOPPED', at: 'x' }] } };
      }
      return { status: 201, body: { assessment } };
    });
    const client = await connect(f);
    const texts: string[] = [];
    const run = async (name: string, args: J) => {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError, name).toBeFalsy();
      texts.push((r.content as J[])[0]!.text as string);
      return r;
    };
    await run('sentinel_assess', { intent });
    await run('sentinel_get_assessment', { assessmentId: assessment.assessmentId });
    const started = await run('sentinel_watch_start', { intent });
    expect((started.content as J[])[0]!.text).toContain(`Current decision ALLOW, receipt ${receipt.payload.receiptId} (expires ${receipt.payload.expiresAt}). Verify it with sentinel_receipt_verify`);
    const status = await run('sentinel_watch_status', { watchId: 'wch_SYNTHETIC0000000001' });
    expect((status.structuredContent as J).currentReceipt).toBeNull();
    expect((status.structuredContent as J).watch.currentReceiptId).toBe(receipt.payload.receiptId);
    await run('sentinel_watch_stop', { watchId: 'wch_SYNTHETIC0000000001' });
    const { requestId: _r, ...expected } = intent;
    await run('sentinel_receipt_verify', { receipt, intent: expected });
    verdict = { ...verdict, proceed: false, refusals: ['STATUS_NOT_CURRENT'] };
    await run('sentinel_receipt_verify', { receipt, intent: expected });
    expect(texts).toHaveLength(7);
    for (const t of texts) {
      expect(t).toContain(PROV);
      expect(t).toContain(DISC);
    }
    for (const t of [texts[3]!, texts[4]!]) {
      expect(t).not.toMatch(/Current decision/);
      expect(t).not.toContain('sentinel_receipt_verify');
      expect(t).toContain(`No current decision: receipt ${receipt.payload.receiptId} is NOT current (the watch is STOPPED, so its receipt is revoked or expiring): do not act on it.`);
    }
    await client.close();
  });

  // Decision-lane follow-up: the stdio bridge uses the hosted watch wording and reads WatchState.currentReceiptState, so an ACTIVE
  // watch whose receipt is not CURRENT (revoked by the kill switch or an adverse re-check, superseded, expired) is never presented
  // as a current decision and the agent is never told to verify that receipt.
  it('an ACTIVE watch whose receipt is not CURRENT never reads as a current decision and its receipt is withheld', async () => {
    const RID = receipt.payload.receiptId;
    let w: J = {};
    let rest: J = {};
    const { f } = fakeFetch((method, path) => {
      if (method === 'POST' && path === '/api/v1/watches') return { status: 201, body: { watch: w, assessment } };
      if (method === 'DELETE') return { status: 200, body: { watch: w } };
      return { status: 200, body: { watch: w, currentReceipt: rest.currentReceipt ?? null, events: [{ seq: 3, type: 'RECEIPT_REVOKED', at: 'x' }] } };
    });
    const client = await connect(f);
    const base = {
      watchId: 'wch_SYNTHETIC0000000001', environment: 'live', lifecycle: 'ACTIVE', degraded: false, expiresAt: '2026-12-02T12:15:00.000Z', revision: 2, checks: 3,
      currentReceiptId: RID, currentDecision: null, currentReceiptExpiresAt: receipt.payload.expiresAt,
    };
    const status = async () => {
      const r = await client.callTool({ name: 'sentinel_watch_status', arguments: { watchId: base.watchId } });
      expect(r.isError).toBeFalsy();
      return { text: (r.content as J[])[0]!.text as string, sc: r.structuredContent as J };
    };
    for (const state of ['REVOKED', 'SUPERSEDED', 'EXPIRED'] as const) {
      // Even if a (buggy or older) service still sent the decision and the receipt, neither is presented as current.
      for (const decision of [null, 'ALLOW'] as const) {
        w = { ...base, currentReceiptState: state, currentDecision: decision };
        rest = { currentReceipt: receipt };
        const { text, sc } = await status();
        expect(text, `${state}/${decision}`).not.toMatch(/Current decision/);
        expect(text).not.toContain('sentinel_receipt_verify');
        expect(text).toContain(`No current decision: receipt ${RID} is NOT current (the receipt is ${state}; the watch issues a new one at its next check): do not act on it.`);
        expect(sc.currentReceipt).toBeNull();
        expect(sc.watch.currentReceiptState).toBe(state);
        const started = await client.callTool({ name: 'sentinel_watch_start', arguments: { intent } });
        expect((started.content as J[])[0]!.text).not.toMatch(/Current decision/);
      }
    }
    // A service that does not send currentReceiptState at all (or sends null): not confirmed current => fail closed.
    for (const st of [undefined, null]) {
      w = { ...base, currentDecision: 'ALLOW', ...(st === undefined ? {} : { currentReceiptState: st }) };
      rest = { currentReceipt: receipt };
      const { text, sc } = await status();
      expect(text).not.toMatch(/Current decision/);
      expect(text).toContain(`receipt ${RID} is NOT current (the receipt is not confirmed current;`);
      expect(sc.currentReceipt).toBeNull();
    }
    // CURRENT, but the receipt the service returned is another one: withheld (same rule as the hosted tool).
    w = { ...base, currentReceiptState: 'CURRENT', currentDecision: 'ALLOW' };
    rest = { currentReceipt: { ...receipt, payload: { ...receipt.payload, receiptId: 'rcp_00000000000000000002' } } };
    expect((await status()).sc.currentReceipt).toBeNull();
    // CURRENT and the same receipt: the one case that is a current decision.
    rest = { currentReceipt: receipt };
    const ok = await status();
    expect(ok.text).toContain(`Current decision ALLOW, receipt ${RID} (expires ${receipt.payload.expiresAt}). Verify it with sentinel_receipt_verify immediately before acting.`);
    expect(ok.sc.currentReceipt.payload.receiptId).toBe(RID);
    // An ACTIVE watch with no receipt yet.
    w = { ...base, currentReceiptId: null, currentReceiptState: null, currentDecision: null, currentReceiptExpiresAt: null };
    rest = {};
    expect((await status()).text).toContain('No current decision yet.');
    // An unknown receipt state is a malformed payload (INVALID_RESPONSE), never a current decision.
    w = { ...base, currentReceiptState: 'MAYBE', currentDecision: 'ALLOW' };
    rest = { currentReceipt: receipt };
    const bad = await client.callTool({ name: 'sentinel_watch_status', arguments: { watchId: base.watchId } });
    expect(bad.isError).toBe(true);
    expect((bad.structuredContent as J).error.code).toBe('INVALID_RESPONSE');
    await client.close();
  });

  it('delegates receipt verification to the hosted /mcp endpoint and fails closed', async () => {
    let verdict: J = { proceed: true, refusals: [], checkedAt: '2026-12-02T12:00:10.000Z', receiptId: receipt.payload.receiptId, decision: 'ALLOW', details: [] };
    const { f, log } = fakeFetch((_m, path, headers, body) => {
      expect(path).toBe('/mcp');
      expect(headers.get('mcp-protocol-version')).toBe('2025-11-25');
      expect(body).toMatchObject({ method: 'tools/call', params: { name: 'sentinel_receipt_verify' } });
      return { status: 200, body: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'x' }], structuredContent: verdict } } };
    });
    const client = await connect(f);
    const { requestId: _r, ...expected } = intent;
    const ok = await client.callTool({ name: 'sentinel_receipt_verify', arguments: { receipt, intent: expected } });
    expect((ok.structuredContent as J).proceed).toBe(true);
    verdict = { ...verdict, proceed: true, refusals: ['EXPIRED'] }; // inconsistent verdict must not proceed
    const inc = await client.callTool({ name: 'sentinel_receipt_verify', arguments: { receipt, intent: expected } });
    expect(inc.structuredContent).toMatchObject({ proceed: false, refusals: ['EXPIRED'] });
    expect((inc.content as J[])[0]!.text).toMatch(/^Receipt verification: REFUSE/);
    expect(log).toHaveLength(2);
    await client.close();
  });
});
