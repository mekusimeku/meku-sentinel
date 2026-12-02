/**
 * Optional read-only tools the planner may select. Typed args only; a pool arg must be one of bundle.pools.
 * Tools never change decisions directly: they add context facts and downgrade-only ChallengeFindings whose
 * summaries are generated here (never model text). Unknown tools/args throw EvidenceToolError.
 * Tool fact ids: `ev:tool.<tool>.<n>` (no-arg tools) and `ev:tool.<tool>.pool<rank>.<n>` (pool tools), where rank is
 * the 1-based position in bundle.pools; ids are deterministic per (tool, args).
 */
import {
  parseDecimal,
  parseRfc3339,
  Rational,
  toRfc3339,
  type ChallengeFinding,
  type FactStatus,
  type NormalizedFact,
  type ProviderCallRecord,
} from '@sentinel/contracts';
import {
  CG_ROUTES,
  cgOhlcvUrl,
  cgTokenInfoUrl,
  cgTradesUrl,
  normalizeOhlcvCandles,
  normalizeTokenInfo,
  normalizeTradesResponse,
  type CgAuthorityFlag,
} from './coingecko';
import { buildContext, cgGet } from './context';
import { FACT_IDS, GECKOTERMINAL_POOL_URL, GECKOTERMINAL_TOKEN_URL, makeFact, type FactInput } from './facts';
import { shortAddress } from './text';
import type { EvidenceBundle, EvidenceDeps, PoolCandidate, ToolRunResult, ToolSpec } from './types';

export const POOL_PRICE_MAX_DIVERGENCE = '0.05';
export const POOL_PRICE_MAX_GAP_SEC = 60;
export const OHLCV_HOURLY_LIMIT = 24;

export const OPTIONAL_TOOLS: readonly ToolSpec[] = Object.freeze([
  Object.freeze({
    name: 'cg_token_info_crosscheck',
    description: 'Compare CoinGecko token info (mint and freeze authority flags) with the chain-decoded mint account; adds holder distribution context.',
    args: Object.freeze({}),
    costUnits: 1,
  }),
  Object.freeze({
    name: 'pool_price_crosscheck',
    description: 'Fetch the newest trade of another eligible pool (not the primary) and compare its price and timestamp with the primary price.',
    args: Object.freeze({ pool: Object.freeze({ type: 'pool' as const }) }),
    costUnits: 1,
  }),
  Object.freeze({
    name: 'ohlcv_context_1h',
    description: 'Hourly OHLCV (last 24 candles) for an eligible pool, as context only.',
    args: Object.freeze({ pool: Object.freeze({ type: 'pool' as const }) }),
    costUnits: 1,
  }),
  Object.freeze({
    name: 'pool_activity_context',
    description: 'Buy/sell counts and USD volume (5 minutes, 1 hour) for an eligible pool from the already-fetched snapshot; no network call.',
    args: Object.freeze({ pool: Object.freeze({ type: 'pool' as const }) }),
    costUnits: 0,
  }),
]) as readonly ToolSpec[];

export type EvidenceToolErrorCode = 'UNKNOWN_TOOL' | 'BAD_ARGS';

export class EvidenceToolError extends Error {
  readonly code: EvidenceToolErrorCode;
  constructor(code: EvidenceToolErrorCode, message: string) {
    super(message);
    this.name = 'EvidenceToolError';
    this.code = code;
  }
}

function isReplayBundle(b: EvidenceBundle): boolean {
  return b.facts.length > 0 && b.facts.every((f) => f.source === 'REPLAY_FIXTURE');
}

