/**
 * FIXTURE tests (synthetic JSON-RPC payloads, fake fetch; no network): Solana RPC client and normalizers.
 * Genesis check, account decoding at context.slot, supply/largest-account normalization, JSON-RPC errors and refusals.
 */
import { describe, expect, it, vi } from 'vitest';
import { SOLANA_MAINNET_GENESIS_HASH, SPL_TOKEN_PROGRAM_ID, type ProviderCallRecord } from '@sentinel/contracts';
import { normalizeAccountInfo, normalizeGenesis, normalizeLargestAccounts, normalizeTokenSupply, rpcCall, RPC_FAILOVER_ATTEMPT_MS, RPC_HEAVY_ATTEMPT_MS } from '../src/solana';
import { buildContext } from '../src/context';
import { addr, baseWorld, DEVNET_GENESIS_HASH, encodeSplMint, fakeEnv, rpcResult } from './fixtures/world';

describe('normalizers (fixture)', () => {
  it('genesis: mainnet matches, devnet does not, junk is INVALID', () => {
    expect(normalizeGenesis(SOLANA_MAINNET_GENESIS_HASH)).toEqual({ ok: true, value: { genesisHash: SOLANA_MAINNET_GENESIS_HASH, matchesMainnet: true } });
    expect(normalizeGenesis(DEVNET_GENESIS_HASH)).toMatchObject({ ok: true, value: { matchesMainnet: false } });
    expect(normalizeGenesis('not-a-hash').ok).toBe(false);
    expect(normalizeGenesis(42).ok).toBe(false);
  });

  it('account info: decodes at context.slot; null value => NOT_FOUND verified at slot', () => {
    const w = baseWorld({ accountData: encodeSplMint({ mintAuthority: addr(50), supply: 42n, decimals: 9, freezeAuthority: null }) });
    const r = normalizeAccountInfo(rpcResult(w, 'getAccountInfo'));
    expect(r).toMatchObject({ ok: true, value: { state: 'MINT', program: 'SPL_TOKEN', decimals: 9, supplyRaw: '42', mintAuthority: addr(50), freezeAuthority: null, slot: '380000123' } });
    const nf = normalizeAccountInfo(rpcResult(baseWorld({ accountData: null }), 'getAccountInfo'));
    expect(nf).toMatchObject({ ok: true, value: { state: 'NOT_FOUND', slot: '380000123' } });
  });

  it('account info: non-token owner, wrong encoding, bad base64, space mismatch, missing slot', () => {
    const w = baseWorld({ owner: '11111111111111111111111111111111' });
    expect(normalizeAccountInfo(rpcResult(w, 'getAccountInfo'))).toMatchObject({ ok: true, value: { state: 'NOT_TOKEN_PROGRAM' } });
    const base = rpcResult(baseWorld(), 'getAccountInfo') as { context: unknown; value: Record<string, unknown> };
    expect(normalizeAccountInfo({ ...base, value: { ...base.value, data: ['abc', 'base58'] } }).ok).toBe(false);
    expect(normalizeAccountInfo({ ...base, value: { ...base.value, data: ['@@@@', 'base64'] } }).ok).toBe(false);
    expect(normalizeAccountInfo({ ...base, value: { ...base.value, space: 83 } }).ok).toBe(false);
    expect(normalizeAccountInfo({ ...base, value: { ...base.value, owner: 'x' } }).ok).toBe(false);
    expect(normalizeAccountInfo({ value: base.value }).ok).toBe(false);
    expect(normalizeAccountInfo({ context: { slot: 1.5 }, value: null }).ok).toBe(false);
  });

  it('token supply: u64 strings only (never Number), bounded decimals', () => {
    expect(normalizeTokenSupply({ context: { slot: 7 }, value: { amount: '18446744073709551615', decimals: 0 } })).toEqual({ ok: true, value: { supplyRaw: '18446744073709551615', decimals: 0, slot: '7' } });
    for (const bad of ['18446744073709551616', '-1', '1.5', '01', 12]) {
      expect(normalizeTokenSupply({ context: { slot: 7 }, value: { amount: bad, decimals: 6 } }).ok, String(bad)).toBe(false);
    }
    expect(normalizeTokenSupply({ context: { slot: 7 }, value: { amount: '1', decimals: 256 } }).ok).toBe(false);
  });

  it('largest accounts: dedupes by address, sorts by amount desc then address, rejects conflicts', () => {
    const rows = [
      { address: addr(1), amount: '5', decimals: 6 },
      { address: addr(2), amount: '9', decimals: 6 },
      { address: addr(1), amount: '5', decimals: 6 },
      { address: addr(3), amount: '5', decimals: 6 },
    ];
    const r = normalizeLargestAccounts({ context: { slot: 9 }, value: rows });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.rawAmounts).toEqual(['9', '5', '5']);
      expect(r.value.addresses).toEqual([addr(2), ...[addr(1), addr(3)].sort()]);
      expect(r.value.sampleSize).toBe(3);
      expect(r.value.slot).toBe('9');
    }
    expect(normalizeLargestAccounts({ context: { slot: 9 }, value: [...rows, { address: addr(2), amount: '1', decimals: 6 }] }).ok).toBe(false);
    expect(normalizeLargestAccounts({ context: { slot: 9 }, value: [{ address: addr(2), amount: '1', decimals: 6 }, { address: addr(4), amount: '1', decimals: 9 }] }).ok).toBe(false);
    expect(normalizeLargestAccounts({ context: { slot: 9 }, value: Array.from({ length: 21 }, (_, i) => ({ address: addr(i + 1), amount: '1' })) }).ok).toBe(false);
  });
});

