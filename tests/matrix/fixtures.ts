/**
 * SYNTHETIC policy-evidence fixtures for the verification matrix and policy unit tests.
 * Environment: fixture (in-memory, hand-built). No provider data, no network. Every address below is a
 * deterministic synthetic 32-byte key encoded in base58 (not a real mint, pool or account).
 */
import {
  POLICY_ID,
  Rational,
  SOLANA_MAINNET_GENESIS_HASH,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  base58Encode,
  parseDecimal,
  toRfc3339,
  type MintExtension,
  type NormalizedIntent,
  type PolicyConfig,
  type PolicyEvidence,
} from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1 } from '@sentinel/policy';

/** Fixed evaluation instant for matrix cases (2026-12-02T12:00:00.000Z). */
export const MATRIX_NOW_MS = Date.UTC(2026, 11, 2, 12, 0, 0, 0);

/** Synthetic base58 address from a one-byte tag (bytes: tag, 0xA5, tag+1, ... ). Never a real account. */
export function syntheticAddress(tag: number): string {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = (tag * 31 + i * 7 + (i === 1 ? 0xa5 : 0)) & 0xff;
  if (b[0] === 0) b[0] = 1;
  return base58Encode(b);
}

export const SYNTH = {
  mint: syntheticAddress(11),
  poolA: syntheticAddress(21),
  poolB: syntheticAddress(22),
  quoteMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // real USDC mint: an eligible counterpart under demo-conservative-v1
  authority: syntheticAddress(41),
  delegate: syntheticAddress(51),
  hookProgram: syntheticAddress(61),
} as const;

export const SUPPLY_RAW = '1000000000000000'; // 1e15 raw = 1e9 whole tokens at 6 decimals
/** Top-account amounts summing to exactly 40% of SUPPLY_RAW. */
export const TOP_AMOUNTS_40 = ['150000000000000', '120000000000000', '80000000000000', '50000000000000'];

export interface EvidenceOverrides {
  /** Provider-reported pool reserve in USD; null => pool status MISSING. Default '1000000'. */
  reserveUsd?: string | null;
  /** Primary price observed (marketPriceMaxAgeSec + 1) s before now. */
  priceStale?: boolean;
  /** Token-2022 mint carrying an extension of unknown type 999. */
  unknownExtension?: boolean;
  /** Price divergence d realized exactly as p1 = 2 + d, p2 = 2 - d (so |p1-p2| / ((p1+p2)/2) = d). Default '0'. */
  priceDivergence?: string;
  /** Seconds between now and both price observations (default 5). */
  priceAgeSec?: number;
  /** Seconds between now and every fetchedAt (default 2). */
  fetchAgeSec?: number;
  /** Policy used to derive staleness offsets (default DEMO_CONSERVATIVE_V1). */
  policy?: PolicyConfig;
}