function validateArgs(spec: ToolSpec, bundle: EvidenceBundle, args: Record<string, string>): { pool: PoolCandidate | null; rank: number } {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new EvidenceToolError('BAD_ARGS', 'args must be an object');
  const keys = Object.keys(args);
  const allowed = Object.keys(spec.args);
  for (const k of keys) if (!allowed.includes(k)) throw new EvidenceToolError('BAD_ARGS', `unexpected argument for ${spec.name}`);
  for (const k of allowed) if (!Object.hasOwn(args, k)) throw new EvidenceToolError('BAD_ARGS', `missing argument for ${spec.name}`);
  let pool: PoolCandidate | null = null;
  let rank = 0;
  for (const [k, def] of Object.entries(spec.args)) {
    const v = args[k];
    if (typeof v !== 'string' || v.length > 64) throw new EvidenceToolError('BAD_ARGS', `argument ${k} must be a string`);
    if (def.type === 'enum' && !(def.values ?? []).includes(v)) throw new EvidenceToolError('BAD_ARGS', `argument ${k} not in enum`);
    if (def.type === 'pool') {
      const idx = bundle.pools.findIndex((p) => p.address === v);
      if (idx < 0) throw new EvidenceToolError('BAD_ARGS', 'pool must be one of the eligible pools of this assessment');
      pool = bundle.pools[idx] as PoolCandidate;
      rank = idx + 1;
    }
  }
  return { pool, rank };
}

class ToolFacts {
  readonly facts: NormalizedFact[] = [];
  private n = 0;
  constructor(private readonly prefix: string) {}
  async add(f: Omit<FactInput, 'id'>): Promise<string> {
    this.n++;
    const id = `${this.prefix}.${this.n}`;
    this.facts.push(await makeFact({ ...f, id }));
    return id;
  }
}

function divergence(a: Rational, b: Rational): Rational {
  return a.sub(b).abs().div(a.add(b).div(Rational.of(2n)));
}

function displayRatio(r: Rational): { text: string; approximate: boolean } {
  const exact = r.toExactDecimal();
  if (exact !== null && exact.length <= 40) return { text: r.toString(), approximate: false };
  return { text: r.toFixed(12, 'halfEven'), approximate: true };
}

/** Percentage with up to 4 decimals (trailing zeros trimmed), for server-generated summaries only. */
function percent(r: Rational): string {
  const s = r.mul(Rational.of(100n)).toFixed(4, 'halfEven').replace(/0+$/, '').replace(/\.$/, '');
  return `${s}%`;
}

function flagText(f: CgAuthorityFlag): string {
  return f.kind === 'NONE' ? 'NONE' : f.kind === 'PRESENT' ? 'PRESENT' : 'UNKNOWN';
}

type Compare = 'MATCH' | 'MISMATCH' | 'NOT_COMPARABLE';
function compareAuthority(cg: CgAuthorityFlag, chain: string | null): Compare {
  if (cg.kind === 'UNKNOWN') return 'NOT_COMPARABLE';
  if (cg.kind === 'NONE') return chain === null ? 'MATCH' : 'MISMATCH';
  if (chain === null) return 'MISMATCH';
  return cg.address === null || cg.address === chain ? 'MATCH' : 'MISMATCH';
}

