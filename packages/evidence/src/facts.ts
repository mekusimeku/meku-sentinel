/**
 * Fact construction. Facts are small normalized observations with provenance; they never embed raw provider
 * payloads, URLs with secrets or credentials. Every fact is finalized with its JCS/SHA-256 digest.
 */
import {
  finalizeFact,
  type EvidenceField,
  type FactSource,
  type FactStatus,
  type FactValue,
  type NormalizedFact,
  type Unit,
} from '@sentinel/contracts';

export const FACT_IDS = {
  tokenName: 'ev:market.token_name',
  tokenSymbol: 'ev:market.token_symbol',
  poolSelected: 'ev:market.pool_selected',
  poolOrientation: 'ev:market.pool_orientation',
  poolCounterpart: 'ev:market.pool_counterpart',
  poolReserveUsd: 'ev:market.pool_reserve_usd',
  poolCandidates: 'ev:market.pool_candidates',
  pricePrimary: 'ev:market.price_primary',
  priceSecondary: 'ev:market.price_secondary',
  return5mCloseNow: 'ev:market.return_5m.close_now',
  return5mClose5m: 'ev:market.return_5m.close_5m',
  genesis: 'ev:chain.genesis',
  mintAccount: 'ev:chain.mint_account',
  mintProgram: 'ev:chain.mint_program',
  mintDecimals: 'ev:chain.mint_decimals',
  mintSupply: 'ev:chain.mint_supply',
  mintAuthority: 'ev:chain.mint_authority',
  freezeAuthority: 'ev:chain.freeze_authority',
  mintExtensions: 'ev:chain.mint_extensions',
  tokenSupply: 'ev:chain.token_supply',
  tokenSupplyDecimals: 'ev:chain.token_supply_decimals',
  topAccounts: 'ev:chain.top_accounts',
  holdersTop20: 'ev:market.holders_top20_pct',
  issuerContext: 'ev:market.issuer_context',
  poolsExcluded: 'ev:market.pools_excluded_counterpart',
  poolsInactive: 'ev:market.pools_excluded_inactive',
} as const;

/** Per-rank top token account amount fact id, e.g. ev:chain.top_account.03 */
export function topAccountFactId(rank: number): string {
  return `ev:chain.top_account.${String(rank).padStart(2, '0')}`;
}

export const GECKOTERMINAL_POOL_URL = (pool: string): string => `https://www.geckoterminal.com/solana/pools/${pool}`;
export const GECKOTERMINAL_TOKEN_URL = (mint: string): string => `https://www.geckoterminal.com/solana/tokens/${mint}`;
export const EXPLORER_ADDRESS_URL = (addr: string): string => `https://explorer.solana.com/address/${addr}`;

export interface FactInput {
  id: string;
  source: FactSource;
  route: string;
  mint: string;
  pool?: string | null;
  metric: string;
  value: FactValue | null;
  unit: Unit | null;
  fetchedAt: string;
  observedAt?: string | null;
  slot?: string | null;
  provenanceUrl?: string | null;
  status: FactStatus;
  limitations?: string[];
}

export function makeFact(i: FactInput): Promise<NormalizedFact> {
  return finalizeFact({
    id: i.id,
    source: i.source,
    route: i.route,
    chain: 'solana',
    mint: i.mint,
    pool: i.pool ?? null,
    metric: i.metric,
    value: i.value,
    unit: i.unit,
    fetchedAt: i.fetchedAt,
    observedAt: i.observedAt ?? null,
    slot: i.slot ?? null,
    provenanceUrl: i.provenanceUrl ?? null,
    status: i.status,
    limitations: [...(i.limitations ?? [])],
  });
}

/** Builds an EvidenceField without undefined-valued keys (JCS rejects undefined). */
export function evidenceField<T>(
  status: FactStatus,
  value: T | null,
  factIds: string[],
  observedAt: string | null,
  fetchedAt: string | null,
  note?: string | null,
): EvidenceField<T> {
  const f: EvidenceField<T> = { status, value, factIds: [...factIds], observedAt, fetchedAt };
  if (note) f.note = note;
  return f;
}

/** Collects facts and rejects duplicate ids (the evidence digest requires unique ids). */
export class FactSet {
  private readonly items: NormalizedFact[] = [];
  private readonly ids = new Set<string>();
  async add(i: FactInput): Promise<string> {
    if (this.ids.has(i.id)) throw new Error(`duplicate fact id ${i.id}`);
    this.ids.add(i.id);
    this.items.push(await makeFact(i));
    return i.id;
  }
  list(): NormalizedFact[] {
    return [...this.items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
}
