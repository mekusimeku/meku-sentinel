/**
 * SYNTHETIC TEST FIXTURES — hand-written, schema-shaped documents for the web UI tests only.
 * Environment: fixture (no network, no real provider data). Never shipped in apps/web/dist.
 * Mint and pool addresses are derived from SHA-256 of labels: valid base58 shapes, not real tokens.
 * Receipts are signed with a throwaway Ed25519 key generated per test run.
 */
import {
  POLICY_ID, base58Encode, base64UrlEncode, canonicalize, intentHash, sha256Hex, toRfc3339, utf8,
  type AgentTrace, type Assessment, type Decision, type DerivedMetric, type Environment, type KeySet, type NormalizedFact,
  type NormalizedIntent, type PolicyConfig, type ProviderCallRecord, type Reason, type ReceiptPayload, type ReceiptStatus,
  type SignedReceipt, type WatchEvent, type WatchState,
} from '@sentinel/contracts';

export const FIXTURE_LABEL = 'SYNTHETIC TEST FIXTURE';
export const ISSUER = 'https://sentinel.example';
export const AUDIENCE = 'sentinel-consumer-v1'; // the deployment's audience (apps/worker wrangler SENTINEL_AUDIENCE), pinned by the browser consumer
export const HOSTILE_NAME = '<script>window.__pwned=1</script><img src=x onerror="window.__pwned=2">';

async function addr(label: string): Promise<string> {
  const hex = await sha256Hex(`synthetic:${label}`);
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  b[0] = (b[0]! % 200) + 1; // avoid leading zero bytes so base58 round-trips at full length
  return base58Encode(b);
}

export interface Keys { kid: string; env: Environment; priv: CryptoKey; x: string }
export async function makeKey(env: Environment, suffix = 'Ab12Cd34'): Promise<Keys> {
  const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { kid: `${env}-20261202-${suffix}`, env, priv: kp.privateKey, x: base64UrlEncode(raw) };
}

export function keyset(k: Keys, nowMs: number, over: Partial<KeySet['keys'][number]> = {}): KeySet {
  return {
    issuer: k.env === 'replay' ? `${ISSUER}/replay` : ISSUER,
    environment: k.env,
    keys: [{ kid: k.kid, kty: 'OKP', crv: 'Ed25519', alg: 'Ed25519', x: k.x, use: 'sig', status: 'active', notBefore: toRfc3339(nowMs - 86_400_000), notAfter: toRfc3339(nowMs + 86_400_000), ...over }],
  };
}

export async function sign(payload: ReceiptPayload, k: Keys): Promise<SignedReceipt> {
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, k.priv, utf8(canonicalize(payload))));
  return { payload, signature: base64UrlEncode(sig) };
}

export const POLICY: PolicyConfig = {
  id: POLICY_ID, version: 1, description: 'Synthetic copy of the demo policy shape for UI tests.',
  maxNotionalUsd: '1000', minPoolReserveUsd: '50000', maxExposureRatio: '0.005', maxPriceDivergence: '0.05', priceAlignmentToleranceSec: 120,
  maxAbsReturn5m: '0.15', return5mToleranceSec: 90, maxTopAccountShare: '0.5', topAccountsSample: 10, requireTopAccounts: true, requirePriceCrossCheck: true,
  marketPriceMaxAgeSec: 300, marketSnapshotMaxAgeSec: 120, rpcMaxAgeSec: 60, receiptTtlSec: 120, maxClockSkewSec: 5,
  mintAuthority: 'REVIEW', freezeAuthority: 'REVIEW', extensionRules: {}, unknownExtension: 'REVIEW',
};

export interface World {
  now: number;
  mints: string[];
  pool: string;
  pool2: string;
  live: Keys;
  replay: Keys;
  policyHash: string;
}

export async function makeWorld(now = Date.now()): Promise<World> {
  return {
    now,
    mints: [await addr('mint-a'), await addr('mint-b')],
    pool: await addr('pool-1'),
    pool2: await addr('pool-2'),
    live: await makeKey('live'),
    replay: await makeKey('replay', 'Rp12Rp34'),
    policyHash: await sha256Hex(canonicalize(POLICY)),
  };
}

export const intentFor = (mint: string, usd = '250'): NormalizedIntent => ({ chain: 'solana', mint, side: 'ACQUIRE', usdNotional: usd, policyId: POLICY_ID });