async function tokenInfoCrosscheck(deps: EvidenceDeps, bundle: EvidenceBundle): Promise<ToolRunResult> {
  const tool = 'cg_token_info_crosscheck';
  const ctx = buildContext(deps);
  const calls: ProviderCallRecord[] = [];
  const tf = new ToolFacts(`ev:tool.${tool}`);
  const mint = bundle.mint;
  const url = ctx.cgBase === null ? null : cgTokenInfoUrl(ctx.cgBase, mint);
  const r = await cgGet(ctx, CG_ROUTES.tokenInfo, url, calls);
  const fetchedAt = ctx.iso(r.fetchedAtMs);
  const base = { source: 'CG_REST' as const, route: CG_ROUTES.tokenInfo, mint, fetchedAt, provenanceUrl: GECKOTERMINAL_TOKEN_URL(mint) };
  const n = r.ok ? normalizeTokenInfo(r.data, mint) : null;
  if (!r.ok || n === null || !n.ok) {
    const status: FactStatus = !r.ok ? r.status : n && !n.ok ? n.status : 'ERROR';
    const note = !r.ok ? r.note : n && !n.ok ? n.note : 'unavailable';
    await tf.add({ ...base, metric: 'cg_mint_authority_flag', value: null, unit: 'NONE', status, limitations: [note] });
    return { facts: tf.facts, findings: [], calls, summary: { outcome: status, mintAuthority: 'NOT_COMPARABLE', freezeAuthority: 'NOT_COMPARABLE' } };
  }
  const info = n.value;
  const mintFlagId = await tf.add({ ...base, metric: 'cg_mint_authority_flag', value: { type: 'enum', value: flagText(info.mintAuthority) }, unit: 'NONE', status: 'OK', limitations: ['provider-reported flag; the chain-decoded mint account is authoritative'] });
  const freezeFlagId = await tf.add({ ...base, metric: 'cg_freeze_authority_flag', value: { type: 'enum', value: flagText(info.freezeAuthority) }, unit: 'NONE', status: 'OK', limitations: ['provider-reported flag; the chain-decoded mint account is authoritative'] });
  if (info.holdersCount !== null) {
    await tf.add({ ...base, metric: 'cg_holders_count', value: { type: 'integer', value: info.holdersCount }, unit: 'COUNT', observedAt: info.holdersUpdatedAt, status: 'OK', limitations: ['context only'] });
  }
  for (const d of info.distribution) {
    await tf.add({ ...base, metric: `cg_holders_pct_${d.bucket}`, value: { type: 'decimal', value: d.pct }, unit: 'NONE', observedAt: info.holdersUpdatedAt, status: 'OK', limitations: ['percentage of supply held by the holder bucket; context only'] });
  }

  const ma = bundle.evidence.mintAccount;
  const chain = ma.status === 'OK' && ma.value !== null && ma.value.state === 'MINT' ? ma.value : null;
  const findings: ChallengeFinding[] = [];
  let mintCmp: Compare = 'NOT_COMPARABLE';
  let freezeCmp: Compare = 'NOT_COMPARABLE';
  if (chain !== null) {
    mintCmp = compareAuthority(info.mintAuthority, chain.mintAuthority);
    freezeCmp = compareAuthority(info.freezeAuthority, chain.freezeAuthority);
    const describe = (label: string, cg: CgAuthorityFlag, onChain: string | null): string =>
      `CoinGecko token info reports the ${label} authority as ${cg.kind === 'NONE' ? 'absent' : 'present'}, but the chain-decoded mint account shows it ${onChain === null ? 'absent' : 'present'}${cg.kind === 'PRESENT' && cg.address !== null && onChain !== null ? ' with a different address' : ''}.`;
    if (mintCmp === 'MISMATCH') findings.push({ code: 'CHALLENGE_DISCREPANCY', tool, factIds: [mintFlagId, FACT_IDS.mintAuthority], summary: describe('mint', info.mintAuthority, chain.mintAuthority) });
    if (freezeCmp === 'MISMATCH') findings.push({ code: 'CHALLENGE_DISCREPANCY', tool, factIds: [freezeFlagId, FACT_IDS.freezeAuthority], summary: describe('freeze', info.freezeAuthority, chain.freezeAuthority) });
  }
  return { facts: tf.facts, findings, calls, summary: { outcome: 'OK', mintAuthority: mintCmp, freezeAuthority: freezeCmp } };
}

