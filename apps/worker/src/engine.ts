import {
  ApiError, evidenceDigest, finalizeFact, intentHash as computeIntentHash, policyHash as computePolicyHash, randomId, toRfc3339,
  type Assessment, type AgentTrace, type Clock, type Decision, type Environment, type FetchLike, type NormalizedFact,
  type NormalizedIntent, type PolicyEvidence, type PolicyResult, type ProviderCallRecord,
} from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { buildSyntheticBundle, collectMandatoryEvidence, OPTIONAL_TOOLS, runOptionalTool, type EvidenceBundle, type EvidenceDeps, type SyntheticParams } from '@sentinel/evidence';
import { explain, runPlanner, serverSentences, withAiBudget, workersAiProvider, type AgentToolPort, type ModelProvider } from '@sentinel/agent';
import { buildReceiptPayload, signReceipt } from '@sentinel/receipts';
import type { Settings, Env } from './env';
import type { KeyRing } from './keys';
import type { SqlBudget } from './budget';
import type { PendingEvent, Store } from './store';

export const RANK: Record<Decision, number> = { ALLOW: 0, REVIEW: 1, BLOCK: 2 };
export const INTERACTIVE_BUDGET_MS = 20_000;
/** Hedge delay for Workers AI calls (hosted 2026-12-02: normal answers 2.2-3.6 s; a minority queued past 9 s). */
export const AI_HEDGE_AFTER_MS = 4_000;
/** Overall evidence-collection budget per collection / optional tool run (EvidenceDeps.limits.collectionBudgetMs). */
export const EVIDENCE_BUDGET_MS: Record<'interactive' | 'background', number> = { interactive: 10_000, background: 20_000 };

export interface StreamObservation { mint: string; price: string; pool: string | null; observedAtMs: number; receivedAtMs: number; reserveUsd: string | null }

export interface EngineContext {
  environment: Environment;
  settings: Settings;
  env: Env;
  store: Store;
  keys: KeyRing;
  budget: SqlBudget;
  clock: Clock;
  fetch: FetchLike;
  conditions: () => PolicyEvidence['conditions'];
  streamObservation: (mint: string) => StreamObservation | null;
  aiEnabled: () => boolean;
}

export interface AssessOptions {
  principal: string;
  requestId: string;
  watchId: string | null;
  priority: 'interactive' | 'background';
  nextCheckAt: number | null;
  replay?: SyntheticParams;
  bundleCache?: Map<string, { at: number; bundle: EvidenceBundle }>;
  extraEvents?: PendingEvent[];
}

let POLICY_HASH: string | null = null;
export async function currentPolicyHash(): Promise<string> {
  POLICY_HASH ??= await computePolicyHash(DEMO_CONSERVATIVE_V1);
  return POLICY_HASH;
}

export function subjectKeyFor(principal: string, intentHash: string): string {
  return `${principal}|${intentHash}`;
}

function evidenceDeps(ctx: EngineContext, priority: 'interactive' | 'background'): EvidenceDeps {
  return {
    fetch: ctx.fetch,
    clock: ctx.clock,
    budget: ctx.budget,
    priority,
    coingecko: { baseUrl: ctx.settings.coingeckoBase, apiKey: ctx.env.COINGECKO_API_KEY ?? null },
    solana: { rpcUrl: ctx.settings.solanaRpcUrl, fallbackRpcUrls: ctx.settings.solanaRpcFallbacks },
    // Bounds the worst case (per request: 3 x timeout + backoff; token lookup then trades/OHLCV); calls not started
    // in time become ERROR fields, never favourable evidence.
    limits: { collectionBudgetMs: EVIDENCE_BUDGET_MS[priority] },
  };
}

/** Budget-gated, never-logging wrapper around the Workers AI provider. */
function aiProvider(ctx: EngineContext, priority: 'interactive' | 'background'): ModelProvider | null {
  // AI runs for interactive (judge/agent) requests only; scheduled background re-checks stay deterministic to keep
  // Workers AI usage inside its free daily allocation. The trace reports DISABLED for those runs (never claimed as AI).
  if (priority !== 'interactive') return null;
  if (!ctx.settings.hasAi || !ctx.env.AI || !ctx.aiEnabled() || ctx.environment !== 'live') return null;
  // Hedged requests: a binding call that has not answered after AI_HEDGE_AFTER_MS (normal: 2-4 s, measured) gets one
  // duplicate, whose budget unit is reserved first; no unit, no hedge. Every request still counts against the daily cap.
  const hedge = { afterMs: AI_HEDGE_AFTER_MS, reserve: async () => (await ctx.budget.reserve('WORKERS_AI', 1, priority)).ok };
  return withAiBudget(workersAiProvider(ctx.env.AI, ctx.settings.aiModel, hedge), ctx.budget, priority);
}

