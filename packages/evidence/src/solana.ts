/**
 * Solana JSON-RPC 2.0 client (commitment 'confirmed') with strict response normalizers.
 * The RPC URL may embed a provider key (e.g. `?api-key=`): it is never placed in a route, fact or record.
 */
import {
  isSolanaAddress,
  parseRawAmount,
  SOLANA_MAINNET_GENESIS_HASH,
  U64_MAX,
  type MintAccountInfo,
  type ProviderCallRecord,
  type TopAccountsInput,
} from '@sentinel/contracts';
import { requestJson, type HttpEnv, type HttpFailure } from './http';
import { decodeMintAccount } from './mint-decoder';

export const RPC_COMMITMENT = 'confirmed';
export const RPC_ROUTES = {
  getGenesisHash: 'RPC getGenesisHash',
  getAccountInfo: 'RPC getAccountInfo',
  getTokenSupply: 'RPC getTokenSupply',
  getTokenLargestAccounts: 'RPC getTokenLargestAccounts',
} as const;
export type RpcMethod = keyof typeof RPC_ROUTES;

/** Per-attempt timeout for an RPC call when another proven endpoint can still be tried (healthy calls take < 0.5 s). */
export const RPC_FAILOVER_ATTEMPT_MS = 3_500;
/**
 * `getTokenLargestAccounts` is slow by nature for widely held mints: a keyed endpoint (Helius, hosted 2026-12-03) answered it
 * for JUP in about 1.3-5.9 s and sometimes not within 6 s, so the 3.5 s failover cap timed it out and the retries opened the
 * shared RPC circuit for 30 s, degrading every assessment after it. It gets one attempt of up to 6 s per endpoint (still
 * clamped by the collection deadline), no retry after a TIMEOUT, and its failures never count toward the shared circuit
 * (`circuitExempt`; overlapping assessments must not add them up either). Its loss is covered by CoinGecko holder data (C2).
 */
export const RPC_HEAVY_ATTEMPT_MS = 6_000;

/**
 * Call-record label: the method template plus the endpoint HOST (never the scheme, path or query, so a keyed URL's
 * api-key never appears). Shows which configured endpoint answered each call when ordered failover is in play.
 * `jsonParsed` labels the supply cross-check fallback (getAccountInfo with jsonParsed encoding), so it is never mistaken
 * for the base64 mint-account read (release review HOSTED-4).
 */
export function rpcRouteLabel(method: RpcMethod, rpcUrl: string, variant: 'jsonParsed' | null = null): string {
  let host = 'endpoint';
  try {
    const h = new URL(rpcUrl).hostname;
    if (/^[a-z0-9.-]{1,100}$/.test(h)) host = h;
  } catch {
    // keep the placeholder
  }
  return `${RPC_ROUTES[method]}${variant ? `(${variant})` : ''} [${host}]`;
}
/** Route label for the supply cross-check fallback: the RPC node's own jsonParsed mint parser (independent of SENTINEL's decoder). */
export const RPC_SUPPLY_FALLBACK_ROUTE = 'RPC getAccountInfo(jsonParsed) supply cross-check';

/** Maximum account data we will decode (a mint with rich Token-2022 metadata is a few KB). */
export const MAX_ACCOUNT_DATA_BYTES = 64 * 1024;

export type RpcCallResult =
  | { ok: true; result: unknown; fetchedAtMs: number }
  | { ok: false; status: 'ERROR' | 'INVALID'; note: string; fetchedAtMs: number | null; transport: HttpFailure | null };

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function httpFailureNote(f: HttpFailure): string {
  const base = httpFailureBase(f);
  return f.deadlineStopped === true && f.outcome !== 'INVALID' ? `${base}; no retry: evidence collection deadline` : base;
}

function httpFailureBase(f: HttpFailure): string {
  switch (f.outcome) {
    case 'TIMEOUT':
      return 'request timed out';
    case 'NETWORK_ERROR':
      return 'network error';
    case 'HTTP_ERROR':
      return `HTTP ${f.httpStatus ?? 'error'}`;
    case 'TOO_LARGE':
      return 'response exceeded the size cap';
    case 'INVALID':
      return f.detail;
    case 'BUDGET_DENIED':
    case 'CIRCUIT_OPEN':
    case 'DISABLED':
      return f.detail;
    case 'CONFIG':
      return `refused: ${f.detail}`;
    case 'DEADLINE':
      return f.detail;
  }
}

