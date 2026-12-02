/**
 * UNIT tests (environment: in-process, injected fake fetch; no network) for the stdio bridge in packages/mcp-stdio:
 * configuration hardening, guest-session handling, REST error mapping, and the SDK server wired to an in-memory
 * official client (InMemoryTransport). All API payloads are synthetic.
 */
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { buildServer, configFromEnv, parseBaseUrl, SentinelApi, type BridgeConfig } from '../src/server';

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