/**
 * Fuse a fresher CoinGecko WebSocket observation of the SAME selected pool into the primary price (provider timestamped).
 * Only a pool that evidence collection accepted for price evidence (bundle.pools: eligible counterpart, traded in the last
 * hour) can be refreshed: an inactive or zero-reserve pool reported for its reserve only never receives a price this way.
 */
export async function applyStreamObservation(bundle: EvidenceBundle, obs: StreamObservation | null, now: number): Promise<void> {
  if (!obs) return;
  const ev = bundle.evidence;
  const selected = ev.pool.status === 'OK' ? ev.pool.value?.address ?? null : null;
  const pool = selected !== null && bundle.pools.some((p) => p.address === selected) ? selected : null;
  const fact = await finalizeFact({
    id: 'ev:market.price_stream', source: 'CG_WS', route: 'WS OnchainSimpleTokenPrice (G1)', chain: 'solana', mint: bundle.mint, pool: obs.pool,
    metric: 'market.price_usd_stream', value: { type: 'decimal', value: obs.price }, unit: 'USD_PER_TOKEN',
    fetchedAt: toRfc3339(obs.receivedAtMs), observedAt: toRfc3339(obs.observedAtMs), slot: null,
    provenanceUrl: obs.pool ? `https://www.geckoterminal.com/solana/pools/${obs.pool}` : null, status: 'OK',
    limitations: ['Top-pool price as streamed by CoinGecko; t = provider last_updated_at (seconds resolution).'],
  });
  bundle.facts.push(fact);
  const primaryObserved = ev.pricePrimary.observedAt ? Date.parse(ev.pricePrimary.observedAt) : 0;
  if (pool && obs.pool === pool && obs.observedAtMs > primaryObserved && obs.observedAtMs <= now + 5_000) {
    ev.pricePrimary = {
      status: 'OK',
      value: { priceUsd: obs.price, pool, tradeTx: null },
      factIds: [fact.id],
      observedAt: toRfc3339(obs.observedAtMs),
      fetchedAt: toRfc3339(obs.receivedAtMs),
      note: 'Primary price from CoinGecko WebSocket (same pool as REST selection, fresher provider timestamp).',
    };
  }
}