export interface ReceiptOpts { decision: Decision; env: Environment; revision?: number; issuedAt?: number; ttlSec?: number; receiptId?: string; intent: NormalizedIntent }
export async function receiptFor(w: World, o: ReceiptOpts): Promise<SignedReceipt> {
  const iat = o.issuedAt ?? w.now - 5000;
  const k = o.env === 'replay' ? w.replay : w.live;
  return sign({
    version: 1,
    receiptId: o.receiptId ?? `rct_${o.env}_${o.decision}_${o.revision ?? 1}_fixture0000`,
    issuer: o.env === 'replay' ? `${ISSUER}/replay` : ISSUER,
    audience: AUDIENCE,
    environment: o.env,
    intentHash: await intentHash(o.intent),
    policyHash: w.policyHash,
    evidenceDigest: await sha256Hex(`evidence:${o.decision}:${o.revision ?? 1}`),
    revision: o.revision ?? 1,
    decision: o.decision,
    issuedAt: toRfc3339(iat),
    expiresAt: toRfc3339(iat + (o.ttlSec ?? 120) * 1000),
    kid: k.kid,
    alg: 'Ed25519',
  }, k);
}

export function statusFor(r: SignedReceipt, nowMs: number, over: Partial<ReceiptStatus> = {}): ReceiptStatus {
  const p = r.payload;
  return {
    receiptId: p.receiptId, environment: p.environment, state: 'CURRENT', decision: p.decision, revision: p.revision, currentRevision: p.revision,
    issuedAt: p.issuedAt, expiresAt: p.expiresAt, checkedAt: toRfc3339(nowMs), policyHash: p.policyHash, policyCurrent: true, revokedReason: null, ...over,
  };
}

function fact(w: World, mint: string, f: Partial<NormalizedFact> & Pick<NormalizedFact, 'id' | 'source' | 'metric' | 'value' | 'unit'>): NormalizedFact {
  return {
    route: f.source === 'SOLANA_RPC' ? 'getAccountInfo' : 'GET /onchain/networks/solana/tokens/{mint}', chain: 'solana', mint, pool: null,
    fetchedAt: toRfc3339(w.now - 4000), observedAt: toRfc3339(w.now - 30_000), slot: null, provenanceUrl: null, status: 'OK', limitations: [], digest: '0'.repeat(64), ...f,
  };
}

export interface AssessmentOpts { decision: Decision; env?: Environment; mint?: string; usd?: string; revision?: number; reasons?: Reason[]; hostile?: boolean; aiStatus?: AgentTrace['status']; issuedAt?: number }

