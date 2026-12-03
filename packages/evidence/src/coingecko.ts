/**
 * CoinGecko onchain (GeckoTerminal) REST: fixed URL builders and strict normalizers.
 * Every normalizer verifies that ids/addresses match the requested network, mint and pool; a mismatch
 * (wrong_mint / wrong_chain) makes the whole payload INVALID. Decimal strings are parsed exactly.
 */
import {
  COINGECKO_NETWORK_ID,
  isSolanaAddress,
  parseProviderDecimal,
  parseRfc3339,
  Rational,
  toRfc3339,
  type PricePoint,
  type Return5mInput,
} from '@sentinel/contracts';
import { JsonNumber } from './json';
import { sanitizeText } from './text';
import type { PoolActivity, PoolCandidate } from './types';
import { COINGECKO_DEMO_HOST, COINGECKO_PRO_HOST } from './http';

export const CG_ROUTES = {
  token: 'GET /onchain/networks/solana/tokens/{mint}',
  tokenInfo: 'GET /onchain/networks/solana/tokens/{mint}/info',
  trades: 'GET /onchain/networks/solana/pools/{pool}/trades',
  ohlcvMinute: 'GET /onchain/networks/solana/pools/{pool}/ohlcv/minute',
  ohlcvHour: 'GET /onchain/networks/solana/pools/{pool}/ohlcv/hour',
} as const;

export const ID_PREFIX = `${COINGECKO_NETWORK_ID}_`;
/** Trades page size: newest-first, enough to skip anomalies/ties while keeping bodies ~50 KB (300 => ~285 KB). */
export const TRADES_PER_PAGE = 50;
export const OHLCV_MINUTE_LIMIT = 10;
export const RETURN_WINDOW_SEC = 300;
/** Largest unix second that renders as a 4-digit-year RFC 3339 timestamp (9999-12-31T23:59:59Z). */
export const MAX_RFC3339_UNIX_SEC = 253_402_300_799;

export type Normalized<T> = { ok: true; value: T } | { ok: false; status: 'INVALID' | 'MISSING'; note: string };

const invalid = (note: string): { ok: false; status: 'INVALID'; note: string } => ({ ok: false, status: 'INVALID', note });

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Returns the normalized base URL, exactly one of the two documented CoinGecko REST roots: https://pro-api.coingecko.com/api/v3
 * (paid plans) or https://api.coingecko.com/api/v3 (Demo plan); null for anything else.
 */
export function normalizeCgBaseUrl(baseUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || (host !== COINGECKO_PRO_HOST && host !== COINGECKO_DEMO_HOST) || u.username || u.password || u.search || u.hash) return null;
  if (u.port !== '' && u.port !== '443') return null;
  const path = u.pathname.replace(/\/+$/, '');
  if (path !== '/api/v3') return null;
  return `https://${host}/api/v3`;
}

function assertAddress(a: string, what: string): void {
  if (!isSolanaAddress(a)) throw new TypeError(`${what} must be a canonical Solana address`);
}

export function cgTokenUrl(base: string, mint: string): string {
  assertAddress(mint, 'mint');
  return `${base}/onchain/networks/${COINGECKO_NETWORK_ID}/tokens/${encodeURIComponent(mint)}?include=top_pools`;
}
export function cgTokenInfoUrl(base: string, mint: string): string {
  assertAddress(mint, 'mint');
  return `${base}/onchain/networks/${COINGECKO_NETWORK_ID}/tokens/${encodeURIComponent(mint)}/info`;
}
export function cgTradesUrl(base: string, pool: string): string {
  assertAddress(pool, 'pool');
  return `${base}/onchain/networks/${COINGECKO_NETWORK_ID}/pools/${encodeURIComponent(pool)}/trades?per_page=${TRADES_PER_PAGE}`;
}
export function cgOhlcvUrl(base: string, pool: string, timeframe: 'minute' | 'hour', side: 'base' | 'quote', limit: number): string {
  assertAddress(pool, 'pool');
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('limit');
  return `${base}/onchain/networks/${COINGECKO_NETWORK_ID}/pools/${encodeURIComponent(pool)}/ohlcv/${timeframe}?aggregate=1&limit=${limit}&currency=usd&token=${side}&include_empty_intervals=true`;
}

/** Parses a `solana_<address>` resource id. Returns 'WRONG_CHAIN' / 'BAD' markers for failures. */
function parseResourceId(id: unknown): string | 'WRONG_CHAIN' | 'BAD' {
  if (typeof id !== 'string' || id.length > 200) return 'BAD';
  if (!id.startsWith(ID_PREFIX)) return 'WRONG_CHAIN';
  const addr = id.slice(ID_PREFIX.length);
  return isSolanaAddress(addr) ? addr : 'BAD';
}

