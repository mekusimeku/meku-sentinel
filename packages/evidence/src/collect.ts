/**
 * Mandatory evidence collection. Provider failures never throw: they become field statuses with notes plus
 * ProviderCallRecords. Staleness is NOT judged here (policy compares observedAt/fetchedAt with its limits).
 *
 * Order: Solana RPC (genesis, account, supply, largest) starts immediately and runs concurrently with the
 * CoinGecko token+top_pools lookup; once a pool is selected (pools.ts: recognized counterpart, traded in the last hour,
 * greatest reserve), trades(primary), trades(secondary) and OHLCV(primary) run in parallel.
 * An optional overall deadline (EvidenceDeps.limits.collectionBudgetMs) bounds the whole collection.
 */
import {
  isSolanaAddress,
  parseProviderDecimal,
  type EvidenceField,
  type HolderConcentrationInput,
  type IssuerContextInput,
  type FactStatus,
  type MintAccountInfo,
  type PolicyConfig,
  type PolicyEvidence,
  type PoolSelection,
  type PricePoint,
  type ProviderCallRecord,
  type Return5mInput,
  type TopAccountsInput,
} from '@sentinel/contracts';
import {
  CG_ROUTES,
  cgOhlcvUrl,
  cgTokenInfoUrl,
  cgTokenUrl,
  cgTradesUrl,
  normalizeTokenInfo,
  normalizeOhlcvCandles,
  normalizeTokenResponse,
  normalizeTradesResponse,
  OHLCV_MINUTE_LIMIT,
  selectReturn5m,
  type Return5mSelection,
  type TokenSnapshot,
  type TradeObservation,
} from './coingecko';
import { describeExcluded, planPools, type PoolPlan } from './pools';
import { buildContext, cgGet, type CgGetResult, type EvidenceContext } from './context';
import {
  EXPLORER_ADDRESS_URL,
  evidenceField,
  FACT_IDS,
  FactSet,
  GECKOTERMINAL_POOL_URL,
  GECKOTERMINAL_TOKEN_URL,
  topAccountFactId,
} from './facts';
import {
  normalizeAccountInfo,
  normalizeGenesis,
  normalizeLargestAccounts,
  normalizeTokenSupply,
  normalizeParsedMintSupply,
  RPC_SUPPLY_FALLBACK_ROUTE,
  RPC_COMMITMENT,
  RPC_ROUTES,
  rpcCall,
  type LargestAccounts,
  type RpcCallResult,
  type RpcNormalized,
} from './solana';
import type { EvidenceBundle, EvidenceDeps, PoolCandidate } from './types';

type BadStatus = Exclude<FactStatus, 'OK' | 'STALE'>;
type Outcome<T> = { ok: true; value: T; fetchedAtMs: number } | { ok: false; status: BadStatus; note: string; fetchedAtMs: number | null };

const RESERVE_LIMITATION = 'provider-reported total pool reserve in USD; not executable depth';

function fromCg<T>(r: CgGetResult, normalize: (data: unknown) => { ok: true; value: T } | { ok: false; status: 'INVALID' | 'MISSING'; note: string }): Outcome<T> {
  if (!r.ok) return r;
  const n = normalize(r.data);
  return n.ok ? { ok: true, value: n.value, fetchedAtMs: r.fetchedAtMs } : { ok: false, status: n.status, note: n.note, fetchedAtMs: r.fetchedAtMs };
}

function fromRpc<T>(r: RpcCallResult, normalize: (result: unknown) => RpcNormalized<T>): Outcome<T> {
  if (!r.ok) return { ok: false, status: r.status, note: r.note, fetchedAtMs: r.fetchedAtMs };
  const n = normalize(r.result);
  return n.ok ? { ok: true, value: n.value, fetchedAtMs: r.fetchedAtMs } : { ok: false, status: n.status, note: n.note, fetchedAtMs: r.fetchedAtMs };
}

interface RpcOutcomes {
  genesis: Outcome<{ genesisHash: string; matchesMainnet: boolean }>;
  account: Outcome<MintAccountInfo>;
  supply: Outcome<{ supplyRaw: string; decimals: number; slot: string | null }>;
  largest: Outcome<LargestAccounts>;
  supplyViaParsed?: boolean;
}

/** Cooldown after a fallback RPC endpoint refuses getGenesisHash with HTTP 403 or 429 (stops repeated fallback thrashing). */
export const RPC_FALLBACK_COOLDOWN_MS = 5 * 60_000;

function rpcRefusalStatus(r: RpcCallResult | null | undefined): 403 | 429 | null {
  if (!r || r.ok || r.transport?.outcome !== 'HTTP_ERROR') return null;
  return r.transport.httpStatus === 403 || r.transport.httpStatus === 429 ? r.transport.httpStatus : null;
}

