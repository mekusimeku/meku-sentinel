/**
 * FIXTURE test (synthetic world, fake fetch, in-memory SQLite; no network): with no CoinGecko key the Worker's provider gate
 * says DISABLED, and the real SqlBudget + evidence collector record CoinGecko calls as DISABLED (not BUDGET_DENIED), spend
 * no budget and leave provider health and circuits untouched (release review HOSTED-4).
 */
import { describe, expect, it } from 'vitest';
import { collectMandatoryEvidence } from '@sentinel/evidence';
import { DEMO_CONSERVATIVE_V1 } from '@sentinel/policy';
import { SqlBudget } from '../../apps/worker/src/budget';
import { fakeEnv } from '../../packages/evidence/test/fixtures/world';
import { memoryDb, MINT, NOW_MS, usdcWorld } from './worker-harness';

describe('provider call records name the real cause', () => {
  it('no CoinGecko key => CoinGecko calls DISABLED, no budget spent, no provider failure recorded; RPC unaffected', async () => {
    const db = memoryDb();
    const budget = new SqlBudget(db, { restMinute: 60, restDaily: 5_000, rpcMinute: 300, aiDaily: 50, wsDailyMessages: 20_000 }, () => NOW_MS,
      (p) => (p === 'COINGECKO_REST' || p === 'COINGECKO_WS' ? 'DISABLED' : null)); // SentinelCore.providerGate without a key
    const f = fakeEnv(usdcWorld());
    const b = await collectMandatoryEvidence({ ...f.deps(), budget }, MINT, DEMO_CONSERVATIVE_V1);
    const cg = b.calls.filter((c) => c.provider === 'COINGECKO_REST');
    expect(cg.length).toBeGreaterThan(0);
    expect(cg.every((c) => c.outcome === 'DISABLED' && c.httpStatus === null && c.ms === 0)).toBe(true);
    expect(b.calls.filter((c) => c.provider === 'SOLANA_RPC').every((c) => c.outcome === 'OK')).toBe(true);
    expect(f.log.some((l) => l.endpoint.startsWith('cg.'))).toBe(false); // nothing was sent to CoinGecko
    expect(budget.usage().restDailyUsed).toBe(0);
    expect(db.first("SELECT * FROM provider_health WHERE provider = 'COINGECKO_REST'")).toBeNull();
    expect(db.first("SELECT * FROM circuits WHERE provider = 'COINGECKO_REST'")).toBeNull();
    expect(b.evidence.pool.status).toBe('ERROR');
    expect(b.evidence.pool.note).toMatch(/provider disabled or not configured/);
  });
});
