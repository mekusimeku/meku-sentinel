/**
 * Synthetic REPLAY_FIXTURE bundles for the Replay / Challenge Lab. These are clearly labelled fixtures
 * (source REPLAY_FIXTURE, route replay://fixture/..., no provenance URLs) — never market data.
 * The baseline is fully valid: positive reserve, fresh price, aligned secondary price with the requested
 * divergence, SPL Token mint without authorities, mainnet genesis, low holder concentration.
 */
import {
  base58Encode,
  isSolanaAddress,
  parseDecimal,
  Rational,
  SOLANA_MAINNET_GENESIS_HASH,
  SPL_TOKEN_PROGRAM_ID,
  toRfc3339,
  TOKEN_2022_PROGRAM_ID,
  type EvidenceField,
  type MintAccountInfo,
  type PolicyEvidence,
  type PoolSelection,
  type PricePoint,
  type Return5mInput,
  type TopAccountsInput,
} from '@sentinel/contracts';
import { evidenceField, FACT_IDS, FactSet, topAccountFactId, type FactInput } from './facts';
import type { EvidenceBundle, PoolCandidate, SyntheticParams } from './types';

/** base58(sha256("meku-sentinel/replay-fixture/mint/v1")) — a fixed synthetic mint (not a real token). */
export const SYNTHETIC_REPLAY_MINT = '3ysT4Z8wDuXrNRWgdSrj4QhxKvPVprPmiUHkE35gbu3u';
export const SYNTHETIC_POOL_PRIMARY = 'GvWSJKsJ9wuX3LXE6E1PRiFkHzsQMyhS8Yh91zivDZPx'; // sha256(".../pool/1")
export const SYNTHETIC_POOL_SECONDARY = 'HPKDoxfwczDSJCcqwQtjX8GJyYTmReni5oNKVWnzc21J'; // sha256(".../pool/2")
export const SYNTHETIC_QUOTE_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'; // real USDC mint as the (eligible) counterpart of the synthetic replay token; prices are synthetic
/** A Token-2022 extension discriminator that no released program version defines (used for UNKNOWN_EXTENSION). */
export const SYNTHETIC_UNKNOWN_EXTENSION_TYPE = 64000;
export const SYNTHETIC_SLOT = '300000000';
export const SYNTHETIC_DECIMALS = 6;
export const SYNTHETIC_SUPPLY_RAW = '1000000000000000'; // 1e9 whole tokens
export const SYNTHETIC_FRESH_AGE_MS = 5_000;
export const SYNTHETIC_STALE_AGE_MS = 3_600_000;

export const SYNTHETIC_BASELINE: Readonly<SyntheticParams> = Object.freeze({
  reserveUsd: '1000000',
  priceStale: false,
  unknownExtension: false,
  priceDivergence: '0',
});

export type ReplayChange = 'LOWER_RESERVE' | 'REMOVE_PRICE' | 'STALE_PRICE' | 'DIVERGE_PRICE' | 'RESTORE';
export const REPLAY_LOWER_RESERVE_USD = '1000';
export const REPLAY_DIVERGENCE = '0.2';

/** Maps a Challenge Lab injection onto synthetic parameters (cumulative; RESTORE returns the baseline). */
export function applyReplayChange(current: SyntheticParams, change: ReplayChange): SyntheticParams {
  switch (change) {
    case 'LOWER_RESERVE':
      return { ...current, reserveUsd: REPLAY_LOWER_RESERVE_USD };
    case 'REMOVE_PRICE':
      return { ...current, removePrice: true };
    case 'STALE_PRICE':
      return { ...current, priceStale: true };
    case 'DIVERGE_PRICE':
      return { ...current, priceDivergence: REPLAY_DIVERGENCE };
    case 'RESTORE':
      return { ...SYNTHETIC_BASELINE };
  }
}

async function syntheticAddress(label: string): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(label));
  return base58Encode(new Uint8Array(h));
}

const LIMITATION = 'synthetic replay fixture; not market or chain data';

