// LIVE (opt-in: SENTINEL_LIVE_TESTS=1). Real Solana mainnet RPC + real CoinGecko REST (key from COINGECKO_API_KEY, or injected
// by the environment proxy; paid or Demo plan per COINGECKO_API_PLAN).
// Writes a sanitized summary (statuses, slots, decoded mint facts; no raw provider payloads) to test-results/live-chain.json.
import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { systemClock, type BudgetGate } from '@sentinel/contracts';
import { CG_ENDPOINTS, collectMandatoryEvidence, parseCgPlanSetting, type CgPlan } from '@sentinel/evidence';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';

const LIVE = process.env.SENTINEL_LIVE_TESTS === '1';
// COINGECKO_API_PLAN (auto | pro | demo; default auto), as in the Worker: a Demo key works too (detected under auto).
const PLAN = parseCgPlanSetting(process.env.COINGECKO_API_PLAN);
let plan: CgPlan = PLAN === 'demo' ? 'demo' : 'pro';
const budget: BudgetGate = { reserve: async () => ({ ok: true }), report: () => {} };
const MINTS = [
  ['JUP (SPL Token)', 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN'],
  ['PYUSD (Token-2022)', '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo'],
] as const;

describe.skipIf(!LIVE)('LIVE chain + market evidence through the real implementation', () => {
  it('collects mainnet mint evidence and evaluates the published policy', async () => {
    const out: Record<string, unknown> = { at: new Date().toISOString(), environment: 'live (build container, env meku-sentinel)' };
    for (const [label, mint] of MINTS) {
      const b = await collectMandatoryEvidence({ fetch: (u, i) => fetch(u, i), clock: systemClock, budget, priority: 'interactive', coingecko: { baseUrl: CG_ENDPOINTS[plan].root, apiKey: process.env.COINGECKO_API_KEY ?? 'proxy-injected', plan: PLAN, onPlanDetected: (p) => { plan = p; } }, solana: { rpcUrl: 'https://api.mainnet-beta.solana.com' } }, mint, DEMO_CONSERVATIVE_V1);
      const r = evaluatePolicy({ chain: 'solana', mint, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1' }, b.evidence, DEMO_CONSERVATIVE_V1, Date.now());
      const m = b.evidence.mintAccount.value;
      out[label] = {
        fieldStatuses: Object.fromEntries(Object.entries(b.evidence).filter(([k]) => !['findings', 'conditions'].includes(k)).map(([k, v]) => [k, (v as { status: string }).status])),
        mint: m && { state: m.state, program: m.program, dataLength: m.dataLength, decimals: m.decimals, supplyRaw: m.supplyRaw, mintAuthority: m.mintAuthority, freezeAuthority: m.freezeAuthority, extensions: m.extensions.map((x) => `${x.type}:${x.name}`), slot: m.slot },
        network: b.evidence.network.value,
        calls: b.calls.map((c) => `${c.provider} ${c.route} -> ${c.outcome}${c.httpStatus ? ` ${c.httpStatus}` : ''} (${c.ms} ms)`),
        decision: r.decision,
        reasons: r.reasons.map((x) => `${x.severity}:${x.code}${x.field ? `(${x.field})` : ''}`),
        coverage: r.coverage,
      };
      expect(b.evidence.network.status).toBe('OK');
      expect(b.evidence.network.value?.matchesMainnet).toBe(true);
      expect(b.evidence.mintAccount.status).toBe('OK');
      expect(m?.state).toBe('MINT');
      if (r.decision === 'ALLOW') expect(r.reasons.filter((x) => x.severity !== 'INFO')).toEqual([]);
    }
    mkdirSync('test-results', { recursive: true });
    writeFileSync('test-results/live-chain.json', `${JSON.stringify(out, null, 2)}\n`);
  }, 120_000);
});
