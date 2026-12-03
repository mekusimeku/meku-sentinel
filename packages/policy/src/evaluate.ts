/**
 * evaluatePolicy: the deterministic SENTINEL policy kernel.
 *
 * Pure: no network, no model, no storage, no wall clock (time is the `nowMs` argument). Never uses JS floats for
 * money, supply, prices or ratios (exact bigint rationals only). Every evidence field is treated as untrusted:
 * malformed values make the field INVALID (REVIEW), they never ALLOW and never throw.
 *
 * Decision order: any BLOCK reason => BLOCK; else any REVIEW reason => REVIEW; else ALLOW.
 * BLOCK reasons are only raised from evidence whose backing field is status OK and structurally valid, so a
 * verified BLOCK stays BLOCK when other evidence is missing, and contradictory or unverified evidence is REVIEW.
 */
import {
  type CapabilityAssessment,
  REASON_CODES,
  Rational,
  SOLANA_MAINNET_GENESIS_HASH,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  U64_MAX,
  isSolanaAddress,
  parseDecimal,
  parseProviderDecimal,
  parseRawAmount,
  parseRfc3339,
  toRfc3339,
  type ChallengeFinding,
  type DerivedMetric,
  type FactStatus,
  type MintAccountState,
  type NormalizedIntent,
  type PolicyConfig,
  type PolicyEvidence,
  type PolicyResult,
  type Reason,
  type ReasonCode,
  type ReasonSeverity,
  type TokenProgram,
} from '@sentinel/contracts';
import { validatePolicyConfig } from './config';
import { classifyExtension, validateExtensions, type ValidatedExtension } from './extensions';
import { assessCapabilities, issuerContextView } from './capabilities';

// ---------------------------------------------------------------------------------------------------------------
// Reason bookkeeping

const BLOCK_CODES: ReadonlySet<ReasonCode> = new Set([
  'MINT_NOT_FOUND',
  'ACCOUNT_NOT_A_MINT',
  'MINT_UNINITIALIZED',
  'DISALLOWED_EXTENSION',
  'NOTIONAL_ABOVE_CAP',
  'RESERVE_BELOW_MINIMUM',
  'EXPOSURE_ABOVE_MAXIMUM',
  'PROVIDER_HONEYPOT_FLAG',
]);
const INFO_CODES: ReadonlySet<ReasonCode> = new Set(['RETURN_5M_UNAVAILABLE', 'SINGLE_PROVIDER_FAMILY', 'CONCENTRATION_FROM_HOLDERS', 'ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION']);
const CODE_INDEX: ReadonlyMap<ReasonCode, number> = new Map(REASON_CODES.map((c, i) => [c, i] as const));

