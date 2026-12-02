/**
 * SYNTHETIC test fixtures for @sentinel/agent (environment: unit). Hand-written, schema-shaped data;
 * no provider responses, no real market values. Addresses are synthetic base58 encodings of fixed bytes
 * (except well-known program/mint constants), so they are valid Solana address strings.
 */
import {
  base58Encode,
  finalizeFact,
  type AgentTrace,
  type ChallengeFinding,
  type Decision,
  type DerivedMetric,
  type FactStatus,
  type FactValue,
  type NormalizedFact,
  type NormalizedIntent,
  type PolicyEvidence,
  type PolicyResult,
  type ProviderCallRecord,
  type Reason,
  type ReasonCode,
  type Unit,
} from '@sentinel/contracts';
import type { AgentToolPort, EvidenceBundle, ModelCompletion, ModelProvider, ModelRequest, ToolRunResult, ToolSpec } from '@sentinel/agent';

export function syntheticAddress(seed: number): string {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = (seed * 31 + i * 7 + 1) % 251;
  b[0] = 7 + (seed % 200);
  return base58Encode(b);
}

export const MINT = syntheticAddress(1);
export const POOL_A = syntheticAddress(2);
export const POOL_B = syntheticAddress(3);
export const POOL_C = syntheticAddress(4);
export const QUOTE_MINT = syntheticAddress(5);
export const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);