function relId(rel: unknown, key: string): unknown {
  if (!isObj(rel)) return undefined;
  const r = rel[key];
  if (!isObj(r) || !isObj(r.data)) return undefined;
  return r.data.id;
}

/**
 * Canonical decimals handed downstream are bounded to MAX_DECIMAL_CHARS so that consumers using the strict
 * contracts parser (`parseDecimal`, default max length 120) can always read them. Longer values are treated as
 * unparseable (fail closed) rather than silently rounded.
 */
export const MAX_DECIMAL_CHARS = 120;

function canonicalOrNull(r: Rational): string | null {
  const s = r.toString();
  return s.includes('/') || s.length > MAX_DECIMAL_CHARS ? null : s;
}

/** Parses a provider decimal string; null when malformed, negative (unless allowed) or too long once canonical. */
function decimalOrNull(v: unknown, allowNegative = false): Rational | null {
  if (typeof v !== 'string') return null;
  try {
    const r = parseProviderDecimal(v, { allowNegative });
    return canonicalOrNull(r) === null ? null : r;
  } catch {
    return null;
  }
}

/** Canonical text of a value already accepted by decimalOrNull/exactNumber. */
function canonical(r: Rational): string {
  const s = canonicalOrNull(r);
  if (s === null) throw new RangeError('decimal not representable');
  return s;
}

function countOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function activityOf(attrs: Record<string, unknown>): PoolActivity {
  const tx = isObj(attrs.transactions) ? attrs.transactions : {};
  const m5 = isObj(tx.m5) ? tx.m5 : {};
  const h1 = isObj(tx.h1) ? tx.h1 : {};
  const vol = isObj(attrs.volume_usd) ? attrs.volume_usd : {};
  const v5 = decimalOrNull(vol.m5);
  const vh = decimalOrNull(vol.h1);
  return {
    buysM5: countOrNull(m5.buys),
    sellsM5: countOrNull(m5.sells),
    buysH1: countOrNull(h1.buys),
    sellsH1: countOrNull(h1.sells),
    volumeUsdM5: v5 ? canonical(v5) : null,
    volumeUsdH1: vh ? canonical(vh) : null,
  };
}

export interface TokenSnapshot {
  mint: string;
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  /** Eligible pools (intent mint on one side, reserve > 0), sorted reserve desc then address asc. */
  pools: PoolCandidate[];
  /** Best mint-matching pool whose provider reserve is exactly 0, used only when no pool is eligible. */
  zeroReservePool: PoolCandidate | null;
  /** Every mint-matching pool whose provider reserve is exactly 0, sorted by address (selection applies counterpart rules). */
  zeroReservePools: PoolCandidate[];
  /** Pool entries ignored: not involving the mint, degenerate, or with a missing/invalid reserve. */
  ignoredPools: number;
}

function comparePools(a: { reserve: Rational; c: PoolCandidate }, b: { reserve: Rational; c: PoolCandidate }): number {
  const r = b.reserve.cmp(a.reserve);
  if (r !== 0) return r;
  return a.c.address < b.c.address ? -1 : a.c.address > b.c.address ? 1 : 0;
}

