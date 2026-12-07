import {
  ApiError, canonicalize, evidenceDigest, finalizeFact, intentHash as computeIntentHash, policyHash as computePolicyHash, randomId, sha256Hex, toRfc3339,
  type AgentSentence, type Assessment, type AgentTrace, type Clock, type Decision, type Environment, type FetchLike, type NormalizedFact,
  type NormalizedIntent, type PolicyEvidence, type PolicyResult, type ProviderCallRecord,
} from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { buildSyntheticBundle, CG_ENDPOINTS, collectMandatoryEvidence, OPTIONAL_TOOLS, runOptionalTool, type EvidenceBundle, type EvidenceDeps, type SyntheticParams } from '@sentinel/evidence';
import { explain, runPlanner, serverSentences, withAiBudget, workersAiProvider, type AgentToolPort, type ModelProvider } from '@sentinel/agent';
import { buildReceiptPayload, signReceipt } from '@sentinel/receipts';
import type { Settings, Env } from './env';
import type { KeyRing } from './keys';
import type { SqlBudget } from './budget';
import type { CgPlanPort } from './cgplan';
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
  /**
   * CoinGecko plan state of this environment (cgplan.ts): the effective plan each collection starts from, and where a plan
   * detected under COINGECKO_API_PLAN=auto or a refused key is recorded. Absent: the configured plan, 'pro' under 'auto'.
   */
  cgPlan?: CgPlanPort;
  /** Optional negative-cache map (fallback RPC URL -> cooldown expiry ms) shared across collections in one Durable Object. */
  rpcFallbackCooldown?: Map<string, number>;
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
  /**
   * The subject this assessment commits to; default `subjectKeyFor(principal, intentHash)`. A Challenge Lab watch has its own
   * subject (`replaySubjectKey`), because each Lab watch has its own synthetic world (release review DELTA-1).
   */
  subjectKey?: string;
}

let POLICY_HASH: string | null = null;
export async function currentPolicyHash(): Promise<string> {
  POLICY_HASH ??= await computePolicyHash(DEMO_CONSERVATIVE_V1);
  return POLICY_HASH;
}

export function subjectKeyFor(principal: string, intentHash: string): string {
  return `${principal}|${intentHash}`;
}

/**
 * Subject of a Challenge Lab (replay) watch: bound to the watch, not only to the session and intent. Every Lab watch has the
 * same fixed intent but its own synthetic world (`watches.replay_state`), so two Lab watches of one session must never share a
 * revision chain: a baseline re-check of one would otherwise supersede an injected BLOCK of the other (release review DELTA-1).
 */
export function replaySubjectKey(principal: string, watchId: string, intentHash: string): string {
  return subjectKeyFor(`${principal}|${watchId}`, intentHash);
}