export function severityOf(code: ReasonCode): ReasonSeverity {
  return BLOCK_CODES.has(code) ? 'BLOCK' : INFO_CODES.has(code) ? 'INFO' : 'REVIEW';
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Canonical order: REASON_CODES index, then field (null first), then message, then fact ids. Total and locale-free. */
export function compareReasons(a: Reason, b: Reason): number {
  const ia = CODE_INDEX.get(a.code) ?? Number.MAX_SAFE_INTEGER;
  const ib = CODE_INDEX.get(b.code) ?? Number.MAX_SAFE_INTEGER;
  if (ia !== ib) return ia - ib;
  if (a.field !== b.field) {
    if (a.field === null) return -1;
    if (b.field === null) return 1;
    return cmpStr(a.field, b.field);
  }
  return cmpStr(a.message, b.message) || cmpStr(a.factIds.join('\u0000'), b.factIds.join('\u0000'));
}

class Reasons {
  private readonly list: Reason[] = [];
  private readonly keys = new Set<string>();
  add(code: ReasonCode, field: string | null, message: string, ...idLists: ReadonlyArray<readonly string[]>): void {
    const ids: string[] = [];
    for (const l of idLists) for (const id of l) if (!ids.includes(id)) ids.push(id);
    const key = `${code}\u0000${field ?? ''}\u0000${message}\u0000${ids.join('\u0000')}`;
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.list.push({ code, severity: severityOf(code), field, message, factIds: ids });
  }
  has(sev: ReasonSeverity): boolean {
    return this.list.some((r) => r.severity === sev);
  }
  sorted(): Reason[] {
    return [...this.list].sort(compareReasons);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Numeric helpers (exact)

/** Provider decimal length cap (contracts default). Live CoinGecko onchain values reach ~100 chars; magnitude is bounded by PLAUSIBILITY. */
const MAX_DECIMAL_LEN = 400;
const APPROX_SCALE = 12;
const MAX_EXACT_SCALE = 24;
const FIVE_MIN_MS = 300_000;

/** Display a rational: exact when it terminates within MAX_EXACT_SCALE digits, else 12dp half-even (approximate). */
export function displayRational(r: Rational): { value: string; approximate: boolean } {
  const exact = r.toExactDecimal();
  if (exact !== null) {
    const dot = exact.indexOf('.');
    if (dot < 0 || exact.length - dot - 1 <= MAX_EXACT_SCALE) return { value: exact, approximate: false };
  }
  return { value: r.toFixed(APPROX_SCALE, 'halfEven'), approximate: true };
}

function show(r: Rational): string {
  const d = displayRational(r);
  return d.approximate ? `approx. ${d.value}` : d.value;
}

function secondsOf(ms: number): Rational {
  return Rational.of(BigInt(ms), 1000n);
}

/**
 * Plausibility bounds. Provider decimals may carry exponents up to 400, so a syntactically valid value can still be
 * absurd (e.g. a 1e400 USD reserve that would make any exposure look negligible). Values outside these bounds are
 * INVALID evidence, never inputs to a decision. They are sanity limits, not risk thresholds.
 */
export const PLAUSIBILITY = Object.freeze({
  maxReserveUsd: '10000000000000', // 1e13 USD: above the total value of all crypto assets
  maxPriceUsd: '1000000000', // 1e9 USD per whole token
  minPriceUsd: '0.000000000000000000000001', // 1e-24 USD per whole token
});
const MAX_RESERVE = parseDecimal(PLAUSIBILITY.maxReserveUsd);
const MAX_PRICE = parseDecimal(PLAUSIBILITY.maxPriceUsd);
const MIN_PRICE = parseDecimal(PLAUSIBILITY.minPriceUsd);

function providerDecimal(v: unknown): Rational | null {
  if (typeof v !== 'string') return null;
  try {
    const r = parseProviderDecimal(v, { maxLength: MAX_DECIMAL_LEN });
    return r.isNegative() ? null : r;
  } catch {
    return null;
  }
}

/** A provider-reported USD reserve: finite, non-negative and within plausibility bounds. */
function reserveDecimal(v: unknown): Rational | null {
  const r = providerDecimal(v);
  return r !== null && r.lte(MAX_RESERVE) ? r : null;
}

/** A provider-reported USD price per whole token: finite, positive and within plausibility bounds. */
function priceDecimal(v: unknown): Rational | null {
  const r = providerDecimal(v);
  return r !== null && r.gte(MIN_PRICE) && r.lte(MAX_PRICE) ? r : null;
}

function u64(v: unknown): bigint | null {
  if (typeof v !== 'string') return null;
  try {
    const n = parseRawAmount(v, 20);
    return n <= U64_MAX ? n : null;
  } catch {
    return null;
  }
}

function isDecimals(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 255;
}

function isSlot(v: unknown): boolean {
  return v === null || (typeof v === 'string' && u64(v) !== null);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

// ---------------------------------------------------------------------------------------------------------------
// Compiled policy

interface Compiled {
  cfg: PolicyConfig;
  maxNotional: Rational;
  minReserve: Rational;
  maxExposure: Rational;
  maxDivergence: Rational;
  maxReturn: Rational;
  maxShare: Rational;
  alignMs: number;
  returnTolMs: number;
  priceMaxMs: number;
  snapshotMaxMs: number;
  rpcMaxMs: number;
  ttlMs: number;
  skewMs: number;
}

function compile(p: PolicyConfig): Compiled | null {
  if (validatePolicyConfig(p).length > 0) return null;
  return {
    cfg: p,
    maxNotional: parseDecimal(p.maxNotionalUsd),
    minReserve: parseDecimal(p.minPoolReserveUsd),
    maxExposure: parseDecimal(p.maxExposureRatio),
    maxDivergence: parseDecimal(p.maxPriceDivergence),
    maxReturn: parseDecimal(p.maxAbsReturn5m),
    maxShare: parseDecimal(p.maxTopAccountShare),
    alignMs: p.priceAlignmentToleranceSec * 1000,
    returnTolMs: p.return5mToleranceSec * 1000,
    priceMaxMs: p.marketPriceMaxAgeSec * 1000,
    snapshotMaxMs: p.marketSnapshotMaxAgeSec * 1000,
    rpcMaxMs: p.rpcMaxAgeSec * 1000,
    ttlMs: p.receiptTtlSec * 1000,
    skewMs: p.maxClockSkewSec * 1000,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Evidence fields

type FieldName = 'network' | 'mintAccount' | 'supplyCheck' | 'topAccounts' | 'pool' | 'pricePrimary' | 'priceSecondary' | 'return5m';
const FACT_STATUSES: ReadonlySet<string> = new Set<FactStatus>(['OK', 'MISSING', 'STALE', 'INVALID', 'ERROR']);
const MAX_FACT_IDS = 64;
const MAX_CONDITIONS = 8;
const MAX_FINDINGS = 64;

interface FieldState {
  name: FieldName;
  required: boolean;
  /** Status OK, envelope valid, timestamps parse and none in the future. */
  usable: boolean;
  /** Usable and the value passed validation. Blocking predicates read only parsed fields. */
  parsed: boolean;
  /** Counted in coverage and in the receipt deadline: parsed, fresh and consistent. */
  valid: boolean;
  stale: boolean;
  factIds: string[];
  observedAtMs: number | null;
  fetchedAtMs: number | null;
  raw: unknown;
}

const NON_OK_CODE: Record<Exclude<FactStatus, 'OK'>, ReasonCode> = {
  MISSING: 'REQUIRED_EVIDENCE_MISSING',
  ERROR: 'REQUIRED_EVIDENCE_ERROR',
  INVALID: 'REQUIRED_EVIDENCE_INVALID',
  STALE: 'REQUIRED_EVIDENCE_STALE',
};

class Evaluator {
  readonly reasons = new Reasons();
  readonly metrics = new Map<DerivedMetric['name'], DerivedMetric>();

  constructor(
    readonly c: Compiled,
    readonly nowMs: number,
  ) {}

  // -- generic field intake ------------------------------------------------------------------------------------

  intake(name: FieldName, field: unknown, required: boolean): FieldState {
    const s: FieldState = { name, required, usable: false, parsed: false, valid: false, stale: false, factIds: [], observedAtMs: null, fetchedAtMs: null, raw: null };
    if (!isPlainObject(field)) {
      this.nonOk(s, 'INVALID', 'evidence envelope is malformed');
      return s;
    }
    const ids = field.factIds;
    if (Array.isArray(ids) && ids.length <= MAX_FACT_IDS && ids.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 200)) {
      s.factIds = [...new Set(ids as string[])];
    } else {
      this.nonOk(s, 'INVALID', 'evidence fact ids are malformed');
      return s;
    }
    const status = field.status;
    if (typeof status !== 'string' || !FACT_STATUSES.has(status)) {
      this.nonOk(s, 'INVALID', 'evidence status is not a known status');
      return s;
    }
    if (status !== 'OK') {
      this.nonOk(s, status as Exclude<FactStatus, 'OK'>, null);
      return s;
    }
    if (s.factIds.length === 0) {
      // An OK field must be traceable to at least one normalized fact; otherwise it has no provenance.
      this.invalid(s, 'evidence carries no fact ids, so it has no provenance');
      return s;
    }
    // An absent key is treated as null; fields that need a timestamp are checked by the per-field requirements.
    const obs = field.observedAt ?? null;
    const fet = field.fetchedAt ?? null;
    const obsMs = obs === null ? null : parseRfc3339(obs);
    const fetMs = fet === null ? null : parseRfc3339(fet);
    if ((obs !== null && obsMs === null) || (fet !== null && fetMs === null)) {
      this.invalid(s, 'a timestamp is not RFC 3339');
      return s;
    }
    const future = [obsMs, fetMs].some((t) => t !== null && t - this.nowMs > this.c.skewMs);
    if (future) {
      this.future(s);
      return s;
    }
    s.observedAtMs = obsMs;
    s.fetchedAtMs = fetMs;
    s.raw = field.value;
    s.usable = true;
    return s;
  }

  /** A field whose provider status is not OK (or whose envelope is malformed). */
  private nonOk(s: FieldState, status: Exclude<FactStatus, 'OK'>, detail: string | null): void {
    const what = detail ?? `evidence status is ${status}`;
    if (s.name === 'return5m') {
      this.reasons.add('RETURN_5M_UNAVAILABLE', 'return5m', `5-minute return is unavailable (${what}); it is informational and not required.`, s.factIds);
      return;
    }
    if (s.name === 'network') this.reasons.add('NETWORK_UNVERIFIED', 'network', `Solana mainnet could not be verified (${what}).`, s.factIds);
    if (!s.required) return;
    if (s.name === 'priceSecondary' && status === 'MISSING') {
      this.reasons.add('PRICE_CROSS_CHECK_UNAVAILABLE', 'priceSecondary', 'No second eligible pool price is available, so the required price cross-check cannot run.', s.factIds);
      return;
    }
    this.reasons.add(NON_OK_CODE[status], s.name, `Required evidence ${s.name}: ${what}.`, s.factIds);
  }

  /** A usable-status field whose content failed validation. */
  invalid(s: FieldState, problem: string): void {
    s.usable = false;
    s.parsed = false;
    s.valid = false;
    if (s.name === 'return5m') {
      this.reasons.add('RETURN_5M_UNAVAILABLE', 'return5m', `5-minute return is unavailable (${problem}); it is informational and not required.`, s.factIds);
      return;
    }
    if (s.name === 'network') this.reasons.add('NETWORK_UNVERIFIED', 'network', `Solana mainnet could not be verified (${problem}).`, s.factIds);
    if (!s.required) return;
    this.reasons.add('REQUIRED_EVIDENCE_INVALID', s.name, `Required evidence ${s.name} is invalid: ${problem}.`, s.factIds);
  }

  private future(s: FieldState): void {
    this.reasons.add(
      'TIMESTAMP_IN_FUTURE',
      s.name,
      `Evidence ${s.name} carries a timestamp more than ${this.c.cfg.maxClockSkewSec} s in the future; the field is treated as invalid.`,
      s.factIds,
    );
    if (s.name === 'network') this.reasons.add('NETWORK_UNVERIFIED', 'network', 'Solana mainnet could not be verified (future-dated evidence).', s.factIds);
  }

  ageMs(t: number): number {
    return Math.max(0, this.nowMs - t);
  }

  metric(m: DerivedMetric): void {
    this.metrics.set(m.name, m);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Field-specific parsing

type MintParsed =
  | {
      state: 'MINT';
      program: TokenProgram;
      decimals: number;
      supply: bigint;
      mintAuthority: string | null;
      freezeAuthority: string | null;
      extensions: ValidatedExtension[];
    }
  | { state: Exclude<MintAccountState, 'MINT'> };

const MINT_STATES: ReadonlySet<string> = new Set<MintAccountState>(['MINT', 'NOT_FOUND', 'NOT_TOKEN_PROGRAM', 'NOT_MINT', 'INVALID_LAYOUT', 'UNINITIALIZED']);
const MINT_LEN = 82;
const TOKEN_2022_EXTENDED_MIN_LEN = 166; // 165-byte base (mint padded to account size) + 1 account-type byte

function parseMint(raw: unknown): { ok: true; v: MintParsed } | { ok: false; problem: string } {
  if (!isPlainObject(raw)) return { ok: false, problem: 'mint account value is not an object' };
  const state = raw.state;
  if (typeof state !== 'string' || !MINT_STATES.has(state)) return { ok: false, problem: 'mint account state is unknown' };
  if (state !== 'MINT') return { ok: true, v: { state: state as Exclude<MintAccountState, 'MINT'> } };
  const program = raw.program;
  if (program !== 'SPL_TOKEN' && program !== 'TOKEN_2022') return { ok: false, problem: 'mint program is not SPL Token or Token-2022' };
  const expectedOwner = program === 'SPL_TOKEN' ? SPL_TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID;
  if (raw.ownerProgram !== expectedOwner) return { ok: false, problem: 'mint owner program does not match the declared token program' };
  if (!isDecimals(raw.decimals)) return { ok: false, problem: 'mint decimals outside 0..255' };
  const supply = u64(raw.supplyRaw);
  if (supply === null) return { ok: false, problem: 'mint supply is not a u64 integer' };
  if (supply === 0n) return { ok: false, problem: 'mint supply is zero' };
  for (const k of ['mintAuthority', 'freezeAuthority'] as const) {
    const a = raw[k];
    if (a !== null && !isSolanaAddress(a)) return { ok: false, problem: `${k} is not a Solana address` };
  }
  if (!isSlot(raw.slot ?? null)) return { ok: false, problem: 'mint slot is not a u64 integer' };
  const ext = validateExtensions(raw.extensions, program);
  if (!ext.ok) return { ok: false, problem: ext.problem };
  const len = raw.dataLength ?? null;
  if (len !== null) {
    if (typeof len !== 'number' || !Number.isSafeInteger(len)) return { ok: false, problem: 'mint data length is not an integer' };
    const lenOk = program === 'SPL_TOKEN' ? len === MINT_LEN : ext.list.length === 0 ? len === MINT_LEN || len >= TOKEN_2022_EXTENDED_MIN_LEN : len >= TOKEN_2022_EXTENDED_MIN_LEN;
    if (!lenOk) return { ok: false, problem: 'mint data length is inconsistent with its program and extensions' };
  }
  return {
    ok: true,
    v: {
      state: 'MINT',
      program,
      decimals: raw.decimals,
      supply,
      mintAuthority: raw.mintAuthority as string | null,
      freezeAuthority: raw.freezeAuthority as string | null,
      extensions: ext.list,
    },
  };
}

interface PriceParsed {
  price: Rational;
  pool: string;
}

function parsePrice(raw: unknown): PriceParsed | string {
  if (!isPlainObject(raw)) return 'price value is not an object';
  const price = priceDecimal(raw.priceUsd);
  if (price === null) return 'price is not a finite positive decimal within plausibility bounds';
  if (!isSolanaAddress(raw.pool)) return 'price pool is not a Solana address';
  if (raw.tradeTx !== null && raw.tradeTx !== undefined && typeof raw.tradeTx !== 'string') return 'trade reference is malformed';
  return { price, pool: raw.pool };
}

// ---------------------------------------------------------------------------------------------------------------
// Result assembly helpers

function unavailable(name: DerivedMetric['name'], formula: string, label: string, threshold: string | null): DerivedMetric {
  return { name, formula, label, value: null, approximate: false, threshold, comparator: threshold === null ? null : '>', status: 'UNAVAILABLE', inputs: [] };
}

function measured(name: DerivedMetric['name'], formula: string, label: string, value: Rational, threshold: Rational, inputs: readonly string[]): DerivedMetric {
  const d = displayRational(value);
  const t = displayRational(threshold);
  return {
    name,
    formula,
    label,
    value: d.value,
    approximate: d.approximate,
    threshold: t.value,
    comparator: '>',
    status: value.gt(threshold) ? 'VIOLATION' : 'OK',
    inputs: [...new Set(inputs)],
  };
}

const METRIC_ORDER: readonly DerivedMetric['name'][] = ['exposureRatio', 'priceDivergence', 'absReturn5m', 'topAccountShare', 'priceAgeSec', 'marketSnapshotAgeSec', 'rpcAgeSec'];

const M = {
  exposureRatio: { formula: 'usdNotional / pool.reserveUsd', label: 'Exposure: notional / reported pool reserve (not price impact or executable liquidity)' },
  priceDivergence: { formula: '|p1 - p2| / ((p1 + p2) / 2)', label: 'Divergence between two CoinGecko pool prices (one provider family, two observations)' },
  absReturn5m: { formula: '|closeNow / close5m - 1|', label: 'Absolute 5-minute return from 1-minute OHLCV closes' },
  topAccountShare: { formula: 'sum(topAccounts.rawAmounts) / mintAccount.supplyRaw', label: 'Supply share held by the largest top token accounts (not owners)' },
  priceAgeSec: { formula: 'max(0, evaluatedAt - pricePrimary.observedAt) in seconds', label: 'Age of the primary pool trade price' },
  marketSnapshotAgeSec: { formula: 'max(0, evaluatedAt - pool.fetchedAt) in seconds', label: 'Age of the pool market snapshot' },
  rpcAgeSec: { formula: 'max over Solana RPC fields of max(0, evaluatedAt - fetchedAt) in seconds', label: 'Age of the oldest Solana RPC evidence' },
} as const satisfies Record<DerivedMetric['name'], { formula: string; label: string }>;

function sanitizeToolName(t: unknown): string {
  return typeof t === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(t) ? t : 'unknown_tool';
}

/** Validated CoinGecko holder concentration (calibration C2) or null when unusable. Optional evidence: never adds reasons itself. */
function holderEvidence(field: unknown, p: PolicyConfig, nowMs: number, skewMs: number): { share: Rational; factIds: string[]; validUntilMs: number } | null {
  if (!isPlainObject(field) || field.status !== 'OK' || !isPlainObject(field.value)) return null;
  const ids = Array.isArray(field.factIds) && field.factIds.length > 0 && field.factIds.length <= MAX_FACT_IDS && field.factIds.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 200) ? [...new Set(field.factIds as string[])] : null;
  if (ids === null) return null;
  const v = field.value;
  const obs = typeof field.observedAt === 'string' ? parseRfc3339(field.observedAt) : null;
  const upd = typeof v.lastUpdated === 'string' ? parseRfc3339(v.lastUpdated) : null;
  if (obs === null || upd === null || obs !== upd || obs - nowMs > skewMs) return null;
  const maxAge = (p.holderConcentrationMaxAgeSec ?? 86_400) * 1000;
  if (nowMs - obs > maxAge) return null;
  if (typeof v.top20SharePct !== 'string' || v.top20SharePct.length > 60) return null;
  let pct: Rational;
  try { pct = parseProviderDecimal(v.top20SharePct); } catch { return null; }
  if (pct.isNegative() || pct.gt(Rational.of(100n))) return null;
  // Valid while nowMs - obs <= maxAge: an ALLOW resting on this data must expire by then (see the freshness deadlines).
  return { share: pct.div(Rational.of(100n)), factIds: ids, validUntilMs: obs + maxAge };
}

function requiredCount(p: unknown): number {
  if (!isPlainObject(p)) return 7;
  return 5 + (p.requireTopAccounts === false ? 0 : 1) + (p.requirePriceCrossCheck === false ? 0 : 1);
}

// ---------------------------------------------------------------------------------------------------------------
// Public entry point

/**
 * Evaluate a hypothetical intent against evidence under a policy at `nowMs` (epoch ms, injected clock).
 * Deterministic; never mutates its inputs; throws only when `nowMs` is not a finite epoch-ms number.
 */
export function evaluatePolicy(intent: NormalizedIntent, evidence: PolicyEvidence, policy: PolicyConfig, nowMs: number): PolicyResult {
  if (typeof nowMs !== 'number' || !Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError('nowMs must be a non-negative integer epoch-ms value');
  const evaluatedAt = toRfc3339(nowMs);
  const compiled = compile(policy);
  if (compiled === null) {
    const reasons = new Reasons();
    reasons.add('REQUIRED_EVIDENCE_INVALID', 'policy', 'Policy configuration failed validation; no decision other than REVIEW is possible.');
    return {
      decision: 'REVIEW',
      reasons: reasons.sorted(),
      coverage: { valid: 0, required: requiredCount(policy) },
      metrics: METRIC_ORDER.map((n) => unavailable(n, M[n].formula, M[n].label, null)),
      evaluatedAt,
      expiresAt: toRfc3339(nowMs + 30_000),
    };
  }
  const ev = new Evaluator(compiled, nowMs);
  const c = compiled;
  const p = c.cfg;
  const R = ev.reasons;
  const e: Partial<Record<keyof PolicyEvidence, unknown>> = isPlainObject(evidence) ? (evidence as unknown as Record<string, unknown>) : {};

  // -- intent (validated upstream; re-checked defensively) --------------------------------------------------------
  let notional: Rational | null = null;
  {
    let ok = isPlainObject(intent) && intent.chain === 'solana' && intent.side === 'ACQUIRE' && intent.policyId === p.id && isSolanaAddress(intent.mint);
    if (ok) {
      try {
        notional = parseDecimal(intent.usdNotional, { maxLength: 40 });
        if (!notional.isPositive()) notional = null;
      } catch {
        notional = null;
      }
      ok = notional !== null;
    }
    if (!ok) {
      notional = null;
      R.add('REQUIRED_EVIDENCE_INVALID', 'intent', 'Intent failed validation (chain, side, policy, mint or positive USD notional).');
    }
  }
  if (notional !== null && notional.gt(c.maxNotional)) {
    R.add('NOTIONAL_ABOVE_CAP', 'intent', `Notional ${show(notional)} USD exceeds the policy cap of ${show(c.maxNotional)} USD.`);
  }

  // -- field intake ------------------------------------------------------------------------------------------------
  const network = ev.intake('network', e.network, true);
  const mintF = ev.intake('mintAccount', e.mintAccount, true);
  const supplyF = ev.intake('supplyCheck', e.supplyCheck, true);
  // C5: provider issuer context (optional; only selects the refusal type for administrative capabilities)
  const issuer = issuerContextView(e.issuerContext);
  let capabilities: CapabilityAssessment[] = [];
  // C2: CoinGecko top-20 holder distribution is an alternative concentration source (validated, fresh, never in the future).
  const holder = holderEvidence(e.holderConcentration, p, nowMs, c.skewMs);
  const topF = ev.intake('topAccounts', e.topAccounts, p.requireTopAccounts && holder === null);
  const poolF = ev.intake('pool', e.pool, true);
  const p1F = ev.intake('pricePrimary', e.pricePrimary, true);
  const p2F = ev.intake('priceSecondary', e.priceSecondary, p.requirePriceCrossCheck);
  const retF = ev.intake('return5m', e.return5m, false);

  // Field-level timestamp requirements.
  for (const f of [network, mintF, supplyF, topF, poolF]) {
    if (f.usable && f.fetchedAtMs === null) ev.invalid(f, 'fetchedAt is missing, so freshness cannot be verified');
  }
  for (const f of [p1F, p2F]) {
    if (f.usable && f.observedAtMs === null) ev.invalid(f, 'observedAt is missing (no fetchedAt proxy in policy v1)');
    else if (f.usable && f.fetchedAtMs === null) ev.invalid(f, 'fetchedAt is missing, so the observation cannot be bound to a response');
  }
  // An observation cannot postdate the response that reported it (beyond the clock-skew allowance).
  for (const f of [p1F, p2F, retF]) {
    if (f.usable && f.observedAtMs !== null && f.fetchedAtMs !== null && f.observedAtMs - f.fetchedAtMs > c.skewMs) {
      ev.invalid(f, 'the observation is dated after the response that reported it');
    }
  }
  const intentMint = isPlainObject(intent) && typeof intent.mint === 'string' ? intent.mint : null;

  // -- network ---------------------------------------------------------------------------------------------------
  let networkVerified = false;
  if (network.usable) {
    const v = network.raw;
    if (!isPlainObject(v) || typeof v.genesisHash !== 'string' || typeof v.matchesMainnet !== 'boolean') {
      ev.invalid(network, 'network value is malformed');
    } else if (v.matchesMainnet !== (v.genesisHash === SOLANA_MAINNET_GENESIS_HASH)) {
      ev.invalid(network, 'matchesMainnet contradicts the reported genesis hash');
    } else {
      network.parsed = true;
      networkVerified = v.matchesMainnet;
      if (!networkVerified) R.add('NETWORK_UNVERIFIED', 'network', 'The RPC endpoint genesis hash is not Solana mainnet.', network.factIds);
    }
  }

  // -- mint account ----------------------------------------------------------------------------------------------
  let mint: MintParsed | null = null;
  if (mintF.usable) {
    const r = parseMint(mintF.raw);
    if (!r.ok) ev.invalid(mintF, r.problem);
    else {
      mint = r.v;
      mintF.parsed = true;
    }
  }
  if (mint !== null) {
    const ids = mintF.factIds;
    switch (mint.state) {
      case 'NOT_FOUND':
        R.add('MINT_NOT_FOUND', 'mintAccount', 'The Solana RPC evidence shows no account at the intent mint address.', ids);
        break;
      case 'NOT_TOKEN_PROGRAM':
        R.add('ACCOUNT_NOT_A_MINT', 'mintAccount', 'The account is not owned by the SPL Token or Token-2022 program.', ids);
        break;
      case 'NOT_MINT':
        R.add('ACCOUNT_NOT_A_MINT', 'mintAccount', 'The account is owned by a token program but is not a mint.', ids);
        break;
      case 'INVALID_LAYOUT':
        R.add('ACCOUNT_NOT_A_MINT', 'mintAccount', 'The account data does not decode as a mint layout.', ids);
        break;
      case 'UNINITIALIZED':
        R.add('MINT_UNINITIALIZED', 'mintAccount', 'The mint account is not initialized.', ids);
        break;
      case 'MINT': {
        // C5: explainable, context-aware capability assessment (context picks REVIEW vs BLOCK; never ALLOW).
        const capOut = assessCapabilities(mint.extensions, mint.mintAuthority, mint.freezeAuthority, p, issuer, ids);
        capabilities = capOut.capabilities;
        for (const r of capOut.reasons) R.add(r.code, r.code === 'PROVIDER_HONEYPOT_FLAG' ? 'issuerContext' : r.code === 'ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION' ? null : 'mintAccount', r.message, ids, r.extraIds);
        if (mint.mintAuthority !== null && p.mintAuthority === 'REVIEW') {
          R.add('MINT_AUTHORITY_ACTIVE', 'mintAccount', 'A mint authority is set: new supply can still be minted.', ids);
        }
        if (mint.freezeAuthority !== null && p.freezeAuthority === 'REVIEW') {
          R.add('FREEZE_AUTHORITY_ACTIVE', 'mintAccount', 'A freeze authority is set: holder token accounts can be frozen.', ids);
        }
        break;
      }
    }
  }

  // -- supply cross-check ----------------------------------------------------------------------------------------
  if (supplyF.usable) {
    const v = supplyF.raw;
    const s = isPlainObject(v) ? u64(v.supplyRaw) : null;
    if (!isPlainObject(v) || s === null || s === 0n || !isDecimals(v.decimals) || !isSlot(v.slot ?? null)) {
      ev.invalid(supplyF, s === 0n ? 'supply is zero' : 'supply value is malformed (u64 supply, decimals 0..255)');
    } else {
      supplyF.parsed = true;
      if (mint !== null && mint.state === 'MINT') {
        if (s !== mint.supply || v.decimals !== mint.decimals) {
          R.add('SUPPLY_MISMATCH', 'supplyCheck', 'getTokenSupply disagrees with the decoded mint account (supply or decimals).', supplyF.factIds, mintF.factIds);
        }
      } else if (mint !== null) {
        R.add('SUPPLY_MISMATCH', 'supplyCheck', 'getTokenSupply reports a supply for an account the mint check did not decode as a mint.', supplyF.factIds, mintF.factIds);
      }
    }
  }

  // -- top token accounts ----------------------------------------------------------------------------------------
  if (topF.usable) {
    const v = topF.raw;
    const amounts: bigint[] = [];
    let problem: string | null = null;
    if (!isPlainObject(v) || !Array.isArray(v.rawAmounts)) problem = 'top accounts value is malformed';
    else if (v.rawAmounts.length === 0) problem = 'no top token accounts were returned for a mint with nonzero supply';
    else if (v.rawAmounts.length > p.topAccountsSample) problem = `more than ${p.topAccountsSample} top token accounts were returned`;
    else if (typeof v.sampleSize !== 'number' || !Number.isSafeInteger(v.sampleSize) || v.sampleSize < v.rawAmounts.length) problem = 'sample size is inconsistent';
    else if (!isSlot(v.slot ?? null)) problem = 'top accounts slot is malformed';
    else {
      for (const a of v.rawAmounts) {
        const n = u64(a);
        if (n === null) {
          problem = 'a top account amount is not a u64 integer';
          break;
        }
        amounts.push(n);
      }
    }
    if (problem !== null) ev.invalid(topF, problem);
    else {
      topF.parsed = true;
      const topSum = amounts.reduce((x, y) => x + y, 0n);
      if (mint !== null && mint.state === 'MINT') {
        const supply = mint.supply;
        if (amounts.some((a) => a > supply)) {
          ev.invalid(topF, 'a top account holds more than the total supply');
        } else if (topSum > supply) {
          ev.invalid(topF, 'top accounts together hold more than the total supply (share above 1)');
        } else if (topSum === 0n) {
          ev.invalid(topF, 'top accounts hold nothing although supply is nonzero');
        } else {
          const share = Rational.of(topSum, supply);
          ev.metric(measured('topAccountShare', M.topAccountShare.formula, M.topAccountShare.label, share, c.maxShare, [...topF.factIds, ...mintF.factIds]));
          if (share.gt(c.maxShare)) {
            R.add(
              'TOP_ACCOUNT_SHARE_ABOVE_MAXIMUM',
              'topAccounts',
              `The ${amounts.length} largest token accounts (not owners) hold ${show(share)} of supply, above the maximum ${show(c.maxShare)}.`,
              topF.factIds,
              mintF.factIds,
            );
          }
        }
      }
    }
  }

  if (holder !== null) {
    // Holder data may stand in for chain accounts that are unavailable, never for chain accounts that are inconsistent:
    // an INVALID answer (e.g. decimals or amounts that contradict the mint) is a data-integrity signal => REVIEW.
    const topRaw = isPlainObject(e.topAccounts) ? (e.topAccounts as Record<string, unknown>).status : null;
    const topInvalid = !topF.required && (topRaw === 'INVALID' || (topRaw === 'OK' && !topF.parsed));
    if (topInvalid) {
      R.add('REQUIRED_EVIDENCE_INVALID', 'topAccounts', 'Chain top-account evidence is inconsistent with the mint, so holder data cannot replace it.', topF.factIds);
    }
    if (!topF.parsed) {
      R.add('CONCENTRATION_FROM_HOLDERS', 'holderConcentration', `Chain top-20 token accounts were ${topInvalid ? 'inconsistent' : 'unavailable'}; concentration uses CoinGecko top-20 holders data (beta; includes CEX, treasury and pool wallets).`, holder.factIds);
      ev.metric(measured('topAccountShare', '(holders.top_10 + holders.11_20) / 100 (CoinGecko holders data)', 'Supply share held by the top 20 holders (CoinGecko holders data, beta; not token accounts)', holder.share, c.maxShare, holder.factIds));
    }
    if (holder.share.gt(c.maxShare)) {
      R.add('TOP_ACCOUNT_SHARE_ABOVE_MAXIMUM', 'holderConcentration', `The top 20 holders (CoinGecko holders data) hold ${show(holder.share)} of supply, above the maximum ${show(c.maxShare)}.`, holder.factIds);
    }
  }

  // -- pool reserve and exposure ---------------------------------------------------------------------------------
  let poolAddress: string | null = null;
  if (poolF.usable) {
    const v = poolF.raw;
    let reserve: Rational | null = null;
    let problem: string | null = null;
    if (!isPlainObject(v)) problem = 'pool value is malformed';
    else if (!isSolanaAddress(v.address) || !isSolanaAddress(v.counterpartMint)) problem = 'pool or counterpart address is not a Solana address';
    else if (v.counterpartMint === intentMint) problem = 'pool counterpart is the intent mint itself'
    else if (Array.isArray(p.eligibleCounterpartMints) && p.eligibleCounterpartMints.length > 0 && !p.eligibleCounterpartMints.includes(v.counterpartMint as string)) problem = 'pool counterpart is not an eligible counterpart asset under this policy (reported USD reserve could be inflated)';
    else if (v.orientation !== 'BASE' && v.orientation !== 'QUOTE') problem = 'pool orientation is malformed';
    else if (typeof v.candidates !== 'number' || !Number.isSafeInteger(v.candidates) || v.candidates < 0) problem = 'pool candidate count is malformed';
    else {
      reserve = reserveDecimal(v.reserveUsd);
      if (reserve === null) problem = 'reserve is not a finite non-negative decimal within plausibility bounds';
    }
    if (problem !== null || reserve === null) ev.invalid(poolF, problem ?? 'reserve is not a finite non-negative decimal within plausibility bounds');
    else {
      poolF.parsed = true;
      poolAddress = (v as Record<string, unknown>).address as string;
      if (reserve.lt(c.minReserve)) {
        R.add('RESERVE_BELOW_MINIMUM', 'pool', `Reported pool reserve ${show(reserve)} USD is below the policy minimum ${show(c.minReserve)} USD.`, poolF.factIds);
      }
      if (notional !== null) {
        if (reserve.isPositive()) {
          const ratio = notional.div(reserve);
          ev.metric(measured('exposureRatio', M.exposureRatio.formula, M.exposureRatio.label, ratio, c.maxExposure, poolF.factIds));
          if (reserve.gte(c.minReserve) && ratio.gt(c.maxExposure)) {
            R.add(
              'EXPOSURE_ABOVE_MAXIMUM',
              'pool',
              `Notional / reported pool reserve is ${show(ratio)}, above the maximum ${show(c.maxExposure)} (not a price-impact estimate).`,
              poolF.factIds,
            );
          }
        } else if (reserve.gte(c.minReserve)) {
          // Only reachable with a zero minimum: an empty pool has unbounded exposure.
          R.add('EXPOSURE_ABOVE_MAXIMUM', 'pool', 'Reported pool reserve is zero, so exposure is unbounded.', poolF.factIds);
        }
      }
    }
  }

  // -- prices ------------------------------------------------------------------------------------------------------
  let p1: PriceParsed | null = null;
  let p2: PriceParsed | null = null;
  if (p1F.usable) {
    const r = parsePrice(p1F.raw);
    if (typeof r === 'string') ev.invalid(p1F, r);
    else if (poolAddress !== null && r.pool !== poolAddress) ev.invalid(p1F, 'the primary price is not from the selected pool');
    else {
      p1 = r;
      p1F.parsed = true;
    }
  }
  if (p2F.usable) {
    const r = parsePrice(p2F.raw);
    if (typeof r === 'string') ev.invalid(p2F, r);
    else if ((p1 !== null && r.pool === p1.pool) || r.pool === poolAddress) ev.invalid(p2F, 'the secondary price comes from the same pool as the primary price');
    else {
      p2 = r;
      p2F.parsed = true;
    }
  }
  if (p1 !== null && p2 !== null && p1F.observedAtMs !== null && p2F.observedAtMs !== null) {
    const gap = Math.abs(p1F.observedAtMs - p2F.observedAtMs);
    if (gap > c.alignMs) {
      R.add(
        'PRICE_TIMESTAMPS_UNALIGNED',
        'priceSecondary',
        `The two price observations are ${show(secondsOf(gap))} s apart, above the alignment tolerance of ${p.priceAlignmentToleranceSec} s.`,
        p1F.factIds,
        p2F.factIds,
      );
    }
    const div = p1.price.sub(p2.price).abs().div(p1.price.add(p2.price).div(Rational.of(2n)));
    ev.metric(measured('priceDivergence', M.priceDivergence.formula, M.priceDivergence.label, div, c.maxDivergence, [...p1F.factIds, ...p2F.factIds]));
    if (div.gt(c.maxDivergence)) {
      R.add('PRICE_DIVERGENCE_ABOVE_MAXIMUM', 'priceSecondary', `The two pool prices diverge by ${show(div)}, above the maximum ${show(c.maxDivergence)}.`, p1F.factIds, p2F.factIds);
    }
    R.add(
      'SINGLE_PROVIDER_FAMILY',
      'priceSecondary',
      'Both prices are CoinGecko onchain pool observations: two separate observations from one provider family, not independent providers.',
      p1F.factIds,
      p2F.factIds,
    );
  }

  // -- 5-minute return (informational unless it exceeds the maximum) ---------------------------------------------
  if (retF.usable) {
    const v = retF.raw;
    let problem: string | null = null;
    let ret: Rational | null = null;
    const boundPool = poolAddress ?? p1?.pool ?? null;
    if (!isPlainObject(v)) problem = 'return value is malformed';
    else if (!isSolanaAddress(v.pool) || (boundPool !== null && v.pool !== boundPool)) problem = 'the candles are not from the selected pool';
    else {
      const closeNow = priceDecimal(v.closeNow);
      const close5m = priceDecimal(v.close5m);
      const tNow = parseRfc3339(v.tNow);
      const t5m = parseRfc3339(v.t5m);
      if (closeNow === null || close5m === null) problem = 'a close is not a finite positive decimal within plausibility bounds';
      else if (tNow === null || t5m === null) problem = 'a candle timestamp is not RFC 3339';
      else if (tNow - nowMs > c.skewMs || t5m - nowMs > c.skewMs) {
        R.add('TIMESTAMP_IN_FUTURE', 'return5m', `Evidence return5m carries a timestamp more than ${p.maxClockSkewSec} s in the future; the field is treated as invalid.`, retF.factIds);
        problem = 'future-dated candle';
      } else if (Math.abs(tNow - t5m - FIVE_MIN_MS) > c.returnTolMs || nowMs - tNow > c.returnTolMs) {
        problem = `candle timing is outside the ${p.return5mToleranceSec} s tolerance`;
      } else ret = closeNow.div(close5m).sub(Rational.ONE).abs();
    }
    if (ret === null) ev.invalid(retF, problem ?? 'return value is malformed');
    else {
      retF.parsed = true;
      retF.valid = true;
      ev.metric(measured('absReturn5m', M.absReturn5m.formula, M.absReturn5m.label, ret, c.maxReturn, retF.factIds));
      if (ret.gt(c.maxReturn)) {
        R.add('RETURN_5M_ABOVE_MAXIMUM', 'return5m', `The absolute 5-minute return is ${show(ret)}, above the maximum ${show(c.maxReturn)}.`, retF.factIds);
      }
    }
  }

  // -- freshness ---------------------------------------------------------------------------------------------------
  const deadlines: number[] = [nowMs + c.ttlMs];
  if (p1 !== null && p1F.observedAtMs !== null) {
    const age = nowMs - p1F.observedAtMs;
    ev.metric(measured('priceAgeSec', M.priceAgeSec.formula, M.priceAgeSec.label, secondsOf(ev.ageMs(p1F.observedAtMs)), Rational.of(BigInt(p.marketPriceMaxAgeSec)), p1F.factIds));
    if (age > c.priceMaxMs) {
      p1F.stale = true;
      R.add('PRICE_STALE', 'pricePrimary', `The primary trade price is ${show(secondsOf(age))} s old, above the maximum age of ${p.marketPriceMaxAgeSec} s.`, p1F.factIds);
    } else deadlines.push(p1F.observedAtMs + c.priceMaxMs);
  }
  if (p2 !== null && p2F.observedAtMs !== null) {
    // The cross-check price backs the ALLOW too, so it has the same maximum age and bounds the receipt window.
    const age = nowMs - p2F.observedAtMs;
    if (age > c.priceMaxMs) {
      p2F.stale = true;
      R.add('PRICE_STALE', 'priceSecondary', `The secondary (cross-check) trade price is ${show(secondsOf(age))} s old, above the maximum age of ${p.marketPriceMaxAgeSec} s.`, p2F.factIds);
    } else deadlines.push(p2F.observedAtMs + c.priceMaxMs);
  }
  if (poolF.parsed && poolF.fetchedAtMs !== null) {
    const age = nowMs - poolF.fetchedAtMs;
    ev.metric(measured('marketSnapshotAgeSec', M.marketSnapshotAgeSec.formula, M.marketSnapshotAgeSec.label, secondsOf(ev.ageMs(poolF.fetchedAtMs)), Rational.of(BigInt(p.marketSnapshotMaxAgeSec)), poolF.factIds));
    if (age > c.snapshotMaxMs) {
      poolF.stale = true;
      R.add('REQUIRED_EVIDENCE_STALE', 'pool', `The pool market snapshot is ${show(secondsOf(age))} s old, above the maximum age of ${p.marketSnapshotMaxAgeSec} s.`, poolF.factIds);
    } else deadlines.push(poolF.fetchedAtMs + c.snapshotMaxMs);
  }
  const rpcFields = [network, mintF, supplyF, topF].filter((f) => f.parsed && f.fetchedAtMs !== null);
  if (rpcFields.length > 0) {
    let oldest = 0;
    const ids: string[] = [];
    for (const f of rpcFields) {
      const t = f.fetchedAtMs as number;
      const age = nowMs - t;
      oldest = Math.max(oldest, ev.ageMs(t));
      ids.push(...f.factIds);
      if (age > c.rpcMaxMs) {
        f.stale = true;
        if (f.required) R.add('REQUIRED_EVIDENCE_STALE', f.name, `Solana RPC evidence ${f.name} is ${show(secondsOf(age))} s old, above the maximum age of ${p.rpcMaxAgeSec} s.`, f.factIds);
      } else deadlines.push(t + c.rpcMaxMs);
    }
    ev.metric(measured('rpcAgeSec', M.rpcAgeSec.formula, M.rpcAgeSec.label, secondsOf(oldest), Rational.of(BigInt(p.rpcMaxAgeSec)), ids));
  }
  // C2 holder data that stands in for the chain top accounts (chain data not parsed: unavailable or inconsistent, or parsed but
  // stale, which adds no reason of its own while holder data is present) backs the ALLOW like any other required field, so
  // its maximum age bounds the receipt window too (otherwise a receipt could outlive holder data that ages out inside its
  // window). When fresh chain top accounts back the concentration check, they bound the window through the RPC deadline above
  // and the holder data's own age does not.
  if (holder !== null && p.requireTopAccounts && (!topF.parsed || topF.stale)) deadlines.push(holder.validUntilMs);

  // -- validity for coverage ---------------------------------------------------------------------------------------
  for (const f of [mintF, supplyF, topF, poolF, p1F, p2F]) f.valid = f.parsed && !f.stale;
  // Supply and top accounts only count as verified when they were cross-checked against a decoded mint.
  if (mint === null || mint.state !== 'MINT') {
    supplyF.valid = false;
    topF.valid = false;
  }
  network.valid = network.parsed && networkVerified && !network.stale;

  // -- global conditions and challenge findings ---------------------------------------------------------------------
  const conds = Array.isArray(e.conditions) ? (e.conditions as unknown[]) : null;
  if (conds === null) R.add('REQUIRED_EVIDENCE_INVALID', 'conditions', 'Global condition list is malformed.');
  else {
    if (conds.length > MAX_CONDITIONS) R.add('REQUIRED_EVIDENCE_INVALID', 'conditions', `Global condition list has more than ${MAX_CONDITIONS} entries.`);
    for (const x of conds.slice(0, MAX_CONDITIONS)) {
      if (x === 'KILL_SWITCH_ACTIVE') R.add('KILL_SWITCH_ACTIVE', null, 'The operator kill switch is active; SENTINEL issues no ALLOW while it is on.');
      else if (x === 'PROVIDER_ACCESS_ENDED') R.add('PROVIDER_ACCESS_ENDED', null, 'Provider data access has ended; evidence cannot be refreshed.');
      else if (x === 'PROVIDER_DEGRADED') R.add('PROVIDER_DEGRADED', null, 'A data provider is degraded; evidence completeness is not assured.');
      else R.add('REQUIRED_EVIDENCE_INVALID', 'conditions', 'Global condition list contains an unknown condition.');
    }
  }
  const findings = Array.isArray(e.findings) ? (e.findings as unknown[]) : null;
  if (findings === null) R.add('REQUIRED_EVIDENCE_INVALID', 'findings', 'Challenge finding list is malformed.');
  else {
    if (findings.length > MAX_FINDINGS) R.add('REQUIRED_EVIDENCE_INVALID', 'findings', `Challenge finding list has more than ${MAX_FINDINGS} entries.`);
    for (const raw of findings.slice(0, MAX_FINDINGS)) {
      const f = isPlainObject(raw) ? (raw as Partial<ChallengeFinding>) : {};
      const ids = Array.isArray(f.factIds) ? f.factIds.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 200).slice(0, MAX_FACT_IDS) : [];
      R.add('CHALLENGE_DISCREPANCY', null, `Optional read tool ${sanitizeToolName(f.tool)} reported a discrepancy with the mandatory evidence.`, ids);
    }
  }

  // -- decision, expiry, coverage -------------------------------------------------------------------------------------
  let decision: PolicyResult['decision'] = R.has('BLOCK') ? 'BLOCK' : R.has('REVIEW') ? 'REVIEW' : 'ALLOW';
  let expiresAtMs = nowMs + c.ttlMs;
  if (decision === 'ALLOW') {
    const min = Math.min(...deadlines);
    if (min <= nowMs) {
      R.add('RECEIPT_WINDOW_CLOSED', null, 'Evidence reaches its maximum age at evaluation time, so no ALLOW receipt window remains.');
      decision = 'REVIEW';
    } else expiresAtMs = min;
  }

  const requiredFields = [network, mintF, supplyF, topF, poolF, p1F, p2F].filter((f) => f.required);
  // When holder data satisfies the concentration requirement, it occupies the concentration slot in coverage.
  const holderSlot = holder !== null && p.requireTopAccounts ? 1 : 0;
  const coverage = { valid: requiredFields.filter((f) => f.valid).length + holderSlot, required: requiredFields.length + holderSlot };
  const metrics = METRIC_ORDER.map((n) => ev.metrics.get(n) ?? unavailable(n, M[n].formula, M[n].label, thresholdFor(n, p)));

  return { decision, reasons: R.sorted(), coverage, metrics, capabilities, evaluatedAt, expiresAt: toRfc3339(expiresAtMs) };
}

function thresholdFor(n: DerivedMetric['name'], p: PolicyConfig): string {
  switch (n) {
    case 'exposureRatio':
      return displayRational(parseDecimal(p.maxExposureRatio)).value;
    case 'priceDivergence':
      return displayRational(parseDecimal(p.maxPriceDivergence)).value;
    case 'absReturn5m':
      return displayRational(parseDecimal(p.maxAbsReturn5m)).value;
    case 'topAccountShare':
      return displayRational(parseDecimal(p.maxTopAccountShare)).value;
    case 'priceAgeSec':
      return String(p.marketPriceMaxAgeSec);
    case 'marketSnapshotAgeSec':
      return String(p.marketSnapshotMaxAgeSec);
    case 'rpcAgeSec':
      return String(p.rpcMaxAgeSec);
  }
}