/** Normalizes GET /onchain/networks/solana/tokens/{mint}?include=top_pools. */
export function normalizeTokenResponse(json: unknown, mint: string): Normalized<TokenSnapshot> {
  if (!isObj(json) || !isObj(json.data)) return invalid('token payload missing data object');
  const data = json.data;
  if (data.type !== 'token') return invalid('token payload has unexpected resource type');
  const id = parseResourceId(data.id);
  if (id === 'WRONG_CHAIN') return invalid('wrong_chain: token id is not on the solana network');
  if (id === 'BAD') return invalid('token id malformed');
  if (id !== mint) return invalid('wrong_mint: token id does not match the requested mint');
  const attrs = data.attributes;
  if (!isObj(attrs)) return invalid('token attributes missing');
  if (attrs.address !== mint) return invalid('wrong_mint: token address does not match the requested mint');
  const decimals = typeof attrs.decimals === 'number' && Number.isInteger(attrs.decimals) && attrs.decimals >= 0 && attrs.decimals <= 255 ? attrs.decimals : null;

  const included = json.included;
  if (included !== undefined && included !== null && !Array.isArray(included)) return invalid('included must be an array');
  const eligible: Array<{ reserve: Rational; c: PoolCandidate }> = [];
  const zero: Array<{ reserve: Rational; c: PoolCandidate }> = [];
  let ignored = 0;
  const seen = new Set<string>();
  for (const item of (included ?? []) as unknown[]) {
    if (!isObj(item)) return invalid('included entry is not an object');
    if (item.type !== 'pool') continue;
    const pid = parseResourceId(item.id);
    if (pid === 'WRONG_CHAIN') return invalid('wrong_chain: pool id is not on the solana network');
    if (pid === 'BAD') return invalid('pool id malformed');
    const pa = item.attributes;
    if (!isObj(pa) || pa.address !== pid) return invalid('pool address does not match its id');
    if (seen.has(pid)) return invalid('duplicate pool in payload');
    seen.add(pid);
    const baseId = parseResourceId(relId(item.relationships, 'base_token'));
    const quoteId = parseResourceId(relId(item.relationships, 'quote_token'));
    if (baseId === 'WRONG_CHAIN' || quoteId === 'WRONG_CHAIN') return invalid('wrong_chain: pool token is not on the solana network');
    if (baseId === 'BAD' || quoteId === 'BAD') return invalid('pool token ids malformed');
    let orientation: 'BASE' | 'QUOTE';
    let counterpart: string;
    if (baseId === mint && quoteId !== mint) {
      orientation = 'BASE';
      counterpart = quoteId;
    } else if (quoteId === mint && baseId !== mint) {
      orientation = 'QUOTE';
      counterpart = baseId;
    } else {
      ignored++;
      continue;
    }
    const reserve = decimalOrNull(pa.reserve_in_usd);
    if (reserve === null) {
      ignored++;
      continue;
    }
    const dexRaw = relId(item.relationships, 'dex');
    const c: PoolCandidate = {
      address: pid,
      orientation,
      counterpartMint: counterpart,
      reserveUsd: canonical(reserve),
      dex: sanitizeText(dexRaw),
      name: sanitizeText(pa.name),
      activity: activityOf(pa),
    };
    (reserve.isPositive() ? eligible : zero).push({ reserve, c });
  }
  eligible.sort(comparePools);
  zero.sort(comparePools);
  return {
    ok: true,
    value: {
      mint,
      name: sanitizeText(attrs.name),
      symbol: sanitizeText(attrs.symbol),
      decimals,
      pools: eligible.map((e) => e.c),
      zeroReservePool: eligible.length === 0 ? (zero[0]?.c ?? null) : null,
      zeroReservePools: zero.map((e) => e.c),
      ignoredPools: ignored,
    },
  };
}

export interface TradeObservation extends PricePoint {
  observedAtMs: number;
}

/**
 * Normalizes GET /onchain/networks/solana/pools/{pool}/trades and returns the newest non-anomalous trade price of
 * `mint` (price_from_in_usd when the mint was sold into the pool, price_to_in_usd when bought). Every trade must be
 * between exactly {mint, counterpart}; anything else marks the payload INVALID. `value: null` => no usable trade.
 */
export function normalizeTradesResponse(json: unknown, mint: string, pool: PoolCandidate): Normalized<TradeObservation | null> {
  if (!isObj(json) || !Array.isArray(json.data)) return invalid('trades payload missing data array');
  let best: { ts: number; block: number; id: string; side: 'FROM' | 'TO'; a: Record<string, unknown> } | null = null;
  for (const t of json.data as unknown[]) {
    if (!isObj(t) || t.type !== 'trade' || typeof t.id !== 'string' || t.id.length > 300) return invalid('trade entry malformed');
    if (!t.id.startsWith(ID_PREFIX)) return invalid('wrong_chain: trade id is not on the solana network');
    const a = t.attributes;
    if (!isObj(a)) return invalid('trade attributes missing');
    const from = a.from_token_address;
    const to = a.to_token_address;
    if (typeof from !== 'string' || typeof to !== 'string') return invalid('trade token addresses missing');
    let side: 'FROM' | 'TO';
    if (from === mint && to === pool.counterpartMint) side = 'FROM';
    else if (to === mint && from === pool.counterpartMint) side = 'TO';
    else return invalid('wrong_mint: trade does not involve exactly the intent mint and the pool counterpart');
    if (typeof a.is_anomalous !== 'boolean') return invalid('trade is_anomalous flag missing');
    const ts = parseRfc3339(a.block_timestamp);
    const block = a.block_number;
    if (ts === null || typeof block !== 'number' || !Number.isSafeInteger(block) || block < 0) return invalid('trade timestamp/block malformed');
    if (a.is_anomalous) continue;
    if (best === null || ts > best.ts || (ts === best.ts && (block > best.block || (block === best.block && t.id < best.id)))) {
      best = { ts, block, id: t.id, side, a };
    }
  }
  if (best === null) return { ok: true, value: null };
  const priceRaw = best.side === 'FROM' ? best.a.price_from_in_usd : best.a.price_to_in_usd;
  const price = decimalOrNull(priceRaw);
  if (price === null || !price.isPositive()) return invalid('newest trade price is missing, malformed or not positive');
  const tx = best.a.tx_hash;
  const tradeTx = typeof tx === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,100}$/.test(tx) ? tx : null;
  return { ok: true, value: { priceUsd: canonical(price), pool: pool.address, tradeTx, observedAtMs: best.ts } };
}