export async function buildSyntheticBundle(mint: string, params: SyntheticParams, nowMs: number): Promise<EvidenceBundle> {
  if (!isSolanaAddress(mint)) throw new TypeError('mint must be a canonical Solana address');
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) throw new RangeError('nowMs must be a positive integer');
  const d = parseDecimal(params.priceDivergence);
  const two = Rational.of(2n);
  if (d.gte(two)) throw new RangeError('priceDivergence must be < 2');
  let reserve: Rational | null = null;
  if (params.reserveUsd !== null) reserve = parseDecimal(params.reserveUsd);

  const facts = new FactSet();
  const fetchedAt = toRfc3339(nowMs);
  const fx = (field: string, f: Omit<FactInput, 'source' | 'route' | 'mint' | 'fetchedAt'> & { fetchedAt?: string }): Promise<string> =>
    facts.add({ source: 'REPLAY_FIXTURE', route: `replay://fixture/${field}`, mint, fetchedAt, provenanceUrl: null, ...f, limitations: [LIMITATION, ...(f.limitations ?? [])] });

  // Prices: centre 2 USD; primary = 2 + d, secondary = 2 - d  =>  |p1-p2| / ((p1+p2)/2) = d exactly.
  const p1 = two.add(d).toString();
  const p2 = two.sub(d).toString();
  const priceMs = nowMs - (params.priceStale ? SYNTHETIC_STALE_AGE_MS : SYNTHETIC_FRESH_AGE_MS);
  const priceAt = toRfc3339(Math.floor(priceMs / 1000) * 1000);

  // --- context text ---
  await fx('token', { id: FACT_IDS.tokenName, metric: 'token_name', value: { type: 'text', value: 'MEKU Replay Fixture' }, unit: 'NONE', status: 'OK' });
  await fx('token', { id: FACT_IDS.tokenSymbol, metric: 'token_symbol', value: { type: 'text', value: 'SYNTH' }, unit: 'NONE', status: 'OK' });

  // --- pools ---
  const activity = { buysM5: 12, sellsM5: 9, buysH1: 140, sellsH1: 131, volumeUsdM5: '5120.5', volumeUsdH1: '61234.25' };
  const primary: PoolCandidate | null =
    reserve === null
      ? null
      : { address: SYNTHETIC_POOL_PRIMARY, orientation: 'BASE', counterpartMint: SYNTHETIC_QUOTE_MINT, reserveUsd: reserve.toString(), dex: 'replay-dex', name: 'SYNTH / QUOTE', activity };
  const secondaryReserve = reserve !== null && reserve.isPositive() ? reserve.div(two).toString() : '500000';
  const secondary: PoolCandidate = { address: SYNTHETIC_POOL_SECONDARY, orientation: 'BASE', counterpartMint: SYNTHETIC_QUOTE_MINT, reserveUsd: secondaryReserve, dex: 'replay-dex', name: 'SYNTH / QUOTE (2)', activity };
  const pools: PoolCandidate[] = primary !== null && reserve !== null && reserve.isPositive() ? [primary, secondary] : [];
  const poolIds = [FACT_IDS.poolSelected, FACT_IDS.poolOrientation, FACT_IDS.poolCounterpart, FACT_IDS.poolReserveUsd, FACT_IDS.poolCandidates];
  let pool: EvidenceField<PoolSelection>;
  if (primary !== null) {
    const pa = primary.address;
    await fx('pool', { id: FACT_IDS.poolSelected, pool: pa, metric: 'pool_selected', value: { type: 'address', value: pa }, unit: 'NONE', status: 'OK' });
    await fx('pool', { id: FACT_IDS.poolOrientation, pool: pa, metric: 'pool_orientation', value: { type: 'enum', value: 'BASE' }, unit: 'NONE', status: 'OK' });
    await fx('pool', { id: FACT_IDS.poolCounterpart, pool: pa, metric: 'pool_counterpart_mint', value: { type: 'address', value: SYNTHETIC_QUOTE_MINT }, unit: 'NONE', status: 'OK' });
    await fx('pool', { id: FACT_IDS.poolReserveUsd, pool: pa, metric: 'pool_reserve_usd', value: { type: 'decimal', value: primary.reserveUsd }, unit: 'USD', status: 'OK' });
    await fx('pool', { id: FACT_IDS.poolCandidates, pool: pa, metric: 'eligible_pool_count', value: { type: 'integer', value: pools.length }, unit: 'COUNT', status: 'OK' });
    pool = evidenceField('OK', { address: pa, orientation: 'BASE', counterpartMint: SYNTHETIC_QUOTE_MINT, reserveUsd: primary.reserveUsd, dex: primary.dex, candidates: pools.length, name: primary.name }, poolIds, null, fetchedAt);
  } else {
    for (const id of poolIds) await fx('pool', { id, metric: id.slice('ev:market.'.length), value: null, unit: null, status: 'MISSING', limitations: ['fixture: reserve removed'] });
    pool = evidenceField<PoolSelection>('MISSING', null, poolIds, null, fetchedAt, 'fixture: no pool reserve');
  }

  // --- prices ---
  let pricePrimary: EvidenceField<PricePoint>;
  if (params.removePrice) {
    await fx('price_primary', { id: FACT_IDS.pricePrimary, pool: SYNTHETIC_POOL_PRIMARY, metric: 'price_usd_primary', value: null, unit: 'USD_PER_TOKEN', status: 'MISSING', limitations: ['fixture: price removed'] });
    pricePrimary = evidenceField<PricePoint>('MISSING', null, [FACT_IDS.pricePrimary], null, fetchedAt, 'fixture: price removed');
  } else {
    await fx('price_primary', { id: FACT_IDS.pricePrimary, pool: SYNTHETIC_POOL_PRIMARY, metric: 'price_usd_primary', value: { type: 'decimal', value: p1 }, unit: 'USD_PER_TOKEN', observedAt: priceAt, status: 'OK' });
    pricePrimary = evidenceField('OK', { priceUsd: p1, pool: SYNTHETIC_POOL_PRIMARY, tradeTx: null }, [FACT_IDS.pricePrimary], priceAt, fetchedAt);
  }
  await fx('price_secondary', { id: FACT_IDS.priceSecondary, pool: SYNTHETIC_POOL_SECONDARY, metric: 'price_usd_secondary', value: { type: 'decimal', value: p2 }, unit: 'USD_PER_TOKEN', observedAt: priceAt, status: 'OK' });
  const priceSecondary = evidenceField<PricePoint>('OK', { priceUsd: p2, pool: SYNTHETIC_POOL_SECONDARY, tradeTx: null }, [FACT_IDS.priceSecondary], priceAt, fetchedAt);

  // --- 5-minute return (flat) ---
  const tNowSec = Math.floor(priceMs / 60_000) * 60;
  const r5: Return5mInput = { closeNow: p1, close5m: p1, tNow: toRfc3339(tNowSec * 1000), t5m: toRfc3339((tNowSec - 300) * 1000), pool: SYNTHETIC_POOL_PRIMARY };
  await fx('ohlcv', { id: FACT_IDS.return5mCloseNow, pool: SYNTHETIC_POOL_PRIMARY, metric: 'ohlcv_close_now', value: { type: 'decimal', value: r5.closeNow }, unit: 'USD_PER_TOKEN', observedAt: r5.tNow, status: 'OK' });
  await fx('ohlcv', { id: FACT_IDS.return5mClose5m, pool: SYNTHETIC_POOL_PRIMARY, metric: 'ohlcv_close_5m', value: { type: 'decimal', value: r5.close5m }, unit: 'USD_PER_TOKEN', observedAt: r5.t5m, status: 'OK' });
  const return5m = evidenceField('OK', r5, [FACT_IDS.return5mCloseNow, FACT_IDS.return5mClose5m], r5.tNow, fetchedAt);

  // --- chain ---
  await fx('genesis', { id: FACT_IDS.genesis, metric: 'genesis_hash', value: { type: 'text', value: SOLANA_MAINNET_GENESIS_HASH }, unit: 'NONE', status: 'OK' });
  const network = evidenceField('OK', { genesisHash: SOLANA_MAINNET_GENESIS_HASH, matchesMainnet: true }, [FACT_IDS.genesis], null, fetchedAt);

  const extensions: MintAccountInfo['extensions'] = params.unknownExtension
    ? [{ type: SYNTHETIC_UNKNOWN_EXTENSION_TYPE, name: 'Unknown', known: false, detail: { valueLength: 4 } }]
    : [];
  const program = params.unknownExtension ? 'TOKEN_2022' : 'SPL_TOKEN';
  const mintInfo: MintAccountInfo = {
    state: 'MINT',
    program,
    ownerProgram: program === 'TOKEN_2022' ? TOKEN_2022_PROGRAM_ID : SPL_TOKEN_PROGRAM_ID,
    dataLength: params.unknownExtension ? 174 : 82,
    decimals: SYNTHETIC_DECIMALS,
    supplyRaw: SYNTHETIC_SUPPLY_RAW,
    mintAuthority: null,
    freezeAuthority: null,
    extensions,
    slot: SYNTHETIC_SLOT,
  };
  const mintIds = [
    await fx('mint_account', { id: FACT_IDS.mintAccount, metric: 'mint_account_state', value: { type: 'enum', value: 'MINT' }, unit: 'NONE', slot: SYNTHETIC_SLOT, status: 'OK' }),
    await fx('mint_account', { id: FACT_IDS.mintProgram, metric: 'token_program', value: { type: 'enum', value: program }, unit: 'NONE', slot: SYNTHETIC_SLOT, status: 'OK' }),
    await fx('mint_account', { id: FACT_IDS.mintDecimals, metric: 'mint_decimals', value: { type: 'integer', value: SYNTHETIC_DECIMALS }, unit: 'DECIMALS', slot: SYNTHETIC_SLOT, status: 'OK' }),
    await fx('mint_account', { id: FACT_IDS.mintSupply, metric: 'mint_supply_raw', value: { type: 'u64', value: SYNTHETIC_SUPPLY_RAW }, unit: 'RAW_BASE_UNITS', slot: SYNTHETIC_SLOT, status: 'OK' }),
    await fx('mint_account', { id: FACT_IDS.mintAuthority, metric: 'mint_authority', value: { type: 'address', value: null }, unit: 'NONE', slot: SYNTHETIC_SLOT, status: 'OK' }),
    await fx('mint_account', { id: FACT_IDS.freezeAuthority, metric: 'freeze_authority', value: { type: 'address', value: null }, unit: 'NONE', slot: SYNTHETIC_SLOT, status: 'OK' }),
    await fx('mint_account', { id: FACT_IDS.mintExtensions, metric: 'token_2022_extensions', value: { type: 'extensions', value: extensions }, unit: 'NONE', slot: SYNTHETIC_SLOT, status: 'OK' }),
  ];
  const mintAccount = evidenceField('OK', mintInfo, mintIds, null, fetchedAt);

  await fx('token_supply', { id: FACT_IDS.tokenSupply, metric: 'token_supply_raw', value: { type: 'u64', value: SYNTHETIC_SUPPLY_RAW }, unit: 'RAW_BASE_UNITS', slot: SYNTHETIC_SLOT, status: 'OK' });
  await fx('token_supply', { id: FACT_IDS.tokenSupplyDecimals, metric: 'token_supply_decimals', value: { type: 'integer', value: SYNTHETIC_DECIMALS }, unit: 'DECIMALS', slot: SYNTHETIC_SLOT, status: 'OK' });
  const supplyCheck = evidenceField('OK', { supplyRaw: SYNTHETIC_SUPPLY_RAW, decimals: SYNTHETIC_DECIMALS, slot: SYNTHETIC_SLOT }, [FACT_IDS.tokenSupply, FACT_IDS.tokenSupplyDecimals], null, fetchedAt);

  // 20 accounts holding 1.00%, 0.95%, ..., 0.05% of supply (top-10 share 7.75%).
  const rawAmounts: string[] = [];
  const topIds: string[] = [await fx('top_accounts', { id: FACT_IDS.topAccounts, metric: 'top_token_accounts_sampled', value: { type: 'integer', value: 20 }, unit: 'COUNT', slot: SYNTHETIC_SLOT, status: 'OK' })];
  for (let i = 0; i < 20; i++) {
    const amt = (BigInt(20 - i) * 500_000_000_000n).toString();
    rawAmounts.push(amt);
    const addr = await syntheticAddress(`meku-sentinel/replay-fixture/token-account/${i + 1}`);
    topIds.push(await fx('top_accounts', { id: topAccountFactId(i + 1), metric: 'token_account_amount_raw', value: { type: 'u64', value: amt }, unit: 'RAW_BASE_UNITS', slot: SYNTHETIC_SLOT, status: 'OK', limitations: [`synthetic token account ${addr}`] }));
  }
  const topAccounts = evidenceField<TopAccountsInput>('OK', { rawAmounts, sampleSize: 20, slot: SYNTHETIC_SLOT }, topIds, null, fetchedAt);

  const evidence: PolicyEvidence = { network, mintAccount, supplyCheck, topAccounts, pool, pricePrimary, priceSecondary, return5m, findings: [], conditions: [] };
  return { mint, facts: facts.list(), evidence, pools, calls: [], context: { symbol: 'SYNTH', name: 'MEKU Replay Fixture' } };
}
