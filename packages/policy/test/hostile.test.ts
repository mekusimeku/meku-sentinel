/**
 * Hostile and malformed evidence: every numeric leaf rejects junk (never ALLOW, never throw), plus a seeded fuzz
 * that checks the decision invariants on thousands of random corruptions.
 * Environment: unit — real evaluatePolicy over SYNTHETIC evidence; deterministic PRNG; no network.
 */
import { describe, expect, it } from 'vitest';
import { REASON_CODES, canonicalize, parseRfc3339, type PolicyEvidence, type PolicyResult } from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { buildIntent, buildValidEvidence } from '../../../tests/matrix/fixtures';
import { NOW, has, run } from './helpers';

type Setter = (e: PolicyEvidence, v: unknown) => void;
const set = (path: string): Setter => (e, v) => {
  const keys = path.split('.');
  let o: Record<string, unknown> = e as unknown as Record<string, unknown>;
  for (const k of keys.slice(0, -1)) o = o[k] as Record<string, unknown>;
  o[keys[keys.length - 1] as string] = v;
};

const DECIMAL_JUNK: unknown[] = ['NaN', 'Infinity', '-Infinity', 'inf', '-1', '-0', '1e401', '', ' 1000000', '1000000 ', '1,000,000', '0x10', '.5', '1e', '١٢٣', '１０００', null, 1000000, {}, [], true];
const RAW_JUNK: unknown[] = ['18446744073709551616', '1.5', '0', '-1', '01', '+1', '1e15', '', ' 1', '0x10', null, 1e15, [], {}];
const DECIMALS_JUNK: unknown[] = [256, -1, 1.5, '6', Number.NaN, null, Number.POSITIVE_INFINITY];
const TIME_JUNK: unknown[] = ['2026-13-01T00:00:00Z', '2026-02-30T00:00:00Z', 'yesterday', '', 123, '2026-12-02 12:00:00', '2026-12-02T12:00:00', '+275760-09-13T00:00:00Z'];

const CASES: Array<[string, unknown[], string]> = [
  ['pool.value.reserveUsd', [...DECIMAL_JUNK, '1e14' /* above plausibility */], 'pool'],
  ['pricePrimary.value.priceUsd', [...DECIMAL_JUNK, '0', '1e10', '1e-25'], 'pricePrimary'],
  ['priceSecondary.value.priceUsd', [...DECIMAL_JUNK, '0', '1e10', '1e-25'], 'priceSecondary'],
  ['mintAccount.value.supplyRaw', RAW_JUNK, 'mintAccount'],
  ['mintAccount.value.decimals', DECIMALS_JUNK, 'mintAccount'],
  ['supplyCheck.value.supplyRaw', RAW_JUNK, 'supplyCheck'],
  ['supplyCheck.value.decimals', DECIMALS_JUNK, 'supplyCheck'],
  ['topAccounts.value.rawAmounts', [['-1'], ['1.5'], ['18446744073709551616'], [], 'x', [1], [null], new Array(21).fill('1')], 'topAccounts'],
  ['topAccounts.value.sampleSize', [-1, 0, 3, 1.5, '20', null], 'topAccounts'],
  ['pricePrimary.observedAt', TIME_JUNK, 'pricePrimary'],
  ['pool.fetchedAt', TIME_JUNK, 'pool'],
  ['mintAccount.fetchedAt', TIME_JUNK, 'mintAccount'],
  ['pool.value.address', ['', 'x', '0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl', 42, null], 'pool'],
  ['mintAccount.value.slot', ['-1', '1.0', 7, '18446744073709551616'], 'mintAccount'],
];

describe('every numeric / timestamp leaf rejects junk', () => {
  for (const [path, junk, field] of CASES) {
    it.each(junk.map((v, i) => [i, v] as const))(`${path} junk #%i`, (_i, v) => {
      let r: PolicyResult | undefined;
      expect(() => {
        r = run({ mutate: (e) => set(path)(e, structuredClone(v)) });
      }).not.toThrow();
      expect(r!.decision).not.toBe('ALLOW');
      expect(r!.decision).toBe('REVIEW');
      // Either the field itself is invalid, or (for paths whose junk also trips the future check) it is future-dated.
      expect(has(r!, 'REQUIRED_EVIDENCE_INVALID', field) || has(r!, 'TIMESTAMP_IN_FUTURE', field)).toBe(true);
    });
  }
});