export interface Candle {
  t: number; // unix seconds (candle open)
  open: Rational;
  high: Rational;
  low: Rational;
  close: Rational;
  closeText: string;
}

function exactNumber(v: unknown): Rational | null {
  if (!(v instanceof JsonNumber)) return null;
  try {
    const r = parseProviderDecimal(v.source);
    return canonicalOrNull(r) === null ? null : r;
  } catch {
    return null;
  }
}

/** Parses an OHLCV payload (exact numbers required) and checks it belongs to `mint` (meta.base = requested token). */
export function normalizeOhlcvCandles(json: unknown, mint: string, pool: PoolCandidate): Normalized<Candle[]> {
  if (!isObj(json) || !isObj(json.data) || !isObj(json.data.attributes)) return invalid('ohlcv payload missing data.attributes');
  const meta = json.meta;
  if (!isObj(meta) || !isObj(meta.base) || !isObj(meta.quote)) return invalid('ohlcv meta missing');
  if (meta.base.address !== mint || meta.quote.address !== pool.counterpartMint) return invalid('wrong_mint: ohlcv token does not match the intent mint and pool counterpart');
  const list = json.data.attributes.ohlcv_list;
  if (!Array.isArray(list)) return invalid('ohlcv_list missing');
  if (list.length > 1000) return invalid('ohlcv_list too long');
  const out: Candle[] = [];
  const seen = new Set<number>();
  for (const row of list as unknown[]) {
    if (!Array.isArray(row) || row.length !== 6) return invalid('ohlcv row malformed');
    const t0 = row[0];
    if (!(t0 instanceof JsonNumber) || !/^[1-9][0-9]{0,11}$/.test(t0.source)) return invalid('ohlcv timestamp malformed');
    const t = Number(t0.source);
    // Beyond 9999-12-31T23:59:59Z a timestamp renders as an extended-year string ('+010000-...'), which is not RFC 3339.
    if (t > MAX_RFC3339_UNIX_SEC) return invalid('ohlcv timestamp out of range');
    if (seen.has(t)) return invalid('duplicate ohlcv timestamp');
    seen.add(t);
    const [o, h, l, c, v] = [exactNumber(row[1]), exactNumber(row[2]), exactNumber(row[3]), exactNumber(row[4]), exactNumber(row[5])];
    if (!o || !h || !l || !c || !v) return invalid('ohlcv value malformed');
    out.push({ t, open: o, high: h, low: l, close: c, closeText: canonical(c) });
  }
  out.sort((a, b) => b.t - a.t);
  return { ok: true, value: out };
}

export interface Return5mSelection {
  input: Return5mInput;
  /** Open time (unix s) of the candle whose close is close5m. */
  sourceT5mSec: number;
  /** close5m was carried forward from an older traded minute to tNow-300 (no candle, so no trade, in between). */
  carriedForward: boolean;
}

/**
 * 5-minute return input from minute candles (newest first; the newest `limit` candles of the pool, so a contiguous suffix
 * of its candle history).
 *  - tNow = newest candle; the comparison point is tNow-300.
 *  - close5m = close of the newest candle with t <= tNow-300; a newer candle is never used. Minute candles exist only for
 *    minutes with trades (unless the provider fills empty intervals with the previous close), so that close IS the pool
 *    price at tNow-300.
 *  - If that candle lies in [tNow-300-tol, tNow-300], t5m is its open time. If it is older (sparse candles: no trade in
 *    between), the price is carried forward, exactly like a provider-filled empty interval: t5m = tNow-300 and
 *    `sourceT5mSec` keeps the candle's own time. Either way |tNow - t5m - 300| <= tol, the policy's timing rule.
 *  - No candle at or before tNow-300 => MISSING (list truncated, or no trade before the comparison point).
 */
