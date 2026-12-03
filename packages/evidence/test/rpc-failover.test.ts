// Fixture tests: ordered Solana RPC failover with genesis pinning (no network).
import { describe, expect, it } from 'vitest';
import { fixedClock, SOLANA_MAINNET_GENESIS_HASH, type BudgetGate } from '@sentinel/contracts';
import { collectMandatoryEvidence } from '@sentinel/evidence';
import { TEST_POLICY } from './fixtures/policy';
import { encodeSplMint, MINT } from './fixtures/world';

const budget: BudgetGate = { reserve: async () => ({ ok: true }), report: () => {} };
const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
function fakeRpc(behaviour: Record<string, 'forbidden' | 'mainnet' | 'devnet' | 'ratelimited'>, refuse: Record<string, string[]> = {}, limited: Record<string, string[]> = {}) {
  const seen: string[] = [];
  const f = async (url: string, init?: RequestInit) => {
    const host = new URL(url).hostname;
    if (host === 'pro-api.coingecko.com') return new Response('{"status":{"error_code":401}}', { status: 401, headers: { 'content-type': 'application/json' } });
    const body = JSON.parse(String(init?.body)) as { method: string; id: number; params?: unknown[] };
    seen.push(`${host} ${body.method}`);
    const b = behaviour[host];
    if (b === 'forbidden') return new Response('forbidden', { status: 403 });
    if (b === 'ratelimited' || (limited[host] ?? []).includes(body.method)) return new Response('too many requests', { status: 429 });
    if ((refuse[host] ?? []).includes(body.method)) return new Response('refused', { status: 403 });
    const result = (() => {
      switch (body.method) {
        case 'getGenesisHash': return b === 'devnet' ? DEVNET : SOLANA_MAINNET_GENESIS_HASH;
        case 'getAccountInfo': if ((body as { params?: Array<{ encoding?: string }> }).params?.[1]?.encoding === 'jsonParsed') return { context: { slot: 1 }, value: { data: { program: 'spl-token', parsed: { type: 'mint', info: { supply: '1000', decimals: 6, isInitialized: true, mintAuthority: null, freezeAuthority: null } }, space: 82 }, executable: false, lamports: 1, owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', rentEpoch: 0, space: 82 } };
          return { context: { slot: 1 }, value: { data: [Buffer.from(encodeSplMint({ mintAuthority: null, supply: 1000n, decimals: 6, freezeAuthority: null })).toString('base64'), 'base64'], executable: false, lamports: 1, owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', rentEpoch: 0, space: 82 } };
        case 'getTokenSupply': return { context: { slot: 1 }, value: { amount: '1000', decimals: 6, uiAmountString: '0.001' } };
        default: return { context: { slot: 1 }, value: [] };
      }
    })();
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { headers: { 'content-type': 'application/json' } });
  };
  return { f, seen };
}
const deps = (f: (u: string, i?: RequestInit) => Promise<Response>, urls: string[]) => ({
  fetch: f as never, clock: fixedClock(Date.UTC(2026, 11, 2, 12)), budget, priority: 'interactive' as const,
  coingecko: { baseUrl: 'https://pro-api.coingecko.com/api/v3', apiKey: 'not-real-key' }, solana: { rpcUrl: urls[0]!, fallbackRpcUrls: urls.slice(1) },
  runtime: { sleep: async () => {}, random: () => 0 },
});

describe('Solana RPC ordered failover (fixture)', () => {
  it('primary 403 -> fallback proves mainnet -> all mint reads pinned to the fallback', async () => {
    const { f, seen } = fakeRpc({ 'a.example': 'forbidden', 'b.example': 'mainnet' });
    const b = await collectMandatoryEvidence(deps(f, ['https://a.example', 'https://b.example']), MINT, TEST_POLICY);
    expect(b.evidence.network.status).toBe('OK');
    expect(b.evidence.mintAccount.status).toBe('OK');
    expect(seen.filter((x) => x.startsWith('a.example')).every((x) => x.endsWith('getGenesisHash'))).toBe(true);
    expect(seen.filter((x) => x.startsWith('b.example')).map((x) => x.split(' ')[1]).sort()).toEqual(['getAccountInfo', 'getGenesisHash', 'getTokenLargestAccounts', 'getTokenSupply']);
  });
  it('endpoint proves mainnet but refuses a data method -> that method fails over to the next PROVEN endpoint', async () => {
    const { f, seen } = fakeRpc({ 'a.example': 'mainnet', 'b.example': 'mainnet' }, { 'a.example': ['getTokenSupply', 'getAccountInfo'] });
    const b = await collectMandatoryEvidence(deps(f, ['https://a.example', 'https://b.example']), MINT, TEST_POLICY);
    expect(b.evidence.mintAccount.status).toBe('OK');
    expect(b.evidence.supplyCheck.status).toBe('OK');
    expect(seen).toContain('b.example getGenesisHash'); // b proved mainnet before being used
    expect(seen).toContain('b.example getTokenSupply');
    expect(seen.filter((x) => x === 'a.example getGenesisHash')).toHaveLength(1); // genesis proved once, cached
  });
  it('getTokenSupply refused everywhere -> supply cross-check via the RPC node jsonParsed mint parser (labeled)', async () => {
    const { f } = fakeRpc({ 'a.example': 'mainnet', 'b.example': 'mainnet' }, { 'a.example': ['getTokenSupply'], 'b.example': ['getTokenSupply'] });
    const b = await collectMandatoryEvidence(deps(f, ['https://a.example', 'https://b.example']), MINT, TEST_POLICY);
    expect(b.evidence.supplyCheck.status).toBe('OK');
    expect(b.evidence.supplyCheck.value).toMatchObject({ supplyRaw: '1000', decimals: 6 });
    expect(b.facts.find((x) => x.id === 'ev:chain.token_supply')?.route).toBe('RPC getAccountInfo(jsonParsed) supply cross-check');
    // Release review HOSTED-4: the fallback's call record is labelled as the jsonParsed read, distinct from the base64 mint read.
    const routes = b.calls.filter((c) => c.provider === 'SOLANA_RPC' && c.route.startsWith('RPC getAccountInfo')).map((c) => `${c.route} ${c.outcome}`);
    expect(routes).toEqual(expect.arrayContaining(['RPC getAccountInfo [a.example] OK', 'RPC getAccountInfo(jsonParsed) [a.example] OK']));
    expect(routes).toHaveLength(2);
  });
  it('does not probe further endpoints when the first serves everything', async () => {
    const { f, seen } = fakeRpc({ 'a.example': 'mainnet', 'b.example': 'mainnet' });
    await collectMandatoryEvidence(deps(f, ['https://a.example', 'https://b.example']), MINT, TEST_POLICY);
    expect(seen.some((x) => x.startsWith('b.example'))).toBe(false);
  });
  it('an endpoint that is not mainnet is never used for mint data', async () => {
    const { f, seen } = fakeRpc({ 'a.example': 'devnet', 'b.example': 'mainnet' });
    const b = await collectMandatoryEvidence(deps(f, ['https://a.example', 'https://b.example']), MINT, TEST_POLICY);
    expect(seen.some((x) => x === 'a.example getAccountInfo')).toBe(false);
    expect(b.evidence.mintAccount.status).toBe('OK');
  });
  it('no endpoint proves mainnet -> chain fields ERROR, nothing read', async () => {
    const { f, seen } = fakeRpc({ 'a.example': 'forbidden', 'b.example': 'devnet' });
    const b = await collectMandatoryEvidence(deps(f, ['https://a.example', 'https://b.example']), MINT, TEST_POLICY);
    expect(b.evidence.mintAccount.status).toBe('ERROR');
    expect(b.evidence.network.status).not.toBe('OK');
    expect(seen.some((x) => x.endsWith('getAccountInfo'))).toBe(false);
  });

  it('a 429 while proving an endpoint that has a fallback fails fast (no retries) and the fallback serves', async () => {
    const { f, seen } = fakeRpc({ 'a.example': 'ratelimited', 'b.example': 'mainnet' });
    const b = await collectMandatoryEvidence(deps(f, ['https://a.example', 'https://b.example']), MINT, TEST_POLICY);
    expect(seen.filter((x) => x === 'a.example getGenesisHash')).toHaveLength(1);
    expect(b.evidence.network.status).toBe('OK');
    expect(b.evidence.mintAccount.status).toBe('OK');
  });
  it('a 429 on a data method fails over without retrying while a later endpoint exists', async () => {
    const { f, seen } = fakeRpc({ 'a.example': 'mainnet', 'b.example': 'mainnet' }, {}, { 'a.example': ['getAccountInfo'] });
    const b = await collectMandatoryEvidence(deps(f, ['https://a.example', 'https://b.example']), MINT, TEST_POLICY);
    expect(seen.filter((x) => x === 'a.example getAccountInfo').length).toBeLessThanOrEqual(2); // base64 + jsonParsed fallback at most, never retried
    expect(b.evidence.mintAccount.status).toBe('OK');
    expect(b.calls.some((c) => c.route === 'RPC getAccountInfo [b.example]' && c.outcome === 'OK')).toBe(true);
  });
  it('the last (or only) endpoint still gets the normal 429 retries', async () => {
    const { f, seen } = fakeRpc({ 'a.example': 'mainnet' }, {}, { 'a.example': ['getTokenLargestAccounts'] });
    await collectMandatoryEvidence(deps(f, ['https://a.example']), MINT, TEST_POLICY);
    expect(seen.filter((x) => x === 'a.example getTokenLargestAccounts')).toHaveLength(3); // 1 attempt + 2 retries
  });

  it('a fail-fast 429 on the only proven endpoint gets one ordinary attempt once every later endpoint is out (hosted 2026-12-03)', async () => {
    const { f: inner, seen } = fakeRpc({ 'a.example': 'mainnet', 'b.example': 'forbidden', 'c.example': 'ratelimited' });
    let first = true;
    const f = async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; params?: Array<{ encoding?: string }> };
      if (new URL(url).hostname === 'a.example' && body.method === 'getAccountInfo' && body.params?.[1]?.encoding === 'base64' && first) {
        first = false;
        seen.push('a.example getAccountInfo');
        return new Response('too many requests', { status: 429 });
      }
      return inner(url, init);
    };
    const b = await collectMandatoryEvidence(deps(f, ['https://a.example', 'https://b.example', 'https://c.example']), MINT, TEST_POLICY);
    expect(b.evidence.mintAccount.status).toBe('OK');
    expect(seen.filter((x) => x === 'a.example getAccountInfo')).toHaveLength(2); // fail-fast 429, then the one ordinary attempt
    expect(seen.some((x) => x.startsWith('b.example') && !x.endsWith('getGenesisHash'))).toBe(false); // unproven: never read
    expect(b.calls.filter((c) => c.route === 'RPC getAccountInfo [a.example]').map((c) => c.httpStatus)).toEqual([429, 200]);
  });
  it('the final attempt is not made when the failure was not a 429, nor when a later endpoint served the read', async () => {
    const refused = fakeRpc({ 'a.example': 'mainnet', 'b.example': 'forbidden' }, { 'a.example': ['getAccountInfo'] });
    const r1 = await collectMandatoryEvidence(deps(refused.f, ['https://a.example', 'https://b.example']), MINT, TEST_POLICY);
    expect(r1.evidence.mintAccount.status).toBe('ERROR');
    expect(refused.seen.filter((x) => x === 'a.example getAccountInfo').length).toBeLessThanOrEqual(2); // base64 + jsonParsed, no extra
    const served = fakeRpc({ 'a.example': 'mainnet', 'b.example': 'mainnet' }, {}, { 'a.example': ['getAccountInfo'] });
    const r2 = await collectMandatoryEvidence(deps(served.f, ['https://a.example', 'https://b.example']), MINT, TEST_POLICY);
    expect(r2.evidence.mintAccount.status).toBe('OK');
    expect(r2.calls.filter((c) => c.route === 'RPC getAccountInfo [a.example]')).toHaveLength(1);
  });
});