export const INTENT: NormalizedIntent = { chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1' };

/** Mirrors the shape of the evidence lane's OPTIONAL_TOOLS (names/args), as synthetic test data. */
export const SPECS: readonly ToolSpec[] = [
  { name: 'cg_token_info_crosscheck', description: 'Compare provider token info authority flags with the chain-decoded mint account.', args: {}, costUnits: 1 },
  { name: 'pool_price_crosscheck', description: 'Fetch the newest trade of another eligible pool (not the primary) and compare price and timestamp.', args: { pool: { type: 'pool' } }, costUnits: 1 },
  { name: 'ohlcv_context_1h', description: 'Hourly OHLCV for an eligible pool, as context only.', args: { pool: { type: 'pool' } }, costUnits: 1 },
  { name: 'pool_activity_context', description: 'Buy/sell counts and USD volume for an eligible pool from the snapshot; no network call.', args: { pool: { type: 'pool' } }, costUnits: 0 },
];

interface FactSpec {
  id: string;
  metric: string;
  value: FactValue | null;
  unit?: Unit | null;
  status?: FactStatus;
  source?: NormalizedFact['source'];
  pool?: string | null;
}

export async function fact(s: FactSpec): Promise<NormalizedFact> {
  return finalizeFact({
    id: s.id,
    source: s.source ?? 'REPLAY_FIXTURE',
    route: 'SYNTHETIC',
    chain: 'solana',
    mint: MINT,
    pool: s.pool ?? null,
    metric: s.metric,
    value: s.value,
    unit: s.unit ?? null,
    fetchedAt: new Date(T0).toISOString(),
    observedAt: new Date(T0 - 20_000).toISOString(),
    slot: null,
    provenanceUrl: null,
    status: s.status ?? 'OK',
    limitations: ['synthetic test fixture'],
  });
}

export async function baseFacts(opts: { name?: string; symbol?: string } = {}): Promise<NormalizedFact[]> {
  return Promise.all([
    fact({ id: 'ev:market.token_name', metric: 'token_name', value: { type: 'text', value: opts.name ?? 'Synthetic Long Tail' }, source: 'REPLAY_FIXTURE' }),
    fact({ id: 'ev:market.token_symbol', metric: 'token_symbol', value: { type: 'text', value: opts.symbol ?? 'SYNLT' } }),
    fact({ id: 'ev:market.pool_selected', metric: 'pool_selected', value: { type: 'address', value: POOL_A }, pool: POOL_A }),
    fact({ id: 'ev:market.pool_reserve_usd', metric: 'pool_reserve_usd', value: { type: 'decimal', value: '182340.55' }, unit: 'USD', pool: POOL_A }),
    fact({ id: 'ev:market.price_primary', metric: 'price_usd', value: { type: 'decimal', value: '0.0031874' }, unit: 'USD_PER_TOKEN', pool: POOL_A }),
    fact({ id: 'ev:market.price_secondary', metric: 'price_usd', value: null, unit: 'USD_PER_TOKEN', status: 'MISSING', pool: POOL_B }),
    fact({ id: 'ev:market.return_5m.close_now', metric: 'ohlcv_close', value: { type: 'decimal', value: '0.0031874' }, unit: 'USD_PER_TOKEN', pool: POOL_A }),
    fact({ id: 'ev:market.return_5m.close_5m', metric: 'ohlcv_close', value: { type: 'decimal', value: '0.0031102' }, unit: 'USD_PER_TOKEN', pool: POOL_A }),
    fact({ id: 'ev:chain.genesis', metric: 'genesis_hash', value: { type: 'text', value: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' }, source: 'REPLAY_FIXTURE' }),
    fact({ id: 'ev:chain.mint_account', metric: 'mint_account_state', value: { type: 'enum', value: 'MINT' } }),
    fact({ id: 'ev:chain.mint_program', metric: 'token_program', value: { type: 'enum', value: 'SPL_TOKEN' } }),
    fact({ id: 'ev:chain.mint_supply', metric: 'supply_raw', value: { type: 'u64', value: '999847211000000' }, unit: 'RAW_BASE_UNITS' }),
    fact({ id: 'ev:chain.mint_authority', metric: 'mint_authority', value: { type: 'address', value: null } }),
    fact({ id: 'ev:chain.freeze_authority', metric: 'freeze_authority', value: { type: 'address', value: null } }),
    fact({ id: 'ev:chain.top_accounts', metric: 'top_accounts_share', value: { type: 'decimal', value: '0.2141' }, unit: 'RATIO' }),
  ]);
}

function field<T>(value: T | null, factIds: string[], status: FactStatus = 'OK') {
  return { status, value, factIds, observedAt: null, fetchedAt: null };
}

export function syntheticEvidence(): PolicyEvidence {
  return {
    network: field({ genesisHash: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', matchesMainnet: true }, ['ev:chain.genesis']),
    mintAccount: field(null, ['ev:chain.mint_account']),
    supplyCheck: field(null, ['ev:chain.mint_supply']),
    topAccounts: field(null, ['ev:chain.top_accounts']),
    pool: field({ address: POOL_A, orientation: 'BASE', counterpartMint: QUOTE_MINT, reserveUsd: '182340.55', dex: 'synthetic-dex', candidates: 2, name: 'SYNLT / USDC' }, ['ev:market.pool_selected']),
    pricePrimary: field(null, ['ev:market.price_primary']),
    priceSecondary: field(null, ['ev:market.price_secondary'], 'MISSING'),
    return5m: field(null, ['ev:market.return_5m.close_now']),
    findings: [],
    conditions: [],
  };
}

export async function makeBundle(opts: { name?: string; symbol?: string; poolName?: string } = {}): Promise<EvidenceBundle> {
  return {
    mint: MINT,
    facts: await baseFacts(opts),
    evidence: syntheticEvidence(),
    pools: [
      { address: POOL_A, orientation: 'BASE', counterpartMint: QUOTE_MINT, reserveUsd: '182340.55', dex: 'synthetic-dex', name: opts.poolName ?? 'SYNLT / USDC' },
      { address: POOL_B, orientation: 'QUOTE', counterpartMint: QUOTE_MINT, reserveUsd: '40211.9', dex: 'synthetic-dex-2', name: 'USDC / SYNLT' },
    ],
    calls: [],
    context: { symbol: opts.symbol ?? 'SYNLT', name: opts.name ?? 'Synthetic Long Tail' },
  };
}

function reason(code: ReasonCode, severity: Reason['severity'], field: string | null, factIds: string[], message: string): Reason {
  return { code, severity, field, factIds, message };
}

export function metric(name: DerivedMetric['name'], value: string | null, threshold: string | null, status: DerivedMetric['status'], inputs: string[], label: string, comparator: DerivedMetric['comparator'] = '>'): DerivedMetric {
  return { name, formula: 'synthetic', label, value, approximate: false, threshold, comparator, status, inputs };
}

/** Provisional PolicyResult for a decision (synthetic reasons/metrics consistent with the decision). */
export function makeResult(decision: Decision): PolicyResult {
  const reasons: Reason[] = [];
  if (decision === 'BLOCK') reasons.push(reason('EXPOSURE_ABOVE_MAXIMUM', 'BLOCK', 'pool', ['ev:market.pool_reserve_usd'], 'Exposure 0.0061 exceeds maximum 0.005.'));
  if (decision !== 'ALLOW') reasons.push(reason('PRICE_CROSS_CHECK_UNAVAILABLE', 'REVIEW', 'priceSecondary', ['ev:market.price_secondary'], 'Secondary pool price is MISSING; cross-check unavailable.'));
  reasons.push(reason('SINGLE_PROVIDER_FAMILY', 'INFO', null, [], 'Market data comes from a single provider family.'));
  return {
    decision,
    reasons,
    coverage: { valid: decision === 'ALLOW' ? 8 : 7, required: 8 },
    metrics: [
      metric('exposureRatio', decision === 'BLOCK' ? '0.0061' : '0.001371', '0.005', decision === 'BLOCK' ? 'VIOLATION' : 'OK', ['ev:market.pool_reserve_usd'], 'Exposure (notional / reported pool reserve)'),
      metric('priceDivergence', null, '0.05', 'UNAVAILABLE', ['ev:market.price_primary', 'ev:market.price_secondary'], 'Price divergence between pools'),
      metric('absReturn5m', '0.024821', '0.2', 'OK', ['ev:market.return_5m.close_now', 'ev:market.return_5m.close_5m'], 'Absolute 5m return'),
    ],
    evaluatedAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 60_000).toISOString(),
  };
}

export const DECISION_RANK: Record<Decision, number> = { ALLOW: 0, REVIEW: 1, BLOCK: 2 };

/** Tiny stub policy for invariant tests: findings can only downgrade (ALLOW -> REVIEW). */
export function stubPolicy(provisional: PolicyResult, findings: ChallengeFinding[]): Decision {
  if (findings.length > 0 && provisional.decision === 'ALLOW') return 'REVIEW';
  return provisional.decision;
}

export type Scripted = string | object | Error | ((req: ModelRequest) => Promise<ModelCompletion>);

/** Fake ModelProvider: returns scripted outputs in order; records every request (tests only). */
export function fakeProvider(script: Scripted[], opts: { model?: string } = {}): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  let i = 0;
  return {
    provider: 'cloudflare-workers-ai',
    model: opts.model ?? '@cf/test/fake-model',
    requests,
    async complete(req: ModelRequest): Promise<ModelCompletion> {
      requests.push(req);
      const s = script[Math.min(i++, script.length - 1)];
      if (s === undefined) throw new Error('script exhausted');
      if (typeof s === 'function') return s(req);
      if (s instanceof Error) throw s;
      return { text: typeof s === 'string' ? s : JSON.stringify(s), inputTokens: 100, outputTokens: 50 };
    },
  };
}

export function okToolResult(tool: string, n = 1, findings: ChallengeFinding[] = [], calls: ProviderCallRecord[] = []): Promise<ToolRunResult> {
  return Promise.all(
    Array.from({ length: n }, (_, k) => fact({ id: `ev:tool.${tool}.${k + 1}`, metric: `${tool}_value`, value: { type: 'enum', value: 'CONSISTENT' } })),
  ).then((facts) => ({ facts, findings, calls, summary: { outcome: 'OK' } }));
}

/** Fake AgentToolPort recording calls; `impl` decides the result per call. */
export function fakeTools(impl?: (tool: string, args: Record<string, string>) => Promise<ToolRunResult>, specs: readonly ToolSpec[] = SPECS): AgentToolPort & { calls: Array<{ tool: string; args: Record<string, string> }> } {
  const calls: Array<{ tool: string; args: Record<string, string> }> = [];
  return {
    calls,
    specs: () => specs,
    async run(tool, args) {
      calls.push({ tool, args });
      return impl ? impl(tool, args) : okToolResult(tool);
    },
  };
}

export function validPlan(over: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    questions: ['Does the secondary pool confirm the primary price?'],
    tool_calls: [{ tool: 'pool_price_crosscheck', args: { pool: POOL_B } }],
    uncertainties: ['The secondary price observation is missing.'],
    claim_evidence_ids: ['ev:market.price_secondary', 'ev:market.pool_reserve_usd'],
    ...over,
  };
}

export const EMPTY_PLAN = { questions: [], tool_calls: [], uncertainties: [], claim_evidence_ids: [] };

export function validExplanation(): Record<string, unknown> {
  return {
    sentences: [
      { text: 'The secondary pool price is missing, so the price cross-check could not be completed.', evidence_ids: ['ev:market.price_secondary'] },
      { text: 'Exposure relative to the reported pool reserve stays within the configured limit.', evidence_ids: ['ev:market.pool_reserve_usd'] },
    ],
  };
}

export function traceKinds(t: AgentTrace): string[] {
  return t.rejected.map((r) => r.kind);
}