export async function makeAssessment(w: World, o: AssessmentOpts): Promise<Assessment> {
  const env = o.env ?? 'live';
  const mint = o.mint ?? w.mints[0]!;
  const intent = intentFor(mint, o.usd);
  const receipt = await receiptFor(w, { decision: o.decision, env, revision: o.revision, intent, issuedAt: o.issuedAt });
  const src = env === 'replay' ? 'REPLAY_FIXTURE' : null;
  const gt = `https://www.geckoterminal.com/solana/pools/${w.pool}`;
  const facts: NormalizedFact[] = [
    fact(w, mint, { id: 'f_cg_name', source: src ?? 'CG_REST', metric: 'token.name', value: { type: 'text', value: o.hostile ? HOSTILE_NAME : 'Fixture Token A' }, unit: 'NONE', limitations: ['Provider text is untrusted display data.'] }),
    fact(w, mint, { id: 'f_cg_reserve', source: src ?? 'CG_REST', metric: 'pool.reserveUsd', pool: w.pool, provenanceUrl: gt, value: { type: 'decimal', value: o.decision === 'BLOCK' ? '1200.5' : '1843250.125' }, unit: 'USD', limitations: ['Total pool reserve reported by the provider, not executable depth.'] }),
    fact(w, mint, { id: 'f_cg_price', source: src ?? 'CG_REST', metric: 'pool.priceUsd', pool: w.pool, provenanceUrl: gt, route: 'GET /onchain/networks/solana/pools/{pool}/trades', value: { type: 'decimal', value: '0.000123456789' }, unit: 'USD_PER_TOKEN' }),
    fact(w, mint, { id: 'f_cg_price2', source: src ?? 'CG_REST', metric: 'pool2.priceUsd', pool: w.pool2, provenanceUrl: `https://www.geckoterminal.com/solana/pools/${w.pool2}`, status: o.decision === 'REVIEW' ? 'STALE' : 'OK', value: { type: 'decimal', value: '0.000124' }, unit: 'USD_PER_TOKEN' }),
    fact(w, mint, { id: 'f_rpc_program', source: src ?? 'SOLANA_RPC', metric: 'mint.program', slot: '312345678', value: { type: 'enum', value: 'SPL_TOKEN' }, unit: 'NONE' }),
    fact(w, mint, { id: 'f_rpc_supply', source: src ?? 'SOLANA_RPC', metric: 'mint.supplyRaw', slot: '312345678', route: 'getTokenSupply', value: { type: 'u64', value: '999999999123456789' }, unit: 'RAW_BASE_UNITS' }),
    fact(w, mint, { id: 'f_rpc_freeze', source: src ?? 'SOLANA_RPC', metric: 'mint.freezeAuthority', slot: '312345678', value: { type: 'address', value: null }, unit: 'NONE', observedAt: null }),
    fact(w, mint, { id: 'f_der_exposure', source: 'DERIVED', metric: 'exposureRatio', route: 'derived', value: { type: 'decimal', value: '0.000135630' }, unit: 'RATIO', observedAt: null }),
  ];
  const metrics: DerivedMetric[] = [
    { name: 'exposureRatio', formula: 'usdNotional / pool.reserveUsd', label: 'Notional / pool reserve', value: o.decision === 'BLOCK' ? '0.208246564' : '0.00013563', approximate: true, threshold: '0.005', comparator: '>', status: o.decision === 'BLOCK' ? 'VIOLATION' : 'OK', inputs: ['f_cg_reserve'] },
    { name: 'priceDivergence', formula: '|p1 - p2| / ((p1 + p2) / 2)', label: 'Cross-pool price divergence', value: o.decision === 'REVIEW' ? null : '0.0043', approximate: true, threshold: '0.05', comparator: '>', status: o.decision === 'REVIEW' ? 'UNAVAILABLE' : 'OK', inputs: ['f_cg_price', 'f_cg_price2'] },
  ];
  const reasons: Reason[] = o.reasons ?? (o.decision === 'BLOCK'
    ? [{ code: 'RESERVE_BELOW_MINIMUM', severity: 'BLOCK', field: 'pool', message: 'Pool reserve 1200.5 USD is below the policy minimum 50000 USD.', factIds: ['f_cg_reserve'] },
       { code: 'EXPOSURE_ABOVE_MAXIMUM', severity: 'BLOCK', field: 'pool', message: 'Notional/reserve exceeds the maximum ratio 0.005.', factIds: ['f_cg_reserve', 'f_der_exposure'] }]
    : o.decision === 'REVIEW'
      ? [{ code: 'PRICE_STALE', severity: 'REVIEW', field: 'priceSecondary', message: 'The cross-check price observation is older than 300 s.', factIds: ['f_cg_price2'] },
         { code: 'SINGLE_PROVIDER_FAMILY', severity: 'INFO', field: null, message: 'Market evidence comes from one provider family.', factIds: [] }]
      : [{ code: 'SINGLE_PROVIDER_FAMILY', severity: 'INFO', field: null, message: 'Market evidence comes from one provider family.', factIds: [] }]);
  const t = (ms: number): string => toRfc3339(w.now - 6000 + ms);
  const calls: ProviderCallRecord[] = env === 'replay' ? [] : [
    { provider: 'COINGECKO_REST', route: 'GET /onchain/networks/solana/tokens/{mint}', at: t(0), ms: 412, httpStatus: 200, outcome: 'OK' },
    { provider: 'SOLANA_RPC', route: 'getAccountInfo', at: t(10), ms: 188, httpStatus: 200, outcome: 'OK' },
    { provider: 'COINGECKO_REST', route: 'GET /onchain/networks/solana/pools/{pool}/trades', at: t(420), ms: 377, httpStatus: 200, outcome: 'OK' },
    { provider: 'COINGECKO_REST', route: 'GET /onchain/networks/solana/pools/{pool}/ohlcv/minute', at: t(430), ms: 1290, httpStatus: 429, outcome: 'HTTP_ERROR' },
    { provider: 'WORKERS_AI', route: 'plan', at: t(1800), ms: 920, httpStatus: null, outcome: 'OK' },
  ];
  const agent: AgentTrace = {
    status: o.aiStatus ?? 'OK', provider: 'fixture-provider', model: 'fixture-model', rounds: 1,
    modelCalls: [{ phase: 'PLAN', ok: true, ms: 920, inputTokens: 1830, outputTokens: 96, error: null }, { phase: 'EXPLAIN', ok: true, ms: 610, inputTokens: 1402, outputTokens: 140, error: null }],
    questions: ['Is the second pool liquid enough to be a meaningful cross-check?'], uncertainties: [],
    toolCalls: [
      { tool: 'pool_trades', args: { pool: w.pool2 }, round: 1, accepted: true, rejectionReason: null, outcome: 'OK', factIds: ['f_cg_price2'], ms: 377 },
      { tool: 'fetch_url', args: { url: 'https://evil.example' }, round: 1, accepted: false, rejectionReason: 'UNKNOWN_TOOL', outcome: 'REJECTED', factIds: [], ms: null },
    ],
    rejected: [{ kind: 'NUMERIC_CLAIM', detail: 'Model sentence contained a digit and was replaced by a server sentence.' }],
    explanation: [
      { text: o.hostile ? `The token calls itself ${HOSTILE_NAME}; names are not evidence.` : 'The selected pool carries most of the observed liquidity.', evidenceIds: ['f_cg_reserve', 'f_cg_name'], origin: 'MODEL' },
      { text: 'Pool reserve is 1843250.125 USD against a 250 USD notional.', evidenceIds: ['f_cg_reserve', 'f_der_exposure', 'f_missing_id'], origin: 'SERVER' },
    ],
    note: 'AI never decides; the decision is deterministic policy output.',
  };
  return {
    schemaVersion: 1,
    assessmentId: `asm_${env}_${o.decision}_${o.revision ?? 1}_fixture00`,
    environment: env,
    createdAt: toRfc3339(w.now - 1000),
    requestId: 'req_fixture_000001',
    intent,
    intentHash: await intentHash(intent),
    policy: { id: POLICY_ID, version: 1, hash: w.policyHash },
    decision: o.decision,
    reasons,
    coverage: { valid: o.decision === 'REVIEW' ? 7 : 8, required: 8 },
    metrics,
    capabilities: [],
    evidence: { facts, digest: receipt.payload.evidenceDigest, attribution: { text: 'Market data provided by CoinGecko (GeckoTerminal onchain data)', links: [{ label: 'CoinGecko API', url: 'https://www.coingecko.com/en/api' }, { label: 'bad link', url: 'javascript:alert(1)' }] } },
    agent,
    receipt,
    subject: { revision: o.revision ?? 1, watchId: null },
    providerCalls: calls,
    timings: { totalMs: 3420, collectMs: 2210, aiMs: 1530 },
    limitations: [env === 'replay' ? 'Synthetic replay fixture: demonstrates policy behaviour, not market truth.' : 'Fixture limitation: provider data may lag the chain.'],
  };
}