export function selectReturn5m(candles: Candle[], pool: string, toleranceSec: number, limit: number = OHLCV_MINUTE_LIMIT): Normalized<Return5mSelection> {
  const now = candles[0];
  if (!now) return { ok: false, status: 'MISSING', note: 'no minute candles returned' };
  const target = now.t - RETURN_WINDOW_SEC;
  const tol = Number.isFinite(toleranceSec) ? Math.max(0, Math.floor(toleranceSec)) : 0;
  const then = candles.find((c) => c.t <= target);
  if (!then) {
    const note =
      candles.length >= limit
        ? `the ${candles.length} newest minute candles do not reach back to the 5-minute comparison point (list truncated)`
        : 'no minute candle at or before the 5-minute comparison point (no trade before it)';
    return { ok: false, status: 'MISSING', note };
  }
  if (!now.close.isPositive() || !then.close.isPositive()) return invalid('candle close is not positive');
  const carriedForward = then.t < target - tol;
  const t5m = carriedForward ? target : then.t;
  return {
    ok: true,
    value: {
      input: { closeNow: now.closeText, close5m: then.closeText, tNow: toRfc3339(now.t * 1000), t5m: toRfc3339(t5m * 1000), pool },
      sourceT5mSec: then.t,
      carriedForward,
    },
  };
}

export type CgAuthorityFlag = { kind: 'NONE' } | { kind: 'PRESENT'; address: string | null } | { kind: 'UNKNOWN' };

export interface TokenInfoSnapshot {
  mintAuthority: CgAuthorityFlag;
  freezeAuthority: CgAuthorityFlag;
  holdersCount: number | null;
  distribution: Array<{ bucket: string; pct: string }>;
  holdersUpdatedAt: string | null;
  listedOnCoinGecko: boolean | null;
  gtVerified: boolean | null;
  honeypot: 'yes' | 'no' | 'unknown' | null;
}

const DISTRIBUTION_BUCKETS = ['top_10', '11_20', '11_30', '21_40', '31_50', 'rest'] as const;

/** CoinGecko reports authorities as 'no' / 'yes' (or occasionally an address). Anything else is UNKNOWN. */
export function parseAuthorityFlag(v: unknown): CgAuthorityFlag {
  if (typeof v !== 'string') return { kind: 'UNKNOWN' };
  const s = v.trim().toLowerCase();
  if (s === 'no' || s === 'none' || s === 'revoked' || s === 'false') return { kind: 'NONE' };
  if (s === 'yes' || s === 'true') return { kind: 'PRESENT', address: null };
  if (isSolanaAddress(v.trim())) return { kind: 'PRESENT', address: v.trim() };
  return { kind: 'UNKNOWN' };
}

/** Normalizes GET /onchain/networks/solana/tokens/{mint}/info. */
export function normalizeTokenInfo(json: unknown, mint: string): Normalized<TokenInfoSnapshot> {
  if (!isObj(json) || !isObj(json.data)) return invalid('info payload missing data object');
  const id = parseResourceId(json.data.id);
  if (id === 'WRONG_CHAIN') return invalid('wrong_chain: token info id is not on the solana network');
  if (id !== mint) return invalid('wrong_mint: token info id does not match the requested mint');
  const a = json.data.attributes;
  if (!isObj(a) || a.address !== mint) return invalid('wrong_mint: token info address does not match the requested mint');
  const holders = isObj(a.holders) ? a.holders : {};
  const dist = isObj(holders.distribution_percentage) ? holders.distribution_percentage : {};
  const distribution: Array<{ bucket: string; pct: string }> = [];
  for (const b of DISTRIBUTION_BUCKETS) {
    const r = decimalOrNull(dist[b]);
    if (r !== null) distribution.push({ bucket: b, pct: canonical(r) });
  }
  const upd = parseRfc3339(holders.last_updated);
  return {
    ok: true,
    value: {
      mintAuthority: parseAuthorityFlag(a.mint_authority),
      freezeAuthority: parseAuthorityFlag(a.freeze_authority),
      holdersCount: countOrNull(holders.count),
      distribution,
      holdersUpdatedAt: upd === null ? null : toRfc3339(upd),
      // provider flags (never free text): coin id presence, GT verification badge, honeypot flag
      listedOnCoinGecko: a.coingecko_coin_id === null ? false : typeof a.coingecko_coin_id === 'string' && /^[a-z0-9][a-z0-9-]{0,99}$/.test(a.coingecko_coin_id) ? true : null,
      gtVerified: typeof a.gt_verified === 'boolean' ? a.gt_verified : null,
      honeypot: a.is_honeypot === 'yes' || a.is_honeypot === 'no' || a.is_honeypot === 'unknown' ? a.is_honeypot : a.is_honeypot === true ? 'yes' : a.is_honeypot === false ? 'no' : null,
    },
  };
}