async function poolPriceCrosscheck(deps: EvidenceDeps, bundle: EvidenceBundle, pool: PoolCandidate, rank: number): Promise<ToolRunResult> {
  const tool = 'pool_price_crosscheck';
  const ctx = buildContext(deps);
  const calls: ProviderCallRecord[] = [];
  const tf = new ToolFacts(`ev:tool.${tool}.pool${rank}`);
  const url = ctx.cgBase === null ? null : cgTradesUrl(ctx.cgBase, pool.address);
  const r = await cgGet(ctx, CG_ROUTES.trades, url, calls);
  const fetchedAt = ctx.iso(r.fetchedAtMs);
  const base = { source: 'CG_REST' as const, route: CG_ROUTES.trades, mint: bundle.mint, pool: pool.address, fetchedAt, provenanceUrl: GECKOTERMINAL_POOL_URL(pool.address) };
  const n = r.ok ? normalizeTradesResponse(r.data, bundle.mint, pool) : null;
  if (!r.ok || n === null || !n.ok || n.value === null) {
    const status: FactStatus = !r.ok ? r.status : n && !n.ok ? n.status : 'MISSING';
    const note = !r.ok ? r.note : n && !n.ok ? n.note : 'no non-anomalous trade of the intent mint in this pool';
    await tf.add({ ...base, metric: 'price_usd_crosscheck', value: null, unit: 'USD_PER_TOKEN', status, limitations: [note] });
    return { facts: tf.facts, findings: [], calls, summary: { outcome: status, comparison: 'NOT_COMPARABLE' } };
  }
  const t = n.value;
  const observedAt = ctx.iso(t.observedAtMs);
  const priceId = await tf.add({ ...base, metric: 'price_usd_crosscheck', value: { type: 'decimal', value: t.priceUsd }, unit: 'USD_PER_TOKEN', observedAt, status: 'OK', limitations: ['newest non-anomalous trade of the intent mint in this pool'] });
  const primary = bundle.evidence.pricePrimary;
  if (primary.status !== 'OK' || primary.value === null || primary.observedAt === null) {
    return { facts: tf.facts, findings: [], calls, summary: { outcome: 'OK', comparison: 'NOT_COMPARABLE', priceUsd: t.priceUsd } };
  }
  const a = parseDecimal(primary.value.priceUsd);
  const b = parseDecimal(t.priceUsd);
  const div = divergence(a, b);
  const shown = displayRatio(div);
  const primaryMs = parseRfc3339(primary.observedAt) ?? t.observedAtMs;
  const gapSec = Math.floor(Math.abs(primaryMs - t.observedAtMs) / 1000);
  const divId = await tf.add({
    source: 'DERIVED',
    route: 'derived:pool_price_crosscheck',
    mint: bundle.mint,
    pool: pool.address,
    fetchedAt: ctx.iso(),
    metric: 'price_divergence_vs_primary',
    value: { type: 'decimal', value: shown.text },
    unit: 'RATIO',
    status: 'OK',
    limitations: shown.approximate ? ['|a-b| / ((a+b)/2); display rounded to 12 dp (comparison done exactly)'] : ['|a-b| / ((a+b)/2)'],
  });
  const gapId = await tf.add({ source: 'DERIVED', route: 'derived:pool_price_crosscheck', mint: bundle.mint, pool: pool.address, fetchedAt: ctx.iso(), metric: 'trade_time_gap_vs_primary', value: { type: 'integer', value: gapSec }, unit: 'SECONDS', status: 'OK' });
  const findings: ChallengeFinding[] = [];
  const tooFar = div.gt(parseDecimal(POOL_PRICE_MAX_DIVERGENCE));
  const tooApart = gapSec > POOL_PRICE_MAX_GAP_SEC;
  if (tooFar || tooApart) {
    const parts: string[] = [];
    if (tooFar) parts.push(`its newest trade price diverges from the primary price by ${percent(div)} (limit ${percent(parseDecimal(POOL_PRICE_MAX_DIVERGENCE))})`);
    if (tooApart) parts.push(`the two trades are ${gapSec} s apart (limit ${POOL_PRICE_MAX_GAP_SEC} s)`);
    findings.push({
      code: 'CHALLENGE_DISCREPANCY',
      tool,
      factIds: [priceId, divId, gapId, FACT_IDS.pricePrimary],
      summary: `Cross-check pool ${shortAddress(pool.address)}: ${parts.join('; ')}.`,
    });
  }
  return {
    facts: tf.facts,
    findings,
    calls,
    summary: { outcome: 'OK', comparison: findings.length ? 'DISCREPANCY' : 'CONSISTENT', priceUsd: t.priceUsd, divergence: shown.text, gapSec: String(gapSec) },
  };
}

