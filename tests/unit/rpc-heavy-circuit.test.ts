/**
 * FIXTURE test (synthetic world, fake fetch, in-memory SQLite; no network): the REAL evidence collector and the REAL SqlBudget
 * circuit. getTokenLargestAccounts is slow by nature for widely held mints; a TIMEOUT there must never open the shared Solana
 * RPC circuit, even when several assessments overlap, because CoinGecko holders cover the lost field (policy C2).
 * Hosted, 2026-12-03 (Helius, JUP): sequential assessments were fixed in bb1329f, but three overlapping assessments whose
 * top-accounts reads all timed out still made three consecutive circuit failures (an independent pre-publication review
 * reproduced it), so the next assessment got CIRCUIT_OPEN on every endpoint and lost its network check.
 * The fallback endpoints answer 429, 429, 403 as the public ones did on hosted (those never count toward the circuit).
 */
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '@sentinel/contracts';
import { collectMandatoryEvidence } from '@sentinel/evidence';
import { DEMO_CONSERVATIVE_V1 } from '@sentinel/policy';
import { SqlBudget } from '../../apps/worker/src/budget';
import { baseWorld, fakeEnv, RPC_URL } from '../../packages/evidence/test/fixtures/world';
import { memoryDb, MINT, NOW_MS } from './worker-harness';

const FALLBACKS: Record<string, number> = { 'fb1.fixture.invalid': 429, 'fb2.fixture.invalid': 429, 'fb3.fixture.invalid': 403 };
const FALLBACK_URLS = Object.keys(FALLBACKS).map((h) => `https://${h}/`);
const CAPS = { restMinute: 1_000, restDaily: 100_000, rpcMinute: 1_000, aiDaily: 50, wsDailyMessages: 1_000 };

function setup() {
  const db = memoryDb();
  const budget = new SqlBudget(db, CAPS, () => NOW_MS, () => null);
  const f = fakeEnv(baseWorld());
  // The primary answers everything at once except getTokenLargestAccounts, which never answers (aborted at the attempt timeout).
  const fetch: FetchLike = async (url, init) => {
    const host = new URL(url).hostname;
    const refusal = FALLBACKS[host];
    if (refusal !== undefined) return new Response('refused', { status: refusal });
    if (url.startsWith(RPC_URL) && (JSON.parse(String(init?.body)) as { method: string }).method === 'getTokenLargestAccounts') {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    }
    return f.fetch(url, init);
  };
  // A short attempt timeout keeps the test fast; the circuit rule does not depend on the 6 s production value.
  const deps = () => ({ ...f.deps({ fetch, limits: { timeoutMs: 200 }, solana: { rpcUrl: RPC_URL, fallbackRpcUrls: FALLBACK_URLS } }), budget });
  const circuit = () => db.first<{ open_until: number; consecutive_failures: number; reason: string | null }>("SELECT open_until, consecutive_failures, reason FROM circuits WHERE provider = 'SOLANA_RPC'");
  return { db, budget, deps, circuit };
}

describe('getTokenLargestAccounts timeouts never open the shared Solana RPC circuit', () => {
  it('three OVERLAPPING assessments whose top-accounts reads all time out: circuit stays closed, the next assessment verifies the network', async () => {
    const s = setup();
    const bundles = await Promise.all([0, 1, 2].map(() => collectMandatoryEvidence(s.deps(), MINT, DEMO_CONSERVATIVE_V1)));
    for (const b of bundles) {
      const heavy = b.calls.filter((c) => c.provider === 'SOLANA_RPC' && c.route.startsWith('RPC getTokenLargestAccounts'));
      expect(heavy.filter((c) => c.outcome === 'TIMEOUT')).toHaveLength(1); // one attempt on the primary, no retry
      expect(b.evidence.topAccounts.status).not.toBe('OK');
      expect(b.evidence.holderConcentration?.status).toBe('OK'); // C2 covers the lost field
    }
    const c = s.circuit();
    expect(c === null || c.open_until <= NOW_MS).toBe(true);
    expect((await s.budget.reserve('SOLANA_RPC', 1, 'interactive')).ok).toBe(true);
    // the failures are still recorded in provider health (honest health state), only not counted toward the circuit
    expect(s.db.first<{ last_failure_at: number | null }>("SELECT last_failure_at FROM provider_health WHERE provider = 'SOLANA_RPC'")?.last_failure_at).toBe(NOW_MS);
    const next = await collectMandatoryEvidence(s.deps(), MINT, DEMO_CONSERVATIVE_V1);
    expect(next.calls.some((x) => x.outcome === 'CIRCUIT_OPEN')).toBe(false);
    expect(next.evidence.network.status).toBe('OK');
    expect(next.evidence.mintAccount.status).toBe('OK');
  });

  it('the exemption is narrow: three ordinary consecutive RPC failures still open the circuit', () => {
    const s = setup();
    for (let i = 0; i < 3; i++) s.budget.report('SOLANA_RPC', 'TIMEOUT', null, { circuit: false });
    expect(s.circuit()?.consecutive_failures ?? 0).toBe(0);
    for (let i = 0; i < 3; i++) s.budget.report('SOLANA_RPC', 'TIMEOUT', null);
    expect(s.circuit()).toMatchObject({ consecutive_failures: 3, reason: 'SUSTAINED_FAILURE' });
    expect(s.circuit()!.open_until).toBe(NOW_MS + 30_000);
  });
});