describe('rpcCall (fixture, fake fetch)', () => {
  it('posts JSON-RPC 2.0 with commitment params; route never includes the URL', async () => {
    const f = fakeEnv(baseWorld());
    const ctx = buildContext(f.deps({ solana: { rpcUrl: 'https://rpc.fixture.invalid/?api-key=SECRET-RPC-KEY' } }));
    const calls: ProviderCallRecord[] = [];
    const r = await rpcCall(ctx.env, ctx.rpcUrl as string, 'getAccountInfo', [addr(1), { encoding: 'base64', commitment: 'confirmed' }], 2, ctx.rpcMaxBody, calls);
    expect(r.ok).toBe(true);
    expect(calls).toEqual([expect.objectContaining({ provider: 'SOLANA_RPC', route: expect.stringMatching(/^RPC getAccountInfo \[[a-z0-9.-]+\]$/), outcome: 'OK' })]);
    expect(JSON.stringify(calls)).not.toContain('SECRET-RPC-KEY');
    expect(f.log[0]?.headers['x-cg-pro-api-key']).toBeUndefined();
  });

  it('JSON-RPC errors (public RPC refusing a method) => ERROR, not retried', async () => {
    const f = fakeEnv(baseWorld());
    const ctx = buildContext(f.deps({ fetch: async (_u, init) => new Response(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(String(init?.body)).id, error: { code: -32010, message: '<b>excluded from account secondary indexes</b>' } })) }));
    const calls: ProviderCallRecord[] = [];
    const r = await rpcCall(ctx.env, ctx.rpcUrl as string, 'getTokenLargestAccounts', [addr(1)], 4, ctx.rpcMaxBody, calls);
    expect(r).toMatchObject({ ok: false, status: 'ERROR', note: 'RPC error -32010' });
    expect(calls).toHaveLength(1);
  });

  // Hosted, 2026-12-03 (Helius): getTokenLargestAccounts for JUP took 2-4 s, so the 3.5 s failover cap timed it out, the timeout
  // retries made three consecutive failures and the shared RPC circuit opened for 30 s for every later assessment.
  const hang = (_u: string, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  it('getTokenLargestAccounts: one attempt of up to 6 s even with a fallback endpoint, and no retry after a TIMEOUT', async () => {
    vi.useFakeTimers();
    try {
      const f = fakeEnv(baseWorld());
      const ctx = buildContext(f.deps({ fetch: hang as never, limits: { timeoutMs: 8_000 } }));
      const calls: ProviderCallRecord[] = [];
      let settled = false;
      const p = rpcCall(ctx.env, ctx.rpcUrl as string, 'getTokenLargestAccounts', [addr(1)], 4, ctx.rpcMaxBody, calls, { failoverAvailable: true }).then((r) => {
        settled = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(RPC_FAILOVER_ATTEMPT_MS + 500);
      expect(settled).toBe(false); // not cut at the failover cap
      await vi.advanceTimersByTimeAsync(RPC_HEAVY_ATTEMPT_MS - RPC_FAILOVER_ATTEMPT_MS);
      expect(await p).toMatchObject({ ok: false, status: 'ERROR' });
      expect(calls.map((c) => c.outcome)).toEqual(['TIMEOUT']); // one attempt, so one circuit failure at most
      // reported, but never counted toward the shared RPC circuit (overlapping heavy reads must not open it)
      expect(f.budget.reports.filter((r) => r.outcome === 'TIMEOUT')).toEqual([{ provider: 'SOLANA_RPC', outcome: 'TIMEOUT', httpStatus: null, circuit: false }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('getTokenLargestAccounts: a slow answer inside 6 s succeeds on the first attempt', async () => {
    vi.useFakeTimers();
    try {
      const f = fakeEnv(baseWorld());
      const slow = (_u: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const t = setTimeout(() => resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(String(init?.body)).id, result: { context: { slot: 7 }, value: [] } }))), 4_500);
          init?.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')); });
        });
      const ctx = buildContext(f.deps({ fetch: slow as never, limits: { timeoutMs: 8_000 } }));
      const calls: ProviderCallRecord[] = [];
      const p = rpcCall(ctx.env, ctx.rpcUrl as string, 'getTokenLargestAccounts', [addr(1)], 4, ctx.rpcMaxBody, calls, { failoverAvailable: true });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await p).toMatchObject({ ok: true });
      expect(calls.map((c) => c.outcome)).toEqual(['OK']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('other methods keep the 3.5 s failover cap and their timeout retries', async () => {
    vi.useFakeTimers();
    try {
      const f = fakeEnv(baseWorld());
      const ctx = buildContext(f.deps({ fetch: hang as never, limits: { timeoutMs: 8_000 } }));
      const calls: ProviderCallRecord[] = [];
      const p = rpcCall(ctx.env, ctx.rpcUrl as string, 'getAccountInfo', [addr(1), { encoding: 'base64', commitment: 'confirmed' }], 2, ctx.rpcMaxBody, calls, { failoverAvailable: true });
      await vi.advanceTimersByTimeAsync(3 * RPC_FAILOVER_ATTEMPT_MS + 1_000);
      expect(await p).toMatchObject({ ok: false, status: 'ERROR' });
      expect(calls.map((c) => c.outcome)).toEqual(['TIMEOUT', 'TIMEOUT', 'TIMEOUT']);
      expect(f.budget.reports.filter((r) => r.outcome === 'TIMEOUT').every((r) => !('circuit' in r))).toBe(true); // still counted
    } finally {
      vi.useRealTimers();
    }
  });

  it('mismatched id / missing jsonrpc / missing result are INVALID', async () => {
    for (const body of [{ jsonrpc: '2.0', id: 999, result: 1 }, { id: 4, result: 1 }, { jsonrpc: '2.0', id: 4 }]) {
      const f = fakeEnv(baseWorld());
      const ctx = buildContext(f.deps({ fetch: async () => new Response(JSON.stringify(body)) }));
      const r = await rpcCall(ctx.env, ctx.rpcUrl as string, 'getGenesisHash', [], 4, ctx.rpcMaxBody, []);
      expect(r).toMatchObject({ ok: false, status: 'INVALID' });
    }
  });

  it('HTTP 429 from the RPC is retried with backoff; persistent failure => ERROR', async () => {
    const f = fakeEnv(baseWorld(), [{ endpoint: 'rpc.getGenesisHash', variant: '429', failures: 9 }]);
    const ctx = buildContext(f.deps());
    const calls: ProviderCallRecord[] = [];
    const r = await rpcCall(ctx.env, ctx.rpcUrl as string, 'getGenesisHash', [], 1, ctx.rpcMaxBody, calls);
    expect(r).toMatchObject({ ok: false, status: 'ERROR', note: 'HTTP 429' });
    expect(calls).toHaveLength(3);
    expect(f.budget.reserves).toHaveLength(3);
  });

  it('owner of SPL program constant is used verbatim', () => {
    expect(baseWorld().owner).toBe(SPL_TOKEN_PROGRAM_ID);
  });
});