export async function runAssessment(ctx: EngineContext, intent: NormalizedIntent, opts: AssessOptions): Promise<Assessment> {
  const t0 = ctx.clock.now();
  const policy = DEMO_CONSERVATIVE_V1;
  const policyHash = await currentPolicyHash();
  const intentHash = await computeIntentHash(intent);
  const subjectKey = subjectKeyFor(opts.principal, intentHash);
  const priority = opts.priority;

  // 1. COLLECT (mandatory evidence; replay uses labeled synthetic fixtures and never calls providers)
  let bundle: EvidenceBundle;
  if (ctx.environment === 'replay') {
    if (!opts.replay) throw new ApiError('INVALID_REQUEST', 'replay assessments require a scenario');
    bundle = await buildSyntheticBundle(intent.mint, opts.replay, t0);
  } else {
    const cached = opts.bundleCache?.get(intent.mint);
    if (cached && t0 - cached.at < 10_000) {
      bundle = structuredClone(cached.bundle);
      bundle.calls = [];
    } else {
      bundle = await collectMandatoryEvidence(evidenceDeps(ctx, priority), intent.mint, policy);
      opts.bundleCache?.set(intent.mint, { at: t0, bundle: structuredClone(bundle) });
    }
    await applyStreamObservation(bundle, ctx.streamObservation(intent.mint), ctx.clock.now());
  }
  bundle.evidence.conditions = ctx.conditions();
  const tCollect = ctx.clock.now();

  // 2. PROVISIONAL deterministic evaluation (AI never decides)
  const provisional = evaluatePolicy(intent, bundle.evidence, policy, ctx.clock.now());

  // 3. PLAN + optional read tools (downgrade-only findings)
  const provider = aiProvider(ctx, priority);
  const deadlineMs = t0 + INTERACTIVE_BUDGET_MS;
  const tools: AgentToolPort = ctx.environment === 'live'
    // Every optional tool reads CoinGecko data (directly or from the pool snapshot): without market-data access none can run.
    ? { specs: () => (ctx.settings.hasCoingeckoKey ? OPTIONAL_TOOLS : []), run: (tool, args) => runOptionalTool(evidenceDeps(ctx, priority), bundle, tool, args) }
    : { specs: () => [], run: async () => { throw new Error('tools disabled in replay'); } };
  const planned = await runPlanner(provider, tools, { intent, bundle, provisional, maxToolCalls: 6, maxRounds: 2, deadlineMs, clock: ctx.clock });
  const facts: NormalizedFact[] = [...bundle.facts, ...planned.facts];
  const calls: ProviderCallRecord[] = [...bundle.calls, ...planned.calls];
  const evidence: PolicyEvidence = { ...bundle.evidence, findings: [...bundle.evidence.findings, ...planned.findings] };

  // 4. EVALUATE with findings; enforce never-upgrade
  let result: PolicyResult = evaluatePolicy(intent, evidence, policy, ctx.clock.now());
  if (RANK[result.decision] < RANK[provisional.decision]) result = provisional; // defensive: findings may only downgrade

  // 5. EXPLAIN (model prose is number-free and validated; numeric sentences are server generated)
  const aiStart = ctx.clock.now();
  let trace: AgentTrace = await explain(provider, { intent, result, facts, deadlineMs: deadlineMs + 5_000, clock: ctx.clock, trace: planned.trace });
  const aiMs = ctx.clock.now() - aiStart;

  // 6. ISSUE: re-evaluate at signing time so evidence that aged during AI calls can never yield a stale ALLOW
  const digest = await evidenceDigest(facts);
  const key = await ctx.keys.signingKey(ctx.clock.now());
  for (let attempt = 0; attempt < 4; attempt++) {
    const signAt = ctx.clock.now();
    const atSign = evaluatePolicy(intent, evidence, policy, signAt);
    if (atSign.decision !== result.decision) {
      result = RANK[atSign.decision] >= RANK[result.decision] ? atSign : result;
      trace = { ...trace, explanation: serverSentences(result, facts), note: `${trace.note} Decision changed while evidence aged during explanation; model sentences discarded.` };
    } else {
      result = atSign;
    }
    const expectedRevision = ctx.store.subjectRevision(subjectKey);
    const receiptId = randomId('rcpt_', 16);
    const payload = buildReceiptPayload({
      receiptId, issuer: ctx.settings.issuer, audience: ctx.settings.audience, environment: ctx.environment,
      intentHash, policyHash, evidenceDigest: digest, revision: expectedRevision + 1, decision: result.decision,
      issuedAtMs: signAt, expiresAtMs: Math.max(signAt + 1, Date.parse(result.expiresAt)), kid: key.kid,
    });
    const receipt = await signReceipt(payload, key);
    const assessment: Assessment = {
      schemaVersion: 1,
      assessmentId: randomId('asm_', 16),
      environment: ctx.environment,
      createdAt: toRfc3339(signAt),
      requestId: opts.requestId,
      intent,
      intentHash,
      policy: { id: policy.id, version: policy.version, hash: policyHash },
      decision: result.decision,
      reasons: result.reasons,
      coverage: result.coverage,
      metrics: result.metrics,
      capabilities: result.capabilities ?? [],
      evidence: {
        facts,
        digest,
        attribution: {
          text: 'On-chain data provided by GeckoTerminal · Powered by CoinGecko API. Mint/supply data from Solana mainnet RPC.',
          links: [
            { label: 'GeckoTerminal', url: 'https://www.geckoterminal.com?utm_source=meku-sentinel&utm_medium=referral' },
            { label: 'CoinGecko API', url: 'https://www.coingecko.com/en/api?utm_source=meku-sentinel&utm_medium=referral' },
          ],
        },
      },
      agent: trace,
      receipt,
      subject: { revision: expectedRevision + 1, watchId: opts.watchId },
      providerCalls: calls,
      timings: { totalMs: signAt - t0, collectMs: tCollect - t0, aiMs },
      limitations: [
        'Hypothetical intent only: SENTINEL never executes trades, holds keys or moves funds.',
        'ALLOW means only that this configured policy passed at this instant; it is not investment advice, a guarantee of executable liquidity, or a spending permission.',
        'Pool reserve is provider-reported total reserve, not executable depth; exposure is notional / reported reserve, not price impact.',
        'Top token accounts are accounts, not owners; concentration is by account.',
        'Two CoinGecko pools are separate observations from one provider family, not independent data providers.',
        ...(ctx.environment === 'replay' ? ['REPLAY / CONTROLLED TEST: synthetic fixture evidence, separate keys and storage; never live market truth.'] : []),
      ],
    };
    const committed = ctx.store.commit({ subjectKey, principal: opts.principal, intentHash, expectedRevision, receipt, assessment, watchId: opts.watchId, nextCheckAt: opts.nextCheckAt, extraEvents: opts.extraEvents }, signAt);
    if (committed.ok) return assessment;
  }
  throw new ApiError('CONFLICT', 'concurrent revision conflict; retry');
}