async function collectRpc(ctx: EvidenceContext, mint: string, calls: ProviderCallRecord[]): Promise<RpcOutcomes> {
  if (ctx.rpcUrl === null) {
    const refused = { ok: false as const, status: 'ERROR' as const, note: 'refused: Solana RPC URL must be an https URL without credentials', fetchedAtMs: null };
    return { genesis: refused, account: refused, supply: refused, largest: refused };
  }
  const cfg = { commitment: RPC_COMMITMENT };
  const urls = ctx.rpcUrls.length ? ctx.rpcUrls : [ctx.rpcUrl];
  if (urls.length === 1) {
    const url = urls[0]!;
    const [g, a, s, l] = await Promise.all([
      rpcCall(ctx.env, url, 'getGenesisHash', [], 1, ctx.rpcMaxBody, calls, { coreHealthOnRefusal: true }),
      rpcCall(ctx.env, url, 'getAccountInfo', [mint, { encoding: 'base64', commitment: RPC_COMMITMENT }], 2, ctx.rpcMaxBody, calls, { coreHealthOnRefusal: true }),
      rpcCall(ctx.env, url, 'getTokenSupply', [mint, cfg], 3, ctx.rpcMaxBody, calls, { coreHealthOnRefusal: true }),
      rpcCall(ctx.env, url, 'getTokenLargestAccounts', [mint, cfg], 4, ctx.rpcMaxBody, calls),
    ]);
    return { genesis: fromRpc(g, normalizeGenesis), account: fromRpc(a, normalizeAccountInfo), supply: fromRpc(s, normalizeTokenSupply), largest: fromRpc(l, normalizeLargestAccounts) };
  }
  // Ordered, per-method failover across endpoints that PROVED mainnet (getGenesisHash) in this collection. Free public RPCs
  // often answer genesis but refuse data methods from serverless egress (403/429), so each method tries the next proven
  // endpoint. An endpoint that cannot prove mainnet is never used for mint data (no devnet / unknown-network fallback).
  const proven = new Map<string, { promise: Promise<boolean>; core: boolean }>();
  const cooldown = ctx.rpcFallbackCooldown;
  const isCooledDown = (idx: number, url: string): boolean => {
    if (idx === 0 || !cooldown) return false;
    const until = cooldown.get(url);
    return until !== undefined && ctx.env.clock.now() < until;
  };
  const hasLaterEndpoint = (idx: number): boolean => {
    for (let j = idx + 1; j < urls.length; j++) {
      if (!isCooledDown(j, urls[j]!)) return true;
    }
    return false;
  };
  let genesis: Outcome<{ genesisHash: string; matchesMainnet: boolean }> | null = null;
  const runProve = (url: string, idx: number, heavyOnly: boolean, ignoreCooldown: boolean): Promise<boolean> => {
    if (!ignoreCooldown && isCooledDown(idx, url)) return Promise.resolve(false);
    // Proving an endpoint must not stall the chain: with another non-cooled-down endpoint configured, a 429 or slow answer
    // fails fast. When all fallbacks are cooled down, primary gets normal 429 retries (failoverAvailable: false).
    // When a fallback endpoint is proved only for heavy getTokenLargestAccounts, its failures do not trip the circuit or
    // degrade core RPC health while the primary is healthy.
    const exempt = idx > 0 && heavyOnly;
    const laterAvailable = hasLaterEndpoint(idx);
    return rpcCall(ctx.env, url, 'getGenesisHash', [], 1, ctx.rpcMaxBody, calls, {
      failoverAvailable: laterAvailable,
      ...(exempt ? { circuitExempt: true, healthExempt: true } : {}),
      coreHealthOnRefusal: !heavyOnly && !laterAvailable,
    }).then((r) => {
      const ref = rpcRefusalStatus(r);
      if (ref !== null && idx > 0 && cooldown) {
        if (cooldown.size >= 32 && !cooldown.has(url)) {
          const oldest = cooldown.keys().next().value;
          if (oldest !== undefined) cooldown.delete(oldest);
        }
        cooldown.set(url, ctx.env.clock.now() + RPC_FALLBACK_COOLDOWN_MS);
      }
      const g = fromRpc(r, normalizeGenesis);
      const ok = g.ok && g.value.matchesMainnet;
      if (ok && cooldown) cooldown.delete(url);
      if (ok || genesis === null || !genesis.ok) genesis = g;
      return ok;
    });
  };
  const prove = (url: string, heavyOnly: boolean): Promise<boolean> => {
    const idx = urls.indexOf(url);
    const existing = proven.get(url);
    if (existing) {
      if (heavyOnly || existing.core) return existing.promise;
      // Do not let an exempt heavyOnly=true failure satisfy a core caller: reuse a positive mainnet proof,
      // otherwise run a real core probe so core health and circuits are updated honestly.
      const upgraded = existing.promise.then((ok) => (ok ? true : runProve(url, idx, false, true)));
      proven.set(url, { promise: upgraded, core: true });
      return upgraded;
    }
    const promise = runProve(url, idx, heavyOnly, false);
    proven.set(url, { promise, core: !heavyOnly });
    return promise;
  };
  const withFailover = async (method: 'getAccountInfo' | 'getTokenSupply' | 'getTokenLargestAccounts', params: unknown[], id: number, routeVariant?: 'jsonParsed'): Promise<RpcCallResult | null> => {
    let last: RpcCallResult | null = null;
    let rateLimited: string | null = null;
    const heavyOnly = method === 'getTokenLargestAccounts';
    for (const [i, url] of urls.entries()) {
      if (!(await prove(url, heavyOnly))) continue;
      // Fail fast (no 429 retry, short attempt) only while a later non-cooled-down endpoint can still be tried.
      const failoverAvailable = hasLaterEndpoint(i);
      const r = await rpcCall(ctx.env, url, method, params, id, ctx.rpcMaxBody, calls, {
        failoverAvailable,
        routeVariant,
        coreHealthOnRefusal: !heavyOnly && !failoverAvailable,
      });
      if (r.ok) return r;
      last = r;
      if (failoverAvailable && rateLimited === null && r.transport?.httpStatus === 429) rateLimited = url;
    }
    // Every later endpoint failed or never proved mainnet, so the fail-fast 429 above gave the read away for nothing (seen on
    // hosted, 2026-12-03: the only proven public endpoint answered the jsonParsed read, then 429'd the base64 mint read, and the
    // three fallbacks could not prove mainnet). The first proven endpoint that only rate-limited gets one ordinary attempt with
    // the normal 429 backoff, bounded by the collection deadline like every other request.
    if (rateLimited !== null) {
      const r = await rpcCall(ctx.env, rateLimited, method, params, id, ctx.rpcMaxBody, calls, {
        failoverAvailable: false,
        routeVariant,
        coreHealthOnRefusal: !heavyOnly,
      });
      if (r.ok) return r;
      last = r;
    }
    return last;
  };
  const notProven = { ok: false as const, status: 'ERROR' as const, note: 'not collected: no configured RPC endpoint proved Solana mainnet', fetchedAtMs: null };
  const supplyWithFallback = async (): Promise<{ r: RpcCallResult | null; parsed: boolean }> => {
    const r = await withFailover('getTokenSupply', [mint, cfg], 3);
    if (r && r.ok) return { r, parsed: false };
    // getTokenSupply refused everywhere: cross-check with the RPC node's own jsonParsed mint parser instead.
    const p = await withFailover('getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: RPC_COMMITMENT }], 5, 'jsonParsed');
    return p && p.ok ? { r: p, parsed: true } : { r, parsed: false };
  };
  const [a, sp, l] = await Promise.all([
    withFailover('getAccountInfo', [mint, { encoding: 'base64', commitment: RPC_COMMITMENT }], 2),
    supplyWithFallback(),
    withFailover('getTokenLargestAccounts', [mint, cfg], 4),
  ]);
  const s = sp.r;
  const g = (genesis ?? notProven) as Outcome<{ genesisHash: string; matchesMainnet: boolean }>;
  return {
    genesis: g,
    account: a ? fromRpc(a, normalizeAccountInfo) : notProven,
    supply: s ? fromRpc(s, sp.parsed ? normalizeParsedMintSupply : normalizeTokenSupply) : notProven,
    supplyViaParsed: sp.parsed,
    largest: l ? fromRpc(l, normalizeLargestAccounts) : notProven,
  };
}

async function tradesFor(ctx: EvidenceContext, mint: string, pool: PoolCandidate | null, calls: ProviderCallRecord[], absentNote: string): Promise<Outcome<TradeObservation | null>> {
  if (pool === null) return { ok: false, status: 'MISSING', note: absentNote, fetchedAtMs: null };
  const url = ctx.cgBase === null ? null : cgTradesUrl(ctx.cgBase, pool.address);
  return fromCg(await cgGet(ctx, CG_ROUTES.trades, url, calls), (d) => normalizeTradesResponse(d, mint, pool));
}

async function return5mFor(ctx: EvidenceContext, mint: string, pool: PoolCandidate | null, toleranceSec: number, calls: ProviderCallRecord[], absentNote: string): Promise<Outcome<Return5mSelection>> {
  if (pool === null) return { ok: false, status: 'MISSING', note: absentNote, fetchedAtMs: null };
  const side = pool.orientation === 'BASE' ? 'base' : 'quote';
  const url = ctx.cgBase === null ? null : cgOhlcvUrl(ctx.cgBase, pool.address, 'minute', side, OHLCV_MINUTE_LIMIT);
  const r = fromCg(await cgGet(ctx, CG_ROUTES.ohlcvMinute, url, calls, true), (d) => normalizeOhlcvCandles(d, mint, pool));
  if (!r.ok) return r;
  const sel = selectReturn5m(r.value, pool.address, toleranceSec, OHLCV_MINUTE_LIMIT);
  return sel.ok ? { ok: true, value: sel.value, fetchedAtMs: r.fetchedAtMs } : { ok: false, status: sel.status, note: sel.note, fetchedAtMs: r.fetchedAtMs };
}

const INACTIVE_PRICE_NOTE = 'not collected: the selected pool reported no buys and no sells in the last hour, so no price or candle is taken from it';

export async function collectMandatoryEvidence(deps: EvidenceDeps, mint: string, policy: PolicyConfig): Promise<EvidenceBundle> {
  if (!isSolanaAddress(mint)) throw new TypeError('mint must be a canonical base58 Solana address');
  const ctx = buildContext(deps);
  const calls: ProviderCallRecord[] = [];

  const rpcPromise = collectRpc(ctx, mint, calls);
  const tokenUrl = ctx.cgBase === null ? null : cgTokenUrl(ctx.cgBase, mint);
  const token: Outcome<TokenSnapshot> = fromCg(await cgGet(ctx, CG_ROUTES.token, tokenUrl, calls), (d) => normalizeTokenResponse(d, mint));
  // Pool eligibility (published policy parameter + activity rule, see pools.ts): recognized counterpart assets only, and
  // a pool with zero buys and sells in the last hour never supplies a price while an active eligible pool exists.
  const plan: PoolPlan | null = token.ok ? planPools(token.value, policy.eligibleCounterpartMints) : null;
  const selected: PoolCandidate | null = plan?.selected ?? null;
  const secondary: PoolCandidate | null = plan?.secondary ?? null;
  const priced: PoolCandidate | null = plan !== null && plan.pricesFromSelected ? selected : null;
  let poolsAbsentNote = 'not collected: no pool selected';
  if (!token.ok) poolsAbsentNote = `not collected: token/pool lookup ${token.status.toLowerCase()}`;
  else if (plan?.mode === 'INACTIVE_ONLY') poolsAbsentNote = INACTIVE_PRICE_NOTE;

  const infoUrl = ctx.cgBase === null ? null : cgTokenInfoUrl(ctx.cgBase, mint);
  const [primaryTrade, secondaryTrade, ret, info] = await Promise.all([
    tradesFor(ctx, mint, priced, calls, poolsAbsentNote),
    tradesFor(ctx, mint, secondary, calls, priced === null ? poolsAbsentNote : 'no second eligible pool for a cross-check'),
    return5mFor(ctx, mint, priced, policy.return5mToleranceSec, calls, poolsAbsentNote),
    cgGet(ctx, CG_ROUTES.tokenInfo, infoUrl, calls).then((r) => fromCg(r, (d) => normalizeTokenInfo(d, mint))),
  ]);
  const rpc = await rpcPromise;

  const facts = new FactSet();
  const tokenFetchedAt = token.fetchedAtMs === null ? null : ctx.iso(token.fetchedAtMs);
  const nowIso = ctx.iso();
  const tokenProv = GECKOTERMINAL_TOKEN_URL(mint);

  // --- market context (hostile text) ---
  const name = token.ok ? token.value.name : null;
  const symbol = token.ok ? token.value.symbol : null;
  for (const [id, metric, v] of [
    [FACT_IDS.tokenName, 'token_name', name],
    [FACT_IDS.tokenSymbol, 'token_symbol', symbol],
  ] as const) {
    await facts.add({
      id,
      source: 'CG_REST',
      route: CG_ROUTES.token,
      mint,
      metric,
      value: v === null ? null : { type: 'text', value: v },
      unit: 'NONE',
      fetchedAt: tokenFetchedAt ?? nowIso,
      provenanceUrl: tokenProv,
      status: token.ok ? (v === null ? 'MISSING' : 'OK') : token.status,
      limitations: ['untrusted provider text; sanitized and capped at 64 characters'],
    });
  }

  // --- pool eligibility (explainable exclusions) ---
  const allowedCounterparts = policy.eligibleCounterpartMints ?? [];
  const exclusionStatus: FactStatus = token.ok ? 'OK' : token.status;
  const excludedCounterpart = plan?.excludedCounterpart ?? [];
  const inactivePools = plan?.inactive ?? [];
  await facts.add({
    id: FACT_IDS.poolsExcluded,
    source: 'DERIVED',
    route: 'derived: pool eligibility filter',
    mint,
    metric: 'pools_excluded_unrecognized_counterpart',
    value: token.ok ? { type: 'integer', value: excludedCounterpart.length } : null,
    unit: 'COUNT',
    fetchedAt: tokenFetchedAt ?? nowIso,
    provenanceUrl: null,
    status: exclusionStatus,
    limitations: [
      `eligible counterparts: ${allowedCounterparts.join(', ') || 'any'}; pools against other counterparts are ignored because their USD reserve can be inflated by the counterpart's own price`,
      ...describeExcluded(excludedCounterpart, (p) => `counterpart ${p.counterpartMint}, reported reserve ${p.reserveUsd} USD (excluded)`),
    ],
  });
  const inactiveLim = [
    'pools whose snapshot reports zero buys and zero sells in the last hour never supply the primary or cross-check price while an active eligible pool exists',
    ...(plan?.mode === 'INACTIVE_ONLY' ? ['no eligible pool traded in the last hour: the largest inactive pool is reported for its reserve only; no price or candle is taken from it'] : []),
    ...describeExcluded(inactivePools, (p) => `reported reserve ${p.reserveUsd} USD, 0 buys and 0 sells in the last hour`),
  ];
  await facts.add({
    id: FACT_IDS.poolsInactive,
    source: 'DERIVED',
    route: 'derived: pool activity filter',
    mint,
    metric: 'pools_excluded_inactive_h1',
    value: token.ok ? { type: 'integer', value: inactivePools.length } : null,
    unit: 'COUNT',
    fetchedAt: tokenFetchedAt ?? nowIso,
    provenanceUrl: null,
    status: exclusionStatus,
    limitations: inactiveLim,
  });

  // --- pool selection ---
  let poolField: EvidenceField<PoolSelection>;
  {
    const ids = [FACT_IDS.poolSelected, FACT_IDS.poolOrientation, FACT_IDS.poolCounterpart, FACT_IDS.poolReserveUsd, FACT_IDS.poolCandidates, FACT_IDS.poolsExcluded, FACT_IDS.poolsInactive];
    const fetchedAt = tokenFetchedAt ?? nowIso;
    if (selected !== null && plan !== null) {
      const p = selected;
      const candidates = plan.usable.length;
      const prov = GECKOTERMINAL_POOL_URL(p.address);
      const base = { source: 'CG_REST' as const, route: CG_ROUTES.token, mint, pool: p.address, fetchedAt, provenanceUrl: prov, status: 'OK' as const };
      const set = `${excludedCounterpart.length} excluded for counterpart, ${inactivePools.length} inactive in the last hour`;
      const selNote =
        plan.mode === 'ZERO_RESERVE'
          ? 'no pool with a positive provider reserve; the greatest (zero) reserve pool is reported'
          : plan.mode === 'INACTIVE_ONLY'
            ? `no eligible pool reported a buy or sell in the last hour; the greatest-reserve inactive pool is reported for its reserve only and no price is taken from it (${set})`
            : `selected by greatest provider reserve among ${candidates} active eligible pool(s); pools are never summed (${set})`;
      await facts.add({ ...base, id: FACT_IDS.poolSelected, metric: 'pool_selected', value: { type: 'address', value: p.address }, unit: 'NONE', limitations: [selNote] });
      await facts.add({ ...base, id: FACT_IDS.poolOrientation, metric: 'pool_orientation', value: { type: 'enum', value: p.orientation }, unit: 'NONE' });
      await facts.add({ ...base, id: FACT_IDS.poolCounterpart, metric: 'pool_counterpart_mint', value: { type: 'address', value: p.counterpartMint }, unit: 'NONE' });
      await facts.add({ ...base, id: FACT_IDS.poolReserveUsd, metric: 'pool_reserve_usd', value: { type: 'decimal', value: p.reserveUsd }, unit: 'USD', limitations: [RESERVE_LIMITATION] });
      await facts.add({ ...base, id: FACT_IDS.poolCandidates, metric: 'eligible_pool_count', value: { type: 'integer', value: candidates }, unit: 'COUNT' });
      const value: PoolSelection = {
        address: p.address,
        orientation: p.orientation,
        counterpartMint: p.counterpartMint,
        reserveUsd: p.reserveUsd,
        dex: p.dex,
        candidates,
        name: p.name,
      };
      poolField = evidenceField('OK', value, ids, null, fetchedAt, plan.mode === 'ACTIVE' ? null : selNote);
    } else {
      const status: BadStatus = token.ok ? 'MISSING' : token.status;
      const note = token.ok
        ? `no pool with the intent mint, an eligible counterpart and a valid reserve in the provider top pools${token.value.ignoredPools > 0 ? ` (${token.value.ignoredPools} ignored)` : ''}${excludedCounterpart.length > 0 ? ` (${excludedCounterpart.length} excluded for counterpart)` : ''}`
        : token.note;
      for (const [id, metric, unit] of [
        [FACT_IDS.poolSelected, 'pool_selected', 'NONE'],
        [FACT_IDS.poolOrientation, 'pool_orientation', 'NONE'],
        [FACT_IDS.poolCounterpart, 'pool_counterpart_mint', 'NONE'],
        [FACT_IDS.poolReserveUsd, 'pool_reserve_usd', 'USD'],
        [FACT_IDS.poolCandidates, 'eligible_pool_count', 'COUNT'],
      ] as const) {
        await facts.add({ id, source: 'CG_REST', route: CG_ROUTES.token, mint, metric, value: null, unit, fetchedAt, provenanceUrl: tokenProv, status, limitations: [note] });
      }
      poolField = evidenceField<PoolSelection>(status, null, ids, null, token.fetchedAtMs === null ? null : fetchedAt, note);
    }
  }

  // --- prices ---
  const priceField = async (id: string, metric: string, pool: PoolCandidate | null, o: Outcome<TradeObservation | null>): Promise<EvidenceField<PricePoint>> => {
    const fetchedAt = o.fetchedAtMs === null ? null : ctx.iso(o.fetchedAtMs);
    const common = { id, source: 'CG_REST' as const, route: CG_ROUTES.trades, mint, pool: pool?.address ?? null, metric, unit: 'USD_PER_TOKEN' as const, fetchedAt: fetchedAt ?? nowIso, provenanceUrl: pool ? GECKOTERMINAL_POOL_URL(pool.address) : null };
    if (o.ok && o.value !== null) {
      const t = o.value;
      const observedAt = ctx.iso(t.observedAtMs);
      await facts.add({ ...common, value: { type: 'decimal', value: t.priceUsd }, observedAt, status: 'OK', limitations: ['newest non-anomalous trade of the intent mint in this pool; observedAt is the block timestamp'] });
      return evidenceField<PricePoint>('OK', { priceUsd: t.priceUsd, pool: t.pool, tradeTx: t.tradeTx }, [id], observedAt, fetchedAt);
    }
    const status: BadStatus = o.ok ? 'MISSING' : o.status;
    const note = o.ok ? 'no non-anomalous trade of the intent mint returned by the provider' : o.note;
    await facts.add({ ...common, value: null, status, limitations: [note] });
    return evidenceField<PricePoint>(status, null, [id], null, fetchedAt, note);
  };
  const pricePrimary = await priceField(FACT_IDS.pricePrimary, 'price_usd_primary', priced, primaryTrade);
  const priceSecondary = await priceField(FACT_IDS.priceSecondary, 'price_usd_secondary', secondary, secondaryTrade);

  // --- 5-minute return inputs ---
  let return5m: EvidenceField<Return5mInput>;
  {
    const ids = [FACT_IDS.return5mCloseNow, FACT_IDS.return5mClose5m];
    const fetchedAt = ret.fetchedAtMs === null ? null : ctx.iso(ret.fetchedAtMs);
    const common = { source: 'CG_REST' as const, route: CG_ROUTES.ohlcvMinute, mint, pool: priced?.address ?? null, unit: 'USD_PER_TOKEN' as const, fetchedAt: fetchedAt ?? nowIso, provenanceUrl: priced ? GECKOTERMINAL_POOL_URL(priced.address) : null };
    if (ret.ok) {
      const v = ret.value.input;
      const lim = ['minute candle close in USD; candles exist only for minutes with trades (or provider-filled empty minutes)'];
      const lim5m = ret.value.carriedForward
        ? [...lim, `no candle (no trade) between this candle and the 5-minute comparison point ${v.t5m}; its close is carried forward to that point`]
        : lim;
      await facts.add({ ...common, id: FACT_IDS.return5mCloseNow, metric: 'ohlcv_close_now', value: { type: 'decimal', value: v.closeNow }, observedAt: v.tNow, status: 'OK', limitations: lim });
      await facts.add({ ...common, id: FACT_IDS.return5mClose5m, metric: 'ohlcv_close_5m', value: { type: 'decimal', value: v.close5m }, observedAt: ctx.iso(ret.value.sourceT5mSec * 1000), status: 'OK', limitations: lim5m });
      const note = ret.value.carriedForward ? `close5m carried forward from the last traded minute ${ctx.iso(ret.value.sourceT5mSec * 1000)} (no trade until the comparison point)` : null;
      return5m = evidenceField<Return5mInput>('OK', { closeNow: v.closeNow, close5m: v.close5m, tNow: v.tNow, t5m: v.t5m, pool: v.pool }, ids, v.tNow, fetchedAt, note);
    } else {
      for (const [id, metric] of [
        [FACT_IDS.return5mCloseNow, 'ohlcv_close_now'],
        [FACT_IDS.return5mClose5m, 'ohlcv_close_5m'],
      ] as const) {
        await facts.add({ ...common, id, metric, value: null, status: ret.status, limitations: [ret.note] });
      }
      return5m = evidenceField<Return5mInput>(ret.status, null, ids, null, fetchedAt, ret.note);
    }
  }

  // --- chain: network ---
  const mintProv = EXPLORER_ADDRESS_URL(mint);
  let network: PolicyEvidence['network'];
  {
    const g = rpc.genesis;
    const fetchedAt = g.fetchedAtMs === null ? null : ctx.iso(g.fetchedAtMs);
    const common = { id: FACT_IDS.genesis, source: 'SOLANA_RPC' as const, route: RPC_ROUTES.getGenesisHash, mint, metric: 'genesis_hash', unit: 'NONE' as const, fetchedAt: fetchedAt ?? nowIso };
    if (g.ok) {
      const status: FactStatus = g.value.matchesMainnet ? 'OK' : 'INVALID';
      const note = g.value.matchesMainnet ? null : 'genesis hash is not Solana mainnet-beta; no devnet/testnet fallback';
      await facts.add({ ...common, value: { type: 'text', value: g.value.genesisHash }, status, limitations: note ? [note] : [] });
      network = evidenceField(status, g.value, [FACT_IDS.genesis], null, fetchedAt, note);
    } else {
      await facts.add({ ...common, value: null, status: g.status, limitations: [g.note] });
      network = evidenceField<{ genesisHash: string; matchesMainnet: boolean }>(g.status, null, [FACT_IDS.genesis], null, fetchedAt, g.note);
    }
  }

  // --- chain: mint account ---
  let mintAccount: EvidenceField<MintAccountInfo>;
  {
    const a = rpc.account;
    const fetchedAt = a.fetchedAtMs === null ? null : ctx.iso(a.fetchedAtMs);
    const common = { source: 'SOLANA_RPC' as const, route: RPC_ROUTES.getAccountInfo, mint, fetchedAt: fetchedAt ?? nowIso, provenanceUrl: mintProv };
    if (a.ok) {
      const m = a.value;
      const ids: string[] = [FACT_IDS.mintAccount];
      const lim: string[] = [`commitment ${RPC_COMMITMENT}`];
      if (m.state === 'NOT_TOKEN_PROGRAM' && m.ownerProgram) lim.push(`owner program ${m.ownerProgram}`);
      if (m.dataLength !== null) lim.push(`account data length ${m.dataLength}`);
      await facts.add({ ...common, id: FACT_IDS.mintAccount, metric: 'mint_account_state', value: { type: 'enum', value: m.state }, unit: 'NONE', slot: m.slot, status: 'OK', limitations: lim });
      if (m.program !== null) {
        ids.push(await facts.add({ ...common, id: FACT_IDS.mintProgram, metric: 'token_program', value: { type: 'enum', value: m.program }, unit: 'NONE', slot: m.slot, status: 'OK' }));
      }
      if (m.state === 'MINT') {
        ids.push(await facts.add({ ...common, id: FACT_IDS.mintDecimals, metric: 'mint_decimals', value: { type: 'integer', value: m.decimals ?? 0 }, unit: 'DECIMALS', slot: m.slot, status: 'OK' }));
        ids.push(await facts.add({ ...common, id: FACT_IDS.mintSupply, metric: 'mint_supply_raw', value: { type: 'u64', value: m.supplyRaw ?? '0' }, unit: 'RAW_BASE_UNITS', slot: m.slot, status: 'OK' }));
        ids.push(await facts.add({ ...common, id: FACT_IDS.mintAuthority, metric: 'mint_authority', value: { type: 'address', value: m.mintAuthority }, unit: 'NONE', slot: m.slot, status: 'OK' }));
        ids.push(await facts.add({ ...common, id: FACT_IDS.freezeAuthority, metric: 'freeze_authority', value: { type: 'address', value: m.freezeAuthority }, unit: 'NONE', slot: m.slot, status: 'OK' }));
        ids.push(await facts.add({ ...common, id: FACT_IDS.mintExtensions, metric: 'token_2022_extensions', value: { type: 'extensions', value: m.extensions }, unit: 'NONE', slot: m.slot, status: 'OK' }));
      }
      mintAccount = evidenceField('OK', m, ids, null, fetchedAt, m.state === 'MINT' ? null : `account state ${m.state}`);
    } else {
      await facts.add({ ...common, id: FACT_IDS.mintAccount, metric: 'mint_account_state', value: null, unit: 'NONE', status: a.status, limitations: [a.note] });
      mintAccount = evidenceField<MintAccountInfo>(a.status, null, [FACT_IDS.mintAccount], null, fetchedAt, a.note);
    }
  }

  // --- chain: token supply (decimals cross-checked with the decoded mint) ---
  let supplyCheck: PolicyEvidence['supplyCheck'];
  {
    const s = rpc.supply;
    const fetchedAt = s.fetchedAtMs === null ? null : ctx.iso(s.fetchedAtMs);
    const common = { source: 'SOLANA_RPC' as const, route: rpc.supplyViaParsed ? RPC_SUPPLY_FALLBACK_ROUTE : RPC_ROUTES.getTokenSupply, mint, fetchedAt: fetchedAt ?? nowIso, provenanceUrl: mintProv };
    const ids = [FACT_IDS.tokenSupply, FACT_IDS.tokenSupplyDecimals];
    if (s.ok) {
      const acct = mintAccount.status === 'OK' && mintAccount.value?.state === 'MINT' ? mintAccount.value : null;
      const mismatch = acct !== null && acct.decimals !== s.value.decimals;
      const status: FactStatus = mismatch ? 'INVALID' : 'OK';
      const note = mismatch ? 'getTokenSupply decimals differ from the decoded mint account (identity mismatch)' : null;
      await facts.add({ ...common, id: FACT_IDS.tokenSupply, metric: 'token_supply_raw', value: { type: 'u64', value: s.value.supplyRaw }, unit: 'RAW_BASE_UNITS', slot: s.value.slot, status, limitations: note ? [note] : [] });
      await facts.add({ ...common, id: FACT_IDS.tokenSupplyDecimals, metric: 'token_supply_decimals', value: { type: 'integer', value: s.value.decimals }, unit: 'DECIMALS', slot: s.value.slot, status, limitations: note ? [note] : [] });
      // An identity mismatch keeps the observed numbers in the (INVALID) facts for display, but never hands them to policy.
      supplyCheck = evidenceField(status, mismatch ? null : s.value, ids, null, fetchedAt, note);
    } else {
      for (const [id, metric, unit] of [
        [FACT_IDS.tokenSupply, 'token_supply_raw', 'RAW_BASE_UNITS'],
        [FACT_IDS.tokenSupplyDecimals, 'token_supply_decimals', 'DECIMALS'],
      ] as const) {
        await facts.add({ ...common, id, metric, value: null, unit, status: s.status, limitations: [s.note] });
      }
      supplyCheck = evidenceField<{ supplyRaw: string; decimals: number; slot: string | null }>(s.status, null, ids, null, fetchedAt, s.note);
    }
  }

  // --- chain: largest token accounts (token accounts, not owners) ---
  let topAccounts: EvidenceField<TopAccountsInput>;
  {
    const l = rpc.largest;
    const fetchedAt = l.fetchedAtMs === null ? null : ctx.iso(l.fetchedAtMs);
    const common = { source: 'SOLANA_RPC' as const, route: RPC_ROUTES.getTokenLargestAccounts, mint, fetchedAt: fetchedAt ?? nowIso };
    if (l.ok) {
      const v = l.value;
      const ids: string[] = [FACT_IDS.topAccounts];
      // Identity cross-check (like supplyCheck): token-account decimals must equal the decoded mint's decimals.
      const acct = mintAccount.status === 'OK' && mintAccount.value?.state === 'MINT' ? mintAccount.value : null;
      const mismatch = acct !== null && v.decimals !== null && acct.decimals !== v.decimals;
      const status: FactStatus = mismatch ? 'INVALID' : 'OK';
      const note = mismatch ? 'getTokenLargestAccounts decimals differ from the decoded mint account (identity mismatch)' : null;
      const lim = ['largest token accounts (not owners); one owner may hold several accounts and pools/exchanges hold accounts too', ...(note ? [note] : [])];
      await facts.add({ ...common, id: FACT_IDS.topAccounts, metric: 'top_token_accounts_sampled', value: { type: 'integer', value: v.sampleSize }, unit: 'COUNT', slot: v.slot, provenanceUrl: mintProv, status, limitations: lim });
      for (let i = 0; i < v.rawAmounts.length; i++) {
        const addr = v.addresses[i] as string;
        ids.push(await facts.add({ ...common, id: topAccountFactId(i + 1), metric: 'token_account_amount_raw', value: { type: 'u64', value: v.rawAmounts[i] as string }, unit: 'RAW_BASE_UNITS', slot: v.slot, provenanceUrl: EXPLORER_ADDRESS_URL(addr), status, limitations: note ? [note] : [] }));
      }
      // A mismatch keeps the observed amounts in the (INVALID) facts for display, but never hands them to policy.
      topAccounts = evidenceField<TopAccountsInput>(status, mismatch ? null : { rawAmounts: v.rawAmounts, sampleSize: v.sampleSize, slot: v.slot }, ids, null, fetchedAt, note);
    } else {
      await facts.add({ ...common, id: FACT_IDS.topAccounts, metric: 'top_token_accounts_sampled', value: null, unit: 'COUNT', provenanceUrl: mintProv, status: l.status, limitations: [l.note, 'coverage is never assumed when the RPC refuses this method'] });
      topAccounts = evidenceField<TopAccountsInput>(l.status, null, [FACT_IDS.topAccounts], null, fetchedAt, l.note);
    }
  }

  // --- market: CoinGecko holder distribution (calibration C2: alternative concentration source) ---
  let holderConcentration: EvidenceField<HolderConcentrationInput>;
  {
    const fetchedAt = info.fetchedAtMs === null ? null : ctx.iso(info.fetchedAtMs);
    const common = { id: FACT_IDS.holdersTop20, source: 'CG_REST' as const, route: CG_ROUTES.tokenInfo, mint, metric: 'holders_top20_share_pct', unit: 'NONE' as const, fetchedAt: fetchedAt ?? nowIso, provenanceUrl: tokenProv };
    const lim = 'CoinGecko holders data (beta): percent of total supply held by the top 20 holders (top_10 + 11_20); includes all wallet types (CEX, treasury, pools)';
    let done = false;
    if (info.ok) {
      const t10 = info.value.distribution.find((b) => b.bucket === 'top_10');
      const t20 = info.value.distribution.find((b) => b.bucket === '11_20');
      const upd = info.value.holdersUpdatedAt;
      if (t10 && t20 && upd) {
        const pct = parseProviderDecimal(t10.pct).add(parseProviderDecimal(t20.pct)).toExactDecimal();
        if (pct !== null) {
          await facts.add({ ...common, value: { type: 'decimal', value: pct }, observedAt: upd, status: 'OK', limitations: [lim] });
          holderConcentration = evidenceField<HolderConcentrationInput>('OK', { top20SharePct: pct, holdersCount: info.value.holdersCount === null ? null : String(info.value.holdersCount), lastUpdated: upd }, [FACT_IDS.holdersTop20], upd, fetchedAt);
          done = true;
        }
      }
      if (!done) {
        await facts.add({ ...common, value: null, status: 'MISSING', limitations: [lim, 'holder distribution (top_10, 11_20, last_updated) not present for this token'] });
        holderConcentration = evidenceField<HolderConcentrationInput>('MISSING', null, [FACT_IDS.holdersTop20], null, fetchedAt, 'holder distribution not present');
        done = true;
      }
    }
    if (!done) {
      const st = info.ok ? 'MISSING' : info.status;
      const note = info.ok ? 'not collected' : info.note;
      await facts.add({ ...common, value: null, status: st, limitations: [lim, note] });
      holderConcentration = evidenceField<HolderConcentrationInput>(st, null, [FACT_IDS.holdersTop20], null, fetchedAt, note);
    }
  }
  // --- market: provider issuer context (C5) — used only to pick the refusal type for administrative capabilities ---
  let issuerContext: EvidenceField<IssuerContextInput>;
  {
    const fetchedAt = info.fetchedAtMs === null ? null : ctx.iso(info.fetchedAtMs);
    const lim = 'CoinGecko token info flags (coin listing, GeckoTerminal verification, is_honeypot); provider-reported context, not SENTINEL findings';
    if (info.ok) {
      const v: IssuerContextInput = { listedOnCoinGecko: info.value.listedOnCoinGecko, gtVerified: info.value.gtVerified, honeypot: info.value.honeypot };
      await facts.add({ id: FACT_IDS.issuerContext, source: 'CG_REST', route: CG_ROUTES.tokenInfo, mint, metric: 'issuer_context', value: { type: 'enum', value: `listed=${v.listedOnCoinGecko};gt_verified=${v.gtVerified};honeypot=${v.honeypot}` }, unit: 'NONE', fetchedAt: fetchedAt ?? nowIso, provenanceUrl: tokenProv, status: 'OK', limitations: [lim] });
      issuerContext = evidenceField<IssuerContextInput>('OK', v, [FACT_IDS.issuerContext], null, fetchedAt);
    } else {
      await facts.add({ id: FACT_IDS.issuerContext, source: 'CG_REST', route: CG_ROUTES.tokenInfo, mint, metric: 'issuer_context', value: null, unit: 'NONE', fetchedAt: fetchedAt ?? nowIso, provenanceUrl: tokenProv, status: info.status, limitations: [lim, info.note] });
      issuerContext = evidenceField<IssuerContextInput>(info.status, null, [FACT_IDS.issuerContext], null, fetchedAt, info.note);
    }
  }
  const evidence: PolicyEvidence = {
    network,
    mintAccount,
    supplyCheck,
    topAccounts,
    holderConcentration: holderConcentration!,
    issuerContext,
    pool: poolField,
    pricePrimary,
    priceSecondary,
    return5m,
    findings: [],
    conditions: [],
  };
  return {
    mint,
    facts: facts.list(),
    evidence,
    pools: plan?.usable ?? [],
    calls,
    context: { symbol, name },
  };
}