export function watchFor(w: World, a: Assessment, over: Partial<WatchState> = {}): WatchState {
  return {
    watchId: `wch_${a.environment}_fixture0000001`, environment: a.environment, intent: a.intent, intentHash: a.intentHash, lifecycle: 'ACTIVE', degraded: false, degradedReasons: [],
    createdAt: toRfc3339(w.now - 60_000), expiresAt: toRfc3339(w.now + 840_000), revision: a.receipt.payload.revision, currentReceiptId: a.receipt.payload.receiptId,
    currentDecision: a.decision, currentReceiptExpiresAt: a.receipt.payload.expiresAt, lastCheckAt: toRfc3339(w.now - 12_000), nextCheckAt: toRfc3339(w.now + 18_000),
    checks: 3, stream: 'CONNECTED', lastEventSeq: 2, ...over,
  };
}

export function event(w: World, watchId: string, seq: number, type: WatchEvent['type'], data: WatchEvent['data'] = {}, revision = 1): WatchEvent {
  return { seq, watchId, type, at: toRfc3339(w.now - 60_000 + seq * 1000), revision, data };
}

export function sse(events: WatchEvent[], extra = ''): string {
  return `: keepalive\n\n${extra}${events.map((e) => `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')}`;
}

export function health(w: World, over: Record<string, unknown> = {}): Record<string, unknown> {
  const ok = { state: 'OK', lastSuccessAt: toRfc3339(w.now - 60_000) };
  return {
    service: 'meku-sentinel', status: 'ok', buildSha: '0123456789abcdef0123456789abcdef01234567', environment: 'live', time: toRfc3339(w.now), liveEnabled: true,
    accessEndsAt: '2026-12-31T23:59:59.000Z', policy: { id: POLICY_ID, version: 1, hash: w.policyHash },
    ai: { state: 'OK', provider: 'fixture-provider', model: 'fixture-model', lastSuccessAt: toRfc3339(w.now - 60_000) },
    providers: { coingeckoRest: ok, coingeckoWs: ok, solanaRpc: ok },
    budget: { restMinuteUsed: 3, restMinuteCap: 60, restDailyUsed: 120, restDailyCap: 5000, aiDailyUnitsUsed: 4, aiDailyUnitsCap: 500 },
    watches: { active: 1, max: 10 },
    ...over,
  };
}