async function ohlcvContext(deps: EvidenceDeps, bundle: EvidenceBundle, pool: PoolCandidate, rank: number): Promise<ToolRunResult> {
  const tool = 'ohlcv_context_1h';
  const ctx = buildContext(deps);
  const calls: ProviderCallRecord[] = [];
  const tf = new ToolFacts(`ev:tool.${tool}.pool${rank}`);
  const side = pool.orientation === 'BASE' ? 'base' : 'quote';
  const url = ctx.cgBase === null ? null : cgOhlcvUrl(ctx.cgBase, pool.address, 'hour', side, OHLCV_HOURLY_LIMIT);
  const r = await cgGet(ctx, CG_ROUTES.ohlcvHour, url, calls, true);
  const fetchedAt = ctx.iso(r.fetchedAtMs);
  const base = { source: 'CG_REST' as const, route: CG_ROUTES.ohlcvHour, mint: bundle.mint, pool: pool.address, fetchedAt, provenanceUrl: GECKOTERMINAL_POOL_URL(pool.address) };
  const n = r.ok ? normalizeOhlcvCandles(r.data, bundle.mint, pool) : null;
  if (!r.ok || n === null || !n.ok || n.value.length === 0) {
    const status: FactStatus = !r.ok ? r.status : n && !n.ok ? n.status : 'MISSING';
    const note = !r.ok ? r.note : n && !n.ok ? n.note : 'no hourly candles returned';
    await tf.add({ ...base, metric: 'ohlcv_1h_close_latest', value: null, unit: 'USD_PER_TOKEN', status, limitations: [note] });
    return { facts: tf.facts, findings: [], calls, summary: { outcome: status } };
  }
  const candles = n.value;
  const latest = candles[0] as (typeof candles)[number];
  let hi = latest.high;
  let lo = latest.low;
  for (const c of candles) {
    if (c.high.gt(hi)) hi = c.high;
    if (c.low.lt(lo)) lo = c.low;
  }
  const latestAt = ctx.iso(latest.t * 1000);
  const oldestAt = ctx.iso((candles[candles.length - 1] as (typeof candles)[number]).t * 1000);
  const lim = ['context only; hourly candles exist only for hours with trades'];
  await tf.add({ ...base, metric: 'ohlcv_1h_close_latest', value: { type: 'decimal', value: latest.closeText }, unit: 'USD_PER_TOKEN', observedAt: latestAt, status: 'OK', limitations: lim });
  await tf.add({ ...base, metric: 'ohlcv_1h_high', value: { type: 'decimal', value: hi.toString() }, unit: 'USD_PER_TOKEN', observedAt: latestAt, status: 'OK', limitations: [...lim, `window starts ${oldestAt}`] });
  await tf.add({ ...base, metric: 'ohlcv_1h_low', value: { type: 'decimal', value: lo.toString() }, unit: 'USD_PER_TOKEN', observedAt: latestAt, status: 'OK', limitations: [...lim, `window starts ${oldestAt}`] });
  await tf.add({ ...base, metric: 'ohlcv_1h_candles', value: { type: 'integer', value: candles.length }, unit: 'COUNT', observedAt: latestAt, status: 'OK', limitations: lim });
  return { facts: tf.facts, findings: [], calls, summary: { outcome: 'OK', candles: String(candles.length), closeLatest: latest.closeText, high: hi.toString(), low: lo.toString() } };
}