function evidenceDeps(ctx: EngineContext, priority: 'interactive' | 'background'): EvidenceDeps {
  const port = ctx.cgPlan;
  const plan = port?.current().plan ?? (ctx.settings.coingeckoPlan === 'demo' ? 'demo' : 'pro');
  return {
    fetch: ctx.fetch,
    clock: ctx.clock,
    budget: ctx.budget,
    priority,
    // Starts at the root of the effective plan (stored detection first, so a Demo key goes straight to the Demo root).
    coingecko: {
      baseUrl: CG_ENDPOINTS[plan].root,
      apiKey: ctx.env.COINGECKO_API_KEY ?? null,
      plan: ctx.settings.coingeckoPlan,
      onPlanDetected: port ? (p) => port.detected(p) : undefined,
      onAuthFailure: port ? (f) => port.authFailed(f) : undefined,
    },
    solana: {
      rpcUrl: ctx.settings.solanaRpcUrl,
      fallbackRpcUrls: ctx.settings.solanaRpcFallbacks,
      ...(ctx.rpcFallbackCooldown ? { fallbackCooldown: ctx.rpcFallbackCooldown } : {}),
    },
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
 * The stream only REFRESHES a primary price that REST collection already accepted (status OK, same pool, timestamped): a
 * price that collection marked INVALID (integrity failure), ERROR or MISSING (e.g. every recent trade anomalous) is never
 * replaced, so it stays REVIEW (release review CORRECTNESS-2). The observation is still recorded as a fact.
 */
export async function applyStreamObservation(bundle: EvidenceBundle, obs: StreamObservation | null, now: number): Promise<void> {
  if (!obs) return;
  const ev = bundle.evidence;
  const selected = ev.pool.status === 'OK' ? ev.pool.value?.address ?? null : null;
  const pool = selected !== null && bundle.pools.some((p) => p.address === selected) ? selected : null;
  const rest = ev.pricePrimary;
  const restObserved = rest.status === 'OK' && rest.value !== null && rest.value.pool === pool && typeof rest.observedAt === 'string' ? Date.parse(rest.observedAt) : NaN;
  const fact = await finalizeFact({
    id: 'ev:market.price_stream', source: 'CG_WS', route: 'WS OnchainSimpleTokenPrice (G1)', chain: 'solana', mint: bundle.mint, pool: obs.pool,
    metric: 'market.price_usd_stream', value: { type: 'decimal', value: obs.price }, unit: 'USD_PER_TOKEN',
    fetchedAt: toRfc3339(obs.receivedAtMs), observedAt: toRfc3339(obs.observedAtMs), slot: null,
    provenanceUrl: obs.pool ? `https://www.geckoterminal.com/solana/pools/${obs.pool}` : null, status: 'OK',
    limitations: ['Top-pool price as streamed by CoinGecko; t = provider last_updated_at (seconds resolution).'],
  });
  bundle.facts.push(fact);
  if (pool && obs.pool === pool && Number.isFinite(restObserved) && obs.observedAtMs > restObserved && obs.observedAtMs <= now + 5_000) {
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

interface Collected {
  bundle: EvidenceBundle;
  /** Collection start of this bundle (a re-check served from the per-tick cache inherits the cached bundle's time). */
  evidenceAt: number;
  ms: number;
}

/** 1. COLLECT: mandatory evidence (replay uses labeled synthetic fixtures and never calls providers). */
async function collect(ctx: EngineContext, intent: NormalizedIntent, opts: AssessOptions, useCache: boolean): Promise<Collected> {
  const start = ctx.clock.now();
  let evidenceAt = start;
  let bundle: EvidenceBundle;
  if (ctx.environment === 'replay') {
    if (!opts.replay) throw new ApiError('INVALID_REQUEST', 'replay assessments require a scenario');
    bundle = await buildSyntheticBundle(intent.mint, opts.replay, start);
  } else {
    const cached = useCache ? opts.bundleCache?.get(intent.mint) : undefined;
    if (cached && start - cached.at < 10_000) {
      bundle = structuredClone(cached.bundle);
      bundle.calls = [];
      evidenceAt = cached.at;
    } else {
      bundle = await collectMandatoryEvidence(evidenceDeps(ctx, opts.priority), intent.mint, DEMO_CONSERVATIVE_V1);
      // A bundle with a budget refusal is never reused by another watch of the same mint in this pass: budget shares are per
      // client and per network, so one owner's spent share must not degrade another owner's re-check. DISABLED and
      // CIRCUIT_OPEN are provider-wide states that apply to every watch alike, so such a bundle may still be reused.
      if (!bundle.calls.some((c) => c.outcome === 'BUDGET_DENIED')) {
        opts.bundleCache?.set(intent.mint, { at: start, bundle: structuredClone(bundle) });
      }
    }
    await applyStreamObservation(bundle, ctx.streamObservation(intent.mint), ctx.clock.now());
  }
  bundle.evidence.conditions = ctx.conditions();
  return { bundle, evidenceAt, ms: ctx.clock.now() - start };
}

/** Deterministic evaluation of a bundle plus (downgrade-only) findings; findings may never upgrade the decision. */
function evaluateWithFindings(intent: NormalizedIntent, evidence: PolicyEvidence, base: PolicyEvidence, now: number): PolicyResult {
  const provisional = evaluatePolicy(intent, base, DEMO_CONSERVATIVE_V1, now);
  const result = evaluatePolicy(intent, evidence, DEMO_CONSERVATIVE_V1, now);
  return RANK[result.decision] < RANK[provisional.decision] ? provisional : result;
}

/** Status and value hash of a fact: what a model sentence citing it may depend on (times and provenance excluded). */
async function factSubstance(f: NormalizedFact): Promise<string> {
  return `${f.status}:${await sha256Hex(canonicalize({ value: f.value, unit: f.unit }))}`;
}

/**
 * Model sentences that survive an evidence re-collection: only those whose every cited fact exists in both collections with
 * the same status and value hash (the model checked its prose against the old facts only). Anything else is discarded.
 */
export async function modelSentencesStillBacked(sentences: readonly AgentSentence[], oldFacts: readonly NormalizedFact[], newFacts: readonly NormalizedFact[]): Promise<AgentSentence[]> {
  const index = async (fs: readonly NormalizedFact[]) => {
    const m = new Map<string, string>();
    for (const f of fs) m.set(f.id, await factSubstance(f));
    return m;
  };
  const [before, after] = await Promise.all([index(oldFacts), index(newFacts)]);
  return sentences.filter((x) => x.origin === 'MODEL' && x.evidenceIds.length > 0 && x.evidenceIds.every((id) => before.has(id) && before.get(id) === after.get(id)));
}

/** Signing attempts: revision conflicts, one evidence re-collection and kill-switch refusals each use one. */
const SIGN_ATTEMPTS = 6;

export async function runAssessment(ctx: EngineContext, intent: NormalizedIntent, opts: AssessOptions): Promise<Assessment> {
  const t0 = ctx.clock.now();
  const policy = DEMO_CONSERVATIVE_V1;
  const policyHash = await currentPolicyHash();
  const intentHash = await computeIntentHash(intent);
  const subjectKey = opts.subjectKey ?? subjectKeyFor(opts.principal, intentHash);
  const priority = opts.priority;

  // 1. COLLECT
  let col = await collect(ctx, intent, opts, true);
  let collectMs = col.ms;
  const bundle = col.bundle;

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
  let facts: NormalizedFact[] = [...bundle.facts, ...planned.facts];
  let calls: ProviderCallRecord[] = [...bundle.calls, ...planned.calls];
  let evidence: PolicyEvidence = { ...bundle.evidence, findings: [...bundle.evidence.findings, ...planned.findings] };

  // 4. EVALUATE with findings; enforce never-upgrade
  let result: PolicyResult = evaluatePolicy(intent, evidence, policy, ctx.clock.now());
  if (RANK[result.decision] < RANK[provisional.decision]) result = provisional; // defensive: findings may only downgrade

  // 5. EXPLAIN (model prose is number-free and validated; numeric sentences are server generated)
  const aiStart = ctx.clock.now();
  let trace: AgentTrace = await explain(provider, { intent, result, facts, deadlineMs: deadlineMs + 5_000, clock: ctx.clock, trace: planned.trace });
  const aiMs = ctx.clock.now() - aiStart;

  // 6. ISSUE: re-evaluate at signing time so evidence that aged during AI calls can never yield a stale ALLOW
  let digest = await evidenceDigest(facts);
  const key = await ctx.keys.signingKey(ctx.clock.now());
  let recollected = false;
  for (let attempt = 0; attempt < SIGN_ATTEMPTS; attempt++) {
    // Global conditions (kill switch, provider access) are re-read for every signing attempt: the operator may have turned
    // the kill switch on while this assessment awaited the model (release review CORRECTNESS-1). Store.commit re-checks it
    // atomically with the write.
    evidence = { ...evidence, conditions: ctx.conditions() };
    // Evidence order (release review CORRECTNESS-3): when the subject's current decision was built from evidence newer
    // than ours (e.g. a watch re-check committed while this assessment awaited the model), collect the mandatory evidence
    // again (once) instead of superseding it with older data. Model findings stay (they can only make it stricter); model
    // sentences stay only if the decision is unchanged AND every fact they cite has the same status and value hash in the new
    // collection (the model validated its prose against the old facts only).
    const head = ctx.store.subjectHead(subjectKey);
    if (head.evidenceAt !== null && col.evidenceAt < head.evidenceAt) {
      if (recollected) break;
      recollected = true;
      const oldFacts = facts;
      col = await collect(ctx, intent, opts, false);
      collectMs += col.ms;
      facts = [...col.bundle.facts, ...planned.facts];
      calls = [...calls, ...col.bundle.calls];
      evidence = { ...col.bundle.evidence, findings: [...col.bundle.evidence.findings, ...planned.findings] };
      const fresh = evaluateWithFindings(intent, evidence, col.bundle.evidence, ctx.clock.now());
      const hadModel = trace.explanation.filter((x) => x.origin === 'MODEL');
      const model = fresh.decision === result.decision ? await modelSentencesStillBacked(hadModel, oldFacts, facts) : [];
      const dropped = hadModel.length - model.length;
      const why = dropped === 0 ? '' : fresh.decision !== result.decision ? '; model sentences discarded (decision changed)' : `; ${dropped} model sentence(s) discarded (a cited fact changed in status or value)`;
      trace = {
        ...trace,
        explanation: [...serverSentences(fresh, facts), ...model],
        note: `${trace.note} A decision built from newer evidence was committed for this intent while this assessment was in flight, so the mandatory evidence was collected again before signing${why}.`,
      };
      result = fresh;
      digest = await evidenceDigest(facts);
      continue;
    }
    const signAt = ctx.clock.now();
    const atSign = evaluatePolicy(intent, evidence, policy, signAt);
    if (atSign.decision !== result.decision) {
      const global = (r: PolicyResult) => r.reasons.some((x) => x.code === 'KILL_SWITCH_ACTIVE' || x.code === 'PROVIDER_ACCESS_ENDED');
      const why = global(atSign) && !global(result) ? 'a global condition (kill switch or provider access) changed before signing' : 'evidence aged during explanation';
      result = RANK[atSign.decision] >= RANK[result.decision] ? atSign : result;
      trace = { ...trace, explanation: serverSentences(result, facts), note: `${trace.note} Decision changed because ${why}; model sentences discarded.` };
    } else {
      result = atSign;
    }
    const expectedRevision = head.revision;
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
      timings: { totalMs: signAt - t0, collectMs, aiMs },
      limitations: [
        'Hypothetical intent only: SENTINEL never executes trades, holds keys or moves funds.',
        'ALLOW means only that this configured policy passed at this instant; it is not investment advice, a guarantee of executable liquidity, or a spending permission.',
        'Pool reserve is provider-reported total reserve, not executable depth; exposure is notional / reported reserve, not price impact.',
        'Top token accounts are accounts, not owners; concentration is by account.',
        'Two CoinGecko pools are separate observations from one provider family, not independent data providers.',
        ...(ctx.environment === 'replay' ? ['REPLAY / CONTROLLED TEST: synthetic fixture evidence, separate keys and storage; never live market truth.'] : []),
      ],
    };
    const committed = ctx.store.commit({ subjectKey, principal: opts.principal, intentHash, expectedRevision, receipt, assessment, watchId: opts.watchId, nextCheckAt: opts.nextCheckAt, extraEvents: opts.extraEvents, evidenceAt: col.evidenceAt, compactUnchanged: opts.priority === 'background' && opts.replay !== undefined }, signAt);
    if (committed.ok) return assessment;
    if (committed.reason === 'PRINCIPAL_REVOKED') {
      throw new ApiError('UNAUTHORIZED', 'credential was revoked while assessment was in flight');
    }
    // Lost CAS: re-read the head; STALE_EVIDENCE: re-collect (next iteration); KILL_SWITCH: the next iteration
    // re-reads the conditions, so the decision becomes REVIEW (KILL_SWITCH_ACTIVE). Nothing was written in any case.
  }
  throw new ApiError('CONFLICT', 'concurrent revision conflict; retry');
}
