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
 * retryable fault recovers within 2 retries the field is OK. In all cases: every attempt is recorded, the
 * budget is reserved before every attempt, no endpoint sees more than 1 + 2 retries, collection never throws,
 * unaffected fields stay OK and the API key never leaks into the bundle.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { PolicyEvidence } from '@sentinel/contracts';
import { collectMandatoryEvidence, MAX_RETRIES } from '@sentinel/evidence';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { TEST_POLICY } from '../../packages/evidence/test/fixtures/policy';
import { baseWorld, fakeEnv, MINT, POOL_A, POOL_B, TEST_API_KEY, type Endpoint, type Fault, type FaultVariant } from '../../packages/evidence/test/fixtures/world';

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

  it.each(cases.map((c) => [c.id, c] as const))('%s', async (_id, c) => {
    const targets = targetsFor(c);
    const recovered = RETRYABLE.has(c.variant) && c.parameters.attempts <= MAX_RETRIES;
    const faults: Fault[] = targets.map((endpoint) => ({
      endpoint,
      variant: c.variant as FaultVariant,
      failures: c.parameters.attempts,
      ...(c.variant === '429' && c.seed % 2 === 0 ? { retryAfter: '1' } : {}),
      ...(c.variant === 'oversized' ? { declareLength: c.seed % 2 === 0 } : {}),
    }));
    const f = fakeEnv(baseWorld(), faults, { delayMs: c.parameters.delayMs });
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
    const bundle = await collectMandatoryEvidence(f.deps(), MINT, TEST_POLICY);

    const byEndpoint = new Map<string, number>();
    for (const l of f.log) byEndpoint.set(l.endpoint, (byEndpoint.get(l.endpoint) ?? 0) + 1);
    report.attemptsByEndpoint = Object.fromEntries([...byEndpoint].map(([k, v]) => [shortEndpoint(k), v]));
    report.fieldStatuses = Object.fromEntries(FIELDS.map((k) => [k, bundle.evidence[k].status]));
    report.calls = bundle.calls.length;
    report.budgetReservations = f.budget.reserves.length;
    report.retriesSlept = f.sleeps.length;

    // retry bound and exact attempt counts per endpoint
    const tokenFailed = targets.includes('cg.token') && !recovered;
    for (const [ep, n] of byEndpoint) {
      expect(n, ep).toBeLessThanOrEqual(1 + MAX_RETRIES);
      if (targets.includes(ep as Endpoint)) {
        expect(n, `attempts at ${ep}`).toBe(RETRYABLE.has(c.variant) ? Math.min(c.parameters.attempts + 1, 1 + MAX_RETRIES) : 1);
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
    const affected = new Set(targets.flatMap((t) => AFFECTS[t] ?? []));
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
    // decision-level invariant through the REAL published policy (lead integration): a fault that outlives the retry
    // budget must never yield ALLOW.
    const result = evaluatePolicy({ chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1' }, bundle.evidence, DEMO_CONSERVATIVE_V1, f.clock.now());
    const decision = result.decision;
    report.decision = decision;
    const REQUIRED: FieldName[] = ['network', 'mintAccount', 'supplyCheck', 'topAccounts', 'pool', 'pricePrimary', 'priceSecondary'];
    const requiredHit = !recovered && REQUIRED.some((fld) => affected.has(fld));
    if (requiredHit) expect(decision, 'no favorable result on missing required evidence').not.toBe('ALLOW');
    if (!recovered && affected.has('return5m') && !requiredHit) {
      // optional metric ("when available"): ALLOW is permitted, but the gap must be surfaced, never hidden
      expect(result.reasons.map((r) => r.code)).toContain('RETURN_5M_UNAVAILABLE');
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