/** One JSON-RPC request with budget/timeout/size/retry bounds. JSON-RPC errors become status ERROR (no retry). */
export async function rpcCall(
  env: HttpEnv,
  rpcUrl: string,
  method: RpcMethod,
  params: unknown[],
  id: number,
  maxBodyBytes: number,
  calls: ProviderCallRecord[],
  opts: { failoverAvailable?: boolean; routeVariant?: 'jsonParsed'; circuitExempt?: boolean; healthExempt?: boolean; coreHealthOnRefusal?: boolean } = {},
): Promise<RpcCallResult> {
  const isHeavy = method === 'getTokenLargestAccounts';
  const r = await requestJson(
    env,
    {
      provider: 'SOLANA_RPC',
      route: rpcRouteLabel(method, rpcUrl, opts.routeVariant ?? null),
      url: rpcUrl,
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      maxBodyBytes,
      noRetryOn429: opts.failoverAvailable === true,
      // With a fallback endpoint available, a slow endpoint must not consume the whole collection budget. The heavy
      // largest-accounts read gets one longer attempt instead (RPC_HEAVY_ATTEMPT_MS).
      timeoutMs: isHeavy ? RPC_HEAVY_ATTEMPT_MS : opts.failoverAvailable === true ? RPC_FAILOVER_ATTEMPT_MS : undefined,
      noRetryOnTimeout: isHeavy,
      circuitExempt: opts.circuitExempt ?? isHeavy,
      healthExempt: opts.healthExempt ?? isHeavy,
      coreHealthOnRefusal: opts.coreHealthOnRefusal === true && !isHeavy,
    },
    calls,
  );
  if (!r.ok) {
    return { ok: false, status: r.outcome === 'INVALID' ? 'INVALID' : 'ERROR', note: httpFailureNote(r), fetchedAtMs: r.fetchedAtMs, transport: r };
  }
  const j = r.data;
  if (!isObj(j) || j.jsonrpc !== '2.0' || j.id !== id) {
    return { ok: false, status: 'INVALID', note: 'malformed JSON-RPC envelope', fetchedAtMs: r.fetchedAtMs, transport: null };
  }
  if (j.error !== undefined) {
    const code = isObj(j.error) && Number.isSafeInteger(j.error.code) ? String(j.error.code) : 'unknown';
    return { ok: false, status: 'ERROR', note: `RPC error ${code}`, fetchedAtMs: r.fetchedAtMs, transport: null };
  }
  if (!('result' in j)) return { ok: false, status: 'INVALID', note: 'JSON-RPC result missing', fetchedAtMs: r.fetchedAtMs, transport: null };
  return { ok: true, result: j.result, fetchedAtMs: r.fetchedAtMs };
}

export type RpcNormalized<T> = { ok: true; value: T } | { ok: false; status: 'INVALID'; note: string };

function contextSlot(result: unknown): string | null {
  if (!isObj(result) || !isObj(result.context)) return null;
  const s = result.context.slot;
  return typeof s === 'number' && Number.isSafeInteger(s) && s >= 0 ? String(s) : null;
}

