/**
 * MATRIX tests (fixture environment: synthetic world + fault-injecting fake fetch, fake clock/sleep; no network).
 * Executes every `family = provider_fault` case of tests/verification_matrix.json against the real
 * collectMandatoryEvidence implementation.
 *
 * Mapping of case fields to the harness (documented, deterministic):
 *  - variant: 401|403|429|500|503|timeout|invalid_json|wrong_mint|wrong_chain|oversized fault behaviour;
 *  - seed: h = fmix32(seed) picks the failing endpoint among those where the variant is meaningful
 *    (targets[h % n]); when (h >>> 8) % 4 === 0 a second endpoint from the other provider family
 *    (CoinGecko <-> Solana RPC) also fails (targets2[(h >>> 16) % m]);
 *  - parameters.attempts: number of consecutive failing attempts before the endpoint recovers;
 *  - parameters.delayMs: provider latency, modelled on the injected clock (ProviderCallRecord.ms >= delayMs);
 *  - parameters.revision: carried into the report only (not meaningful for evidence collection).
 * Invariant "no favorable result on missing required evidence": whenever the fault outlives the retry budget
 * (or is not retryable), every affected required PolicyEvidence field is non-OK with no usable value; when a
 * retryable fault recovers within 2 retries the field is OK. A TIMEOUT on getTokenLargestAccounts is not retried (one
 * long attempt), so it always loses the chain top accounts, which CoinGecko holders then cover (C2). In all cases: every attempt is recorded, the
 * budget is reserved before every attempt, no endpoint sees more than 1 + 2 retries, collection never throws,
 * unaffected fields stay OK and the API key never leaks into the bundle.
 * Decision level (REAL published policy DEMO_CONSERVATIVE_V1, also used for collection): the fixture pools pair the mint
 * with the real USDC mint, so the fault-free baseline at the same latency is ALLOW (asserted per case; otherwise "never
 * ALLOW" would hold vacuously). A fault that outlives the retries on required evidence never yields ALLOW; a recovered
 * fault, or a lost optional 5-minute return, yields exactly the baseline decision.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { PolicyEvidence } from '@sentinel/contracts';
import { collectMandatoryEvidence, MAX_RETRIES } from '@sentinel/evidence';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { baseWorld, fakeEnv, MINT, POOL_A, POOL_B, TEST_API_KEY, type Endpoint, type Fault, type FaultVariant, type World } from '../../packages/evidence/test/fixtures/world';
import { reportRun } from './run-stamp';

/** Real USDC mint: an eligible counterpart under the published policy, so the fault-free decision can be ALLOW. */
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const POLICY = DEMO_CONSERVATIVE_V1;
const INTENT = { chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1' } as const;
function matrixWorld(): World {
  return baseWorld({
    pools: [
      { address: POOL_A, base: MINT, quote: USDC, reserve: '250000.5', name: 'FIX / USDC', dex: 'fixture-dex' },
      { address: POOL_B, base: MINT, quote: USDC, reserve: '125000', name: 'FIX / USDC', dex: 'fixture-dex-2' },
    ],
  });
}
/** Fault-free run at the same provider latency: the decision a recovered fault must reproduce. */
async function baselineDecision(delayMs: number): Promise<string> {
  const f = fakeEnv(matrixWorld(), [], { delayMs });
  const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
  return evaluatePolicy(INTENT, b.evidence, POLICY, f.clock.now()).decision;
}

interface MatrixCase {
  id: string;
  family: string;
  seed: number;
  variant: string;
  parameters: { delayMs: number; attempts: number; revision: number };
  expectedInvariant: string;
}

const matrix = JSON.parse(readFileSync(new URL('../verification_matrix.json', import.meta.url), 'utf8')) as { cases: MatrixCase[] };
const cases = matrix.cases.filter((c) => c.family === 'provider_fault');

type FieldName = Exclude<keyof PolicyEvidence, 'findings' | 'conditions' | 'holderConcentration' | 'issuerContext'>;
const FIELDS: FieldName[] = ['network', 'mintAccount', 'supplyCheck', 'topAccounts', 'pool', 'pricePrimary', 'priceSecondary', 'return5m'];

const CG_TARGETS: Endpoint[] = ['cg.token', `cg.trades.${POOL_A}`, `cg.trades.${POOL_B}`, `cg.ohlcv.minute.${POOL_A}`];
const RPC_TARGETS: Endpoint[] = ['rpc.getGenesisHash', 'rpc.getAccountInfo', 'rpc.getTokenSupply', 'rpc.getTokenLargestAccounts'];

const AFFECTS: Record<string, FieldName[]> = {
  'cg.token': ['pool', 'pricePrimary', 'priceSecondary', 'return5m'],
  [`cg.trades.${POOL_A}`]: ['pricePrimary'],
  [`cg.trades.${POOL_B}`]: ['priceSecondary'],
  [`cg.ohlcv.minute.${POOL_A}`]: ['return5m'],
  'rpc.getGenesisHash': ['network'],
  'rpc.getAccountInfo': ['mintAccount'],
  'rpc.getTokenSupply': ['supplyCheck'],
  'rpc.getTokenLargestAccounts': ['topAccounts'],
};

function applicable(variant: string): { cg: Endpoint[]; rpc: Endpoint[] } {
  switch (variant) {
    case 'wrong_mint': // only payloads that carry (or cross-check) the mint identity
      return { cg: CG_TARGETS, rpc: ['rpc.getTokenSupply'] };
    case 'wrong_chain': // only payloads that carry a network identity
      return { cg: CG_TARGETS.filter((e) => !e.startsWith('cg.ohlcv')), rpc: ['rpc.getGenesisHash'] };
    default:
      return { cg: CG_TARGETS, rpc: RPC_TARGETS };
  }
}

const RETRYABLE = new Set(['429', '500', '503', 'timeout']);
/**
 * Whether this endpoint retries this fault. getTokenLargestAccounts is slow by nature, so a TIMEOUT there is not retried
 * (one long attempt instead; hosted 2026-12-03: timeout retries opened the shared RPC circuit). Its holder data is then
 * covered by CoinGecko holders (calibration C2), which the decision-level checks below assert.
 */
const retriesAt = (ep: string, variant: string): boolean => RETRYABLE.has(variant) && !(variant === 'timeout' && ep === 'rpc.getTokenLargestAccounts');

/** murmur3 fmix32: spreads the matrix seeds (which step by 8) across all endpoints deterministically. */
function mix32(seed: number): number {
  let h = seed >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

function targetsFor(c: MatrixCase): Endpoint[] {
  const { cg, rpc } = applicable(c.variant);
  const all = [...cg, ...rpc];
  const h = mix32(c.seed);
  const first = all[h % all.length] as Endpoint;
  const out = [first];
  if ((h >>> 8) % 4 === 0) {
    const other = first.startsWith('cg.') ? rpc : cg;
    out.push(other[(h >>> 16) % other.length] as Endpoint);
  }
  return out;
}

interface CaseReport {
  id: string;
  seed: number;
  variant: string;
  parameters: MatrixCase['parameters'];
  targets: string[];
  expected: 'RECOVERED_WITHIN_RETRIES' | 'FAILED_CLOSED';
  attemptsByEndpoint: Record<string, number>;
  fieldStatuses: Record<string, string>;
  calls: number;
  budgetReservations: number;
  retriesSlept: number;
  decision?: string;
  baselineDecision?: string;
  pass: boolean;
}

const reports: CaseReport[] = [];

function shortEndpoint(e: string): string {
  return e.replace(POOL_A, 'primary').replace(POOL_B, 'secondary');
}

describe('provider_fault matrix (fixture, fake fetch)', () => {
  it('has exactly 50 provider_fault cases', () => {
    expect(cases).toHaveLength(50);
  });

  it('fault-free baseline: every field OK and the published policy ALLOWs (the decision invariant is not vacuous)', async () => {
    const f = fakeEnv(matrixWorld());
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    for (const field of FIELDS) expect(b.evidence[field].status, field).toBe('OK');
    expect(evaluatePolicy(INTENT, b.evidence, POLICY, f.clock.now()).decision).toBe('ALLOW');
  });

  it('concentration lost from BOTH sources (chain top accounts and CoinGecko holders) => never ALLOW', async () => {
    const f = fakeEnv(matrixWorld(), [
      { endpoint: 'rpc.getTokenLargestAccounts', variant: '403', failures: 9 },
      { endpoint: 'cg.info', variant: '500', failures: 9 },
    ]);
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    expect(b.evidence.topAccounts.status).toBe('ERROR');
    expect(b.evidence.holderConcentration?.status).toBe('ERROR');
    expect(evaluatePolicy(INTENT, b.evidence, POLICY, f.clock.now()).decision).not.toBe('ALLOW');
  });

  it.each(cases.map((c) => [c.id, c] as const))('%s', async (_id, c) => {
    const targets = targetsFor(c);
    // Targets whose fault outlives the retries (or is not retried); the case is recovered when there are none.
    const failedTargets = targets.filter((t) => !(retriesAt(t, c.variant) && c.parameters.attempts <= MAX_RETRIES));
    const recovered = failedTargets.length === 0;
    const faults: Fault[] = targets.map((endpoint) => ({
      endpoint,
      variant: c.variant as FaultVariant,
      failures: c.parameters.attempts,
      ...(c.variant === '429' && c.seed % 2 === 0 ? { retryAfter: '1' } : {}),
      ...(c.variant === 'oversized' ? { declareLength: c.seed % 2 === 0 } : {}),
    }));
    const f = fakeEnv(matrixWorld(), faults, { delayMs: c.parameters.delayMs });
    const report: CaseReport = {
      id: c.id,
      seed: c.seed,
      variant: c.variant,
      parameters: c.parameters,
      targets: targets.map(shortEndpoint),
      expected: recovered ? 'RECOVERED_WITHIN_RETRIES' : 'FAILED_CLOSED',
      attemptsByEndpoint: {},
      fieldStatuses: {},
      calls: 0,
      budgetReservations: 0,
      retriesSlept: 0,
      pass: false,
    };
    reports.push(report);

    // never throws
    const bundle = await collectMandatoryEvidence(f.deps(), MINT, POLICY);

    const byEndpoint = new Map<string, number>();
    for (const l of f.log) byEndpoint.set(l.endpoint, (byEndpoint.get(l.endpoint) ?? 0) + 1);
    report.attemptsByEndpoint = Object.fromEntries([...byEndpoint].map(([k, v]) => [shortEndpoint(k), v]));
    report.fieldStatuses = Object.fromEntries(FIELDS.map((k) => [k, bundle.evidence[k].status]));
    report.calls = bundle.calls.length;
    report.budgetReservations = f.budget.reserves.length;
    report.retriesSlept = f.sleeps.length;

    // retry bound and exact attempt counts per endpoint
    const tokenFailed = failedTargets.includes('cg.token');
    for (const [ep, n] of byEndpoint) {
      expect(n, ep).toBeLessThanOrEqual(1 + MAX_RETRIES);
      if (targets.includes(ep as Endpoint)) {
        expect(n, `attempts at ${ep}`).toBe(retriesAt(ep, c.variant) ? Math.min(c.parameters.attempts + 1, 1 + MAX_RETRIES) : 1);
      } else {
        expect(n, `untouched ${ep}`).toBe(1);
      }
    }
    if (tokenFailed) expect([...byEndpoint.keys()].filter((k) => k.startsWith('cg.') && k !== 'cg.token' && k !== 'cg.info')).toEqual([]); // info is pool-independent

    // every attempt recorded, budget reserved before every attempt, every outcome reported
    expect(bundle.calls).toHaveLength(f.log.length);
    expect(f.budget.reserves).toHaveLength(f.log.length);
    expect(f.budget.reports.map((r) => r.outcome)).toEqual(expect.arrayContaining(bundle.calls.map((x) => x.outcome)));
    expect(f.budget.reports).toHaveLength(bundle.calls.length);
    expect(f.sleeps).toHaveLength(f.log.length - byEndpoint.size);
    for (const s of f.sleeps) expect(s).toBeLessThanOrEqual(4000);
    for (const call of bundle.calls) {
      expect(call.route).not.toMatch(/https?:|api-key|x_cg/i);
      // latency is modelled on the shared injected clock; concurrent fetches also advance it, so ms >= delayMs
      expect(call.ms).toBeGreaterThanOrEqual(c.parameters.delayMs);
      if (call.outcome !== 'OK') expect(['HTTP_ERROR', 'TIMEOUT', 'INVALID', 'TOO_LARGE', 'NETWORK_ERROR']).toContain(call.outcome);
    }

    // invariant: no favorable result on missing required evidence
    const affected = new Set(failedTargets.flatMap((t) => AFFECTS[t] ?? []));
    for (const field of FIELDS) {
      const ev = bundle.evidence[field];
      if (affected.has(field) && !recovered) {
        expect(ev.status, `${field} must not be OK`).not.toBe('OK');
        if (field === 'network') {
          const net = bundle.evidence.network.value;
          expect(net === null || net.matchesMainnet === false, 'network must not claim mainnet').toBe(true);
        } else {
          expect(ev.value, `${field} must carry no usable value`).toBeNull();
        }
        expect(ev.factIds.length).toBeGreaterThan(0);
      } else {
        expect(ev.status, `${field} should be OK`).toBe('OK');
      }
    }
    expect(bundle.evidence.findings).toEqual([]);
    expect(JSON.stringify(bundle)).not.toContain(TEST_API_KEY);
    // decision-level invariant through the REAL published policy: a fault that outlives the retry budget on required
    // evidence never yields ALLOW, measured against a fault-free baseline that IS ALLOW at the same latency.
    const baseline = await baselineDecision(c.parameters.delayMs);
    report.baselineDecision = baseline;
    expect(baseline, 'fault-free baseline at this latency').toBe('ALLOW');
    const result = evaluatePolicy(INTENT, bundle.evidence, POLICY, f.clock.now());
    const decision = result.decision;
    report.decision = decision;
    // Unconditionally required under the published policy (requirePriceCrossCheck: true).
    const REQUIRED: FieldName[] = ['network', 'mintAccount', 'supplyCheck', 'pool', 'pricePrimary', 'priceSecondary'];
    const requiredHit = !recovered && REQUIRED.some((fld) => affected.has(fld));
    // Concentration is required from EITHER chain top accounts or CoinGecko holders (calibration C2). The holders
    // endpoint is never a fault target here, so a lost topAccounts field is covered by the alternative source.
    const concentrationLost = !recovered && affected.has('topAccounts') && bundle.evidence.holderConcentration?.status !== 'OK';
    const codes = result.reasons.map((r) => r.code);
    if (requiredHit || concentrationLost) {
      expect(decision, 'no favorable result on missing required evidence').not.toBe('ALLOW');
    } else {
      if (!recovered && affected.has('topAccounts')) {
        expect(bundle.evidence.holderConcentration?.status).toBe('OK');
        expect(codes, 'the alternative concentration source is surfaced').toContain('CONCENTRATION_FROM_HOLDERS');
      }
      if (!recovered && affected.has('return5m')) {
        // optional metric ("when available"): the gap must be surfaced, never hidden
        expect(codes).toContain('RETURN_5M_UNAVAILABLE');
      }
      expect(decision, 'recovered fault / covered gap reproduces the fault-free decision').toBe(baseline);
    }
    report.pass = true;
  });

  afterAll(() => {
    const dir = new URL('../../test-results/', import.meta.url);
    mkdirSync(dir, { recursive: true });
    const passed = reports.filter((r) => r.pass).length;
    writeFileSync(
      new URL('matrix-provider_fault.json', dir),
      `${JSON.stringify(
        {
          family: 'provider_fault',
          environment: 'fixture (synthetic schema-shaped payloads, fault-injecting fake fetch, injected clock); no network',
          run: reportRun(),
          invariant: 'no favorable result on missing required evidence',
          total: cases.length,
          executed: reports.length,
          passed,
          failed: reports.length - passed,
          cases: reports,
        },
        null,
        2,
      )}\n`,
    );
  });
});