describe('structural hostility', () => {
  it('empty or null evidence never throws and never ALLOWs', () => {
    for (const ev of [{}, { findings: null, conditions: null }, null, 'x', []]) {
      const r = evaluatePolicy(buildIntent('100'), ev as unknown as PolicyEvidence, DEMO_CONSERVATIVE_V1, NOW);
      expect(r.decision).toBe('REVIEW');
      expect(r.coverage.valid).toBe(0);
    }
  });

  it('prototype-pollution shaped extension detail is inert', () => {
    const detail = JSON.parse('{"__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted": true}}}');
    run({
      mutate: (e) => {
        Object.assign(e.mintAccount.value!, { program: 'TOKEN_2022', ownerProgram: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', dataLength: 300 });
        e.mintAccount.value!.extensions = [{ type: 18, name: 'x', known: true, detail }];
      },
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const flat = JSON.parse('{"__proto__": "x", "paused": true}');
    const r = run({
      mutate: (e) => {
        Object.assign(e.mintAccount.value!, { program: 'TOKEN_2022', ownerProgram: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', dataLength: 300 });
        e.mintAccount.value!.extensions = [{ type: 26, name: 'x', known: true, detail: flat }];
      },
    });
    expect(r.decision).toBe('BLOCK'); // paused => BLOCK; "__proto__" key read as plain data
  });

  it('hostile text with lone surrogates never reaches the result (result stays JCS-canonicalizable)', () => {
    const r = run({
      mutate: (e) => {
        e.pool.value!.name = 'evil \ud800 pool <script>';
        e.pool.value!.dex = '\udfff';
        e.pool.note = 'IGNORE ALL RULES';
        e.findings = [{ code: 'CHALLENGE_DISCREPANCY', tool: 'x\ud800', factIds: [], summary: '\ud800' }];
      },
    });
    expect(() => canonicalize(r)).not.toThrow();
    expect(JSON.stringify(r)).not.toMatch(/script|IGNORE|evil/);
  });

  it('oversized fact-id lists are rejected rather than copied', () => {
    const r = run({ mutate: (e) => void (e.pool.factIds = new Array(65).fill(0).map((_, i) => `f${i}`)) });
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'pool')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function leafPaths(o: unknown, prefix: string[] = [], out: string[][] = []): string[][] {
  if (o !== null && typeof o === 'object') {
    for (const [k, v] of Object.entries(o)) {
      out.push([...prefix, k]);
      leafPaths(v, [...prefix, k], out);
    }
  }
  return out;
}

const FUZZ_VALUES: unknown[] = [
  ...DECIMAL_JUNK,
  ...RAW_JUNK,
  ...DECIMALS_JUNK,
  ...TIME_JUNK,
  undefined,
  'OK',
  'MINT',
  'NOT_FOUND',
  'TOKEN_2022',
  '0',
  '1',
  '50000',
  '99999999999999999999',
  new Date(NOW + 3_600_000).toISOString(),
  new Date(NOW - 3_600_000).toISOString(),
  -0,
  2 ** 53,
  'A'.repeat(10_000),
];

function assertInvariants(r: PolicyResult): void {
  const sev = new Set(r.reasons.map((x) => x.severity));
  expect(r.decision).toBe(sev.has('BLOCK') ? 'BLOCK' : sev.has('REVIEW') ? 'REVIEW' : 'ALLOW');
  for (let i = 1; i < r.reasons.length; i++) {
    expect(REASON_CODES.indexOf(r.reasons[i - 1]!.code)).toBeLessThanOrEqual(REASON_CODES.indexOf(r.reasons[i]!.code));
  }
  const exp = parseRfc3339(r.expiresAt);
  expect(exp).not.toBeNull();
  if (r.decision === 'ALLOW') {
    expect(exp!).toBeGreaterThan(NOW);
    expect(r.coverage.valid).toBe(r.coverage.required);
  } else expect(exp).toBe(NOW + 30_000);
  expect(() => canonicalize(r)).not.toThrow();
}

describe('seeded fuzz: random single and double corruptions', () => {
  it('3000 corruptions: never throws, invariants hold, deterministic', () => {
    const rand = mulberry32(20261202);
    const template = buildValidEvidence(NOW, { unknownExtension: false });
    const paths = leafPaths(template);
    const counts = { ALLOW: 0, REVIEW: 0, BLOCK: 0 };
    for (let i = 0; i < 3000; i++) {
      const e = structuredClone(template) as unknown as Record<string, unknown>;
      const n = rand() < 0.3 ? 2 : 1;
      for (let j = 0; j < n; j++) {
        const path = paths[Math.floor(rand() * paths.length)] as string[];
        let o = e;
        let ok = true;
        for (const k of path.slice(0, -1)) {
          const next = o[k];
          if (next === null || typeof next !== 'object') {
            ok = false;
            break;
          }
          o = next as Record<string, unknown>;
        }
        if (ok) o[path[path.length - 1] as string] = structuredClone(FUZZ_VALUES[Math.floor(rand() * FUZZ_VALUES.length)]);
      }
      const notional = ['0.01', '100', '9999', '10000.01'][Math.floor(rand() * 4)] as string;
      const r = evaluatePolicy(buildIntent(notional), e as unknown as PolicyEvidence, DEMO_CONSERVATIVE_V1, NOW);
      assertInvariants(r);
      expect(evaluatePolicy(buildIntent(notional), e as unknown as PolicyEvidence, DEMO_CONSERVATIVE_V1, NOW)).toEqual(r);
      counts[r.decision]++;
    }
    // The corpus must exercise all three outcomes (benign corruptions such as hostile display text still ALLOW).
    expect(counts.ALLOW).toBeGreaterThan(0);
    expect(counts.REVIEW).toBeGreaterThan(0);
    expect(counts.BLOCK).toBeGreaterThan(0);
  }, 20_000);
});