export function normalizeGenesis(result: unknown): RpcNormalized<{ genesisHash: string; matchesMainnet: boolean }> {
  if (typeof result !== 'string' || !isSolanaAddress(result)) return { ok: false, status: 'INVALID', note: 'genesis hash malformed' };
  return { ok: true, value: { genesisHash: result, matchesMainnet: result === SOLANA_MAINNET_GENESIS_HASH } };
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeBase64(s: string): Uint8Array | null {
  if (s.length % 4 !== 0 || !BASE64_RE.test(s)) return null;
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** getAccountInfo(mint, {encoding:'base64', commitment:'confirmed'}) => decoded mint account state at context.slot. */
export function normalizeAccountInfo(result: unknown): RpcNormalized<MintAccountInfo> {
  const slot = contextSlot(result);
  if (!isObj(result) || slot === null) return { ok: false, status: 'INVALID', note: 'account info context.slot missing' };
  const v = result.value;
  if (v === null) {
    return {
      ok: true,
      value: { state: 'NOT_FOUND', program: null, ownerProgram: null, dataLength: null, decimals: null, supplyRaw: null, mintAuthority: null, freezeAuthority: null, extensions: [], slot },
    };
  }
  if (!isObj(v)) return { ok: false, status: 'INVALID', note: 'account value malformed' };
  const owner = v.owner;
  if (typeof owner !== 'string' || !isSolanaAddress(owner)) return { ok: false, status: 'INVALID', note: 'account owner malformed' };
  const data = v.data;
  if (!Array.isArray(data) || data.length !== 2 || data[1] !== 'base64' || typeof data[0] !== 'string') {
    return { ok: false, status: 'INVALID', note: 'account data is not base64-encoded' };
  }
  if (data[0].length > Math.ceil((MAX_ACCOUNT_DATA_BYTES * 4) / 3) + 4) return { ok: false, status: 'INVALID', note: 'account data exceeds decoder cap' };
  const bytes = decodeBase64(data[0]);
  if (bytes === null) return { ok: false, status: 'INVALID', note: 'account data base64 malformed' };
  if (v.space !== undefined && v.space !== bytes.length) return { ok: false, status: 'INVALID', note: 'account space does not match data length' };
  return { ok: true, value: { ...decodeMintAccount(owner, bytes), slot } };
}

function rawU64(s: unknown): bigint | null {
  if (typeof s !== 'string') return null;
  try {
    const n = parseRawAmount(s, 20);
    return n <= U64_MAX ? n : null;
  } catch {
    return null;
  }
}

/** getTokenSupply(mint) => raw supply string + decimals (cross-checked against the decoded mint by the caller). */
export function normalizeTokenSupply(result: unknown): RpcNormalized<{ supplyRaw: string; decimals: number; slot: string | null }> {
  const slot = contextSlot(result);
  if (!isObj(result) || !isObj(result.value) || slot === null) return { ok: false, status: 'INVALID', note: 'token supply payload malformed' };
  const amount = rawU64(result.value.amount);
  const decimals = result.value.decimals;
  if (amount === null || typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    return { ok: false, status: 'INVALID', note: 'token supply amount/decimals malformed' };
  }
  return { ok: true, value: { supplyRaw: amount.toString(), decimals, slot } };
}

/**
 * Supply cross-check fallback when getTokenSupply is refused: the RPC node's jsonParsed parse of the same mint account.
 * Independent of SENTINEL's own base64 decoder, so agreement still cross-checks the decoder.
 */
export function normalizeParsedMintSupply(result: unknown): RpcNormalized<{ supplyRaw: string; decimals: number; slot: string | null }> {
  const slot = contextSlot(result);
  if (!isObj(result) || !isObj(result.value) || slot === null) return { ok: false, status: 'INVALID', note: 'parsed mint payload malformed' };
  const d = result.value.data;
  if (!isObj(d) || !isObj(d.parsed) || d.parsed.type !== 'mint' || !isObj(d.parsed.info)) return { ok: false, status: 'INVALID', note: 'account is not reported as a mint by the RPC parser' };
  if (d.program !== 'spl-token' && d.program !== 'spl-token-2022') return { ok: false, status: 'INVALID', note: 'parsed program is not SPL Token / Token-2022' };
  const amount = rawU64(d.parsed.info.supply);
  const decimals = d.parsed.info.decimals;
  if (amount === null || typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return { ok: false, status: 'INVALID', note: 'parsed supply/decimals malformed' };
  return { ok: true, value: { supplyRaw: amount.toString(), decimals, slot } };
}

export interface LargestAccounts extends TopAccountsInput {
  addresses: string[]; // same order as rawAmounts (token accounts, not owners)
  decimals: number | null;
}

/** getTokenLargestAccounts(mint) => up to 20 unique token accounts sorted by amount desc, address asc. */
export function normalizeLargestAccounts(result: unknown): RpcNormalized<LargestAccounts> {
  const slot = contextSlot(result);
  if (!isObj(result) || !Array.isArray(result.value) || slot === null) return { ok: false, status: 'INVALID', note: 'largest accounts payload malformed' };
  if (result.value.length > 20) return { ok: false, status: 'INVALID', note: 'largest accounts list longer than 20' };
  const byAddr = new Map<string, bigint>();
  let decimals: number | null = null;
  for (const e of result.value as unknown[]) {
    if (!isObj(e) || typeof e.address !== 'string' || !isSolanaAddress(e.address)) return { ok: false, status: 'INVALID', note: 'largest account entry malformed' };
    const amt = rawU64(e.amount);
    if (amt === null) return { ok: false, status: 'INVALID', note: 'largest account amount malformed' };
    if (typeof e.decimals === 'number') {
      if (decimals !== null && decimals !== e.decimals) return { ok: false, status: 'INVALID', note: 'inconsistent decimals across largest accounts' };
      decimals = e.decimals;
    }
    const prev = byAddr.get(e.address);
    if (prev !== undefined && prev !== amt) return { ok: false, status: 'INVALID', note: 'duplicate largest account with conflicting amounts' };
    byAddr.set(e.address, amt);
  }
  const rows = [...byAddr.entries()].sort((a, b) => (a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    ok: true,
    value: { rawAmounts: rows.map((r) => r[1].toString()), addresses: rows.map((r) => r[0]), sampleSize: rows.length, slot, decimals },
  };
}