/** The later of two RFC 3339 instants (same canonical format, so the parse is exact). */
export function laterOf(a: string, b: string): string {
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

export function buildIntent(usdNotional: string, mint: string = SYNTH.mint): NormalizedIntent {
  return { chain: 'solana', mint, side: 'ACQUIRE', usdNotional, policyId: POLICY_ID };
}

/** Exact p1 = 2 + d, p2 = 2 - d as canonical decimal strings (d must be in [0, 2)). */
export function divergentPrices(d: string): { p1: string; p2: string } {
  const r = parseDecimal(d);
  const two = Rational.of(2n);
  if (r.isNegative() || r.gte(two)) throw new RangeError('divergence must be in [0, 2)');
  const p1 = two.add(r).toExactDecimal();
  const p2 = two.sub(r).toExactDecimal();
  if (p1 === null || p2 === null) throw new Error('unreachable: decimal inputs terminate');
  return { p1, p2 };
}

/** A fully valid PolicyEvidence (ALLOW under DEMO_CONSERVATIVE_V1 for small notionals), then the overrides. */
export function buildValidEvidence(nowMs: number, overrides: EvidenceOverrides = {}): PolicyEvidence {
  const policy = overrides.policy ?? DEMO_CONSERVATIVE_V1;
  const fetchAge = overrides.fetchAgeSec ?? 2;
  const priceAge = overrides.priceAgeSec ?? 5;
  const fetchedAt = toRfc3339(nowMs - fetchAge * 1000);
  const priceAt = toRfc3339(nowMs - priceAge * 1000);
  const primaryAt = overrides.priceStale ? toRfc3339(nowMs - (policy.marketPriceMaxAgeSec + 1) * 1000) : priceAt;
  const { p1, p2 } = divergentPrices(overrides.priceDivergence ?? '0');
  const reserve = overrides.reserveUsd === undefined ? '1000000' : overrides.reserveUsd;

  const unknown: MintExtension[] = overrides.unknownExtension ? [{ type: 999, name: 'Unknown', known: false, detail: {} }] : [];
  const token2022 = unknown.length > 0;

  return {
    network: { status: 'OK', value: { genesisHash: SOLANA_MAINNET_GENESIS_HASH, matchesMainnet: true }, factIds: ['fx-network'], observedAt: null, fetchedAt },
    mintAccount: {
      status: 'OK',
      value: {
        state: 'MINT',
        program: token2022 ? 'TOKEN_2022' : 'SPL_TOKEN',
        ownerProgram: token2022 ? TOKEN_2022_PROGRAM_ID : SPL_TOKEN_PROGRAM_ID,
        dataLength: token2022 ? 170 : 82,
        decimals: 6,
        supplyRaw: SUPPLY_RAW,
        mintAuthority: null,
        freezeAuthority: null,
        extensions: unknown,
        slot: '300000000',
      },
      factIds: ['fx-mint'],
      observedAt: null,
      fetchedAt,
    },
    supplyCheck: { status: 'OK', value: { supplyRaw: SUPPLY_RAW, decimals: 6, slot: '300000000' }, factIds: ['fx-supply'], observedAt: null, fetchedAt },
    topAccounts: { status: 'OK', value: { rawAmounts: [...TOP_AMOUNTS_40], sampleSize: policy.topAccountsSample, slot: '300000000' }, factIds: ['fx-top'], observedAt: null, fetchedAt },
    pool:
      reserve === null
        ? { status: 'MISSING', value: null, factIds: [], observedAt: null, fetchedAt: null, note: 'synthetic: no eligible pool' }
        : {
            status: 'OK',
            value: { address: SYNTH.poolA, orientation: 'BASE', counterpartMint: SYNTH.quoteMint, reserveUsd: reserve, dex: 'synthetic-dex', candidates: 2, name: 'SYNTH / QUOTE (synthetic)' },
            factIds: ['fx-pool'],
            observedAt: null,
            fetchedAt,
          },
    // A trade is always observed at or before the response that reports it was fetched.
    pricePrimary: { status: 'OK', value: { priceUsd: p1, pool: SYNTH.poolA, tradeTx: null }, factIds: ['fx-price-1'], observedAt: primaryAt, fetchedAt: laterOf(fetchedAt, primaryAt) },
    priceSecondary: { status: 'OK', value: { priceUsd: p2, pool: SYNTH.poolB, tradeTx: null }, factIds: ['fx-price-2'], observedAt: priceAt, fetchedAt: laterOf(fetchedAt, priceAt) },
    return5m: {
      status: 'OK',
      value: { closeNow: '2.02', close5m: '2', tNow: toRfc3339(nowMs - 60_000), t5m: toRfc3339(nowMs - 360_000), pool: SYNTH.poolA },
      factIds: ['fx-ohlcv'],
      observedAt: toRfc3339(nowMs - 60_000),
      fetchedAt,
    },
    findings: [],
    conditions: [],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Verification-matrix plumbing

export interface MatrixPolicyFixture {
  reserveUsd: string | null;
  notionalUsd: string;
  priceStale: boolean;
  unknownExtension: boolean;
  priceDivergence: string;
  otherRequiredFacts: 'valid';
}
export interface MatrixPolicyCase {
  id: string;
  family: 'policy';
  seed: number;
  fixture: MatrixPolicyFixture;
  expected: 'ALLOW' | 'REVIEW' | 'BLOCK';
}
export interface MatrixNumericCase {
  id: string;
  family: 'numeric';
  seed: number;
  variant: 'nan' | 'infinity' | 'negative' | 'overflow' | 'fractional_raw_supply' | 'zero_supply' | 'ratio_over_one' | 'future_timestamp';
  parameters: { delayMs: number; attempts: number; revision: number };
  expectedInvariant: string;
}

/** Split `total` into `k` positive parts deterministically (largest first). */
export function splitAmount(total: bigint, k: number): string[] {
  const parts: bigint[] = [];
  let rest = total;
  for (let i = 0; i < k - 1; i++) {
    const part = rest / 2n;
    parts.push(part);
    rest -= part;
  }
  parts.push(rest);
  return parts.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)).map(String);
}

/**
 * Seed-driven variation of decision-irrelevant evidence aspects. A correct policy must give the same verdict for
 * every variation, so seeds widen coverage without changing the oracle:
 *  - price observation age 1..25 s (aligned within tolerance; fresh unless priceStale),
 *  - RPC / snapshot fetch age 0..20 s,
 *  - 1..20 top token accounts that always sum to exactly 40% of supply,
 *  - every third seed: a Token-2022 mint carrying only ALLOW-listed metadata extensions.
 */
export function applySeedVariation(e: PolicyEvidence, seed: number, nowMs: number, opts: { priceStale: boolean; policy?: PolicyConfig }): void {
  const policy = opts.policy ?? DEMO_CONSERVATIVE_V1;
  const priceAge = 1 + (seed % 25);
  const fetchAge = Math.floor(seed / 25) % 21;
  const fetchedAt = toRfc3339(nowMs - fetchAge * 1000);
  for (const k of ['network', 'mintAccount', 'supplyCheck', 'topAccounts', 'pool', 'pricePrimary', 'priceSecondary', 'return5m'] as const) {
    if (e[k].status === 'OK') e[k].fetchedAt = fetchedAt;
  }
  const priceAt = toRfc3339(nowMs - priceAge * 1000);
  e.priceSecondary.observedAt = priceAt;
  if (!opts.priceStale) e.pricePrimary.observedAt = priceAt;
  for (const k of ['pricePrimary', 'priceSecondary'] as const) {
    const f = e[k];
    if (f.status === 'OK' && f.observedAt !== null && f.fetchedAt !== null) f.fetchedAt = laterOf(f.fetchedAt, f.observedAt);
  }
  const k = 1 + (Math.floor(seed / 7) % policy.topAccountsSample);
  if (e.topAccounts.value) e.topAccounts.value.rawAmounts = splitAmount((BigInt(SUPPLY_RAW) * 40n) / 100n, k);
  const m = e.mintAccount.value;
  if (m && seed % 3 === 0) {
    m.program = 'TOKEN_2022';
    m.ownerProgram = TOKEN_2022_PROGRAM_ID;
    m.dataLength = 400;
    m.extensions = [
      { type: 18, name: 'MetadataPointer', known: true, detail: { authority: null, metadataAddress: SYNTH.mint } },
      { type: 19, name: 'TokenMetadata', known: true, detail: { name: 'synthetic', symbol: 'SYN' } },
      ...m.extensions,
    ];
  }
}

/** Build intent + evidence for a family=policy matrix case. */
export function buildPolicyCase(c: MatrixPolicyCase, nowMs: number = MATRIX_NOW_MS): { intent: NormalizedIntent; evidence: PolicyEvidence } {
  const f = c.fixture;
  if (f.otherRequiredFacts !== 'valid') throw new Error(`unsupported otherRequiredFacts in ${c.id}`);
  const evidence = buildValidEvidence(nowMs, {
    reserveUsd: f.reserveUsd,
    priceStale: f.priceStale,
    unknownExtension: f.unknownExtension,
    priceDivergence: f.priceDivergence,
  });
  applySeedVariation(evidence, c.seed, nowMs, { priceStale: f.priceStale });
  return { intent: buildIntent(f.notionalUsd), evidence };
}

/** Deterministic, seed-derived ALLOW baseline for numeric fault cases (notional well inside every limit). */
export function buildNumericBaseline(c: MatrixNumericCase, nowMs: number = MATRIX_NOW_MS): { intent: NormalizedIntent; evidence: PolicyEvidence } {
  const notionals = ['0.01', '1', '250', '1000', '4999.99'];
  const reserves = ['1000000', '2500000', '999999999'];
  const evidence = buildValidEvidence(nowMs, {
    reserveUsd: reserves[c.seed % reserves.length] as string,
    priceDivergence: ['0', '0.01', '0.05'][c.seed % 3] as string,
  });
  applySeedVariation(evidence, c.seed, nowMs, { priceStale: false });
  // parameters.delayMs ages every fetch a little further (still fresh: <= 1 s extra).
  const extra = Math.min(c.parameters.delayMs, 1000);
  for (const k of ['network', 'mintAccount', 'supplyCheck', 'topAccounts', 'pool'] as const) {
    const fa = evidence[k].fetchedAt;
    if (fa !== null) evidence[k].fetchedAt = toRfc3339(Date.parse(fa) - extra);
  }
  return { intent: buildIntent(notionals[c.seed % notionals.length] as string), evidence };
}

/** The numeric-fault mutation for a variant; returns the evidence field it targets. */
export function applyNumericVariant(e: PolicyEvidence, c: MatrixNumericCase, nowMs: number = MATRIX_NOW_MS): string {
  switch (c.variant) {
    case 'nan':
      if (e.pool.value) e.pool.value.reserveUsd = 'NaN';
      return 'pool';
    case 'infinity':
      if (e.pricePrimary.value) e.pricePrimary.value.priceUsd = 'Infinity';
      return 'pricePrimary';
    case 'negative':
      if (e.pool.value) e.pool.value.reserveUsd = '-1';
      return 'pool';
    case 'overflow':
      if (e.mintAccount.value) e.mintAccount.value.supplyRaw = '18446744073709551616';
      return 'mintAccount';
    case 'fractional_raw_supply':
      if (e.mintAccount.value) e.mintAccount.value.supplyRaw = '1.5';
      return 'mintAccount';
    case 'zero_supply':
      if (e.mintAccount.value) e.mintAccount.value.supplyRaw = '0';
      return 'mintAccount';
    case 'ratio_over_one': {
      // Two accounts that together exceed supply by seed-dependent raw units (each alone is <= supply).
      const supply = BigInt(SUPPLY_RAW);
      const over = BigInt(1 + (c.seed % 1000));
      if (e.topAccounts.value) e.topAccounts.value.rawAmounts = [String(supply / 2n + over), String(supply / 2n)];
      return 'topAccounts';
    }
    case 'future_timestamp':
      e.pricePrimary.observedAt = toRfc3339(nowMs + (60 + (c.seed % 60)) * 1000);
      return 'pricePrimary';
  }
}