async function poolActivity(deps: EvidenceDeps, bundle: EvidenceBundle, pool: PoolCandidate, rank: number): Promise<ToolRunResult> {
  const tool = 'pool_activity_context';
  const tf = new ToolFacts(`ev:tool.${tool}.pool${rank}`);
  const replay = isReplayBundle(bundle);
  const fetchedAt = bundle.evidence.pool.fetchedAt ?? toRfc3339(deps.clock.now());
  const base = {
    source: replay ? ('REPLAY_FIXTURE' as const) : ('CG_REST' as const),
    route: replay ? 'replay://fixture/pool_activity' : CG_ROUTES.token,
    mint: bundle.mint,
    pool: pool.address,
    fetchedAt,
    provenanceUrl: replay ? null : GECKOTERMINAL_POOL_URL(pool.address),
  };
  const a = pool.activity;
  const lim = ['provider pool snapshot counters; context only'];
  const summary: Record<string, string> = { outcome: a ? 'OK' : 'MISSING' };
  const ints: Array<[string, number | null | undefined, string]> = [
    ['pool_buys_m5', a?.buysM5, 'buysM5'],
    ['pool_sells_m5', a?.sellsM5, 'sellsM5'],
    ['pool_buys_h1', a?.buysH1, 'buysH1'],
    ['pool_sells_h1', a?.sellsH1, 'sellsH1'],
  ];
  for (const [metric, v, key] of ints) {
    const ok = typeof v === 'number';
    await tf.add({ ...base, metric, value: ok ? { type: 'integer', value: v } : null, unit: 'COUNT', status: ok ? 'OK' : 'MISSING', limitations: lim });
    if (ok) summary[key] = String(v);
  }
  const decs: Array<[string, string | null | undefined, string]> = [
    ['pool_volume_usd_m5', a?.volumeUsdM5, 'volumeUsdM5'],
    ['pool_volume_usd_h1', a?.volumeUsdH1, 'volumeUsdH1'],
  ];
  for (const [metric, v, key] of decs) {
    const ok = typeof v === 'string';
    await tf.add({ ...base, metric, value: ok ? { type: 'decimal', value: v } : null, unit: 'USD', status: ok ? 'OK' : 'MISSING', limitations: lim });
    if (ok) summary[key] = v;
  }
  return { facts: tf.facts, findings: [], calls: [], summary };
}

export async function runOptionalTool(deps: EvidenceDeps, bundle: EvidenceBundle, tool: string, args: Record<string, string>): Promise<ToolRunResult> {
  const spec = OPTIONAL_TOOLS.find((t) => t.name === tool);
  if (!spec) throw new EvidenceToolError('UNKNOWN_TOOL', 'unknown tool');
  const { pool, rank } = validateArgs(spec, bundle, args);
  if (spec.name === 'pool_price_crosscheck' && pool !== null && bundle.evidence.pool.value?.address === pool.address) {
    throw new EvidenceToolError('BAD_ARGS', 'pool_price_crosscheck requires a pool other than the primary pool');
  }
  if (spec.name === 'pool_activity_context') return poolActivity(deps, bundle, pool as PoolCandidate, rank);
  if (isReplayBundle(bundle)) {
    // Replay/Challenge Lab bundles use synthetic mints: never send them to live providers.
    return { facts: [], findings: [], calls: [], summary: { outcome: 'SKIPPED', reason: 'network tools are disabled for replay fixtures' } };
  }
  switch (spec.name) {
    case 'cg_token_info_crosscheck':
      return tokenInfoCrosscheck(deps, bundle);
    case 'pool_price_crosscheck':
      return poolPriceCrosscheck(deps, bundle, pool as PoolCandidate, rank);
    case 'ohlcv_context_1h':
      return ohlcvContext(deps, bundle, pool as PoolCandidate, rank);
    default:
      throw new EvidenceToolError('UNKNOWN_TOOL', 'unknown tool');
  }
}
