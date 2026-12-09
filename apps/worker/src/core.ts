import { DurableObject } from 'cloudflare:workers';
import {
  ApiError, base58Encode, canonicalize, isPlainObject, sha256Hex, exactKeys, normalizeIntent, intentHash as computeIntentHash, parseProviderDecimal, randomId, systemClock,
  toRfc3339, validateIntent, type ApiErrorCode, type Assessment, type DevnetTxAssessmentDecision, type Environment, type KeySet, type NormalizedIntent, type PolicyEvidence,
  type ReceiptStatus, type SignedReceipt, type StreamStatus, type WatchEvent, type WatchState,
} from '@sentinel/contracts';
import type { SignedDevnetTxReceipt } from '@sentinel/receipts';
import { signDevnetTxDecisionGuarded } from './devnet-tx-signing';
import { devnetTxEntryLimitsFor, devnetTxRpcLimitsFor, resolveDevnetTxGuestCap } from './devnet-tx-limits';
import {
  MAX_DEVNET_STOP_EPOCH_STEP,
  MAX_DEVNET_STOP_EPOCH_VALUE,
  devnetStopEpochAfterKillSwitch,
  parseDevnetStopEpochEnv,
  parseDevnetStopEpochEnvBestEffort,
  resolveDevnetTxPolicyRevision,
  type DevnetStopEpochSyncResult,
  type DevnetTxGuardState,
} from './devnet-tx-route';
import { COINGECKO_DEMO_HOST, COINGECKO_PRO_HOST, cgRequest, cgSession, defaultRandom, defaultSleep, type CgAuthFailure, type CgPlan, type SyntheticParams, type EvidenceBundle } from '@sentinel/evidence';
import { Db } from './db';
import { settings, type Env, type Settings } from './env';
import { SqlBudget, type BudgetCaps } from './budget';
import { CoinGeckoPlan, effectiveRestCaps, type CgPlanPort, type CgPlanSource } from './cgplan';
import { KeyRing } from './keys';
import { KILL_SWITCH_META, Store, toWatchState, type WatchRow } from './store';
import { currentPolicyHash, replaySubjectKey, runAssessment, subjectKeyFor, type EngineContext, type StreamObservation } from './engine';
import { StreamSupervisor, type StreamDiagnostics } from './stream';
import { authenticateToken, bucketOf, createSession, networkOf, principalAudienceFor, ASSESSMENTS_PER_CLIENT_PER_HOUR, ASSESSMENTS_PER_NETWORK_PER_HOUR, ASSESSMENTS_PER_SESSION_PER_HOUR, SESSION_TTL_MS } from './sessions';
import { API_KEY_ID_RE, SESSION_ID_RE, createApiKey, listApiKeys, type ApiKeyMetadata } from './api-keys';
import { HOUR, MINUTE, consumeAllInTx, consumeInTx, tryConsume, DAY } from './counters';
import { BUCKET_SHARE, NETWORK_SHARE } from './budget';
import { errorResponse } from './http';
import { hasRetainedData, purgeExpired, retentionMsFor, LAST_PURGE_META, NEXT_PURGE_META, PURGE_FAILURES_META, PURGE_INTERVAL_MS } from './retention';
import type { Principal } from './service';

export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: { code: ApiErrorCode; message: string; retryAfterSec: number | null } };

export const RECHECK_INTERVAL_MS = 30_000;
export const STREAM_DEBOUNCE_MS = 15_000;
export const STREAM_MATERIAL_CHANGE = '0.0025'; // 0.25 % price move vs. last observation triggers an early recheck
/**
 * Early (WebSocket-pulled) live re-checks per network per hour (final-review round 3). A material price move pulls a watch's
 * re-check forward to STREAM_DEBOUNCE_MS after its last one, and every re-check stores a full assessment. So a pull uses one unit
 * of its owner network's hourly assessment counter (`rl:assess:net:<network>`, cap ASSESSMENTS_PER_NETWORK_PER_HOUR), and only
 * while that counter is below this many: interactive assessments always keep at least 60 of their 120. A refused pull
 * changes nothing (no event); the watch keeps its regular RECHECK_INTERVAL_MS schedule. So one network stores at most
 * 3 x 120 regular re-checks plus 120 counter units (interactive assessments, watch starts or early re-checks) an hour.
 */
export const STREAM_EARLY_RECHECKS_PER_NETWORK_PER_HOUR = 60;
export const DEFAULT_WATCH_SEC = 900;
export const MIN_WATCH_SEC = 60;
export const MAX_WATCH_SEC = 3600;
/** CoinGecko WebSocket messages counted per UTC day (budget:cg_ws:day); the stream stays closed once they are spent. */
export const WS_DAILY_MESSAGES = 20_000;
export const REPLAY_BASELINE: SyntheticParams = { reserveUsd: '1000000', priceStale: false, unknownExtension: false, priceDivergence: '0', removePrice: false };
export const REPLAY_CHANGES = ['LOWER_RESERVE', 'REMOVE_PRICE', 'STALE_PRICE', 'DIVERGE_PRICE', 'RESTORE'] as const;
/**
 * Watch capacity (ops review fix SECURITY-2). Live and replay watches live in separate Durable Objects, so the Challenge
 * Lab has its own capacity that live watches can never consume. Replay spends no provider or AI budget, so its global cap
 * is higher. One client bucket (IPv6 /64 or IPv4 address, across all of its sessions) may hold at most WATCHES_PER_CLIENT,
 * and all client buckets of one network (IPv6 /48 or IPv4 /24) together at most WATCHES_PER_NETWORK, so one allocation
 * with many /64s (a residential /56, a tunnel-broker /48) cannot take a whole capacity.
 * Live per network is 3 (was 4; final-review follow-up): 3 watches re-checked every RECHECK_INTERVAL_MS, plus the network's hourly
 * assessment counter (which WebSocket-pulled early re-checks share, STREAM_EARLY_RECHECKS_PER_NETWORK_PER_HOUR), keep one
 * network's worst case over the retention period below the default live storage guard (docs/THREAT_MODEL.md, storage row).
 */
export const REPLAY_MAX_WATCHES = 40;
export const WATCHES_PER_CLIENT: Readonly<Record<Environment, number>> = { live: 3, replay: 4 };
export const WATCHES_PER_NETWORK: Readonly<Record<Environment, number>> = { live: 3, replay: 8 };
/** Challenge Lab watch starts per session per hour. */
export const REPLAY_STARTS_PER_SESSION_PER_HOUR = 60;
/**
 * Challenge Lab watch starts per hour, all-or-nothing, also per client and per network (release review SECURITY-MISSED, low):
 * each start signs and stores one full assessment, so one network rotating sessions cannot fill the Lab's storage.
 */
export const REPLAY_STARTS_PER_HOUR = { session: REPLAY_STARTS_PER_SESSION_PER_HOUR, client: 120, network: 240 } as const;
/**
 * Challenge Lab injections per hour (release review SECURITY-2), all-or-nothing: per session, per client (its IPv6 /64 or IPv4
 * address, across all of its sessions) and per network (IPv6 /48 or IPv4 /24). Each injection signs and stores one assessment.
 */
export const REPLAY_INJECTIONS_PER_HOUR = { session: 60, client: 120, network: 240 } as const;
/**
 * Concurrent watch event streams (SSE) per environment's Durable Object (release review SECURITY-3): each open stream polls storage
 * every second for up to 5 min. Counted in memory (a restart ends every stream anyway); a slot is freed as soon as its stream ends,
 * its client goes away or a write to it fails.
 */
export const SSE_STREAMS_PER_SESSION = 2;
export const SSE_STREAMS_PER_CLIENT = 4;
/** Retry-After (s) of a stream refused for the limits above. */
export const SSE_RETRY_AFTER_SEC = 30;
/** Storage guard state for /api/v1/health: HIGH from this share of the guard on (FULL at the guard itself). */
export const STORAGE_HIGH_SHARE = 0.8;

/** A counter limit with the message of the 429 it causes. */
interface Limit { key: string; cap: number; message: string }
/** The demo catalog's live long-tail sample is cached this long (GET /api/v1/demo/mints). */
export const DEMO_CACHE_MS = 15 * MINUTE;
/**
 * Single-flight window of a demo-catalog refresh (meta DEMO_REFRESH_META): longer than the refresh's own 8 s provider timeout,
 * so a refresh that an object restart interrupted blocks a new provider call for at most this long.
 */
export const DEMO_REFRESH_MARK_MS = 30_000;
export const DEMO_REFRESH_META = 'demo_longtail_refreshing_until';
/** First retry delay after a failed retention purge (doubles per consecutive failure, up to PURGE_INTERVAL_MS). */
export const PURGE_RETRY_MS = 5 * MINUTE;
/**
 * Why the CoinGecko WebSocket may not run (health `providers.coingeckoWs.reason`, stream status `reason`); null while it may.
 * PLAN_NOT_SUPPORTED: the effective CoinGecko plan is Demo, which has no WebSocket access (paid plans only).
 * DAILY_MESSAGE_BUDGET_SPENT: the day's WS_DAILY_MESSAGES are used; it reopens after the UTC day rolls over.
 */
export type StreamReason = 'NOT_LIVE' | 'KILL_SWITCH' | 'LIVE_DISABLED' | 'NO_API_KEY' | 'ACCESS_ENDED' | 'PLAN_NOT_SUPPORTED' | 'WS_DISABLED' | 'DAILY_MESSAGE_BUDGET_SPENT';
/**
 * Why CoinGecko REST is not OK (health `providers.coingeckoRest.reason`); null when nothing is known to be wrong.
 * KEY_REJECTED: CoinGecko refused the key (missing / invalid; e.g. error 10002). WRONG_KEY_TYPE: the key belongs to the other
 * plan and COINGECKO_API_PLAN fixes the plan (10010 / 10011). CIRCUIT_OPEN: paused after rate limiting or repeated failures.
 * Both key reasons stay until the next successful CoinGecko call.
 */
export type CoingeckoRestReason = 'NOT_LIVE' | 'KILL_SWITCH' | 'LIVE_DISABLED' | 'NO_API_KEY' | 'ACCESS_ENDED' | 'KEY_REJECTED' | 'WRONG_KEY_TYPE' | 'CIRCUIT_OPEN';
export type ReplayChange = (typeof REPLAY_CHANGES)[number];
/** Storage guard state of one environment (health `storage`; see STORAGE_HIGH_SHARE). */
export interface StorageState { state: 'OK' | 'HIGH' | 'FULL'; usedPercent: number }
export interface DemoItem { mint: string; label: string; selection: string }

let REPLAY_MINT: string | null = null;
export async function replayMint(): Promise<string> {
  if (!REPLAY_MINT) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('MEKU SENTINEL REPLAY FIXTURE MINT v1')));
    REPLAY_MINT = base58Encode(h);
  }
  return REPLAY_MINT;
}

function toErr(e: unknown): RpcResult<never> {
  if (e instanceof ApiError) return { ok: false, error: { code: e.code, message: e.message, retryAfterSec: e.retryAfterSec } };
  return { ok: false, error: { code: 'INTERNAL', message: 'internal error', retryAfterSec: null } };
}

export class SentinelCore extends DurableObject<Env> {
  private db: Db;
  private environment: Environment | null = null;
  private cfg: Settings | null = null;
  private store: Store | null = null;
  private keys: KeyRing | null = null;
  private budget: SqlBudget | null = null;
  private cgPlan: CoinGeckoPlan | null = null;
  private stream: StreamSupervisor | null = null;
  private obs = new Map<string, StreamObservation>();
  private lastTriggerPrice = new Map<string, string>();
  private running: Promise<void> | null = null;
  /** Interactive assessments in progress, by principal|requestId (in-memory: a restart aborts them anyway). */
  private inflight = new Map<string, { intentHash: string; done: Promise<Assessment> }>();
  /** The demo-catalog refresh in progress, if any (single flight; see demoMints). */
  private demoRefresh: Promise<DemoItem | null> | null = null;
  /** Open event streams per session and per client (bucketOf), this instance only (see SSE_STREAMS_PER_SESSION). */
  private streamsBySession = new Map<string, number>();
  private streamsByClient = new Map<string, number>();
  /** Per-DO negative cache for fallback Solana RPC endpoints that refused getGenesisHash with 403/429. */
  private rpcFallbackCooldown = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new Db(ctx.storage.sql, ctx.storage);
    ctx.blockConcurrencyWhile(async () => {
      this.db.migrate();
      const e = this.db.getMeta('environment');
      if (e === 'live' || e === 'replay') this.init(e);
    });
  }

  // ---------- setup ----------
  private init(environment: Environment): void {
    if (this.environment) {
      if (this.environment !== environment) throw new ApiError('FORBIDDEN', 'environment mismatch');
      return;
    }
    const stored = this.db.getMeta('environment');
    if (stored && stored !== environment) throw new ApiError('FORBIDDEN', 'environment mismatch');
    if (!stored) this.db.setMeta('environment', environment);
    this.environment = environment;
    this.cfg = settings(this.env, environment);
    this.store = new Store(this.db, environment);
    this.keys = new KeyRing(this.db, environment, environment === 'live' ? this.env.SENTINEL_SIGNING_KEY : undefined);
    const cfg = this.cfg;
    this.cgPlan = new CoinGeckoPlan(this.db, cfg.coingeckoPlan, () => Date.now());
    // Caps are read at every reservation: the CoinGecko REST caps follow the effective plan (clamped under Demo, cgplan.ts).
    this.budget = new SqlBudget(this.db, () => this.budgetCaps(), () => Date.now(), (provider) => this.providerGate(provider));
    if (environment === 'live') {
      this.stream = new StreamSupervisor({
        url: cfg.coingeckoWsUrl,
        apiKey: () => this.env.COINGECKO_API_KEY ?? null,
        plan: () => this.cgPlan!.current().plan,
        // The stream waits until CoinGecko REST has accepted the key in this instance, and stops while REST has refused it since
        // (KEY_REJECTED / WRONG_KEY_TYPE): otherwise a Demo key (no detection stored yet, a stale one, or COINGECKO_API_PLAN pinned
        // to 'pro') could be sent as the paid-plan key. tickInner runs the due watch rechecks before stream.sync(), so the first
        // recheck after a restart normally confirms it in the same pass.
        keyConfirmed: () => this.cgPlan!.keyConfirmed(this.cgRestLastSuccessAt()),
        // The day's WebSocket message budget is part of "allowed": once it is spent the stream stays closed until the UTC day
        // rolls over, instead of reconnecting (and receiving uncounted, billed messages) every backoff period.
        allowed: () => this.providerGate('COINGECKO_WS') === null && this.budget!.usage().wsDailyMessages < WS_DAILY_MESSAGES,
        now: () => Date.now(),
        onObservation: (o) => this.onObservation(o),
        onStateChange: (s, reason) => this.onStreamState(s, reason),
        countMessage: () => tryConsume(this.db, 'budget:cg_ws:day', 1, WS_DAILY_MESSAGES, Date.now(), DAY),
      });
    }
  }

  private providerGate(provider: 'COINGECKO_REST' | 'COINGECKO_WS' | 'SOLANA_RPC' | 'WORKERS_AI'): 'DISABLED' | 'ACCESS_ENDED' | null {
    const cfg = this.cfg!;
    if (this.environment !== 'live') return 'DISABLED';
    if (this.killSwitch()) return 'DISABLED';
    if (!cfg.liveEnabled) return 'DISABLED';
    if (provider === 'COINGECKO_REST' || provider === 'COINGECKO_WS') {
      if (!cfg.hasCoingeckoKey) return 'DISABLED';
      if (cfg.accessEndsAtMs !== null && Date.now() >= cfg.accessEndsAtMs) return 'ACCESS_ENDED';
    }
    if (provider === 'WORKERS_AI' && !cfg.hasAi) return 'DISABLED';
    if (provider === 'COINGECKO_WS' && this.cgPlan!.current().plan === 'demo') return 'DISABLED'; // no WebSocket on Demo
    if (provider === 'COINGECKO_WS' && !cfg.wsEnabled) return 'DISABLED';
    return null;
  }

  /** Budget caps in force now: CoinGecko REST caps of the effective plan (clamped under Demo), the rest as configured. */
  private budgetCaps(): BudgetCaps {
    const cfg = this.cfg!;
    const rest = effectiveRestCaps(cfg.restRpmCap, cfg.restDailyCap, this.cgPlan!.current().plan);
    return { restMinute: rest.restMinute, restDaily: rest.restDaily, rpcMinute: cfg.rpcRpmCap, aiDaily: cfg.aiDailyCap, wsDailyMessages: WS_DAILY_MESSAGES };
  }

  /**
   * The plan port handed to evidence collection: records a detected plan or a refused key in this object's meta, and closes the
   * WebSocket as soon as the plan turns out to be Demo (no WebSocket access on Demo) or CoinGecko REST refuses the key (the stream
   * stays closed until REST accepts the key again: keyConfirmed).
   */
  private cgPlanPort(): CgPlanPort {
    const plan = this.cgPlan!;
    return {
      current: () => plan.current(),
      detected: (p: CgPlan) => {
        plan.detected(p);
        if (plan.current().plan === 'demo') this.stream?.close('CoinGecko plan without WebSocket');
      },
      authFailed: (f: CgAuthFailure) => {
        plan.authFailed(f);
        this.stream?.suspend('CoinGecko REST refused the key');
      },
    };
  }

  private killSwitch(): boolean { return this.db.getMeta(KILL_SWITCH_META) === '1'; }

  private conditions(): PolicyEvidence['conditions'] {
    const c: PolicyEvidence['conditions'] = [];
    if (this.killSwitch()) c.push('KILL_SWITCH_ACTIVE');
    if (this.environment === 'live' && this.cfg!.accessEndsAtMs !== null && Date.now() >= this.cfg!.accessEndsAtMs) c.push('PROVIDER_ACCESS_ENDED');
    return c;
  }

  /**
   * `bucket` / `network`: the client bucket and network whose budget shares provider and AI calls spend (see BUCKET_SHARE,
   * NETWORK_SHARE); none for system reads.
   */
  private engine(bucket?: string, network?: string): EngineContext {
    return {
      environment: this.environment!, settings: this.cfg!, env: this.env, store: this.store!, keys: this.keys!,
      budget: bucket === undefined ? this.budget! : this.budget!.forBucket(bucket, network ?? null),
      clock: systemClock, fetch: (i, init) => fetch(i, init), conditions: () => this.conditions(),
      streamObservation: (mint) => {
        const o = this.obs.get(mint);
        return o && Date.now() - o.receivedAtMs < 60_000 ? o : null;
      },
      aiEnabled: () => this.db.getMeta('ai_disabled') !== '1',
      cgPlan: this.cgPlanPort(),
      rpcFallbackCooldown: this.rpcFallbackCooldown,
    };
  }

  private async call<T>(environment: Environment, fn: () => Promise<T> | T): Promise<RpcResult<T>> {
    try {
      this.init(environment);
      return { ok: true, value: await fn() };
    } catch (e) {
      return toErr(e);
    }
  }

  // ---------- sessions ----------
  /** `clientIp`: the raw `cf-connecting-ip` value; it is reduced to a keyed bucket hash here and never stored. */
  async sessionCreate(environment: Environment, clientIp: string | null): Promise<RpcResult<{ sessionToken: string; expiresAt: string; limits: Record<string, number> }>> {
    return this.call(environment, async () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'sessions are issued by the live service');
      const s = await createSession(this.db, typeof clientIp === 'string' ? clientIp.slice(0, 64) : null, Date.now());
      await this.ensurePurgeAlarm();
      const cfg = this.cfg!;
      const caps = this.budgetCaps();
      return {
        sessionToken: s.sessionToken, expiresAt: toRfc3339(s.expiresAt),
        limits: {
          assessmentsPerHour: ASSESSMENTS_PER_SESSION_PER_HOUR, maxActiveWatches: cfg.maxWatchesPerSession, maxWatchSec: MAX_WATCH_SEC, sessionTtlSec: SESSION_TTL_MS / 1000,
          assessmentsPerHourPerClient: ASSESSMENTS_PER_CLIENT_PER_HOUR, assessmentsPerHourPerNetwork: ASSESSMENTS_PER_NETWORK_PER_HOUR,
          maxActiveWatchesPerClient: WATCHES_PER_CLIENT.live,
          aiDailyUnitsPerClient: Math.max(1, Math.floor(cfg.aiDailyCap * BUCKET_SHARE.WORKERS_AI!.day)),
          coingeckoDailyCallsPerClient: Math.max(1, Math.floor(caps.restDaily * BUCKET_SHARE.COINGECKO_REST!.day)),
          maxActiveWatchesPerNetwork: WATCHES_PER_NETWORK.live,
          aiDailyUnitsPerNetwork: Math.max(1, Math.floor(cfg.aiDailyCap * NETWORK_SHARE.WORKERS_AI!.day)),
          coingeckoDailyCallsPerNetwork: Math.max(1, Math.floor(caps.restDaily * NETWORK_SHARE.COINGECKO_REST!.day)),
        },
      };
    });
  }

  async authenticate(environment: Environment, token: string | null): Promise<RpcResult<Principal | null>> {
    return this.call(environment, () => authenticateToken(this.db, token, Date.now()));
  }

  // ---------- assessments ----------
  async assess(environment: Environment, p: Principal, input: unknown): Promise<RpcResult<{ status: 200 | 201; assessment: Assessment }>> {
    return this.call(environment, async () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'use the replay routes for controlled tests');
      const v = validateIntent(input);
      if (!v.ok) throw new ApiError('INVALID_REQUEST', v.errors.join('; ').slice(0, 500));
      const intent = normalizeIntent(v.value);
      const ih = await computeIntentHash(intent);
      const prior = this.store!.idempotent(p.sessionId, v.value.requestId);
      if (prior) {
        if (prior.intent_hash !== ih) throw new ApiError('CONFLICT', 'requestId was already used with a different intent');
        const a = this.store!.assessment(prior.assessment_id, p.sessionId);
        if (a) return { status: 200 as const, assessment: a };
      }
      // A duplicate that arrives while the first request with this requestId is still being assessed (a client retry after a
      // timeout) joins it: one assessment, one receipt, one quota unit. The idempotency row is only written after the commit.
      const key = `${p.sessionId}|${v.value.requestId}`;
      const running = this.inflight.get(key);
      if (running) {
        if (running.intentHash !== ih) throw new ApiError('CONFLICT', 'requestId was already used with a different intent');
        return { status: 200 as const, assessment: await running.done };
      }
      if (this.killSwitch()) throw new ApiError('KILL_SWITCH', 'SENTINEL is paused by its operator (kill switch)');
      this.guardStorage();
      const refused = this.db.tx(() => consumeAllInTx(this.db, this.assessmentLimits(p), 1, Date.now(), HOUR));
      if (refused) throw new ApiError('QUOTA_EXCEEDED', refused.message, 600);
      // Concurrent duplicates of one requestId join the running assessment (idempotency; matrix watch_race 'duplicate').
      const done = runAssessment(this.engine(bucketOf(p), networkOf(p)), intent, { principal: p.sessionId, requestId: v.value.requestId, watchId: null, priority: 'interactive', nextCheckAt: null })
        .then((a) => { this.store!.recordIdempotency(p.sessionId, v.value.requestId, ih, a.assessmentId, Date.now()); return a; });
      this.inflight.set(key, { intentHash: ih, done });
      try {
        const assessment = await done;
        await this.ensurePurgeAlarm();
        return { status: 201 as const, assessment };
      } finally {
        this.inflight.delete(key);
      }
    });
  }

  async getAssessment(environment: Environment, p: Principal, id: string): Promise<RpcResult<{ assessment: Assessment }>> {
    return this.call(environment, () => {
      if (!/^asm_[A-Za-z0-9_-]{16,40}$/.test(id)) throw new ApiError('NOT_FOUND', 'assessment not found');
      const a = this.store!.assessment(id, p.sessionId);
      if (!a) throw new ApiError('NOT_FOUND', 'assessment not found');
      return { assessment: a };
    });
  }

  // ---------- watches ----------
  private watchRow(id: string): WatchRow | null {
    return this.db.first<WatchRow & Record<string, SqlStorageValue>>('SELECT * FROM watches WHERE id = ?', id) as WatchRow | null;
  }

  private ownedWatch(p: Principal, id: string): WatchRow {
    if (!/^wch_[A-Za-z0-9_-]{16,40}$/.test(id)) throw new ApiError('NOT_FOUND', 'watch not found');
    const w = this.watchRow(id);
    if (!w || w.principal !== p.sessionId) throw new ApiError('NOT_FOUND', 'watch not found');
    return w;
  }

  private state(w: WatchRow): WatchState {
    return toWatchState(w, this.environment!, this.store!, this.db, this.streamState(), Date.now());
  }

  /**
   * One stream state for health, watches and /api/v1/stream/status: DISABLED whenever the stream may not run (the WebSocket
   * provider gate is closed or the day's message budget is spent); streamReason() says why.
   */
  private streamState(): StreamStatus {
    return this.streamReason() !== null ? 'DISABLED' : this.stream?.status() ?? 'DISABLED';
  }

  /** Why the WebSocket may not run (same conditions as the supervisor's allowed()); null while it may. */
  private streamReason(): StreamReason | null {
    const cfg = this.cfg!;
    if (this.environment !== 'live') return 'NOT_LIVE';
    if (this.killSwitch()) return 'KILL_SWITCH';
    if (!cfg.liveEnabled) return 'LIVE_DISABLED';
    if (!cfg.hasCoingeckoKey) return 'NO_API_KEY';
    if (cfg.accessEndsAtMs !== null && Date.now() >= cfg.accessEndsAtMs) return 'ACCESS_ENDED';
    if (this.cgPlan!.current().plan === 'demo') return 'PLAN_NOT_SUPPORTED';
    if (!cfg.wsEnabled) return 'WS_DISABLED';
    if (this.budget!.usage().wsDailyMessages >= WS_DAILY_MESSAGES) return 'DAILY_MESSAGE_BUDGET_SPENT';
    return null;
  }

  private parseWatchBody(body: unknown): { intentInput: unknown; durationSec: number } {
    if (!isPlainObject(body)) throw new ApiError('INVALID_REQUEST', 'body must be an object');
    const errs = exactKeys(body, ['intent'], ['durationSec']);
    if (errs.length) throw new ApiError('INVALID_REQUEST', errs.join('; '));
    const d = body.durationSec ?? DEFAULT_WATCH_SEC;
    if (!Number.isSafeInteger(d) || (d as number) < MIN_WATCH_SEC || (d as number) > MAX_WATCH_SEC) throw new ApiError('INVALID_REQUEST', `durationSec must be an integer ${MIN_WATCH_SEC}..${MAX_WATCH_SEC}`);
    return { intentInput: body.intent, durationSec: d as number };
  }

  private activeCount(principal?: string): number {
    const now = Date.now();
    const r = principal
      ? this.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM watches WHERE lifecycle = 'ACTIVE' AND expires_at > ? AND principal = ?", now, principal)
      : this.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM watches WHERE lifecycle = 'ACTIVE' AND expires_at > ?", now);
    return r?.n ?? 0;
  }

  private activeCountForBucket(bucket: string): number {
    return this.db.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM watches w JOIN watch_owners o ON o.watch_id = w.id WHERE o.bucket = ? AND w.lifecycle = 'ACTIVE' AND w.expires_at > ?",
      bucket, Date.now())?.n ?? 0;
  }

  /**
   * Quota keys of a watch's owner, as bucketOf / networkOf gave them at its start (watch_owners); a watch without an owner row
   * (older rows) is its session's own bucket and network.
   */
  private ownerOf(watchId: string, principal: string): { bucket: string; network: string } {
    const o = this.db.first<{ bucket: string; network: string | null }>('SELECT bucket, network FROM watch_owners WHERE watch_id = ?', watchId);
    const bucket = o?.bucket ?? `ses:${principal}`;
    return { bucket, network: o?.network ?? `own:${bucket}` };
  }

  private activeCountForNetwork(network: string): number {
    return this.db.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM watches w JOIN watch_owners o ON o.watch_id = w.id WHERE o.network = ? AND w.lifecycle = 'ACTIVE' AND w.expires_at > ?",
      network, Date.now())?.n ?? 0;
  }

  /** Global watch capacity of this environment (replay: its own, larger capacity; see REPLAY_MAX_WATCHES). */
  private maxWatches(): number {
    return this.environment === 'replay' ? REPLAY_MAX_WATCHES : this.cfg!.maxWatches;
  }

  /**
   * Capacity checks, the start quota and the watch row in ONE transaction: a start refused for capacity spends no quota
   * unit, and a start refused for quota creates nothing (all-or-nothing).
   */
  /**
   * Hourly limits of interactive live assessments (a watch start counts as one), consumed all-or-nothing: per session, per client
   * (IPv6 /64 or IPv4 address, across its sessions) and per network (IPv6 /48 or IPv4 /24).
   */
  private assessmentLimits(p: Principal): Limit[] {
    if (p.kind === 'api_key' && p.limits) {
      return [{ key: `rl:assess:${p.sessionId}`, cap: p.limits.assessmentsPerHour, message: 'API key assessment quota reached' }];
    }
    return [
      { key: `rl:assess:${p.sessionId}`, cap: ASSESSMENTS_PER_SESSION_PER_HOUR, message: 'session assessment quota reached' },
      { key: `rl:assess:cli:${bucketOf(p)}`, cap: ASSESSMENTS_PER_CLIENT_PER_HOUR, message: 'assessment quota for this client address (IPv6 /64 or IPv4 address) reached' },
      { key: `rl:assess:net:${networkOf(p)}`, cap: ASSESSMENTS_PER_NETWORK_PER_HOUR, message: 'assessment quota for this network (IPv6 /48 or IPv4 /24) reached' },
    ];
  }

  /** Bytes of this environment's Durable Object storage (SQLite database incl. its free pages). */
  private storageBytes(): number {
    return this.ctx.storage.sql.databaseSize;
  }

  /**
   * Storage guard: refuses new stored work (interactive assessments, watch starts, Lab injections) while this environment's storage
   * is at or above its guard (Settings.storageGuardBytes). Reads, receipt status, keysets, sessions, the kill switch, stops and the
   * re-checks of watches already running are never refused by it; the retention purge frees space.
   */
  private guardStorage(): void {
    if (this.storageBytes() >= this.cfg!.storageGuardBytes) {
      throw new ApiError('BUDGET_EXHAUSTED', 'the storage budget of this environment is used up; new assessments, watches and injections are paused until the automatic retention purge frees space', 3600);
    }
  }

  private createWatchRow(p: Principal, intent: NormalizedIntent, ih: string, durationSec: number, replayState: SyntheticParams | null, quota: readonly Limit[]): { id: string; subjectKey: string } {
    if (p.kind === 'api_key' && p.scope === 'assess') {
      throw new ApiError('FORBIDDEN', 'API key scope does not permit watches');
    }
    const now = Date.now();
    const id = randomId('wch_', 16);
    const bucket = bucketOf(p);
    const network = networkOf(p);
    // Live: the session's watches and assessments of one intent share a subject. Challenge Lab: every watch has its own subject,
    // because every Lab watch has its own synthetic world (release review DELTA-1).
    const subjectKey = this.environment === 'replay' ? replaySubjectKey(p.sessionId, id, ih) : subjectKeyFor(p.sessionId, ih);
    this.db.tx(() => {
      if (this.activeCount() >= this.maxWatches()) throw new ApiError('QUOTA_EXCEEDED', 'global watch capacity reached; try later', 120);
      if (p.kind === 'api_key') {
        const keyCap = p.limits?.maxWatches ?? this.cfg!.maxWatchesPerSession;
        if (this.activeCount(p.sessionId) >= keyCap) throw new ApiError('QUOTA_EXCEEDED', 'API key active watch limit reached');
      } else {
        if (this.activeCount(p.sessionId) >= this.cfg!.maxWatchesPerSession) throw new ApiError('QUOTA_EXCEEDED', 'per-session active watch limit reached');
        if (this.activeCountForBucket(bucket) >= WATCHES_PER_CLIENT[this.environment!]) throw new ApiError('QUOTA_EXCEEDED', 'active watch limit for this client address (IPv6 /64 or IPv4 address) reached; stop a watch or try later', 120);
        if (this.activeCountForNetwork(network) >= WATCHES_PER_NETWORK[this.environment!]) throw new ApiError('QUOTA_EXCEEDED', 'active watch limit for this network (IPv6 /48 or IPv4 /24) reached; stop a watch or try later', 120);
      }
      const refused = consumeAllInTx(this.db, quota, 1, now, HOUR);
      if (refused) throw new ApiError('QUOTA_EXCEEDED', refused.message, 600);
      this.db.run('INSERT OR REPLACE INTO watch_owners (watch_id, bucket, network) VALUES (?, ?, ?)', id, bucket, network);
      this.db.run(
        `INSERT INTO watches (id, principal, subject_key, intent, intent_hash, mint, lifecycle, created_at, expires_at, next_check_at, replay_state)
         VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`,
        id, p.sessionId, subjectKey, JSON.stringify(intent), ih, intent.mint, now, now + durationSec * 1000, now + RECHECK_INTERVAL_MS,
        replayState ? JSON.stringify(replayState) : null,
      );
      this.store!.appendEventInTx(id, 'WATCH_STARTED', this.store!.subjectRevision(subjectKey), { expiresAt: toRfc3339(now + durationSec * 1000), mint: intent.mint, environment: this.environment! }, now);
    });
    return { id, subjectKey };
  }

  async startWatch(environment: Environment, p: Principal, body: unknown): Promise<RpcResult<{ watch: WatchState; assessment: Assessment }>> {
    return this.call(environment, async () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'use the replay routes for controlled tests');
      if (this.killSwitch()) throw new ApiError('KILL_SWITCH', 'SENTINEL is paused by its operator (kill switch)');
      const { intentInput, durationSec } = this.parseWatchBody(body);
      const v = validateIntent(intentInput);
      if (!v.ok) throw new ApiError('INVALID_REQUEST', v.errors.join('; ').slice(0, 500));
      const intent = normalizeIntent(v.value);
      const ih = await computeIntentHash(intent);
      this.guardStorage();
      // The start uses one unit of the hourly assessment limits (session, client, network), consumed only once capacity is confirmed.
      const { id, subjectKey } = this.createWatchRow(p, intent, ih, durationSec, null, this.assessmentLimits(p));
      const assessment = await runAssessment(this.engine(bucketOf(p), networkOf(p)), intent, { principal: p.sessionId, requestId: v.value.requestId, watchId: id, priority: 'interactive', nextCheckAt: Date.now() + RECHECK_INTERVAL_MS, subjectKey });
      const after = this.watchRow(id);
      if (after && after.lifecycle !== 'ACTIVE') {
        // Stopped while the initial assessment ran: the new receipt must not stay current (mirrors tickInner).
        const at = Date.now();
        this.db.tx(() => {
          const rev = this.store!.subjectRevision(after.subject_key);
          const rid = this.store!.revokeSubjectInTx(after.subject_key, 'WATCH_STOPPED', at, id, id);
          if (rid) this.store!.appendEventInTx(id, 'RECEIPT_REVOKED', rev, { receiptId: rid, reason: 'STOPPED_DURING_START' }, at);
        });
      }
      await this.kick();
      return { watch: this.state(this.watchRow(id)!), assessment };
    });
  }

  async getWatch(environment: Environment, p: Principal, id: string): Promise<RpcResult<{ watch: WatchState; currentReceipt: SignedReceipt | null; events: WatchEvent[] }>> {
    return this.call(environment, () => {
      const w = this.ownedWatch(p, id);
      const st = this.state(w);
      // Only a CURRENT receipt of an ACTIVE watch is returned as currentReceipt (st.currentDecision is set exactly then); a
      // revoked, superseded or expired one is named by currentReceiptId / currentReceiptState and the events, never returned.
      return { watch: st, currentReceipt: st.currentDecision !== null && st.currentReceiptId ? this.store!.signedReceipt(st.currentReceiptId) : null, events: this.store!.recentEvents(id, 25) };
    });
  }

  async stopWatch(environment: Environment, p: Principal, id: string): Promise<RpcResult<{ watch: WatchState }>> {
    return this.call(environment, async () => {
      const w = this.ownedWatch(p, id);
      if (w.lifecycle === 'ACTIVE') this.finishWatch(w, 'STOPPED', 'WATCH_STOPPED');
      await this.kick();
      return { watch: this.state(this.watchRow(id)!) };
    });
  }

  /**
   * Stop/expire a watch: lifecycle change + revoke current receipt + events, atomically. Idempotent. The watch's owner record
   * (the keyed client and network hashes) is deleted in the same transaction: those hashes are read only for ACTIVE watches
   * (the per-client / per-network capacity checks, the owner's budget shares of its re-checks and the network counter that its
   * WebSocket-pulled re-checks use), so an ended watch keeps
   * none (release review DELTA-3 / SECURITY-4 / CLAIMS-8).
   */
  private finishWatch(w: WatchRow, lifecycle: 'STOPPED' | 'EXPIRED', type: 'WATCH_STOPPED' | 'WATCH_EXPIRED'): void {
    const now = Date.now();
    this.db.tx(() => {
      const n = this.db.run("UPDATE watches SET lifecycle = ?, stopped_at = ?, next_check_at = NULL WHERE id = ? AND lifecycle = 'ACTIVE'", lifecycle, now, w.id);
      this.db.run('DELETE FROM watch_owners WHERE watch_id = ?', w.id);
      if (n === 0) return;
      const rev = this.store!.subjectRevision(w.subject_key);
      // The subject's current receipt is shared by every watch (and interactive assessment) of this intent in this session:
      // the other ACTIVE watches of the subject get RECEIPT_REVOKED too (with byWatchId), so none keeps reporting it.
      const rid = this.store!.revokeSubjectInTx(w.subject_key, type, now, w.id, w.id);
      if (rid) this.store!.appendEventInTx(w.id, 'RECEIPT_REVOKED', rev, { receiptId: rid, reason: type }, now);
      this.store!.appendEventInTx(w.id, type, rev, { at: toRfc3339(now) }, now);
    });
  }

  // ---------- receipts / keys ----------
  async receiptStatus(environment: Environment, id: string): Promise<RpcResult<ReceiptStatus>> {
    return this.call(environment, async () => {
      if (!/^rcpt_[A-Za-z0-9_-]{16,40}$/.test(id)) throw new ApiError('NOT_FOUND', 'receipt not found');
      const s = this.store!.receiptStatus(id, Date.now(), await currentPolicyHash());
      if (!s) throw new ApiError('NOT_FOUND', 'receipt not found');
      return this.withPayloadHash(s);
    });
  }

  /** Adds `payloadHash` = SHA-256(JCS(stored signed payload)) to a status (see ReceiptStatus.payloadHash). */
  private async withPayloadHash(s: ReceiptStatus): Promise<ReceiptStatus> {
    const r = this.db.first<{ payload: string }>('SELECT payload FROM receipts WHERE id = ?', s.receiptId);
    if (!r) throw new ApiError('NOT_FOUND', 'receipt not found');
    return { ...s, payloadHash: await sha256Hex(canonicalize(JSON.parse(r.payload))) };
  }

  async keyset(environment: Environment): Promise<RpcResult<KeySet>> {
    return this.call(environment, () => this.keys!.keyset(this.cfg!.issuer, Date.now()));
  }

  async verifierInfo(environment: Environment): Promise<RpcResult<{ issuer: string; audience: string; policyHash: string; keysetPath: string; maxTtlSec: number }>> {
    return this.call(environment, async () => ({
      issuer: this.cfg!.issuer, audience: this.cfg!.audience, policyHash: await currentPolicyHash(),
      keysetPath: environment === 'live' ? '/.well-known/sentinel-keys.json' : '/replay/.well-known/sentinel-keys.json', maxTtlSec: 60,
    }));
  }

  // ---------- replay / challenge lab ----------
  async replayStart(environment: Environment, p: Principal, body: unknown): Promise<RpcResult<{ watch: WatchState; assessment: Assessment }>> {
    return this.call(environment, async () => {
      if (environment !== 'replay') throw new ApiError('FORBIDDEN', 'replay only');
      if (!isPlainObject(body) || exactKeys(body, ['scenario']).length || body.scenario !== 'baseline-pass') throw new ApiError('INVALID_REQUEST', "body must be {\"scenario\":\"baseline-pass\"}");
      const intent: NormalizedIntent = { chain: 'solana', mint: await replayMint(), side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1' };
      const ih = await computeIntentHash(intent);
      this.guardStorage();
      const { id, subjectKey } = this.createWatchRow(p, intent, ih, 900, REPLAY_BASELINE, [
        { key: `rl:replay:${p.sessionId}`, cap: REPLAY_STARTS_PER_HOUR.session, message: 'replay quota reached' },
        { key: `rl:replay:cli:${bucketOf(p)}`, cap: REPLAY_STARTS_PER_HOUR.client, message: 'Challenge Lab start quota for this client address (IPv6 /64 or IPv4 address) reached' },
        { key: `rl:replay:net:${networkOf(p)}`, cap: REPLAY_STARTS_PER_HOUR.network, message: 'Challenge Lab start quota for this network (IPv6 /48 or IPv4 /24) reached' },
      ]);
      const assessment = await runAssessment(this.engine(), intent, { principal: p.sessionId, requestId: `replay_${id}`, watchId: id, priority: 'interactive', nextCheckAt: Date.now() + RECHECK_INTERVAL_MS, replay: REPLAY_BASELINE, subjectKey });
      await this.kick();
      return { watch: this.state(this.watchRow(id)!), assessment };
    });
  }

  async replayInject(environment: Environment, p: Principal, id: string, body: unknown): Promise<RpcResult<{ watch: WatchState; assessment: Assessment; previousReceiptStatus: ReceiptStatus | null }>> {
    return this.call(environment, async () => {
      if (environment !== 'replay') throw new ApiError('FORBIDDEN', 'replay only');
      const w = this.ownedWatch(p, id);
      if (w.lifecycle !== 'ACTIVE' || Date.now() >= w.expires_at) throw new ApiError('CONFLICT', 'watch is not active');
      if (!isPlainObject(body) || exactKeys(body, ['change']).length || !REPLAY_CHANGES.includes(body.change as ReplayChange)) throw new ApiError('INVALID_REQUEST', `change must be one of ${REPLAY_CHANGES.join(', ')}`);
      const change = body.change as ReplayChange;
      this.guardStorage();
      const refused = this.db.tx(() => consumeAllInTx(this.db, [
        { key: `rl:inject:ses:${p.sessionId}`, cap: REPLAY_INJECTIONS_PER_HOUR.session, message: 'Challenge Lab injection quota of this session reached' },
        { key: `rl:inject:cli:${bucketOf(p)}`, cap: REPLAY_INJECTIONS_PER_HOUR.client, message: 'Challenge Lab injection quota for this client address (IPv6 /64 or IPv4 address) reached' },
        { key: `rl:inject:net:${networkOf(p)}`, cap: REPLAY_INJECTIONS_PER_HOUR.network, message: 'Challenge Lab injection quota for this network (IPv6 /48 or IPv4 /24) reached' },
      ], 1, Date.now(), HOUR));
      if (refused) throw new ApiError('QUOTA_EXCEEDED', refused.message, 600);
      const cur: SyntheticParams = w.replay_state ? JSON.parse(w.replay_state) : REPLAY_BASELINE;
      const next: SyntheticParams =
        change === 'RESTORE' ? { ...REPLAY_BASELINE }
          : change === 'LOWER_RESERVE' ? { ...cur, reserveUsd: '40000' }
            : change === 'STALE_PRICE' ? { ...cur, priceStale: true }
              : change === 'REMOVE_PRICE' ? { ...cur, removePrice: true }
                : { ...cur, priceDivergence: '0.08' };
      this.db.run('UPDATE watches SET replay_state = ? WHERE id = ?', JSON.stringify(next), id);
      const prevId = this.db.first<{ current_receipt_id: string | null }>('SELECT current_receipt_id FROM subjects WHERE subject_key = ?', w.subject_key)?.current_receipt_id ?? null;
      const assessment = await runAssessment(this.engine(), JSON.parse(w.intent) as NormalizedIntent, {
        principal: p.sessionId, requestId: `replay_${id}`, watchId: id, priority: 'interactive', nextCheckAt: Date.now() + RECHECK_INTERVAL_MS, replay: next,
        extraEvents: [{ type: 'REPLAY_INJECTION', data: { change, label: 'CONTROLLED TEST INPUT (synthetic)' } }], subjectKey: w.subject_key,
      });
      const prevStatus = prevId ? this.store!.receiptStatus(prevId, Date.now(), await currentPolicyHash()) : null;
      const previousReceiptStatus = prevStatus ? await this.withPayloadHash(prevStatus) : null;
      return { watch: this.state(this.watchRow(id)!), assessment, previousReceiptStatus };
    });
  }

  // ---------- admin ----------
  async adminKillSwitch(environment: Environment, enabled: boolean, rawEnvStopEpoch?: string): Promise<RpcResult<{ killSwitch: boolean; revoked: number }>> {
    return this.call(environment, async () => {
      // One transaction: the switch and the sweep. The sweep revokes EVERY current, unexpired ALLOW receipt (interactive ones
      // included) plus every ACTIVE watch's current receipt; Store.commit refuses any ALLOW while the switch is on, so an
      // assessment already in flight cannot add one afterwards (release review CORRECTNESS-1).
      const now = Date.now();
      const revoked = this.db.tx(() => {
        this.db.setMeta(KILL_SWITCH_META, enabled ? '1' : '0');
        if (enabled) {
          // When devnet STOP epoch tracking is active (>= 1), engaging the kill switch advances `devnet_stop_epoch` by one in
          // the same transaction. A verifier that expects the new epoch then refuses every devnet ALLOW signed before the
          // switch, also after the switch is released. What this does NOT do: SENTINEL keeps no revocation list for devnet
          // receipts and cannot recall one, so a verifier that still expects the old epoch accepts such a receipt until it
          // expires (<= 5 min), and nothing here reverses a transaction that was already submitted. With tracking at 0 the
          // epoch is not moved at all.
          // S2-04: a malformed SENTINEL_DEVNET_STOP_EPOCH makes the epoch read throw; it must never keep the switch from
          // engaging, so the stored value alone is used in that case.
          const readActiveEpoch = () => {
            const envEpoch = parseDevnetStopEpochEnv(rawEnvStopEpoch !== undefined ? rawEnvStopEpoch : this.env.SENTINEL_DEVNET_STOP_EPOCH);
            return Math.max(envEpoch, this.devnetStoredStopEpoch());
          };
          const nextDevnetEpoch = devnetStopEpochAfterKillSwitch(readActiveEpoch, this.devnetStoredStopEpoch());
          if (nextDevnetEpoch !== null) this.persistDevnetStopEpochMonotonic(nextDevnetEpoch);
        }
        return enabled ? this.store!.killSwitchSweepInTx(now) : 0;
      });
      if (enabled) this.stream?.close('kill switch');
      await this.kick();
      return { killSwitch: enabled, revoked };
    });
  }

  async adminCreateApiKey(environment: Environment, body: unknown): Promise<RpcResult<{ apiKey: string; key: ApiKeyMetadata }>> {
    return this.call(environment, async () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'API keys are managed by the live service');
      return createApiKey(this.db, body, Date.now());
    });
  }

  async adminListApiKeys(environment: Environment): Promise<RpcResult<{ keys: ApiKeyMetadata[] }>> {
    return this.call(environment, () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'API keys are managed by the live service');
      return { keys: listApiKeys(this.db, Date.now()) };
    });
  }

  async adminRevokeApiKey(
    environment: Environment,
    keyId: string,
  ): Promise<RpcResult<{ revoked: boolean; keyId: string; revokedAt: string; watchesStopped: number; receiptsRevoked: number }>> {
    return this.call(environment, async () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'API keys are managed by the live service');
      if (!API_KEY_ID_RE.test(keyId)) throw new ApiError('NOT_FOUND', 'API key not found');
      const now = Date.now();
      const res = this.db.tx(() => {
        const row = this.db.first<{ revoked_at: number | null }>('SELECT revoked_at FROM api_keys WHERE id = ?', keyId);
        if (!row) throw new ApiError('NOT_FOUND', 'API key not found');
        const revokedAt = row.revoked_at ?? now;
        if (row.revoked_at === null) {
          this.db.run('UPDATE api_keys SET revoked_at = ? WHERE id = ?', revokedAt, keyId);
        }
        const swept = this.store!.revokePrincipalInTx(keyId, 'API_KEY_REVOKED', now);
        return { revokedAt, ...swept };
      });
      await this.kick();
      return { revoked: true, keyId, revokedAt: toRfc3339(res.revokedAt), watchesStopped: res.watchesStopped, receiptsRevoked: res.receiptsRevoked };
    });
  }

  async adminRevokeSession(
    environment: Environment,
    sessionId: string,
  ): Promise<RpcResult<{ revoked: boolean; sessionId: string; watchesStopped: number; receiptsRevoked: number }>> {
    return this.call(environment, async () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'sessions are managed by the live service');
      if (!SESSION_ID_RE.test(sessionId)) throw new ApiError('NOT_FOUND', 'session not found');
      const now = Date.now();
      const swept = this.db.tx(() => {
        const row = this.db.first<{ revoked: number }>('SELECT revoked FROM sessions WHERE id = ?', sessionId);
        if (!row) throw new ApiError('NOT_FOUND', 'session not found');
        if (!row.revoked) this.db.run('UPDATE sessions SET revoked = 1 WHERE id = ?', sessionId);
        return this.store!.revokePrincipalInTx(sessionId, 'SESSION_REVOKED', now);
      });
      await this.kick();
      return { revoked: true, sessionId, watchesStopped: swept.watchesStopped, receiptsRevoked: swept.receiptsRevoked };
    });
  }

  async adminRevokePrincipal(
    environment: Environment,
    principalId: string,
    reason: 'API_KEY_REVOKED' | 'SESSION_REVOKED',
  ): Promise<RpcResult<{ watchesStopped: number; receiptsRevoked: number }>> {
    return this.call(environment, async () => {
      if (!API_KEY_ID_RE.test(principalId) && !SESSION_ID_RE.test(principalId)) {
        return { watchesStopped: 0, receiptsRevoked: 0 };
      }
      const swept = this.db.tx(() => this.store!.revokePrincipalInTx(principalId, reason, Date.now()));
      if (swept.watchesStopped > 0) await this.kick();
      return swept;
    });
  }

  // ---------- health ----------
  /**
   * Storage guard, coarsely: FULL means new assessments, watch starts and injections are refused (503 BUDGET_EXHAUSTED), so a
   * client or operator can tell why; the share is reported in 10 % steps only (no byte counts), which tells nothing about any one
   * session's activity.
   */
  private storageState(): StorageState {
    const share = this.storageBytes() / this.cfg!.storageGuardBytes;
    return { state: share >= 1 ? 'FULL' : share >= STORAGE_HIGH_SHARE ? 'HIGH' : 'OK', usedPercent: Math.min(100, Math.floor(share * 10) * 10) };
  }

  /** This environment's storage guard state alone (GET /api/v1/health reads the Challenge Lab's as `storage.lab`). */
  async storageGuard(environment: Environment): Promise<RpcResult<StorageState>> {
    return this.call(environment, () => this.storageState());
  }

  async health(environment: Environment): Promise<RpcResult<Record<string, unknown>>> {
    return this.call(environment, async () => {
      const cfg = this.cfg!;
      const now = Date.now();
      const ph = (prov: string) => this.db.first<{ last_success_at: number | null; last_core_success_at: number | null; last_failure_at: number | null; last_core_failure_at: number | null; last_outcome: string | null }>(
        'SELECT last_success_at, last_core_success_at, last_failure_at, last_core_failure_at, last_outcome FROM provider_health WHERE provider = ?', prov);
      const circuit = (prov: string) => this.db.first<{ open_until: number }>('SELECT open_until FROM circuits WHERE provider = ?', prov);
      const coarse = (t: number | null | undefined) => (t ? new Date(Math.floor(t / 10_000) * 10_000).toISOString() : null);
      const pstate = (prov: 'COINGECKO_REST' | 'SOLANA_RPC' | 'WORKERS_AI') => {
        if (this.providerGate(prov)) return 'DISABLED';
        const h = ph(prov); const c = circuit(prov);
        if (c && c.open_until > now) return 'DOWN';
        if (!h) return 'UNKNOWN';
        // Compare core success against core failure; failure wins same-ms ties (strict `>`, matching cgplan.ts:67).
        // Non-core OKs (e.g. getTokenLargestAccounts) do not advance last_core_success_at and cannot mask a core outage.
        // Backward-compat fallback for pre-migration rows (both core timestamps NULL): fall back to last_success_at.
        const coreFail = h.last_core_failure_at;
        const coreOk = h.last_core_success_at ?? (coreFail === null ? h.last_success_at : null);
        if (coreOk !== null && (coreFail === null || coreOk > coreFail)) return 'OK';
        return 'DEGRADED';
      };
      const u = this.budget!.usage();
      const caps = this.budgetCaps();
      const activeWatches = this.activeCount();
      const wsState = this.streamState();
      const wsReason = this.streamReason();
      // CoinGecko plan in use (null without a key): config = COINGECKO_API_PLAN, detected = learned from CoinGecko's own
      // wrong-key-type code and stored, default = 'pro' under auto before any detection.
      const plan: { plan: CgPlan | null; planSource: CgPlanSource | null } = cfg.hasCoingeckoKey ? (({ plan: p, source }) => ({ plan: p, planSource: source }))(this.cgPlan!.current()) : { plan: null, planSource: null };
      const providers = {
        coingeckoRest: { state: pstate('COINGECKO_REST'), lastSuccessAt: coarse(ph('COINGECKO_REST')?.last_success_at), ...plan, reason: this.restReason(now) },
        coingeckoWs: {
          state: wsState,
          lastSuccessAt: coarse(this.stream ? Date.parse(this.stream.diagnostics().lastMessageAt ?? '') || null : null),
          reason: wsReason,
          idle: wsState === 'DISCONNECTED' && wsReason === null && activeWatches === 0,
        },
        solanaRpc: { state: pstate('SOLANA_RPC'), lastSuccessAt: coarse(ph('SOLANA_RPC')?.last_success_at) },
      };
      const ai = { state: pstate('WORKERS_AI'), provider: 'cloudflare-workers-ai', model: cfg.aiModel, lastSuccessAt: coarse(ph('WORKERS_AI')?.last_success_at) };
      const degraded = this.killSwitch() || !cfg.liveEnabled || providers.coingeckoRest.state !== 'OK' || providers.solanaRpc.state !== 'OK' || this.storageBytes() >= cfg.storageGuardBytes;
      // Retention purge state of this environment: FAILING while the last attempts failed (they retry with backoff and never
      // stall the scheduler), so a persistent failure is visible here instead of being retried silently.
      const purgeFailures = Number(this.db.getMeta(PURGE_FAILURES_META) ?? '0') || 0;
      const lastPurge = Number(this.db.getMeta(LAST_PURGE_META) ?? '0') || null;
      const nextPurge = Number(this.db.getMeta(NEXT_PURGE_META) ?? '0') || null;
      const retention = { state: purgeFailures > 0 ? 'FAILING' : lastPurge ? 'OK' : 'PENDING', retentionDays: retentionMsFor(this.environment!) / DAY, consecutiveFailures: purgeFailures, lastPurgeAt: coarse(lastPurge), nextPurgeAt: coarse(nextPurge) };
      const storage = this.storageState();
      return {
        service: 'meku-sentinel', status: degraded ? 'degraded' : 'ok', buildSha: cfg.buildSha, environment, time: toRfc3339(now),
        liveEnabled: cfg.liveEnabled && !this.killSwitch(), killSwitch: this.killSwitch(), accessEndsAt: cfg.accessEndsAtMs === null ? null : toRfc3339(cfg.accessEndsAtMs),
        policy: { id: 'demo-conservative-v1', version: 1, hash: await currentPolicyHash() }, ai, providers,
        budget: { restMinuteUsed: u.restMinuteUsed, restMinuteCap: caps.restMinute, restDailyUsed: u.restDailyUsed, restDailyCap: caps.restDaily, aiDailyUnitsUsed: u.aiDailyUsed, aiDailyUnitsCap: cfg.aiDailyCap, wsDailyMessages: u.wsDailyMessages, wsDailyMessagesCap: WS_DAILY_MESSAGES },
        watches: { active: activeWatches, max: cfg.maxWatches }, retention, storage,
      };
    });
  }

  /** Time of the last successful CoinGecko REST call (either host), or null. */
  private cgRestLastSuccessAt(): number | null {
    return this.db.first<{ last_success_at: number | null }>("SELECT last_success_at FROM provider_health WHERE provider = 'COINGECKO_REST'")?.last_success_at ?? null;
  }

  /**
   * Why CoinGecko REST is not OK (see CoingeckoRestReason): the provider gate first (same order as streamReason), then an open
   * circuit (an AUTH circuit names the key refusal), then a key refusal newer than the last successful CoinGecko call.
   */
  private restReason(now: number): CoingeckoRestReason | null {
    const cfg = this.cfg!;
    if (this.environment !== 'live') return 'NOT_LIVE';
    if (this.killSwitch()) return 'KILL_SWITCH';
    if (!cfg.liveEnabled) return 'LIVE_DISABLED';
    if (!cfg.hasCoingeckoKey) return 'NO_API_KEY';
    if (cfg.accessEndsAtMs !== null && now >= cfg.accessEndsAtMs) return 'ACCESS_ENDED';
    const auth = this.cgPlan!.lastAuthFailure();
    const lastOk = this.cgRestLastSuccessAt() ?? 0;
    const authCurrent = auth !== null && auth.at >= lastOk ? auth.reason : null;
    const c = this.db.first<{ open_until: number; reason: string | null }>("SELECT open_until, reason FROM circuits WHERE provider = 'COINGECKO_REST'");
    if (c && c.open_until > now) return c.reason === 'AUTH' ? authCurrent ?? 'KEY_REJECTED' : 'CIRCUIT_OPEN';
    return authCurrent;
  }

  /**
   * Demo catalog: JUP (liquid reference) + one long-tail sample selected LIVE from CoinGecko trending pools by a fixed,
   * outcome-blind rule. Cached 15 min; budget-gated; if unavailable the catalog simply omits the sample.
   * Single flight (release review SECURITY-1): the route is anonymous, so at most one refresh runs at a time. While one is in
   * progress (in memory, or marked in meta DEMO_REFRESH_META before its first await, which also covers a refresh that an object
   * restart interrupted), every other request gets the stale cached list (or the base list) at once, without a provider call.
   */
  async demoMints(environment: Environment): Promise<RpcResult<DemoItem[]>> {
    return this.call(environment, async () => {
      const base: DemoItem[] = [{ mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', label: 'JUP (liquid reference)', selection: 'Well-known liquid Solana token; used as the liquid reference. Outcome not predetermined.' }];
      const now = Date.now();
      let cached: { at: number; item: DemoItem | null } | null = null;
      try { cached = JSON.parse(this.db.getMeta('demo_longtail') ?? 'null') as { at: number; item: DemoItem | null } | null; } catch { cached = null; }
      const list = (item: DemoItem | null | undefined) => (item ? [...base, item] : base);
      if (cached && now - cached.at < DEMO_CACHE_MS) return list(cached.item);
      if (this.demoRefresh || now < (Number(this.db.getMeta(DEMO_REFRESH_META) ?? '0') || 0)) return list(cached?.item);
      this.db.setMeta(DEMO_REFRESH_META, String(now + DEMO_REFRESH_MARK_MS));
      const refresh = this.refreshDemoSample().finally(() => { this.demoRefresh = null; });
      this.demoRefresh = refresh;
      return list(await refresh);
    });
  }

  /** One provider call (at most): selects the long-tail sample, caches the result (also a miss) and clears the single-flight mark. */
  private async refreshDemoSample(): Promise<DemoItem | null> {
    let item: DemoItem | null = null;
    // Same hardened path as evidence collection (requestJson): fixed host + route template, budget reserved and reported,
    // circuit accounting, redirect: 'manual' (Workers reject 'error'), timeout over headers and body, streamed byte cap.
    // Plan-aware like evidence collection (cgplan.ts): the effective plan's root and its own key header, one switch at most.
    const key = this.env.COINGECKO_API_KEY;
    if (this.cfg!.hasCoingeckoKey && typeof key === 'string' && !/[\r\n]/.test(key)) {
      const port = this.cgPlanPort();
      const session = cgSession({ setting: this.cfg!.coingeckoPlan, start: port.current().plan, apiKey: key, onPlanDetected: (p) => port.detected(p), onAuthFailure: (f) => port.authFailed(f) });
      const r = await cgRequest({
        fetch: (u, init) => fetch(u, init), clock: systemClock, budget: this.budget!, priority: 'interactive', allowedHosts: new Set([COINGECKO_PRO_HOST, COINGECKO_DEMO_HOST]),
        timeoutMs: 8000, maxRetries: 0, sleep: defaultSleep, random: defaultRandom, deadlineAtMs: null,
      }, session, { route: 'GET /onchain/networks/solana/trending_pools', path: '/onchain/networks/solana/trending_pools?page=1', maxBodyBytes: 400_000 }, []);
      if (r.ok) {
        const j = r.data as { data?: unknown };
        const majors = new Set(['So11111111111111111111111111111111111111112', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN']);
        const pools = Array.isArray(j?.data) ? (j.data as Array<{ attributes?: { reserve_in_usd?: unknown }; relationships?: { base_token?: { data?: { id?: unknown } } } }>) : [];
        for (const p of pools.slice(0, 100)) {
          const id = p?.relationships?.base_token?.data?.id;
          const mint = typeof id === 'string' && id.startsWith('solana_') ? id.slice(7) : '';
          const res = typeof p?.attributes?.reserve_in_usd === 'string' ? p.attributes.reserve_in_usd : '';
          let reserveOk = false;
          try { reserveOk = parseProviderDecimal(res).lt(parseProviderDecimal('1000000')); } catch { reserveOk = false; }
          if (mint && !majors.has(mint) && reserveOk && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) {
            item = { mint, label: 'Long-tail sample (selected live)', selection: `First pool in CoinGecko /onchain/networks/solana/trending_pools (page 1, fetched ${toRfc3339(Date.now())}) whose base token is not SOL/USDC/USDT/JUP and whose reported reserve is below $1,000,000. Outcome not predetermined; the token name is not shown here because it is untrusted text.` };
            break;
          }
        }
      }
    }
    this.db.setMeta('demo_longtail', JSON.stringify({ at: Date.now(), item }));
    this.db.setMeta(DEMO_REFRESH_META, '0');
    return item;
  }

  async streamStatus(environment: Environment): Promise<RpcResult<(StreamDiagnostics & { reason: StreamReason | null }) | null>> {
    return this.call(environment, () => {
      const d = this.stream?.diagnostics() ?? null;
      return d ? { ...d, state: this.streamState(), reason: this.streamReason() } : null;
    });
  }

  // ---------- stream integration ----------
  private onObservation(o: StreamObservation): void {
    const prev = this.obs.get(o.mint);
    this.obs.set(o.mint, o);
    this.db.run(
      'INSERT INTO stream_obs (mint, price, pool, observed_at, received_at, reserve) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(mint) DO UPDATE SET price = excluded.price, pool = excluded.pool, observed_at = excluded.observed_at, received_at = excluded.received_at, reserve = excluded.reserve',
      o.mint, o.price, o.pool, o.observedAtMs, o.receivedAtMs, o.reserveUsd,
    );
    const ref = this.lastTriggerPrice.get(o.mint) ?? prev?.price ?? null;
    let material = ref === null;
    if (ref !== null) {
      try {
        const a = parseProviderDecimal(o.price); const b = parseProviderDecimal(ref);
        material = b.isPositive() && a.sub(b).abs().div(b).gte(parseProviderDecimal(STREAM_MATERIAL_CHANGE));
      } catch { material = false; }
    }
    if (!material) return;
    this.lastTriggerPrice.set(o.mint, o.price);
    const now = Date.now();
    const watches = this.db.all<{ id: string; principal: string; last_check_at: number | null; next_check_at: number | null; subject_key: string }>(
      "SELECT id, principal, last_check_at, next_check_at, subject_key FROM watches WHERE lifecycle = 'ACTIVE' AND mint = ? AND expires_at > ?", o.mint, now);
    let earliest: number | null = null;
    for (const w of watches) {
      const at = Math.max(now + 1_000, (w.last_check_at ?? 0) + STREAM_DEBOUNCE_MS);
      if (w.next_check_at === null || at < w.next_check_at) {
        // An early re-check stores one more assessment: it uses a unit of its owner network's hourly assessment counter, and is
        // not pulled once the network's early share is used (STREAM_EARLY_RECHECKS_PER_NETWORK_PER_HOUR); the regular schedule stays.
        const key = `rl:assess:net:${this.ownerOf(w.id, w.principal).network}`;
        const pulled = this.db.tx(() => {
          if (!consumeInTx(this.db, key, 1, STREAM_EARLY_RECHECKS_PER_NETWORK_PER_HOUR, now, HOUR)) return false;
          this.db.run('UPDATE watches SET next_check_at = ? WHERE id = ?', at, w.id);
          return true;
        });
        if (!pulled) continue;
        this.store!.appendEvent(w.id, 'RECHECK_TRIGGERED', this.store!.subjectRevision(w.subject_key), { source: 'COINGECKO_WS', observedAt: toRfc3339(o.observedAtMs), scheduledFor: toRfc3339(at) }, now);
        earliest = earliest === null ? at : Math.min(earliest, at);
      }
    }
    if (earliest !== null) void this.scheduleAlarm(earliest);
  }

  private onStreamState(s: StreamStatus, reason: string): void {
    const now = Date.now();
    const type = s === 'CONNECTED' ? 'STREAM_RESTORED' : s === 'DEGRADED' ? 'STREAM_DEGRADED' : null;
    if (!type) return;
    const active = this.db.all<{ id: string; subject_key: string }>("SELECT id, subject_key FROM watches WHERE lifecycle = 'ACTIVE' AND expires_at > ?", now);
    for (const w of active) {
      this.store!.appendEvent(w.id, type, this.store!.subjectRevision(w.subject_key), { reason: reason.slice(0, 80) }, now);
      const reasons = s === 'DEGRADED' ? '["STREAM_DEGRADED"]' : '[]';
      this.db.run('UPDATE watches SET degraded = ?, degraded_reasons = ? WHERE id = ?', s === 'DEGRADED' ? 1 : 0, reasons, w.id);
    }
  }

  // ---------- scheduler ----------
  /** Cheap, never blocks on providers: schedule the alarm soon so the alarm handler runs the scheduler pass. */
  private async kick(): Promise<void> {
    await this.scheduleAlarm(Date.now() + 250);
  }

  private async scheduleAlarm(at: number): Promise<void> {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || at < cur) await this.ctx.storage.setAlarm(at);
  }

  override async alarm(): Promise<void> {
    const e = this.db.getMeta('environment');
    if (e !== 'live' && e !== 'replay') return;
    this.init(e);
    await this.tick();
  }

  /** One scheduler pass: expire, recheck due watches (dedup per mint), reconcile the stream, set the next alarm. Serialized. */
  private async tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      try { await this.tickInner(); } finally { this.running = null; }
    })();
    return this.running;
  }

  /** Keeps an alarm pending while retained data exists, so the retention purge runs even when no watch is active. */
  private async ensurePurgeAlarm(): Promise<void> {
    const next = Number(this.db.getMeta(NEXT_PURGE_META) ?? '0');
    const at = next > 0 ? next : Date.now() + PURGE_INTERVAL_MS;
    if (next <= 0) this.db.setMeta(NEXT_PURGE_META, String(at));
    await this.scheduleAlarm(Math.max(Date.now() + 1_000, at));
  }

  private async tickInner(): Promise<void> {
    const now = Date.now();
    const expired = this.db.all<WatchRow & Record<string, SqlStorageValue>>("SELECT * FROM watches WHERE lifecycle = 'ACTIVE' AND expires_at <= ?", now) as unknown as WatchRow[];
    for (const w of expired) this.finishWatch(w, 'EXPIRED', 'WATCH_EXPIRED');
    const due = this.db.all<WatchRow & Record<string, SqlStorageValue>>("SELECT * FROM watches WHERE lifecycle = 'ACTIVE' AND expires_at > ? AND next_check_at IS NOT NULL AND next_check_at <= ? ORDER BY next_check_at ASC LIMIT 10", now, now) as unknown as WatchRow[];
    const cache = new Map<string, { at: number; bundle: EvidenceBundle }>();
    for (const w of due) {
      // Re-read the row: a stop, or a Challenge Lab injection, may have landed while an earlier re-check of this pass awaited.
      const fresh = this.watchRow(w.id);
      if (!fresh || fresh.lifecycle !== 'ACTIVE') continue; // stop raced the recheck: never resurrect
      const before = Date.now();
      const owner = this.ownerOf(w.id, w.principal);
      try {
        // A recheck spends its owner's client and network shares (live only; replay uses no provider or AI budget). Replay
        // parameters come from the fresh row, so an injection that committed during this pass is never re-checked away.
        await runAssessment(this.engine(owner.bucket, owner.network), JSON.parse(fresh.intent) as NormalizedIntent, {
          principal: fresh.principal, requestId: `watch_${w.id}`, watchId: w.id, priority: 'background', nextCheckAt: before + RECHECK_INTERVAL_MS, bundleCache: cache,
          replay: fresh.replay_state ? (JSON.parse(fresh.replay_state) as SyntheticParams) : undefined,
          // The watch row is the source of truth for its subject (a Challenge Lab watch has its own; live rows hold the shared one).
          subjectKey: fresh.subject_key,
        });
        const after = this.watchRow(w.id);
        if (after && after.lifecycle !== 'ACTIVE') {
          // Stopped while the recheck ran: the new receipt must not stay current. Same revocation as finishWatch, so every
          // other ACTIVE watch of the subject is told (RECEIPT_REVOKED with byWatchId); this watch gets its own event.
          const at = Date.now();
          this.db.tx(() => {
            const rev = this.store!.subjectRevision(after.subject_key);
            const rid = this.store!.revokeSubjectInTx(after.subject_key, 'WATCH_STOPPED', at, w.id, w.id);
            if (rid) this.store!.appendEventInTx(w.id, 'RECEIPT_REVOKED', rev, { receiptId: rid, reason: 'STOPPED_DURING_RECHECK' }, at);
          });
        }
      } catch (err) {
        const code = err instanceof ApiError ? err.code : 'INTERNAL';
        if (code !== 'UNAUTHORIZED' && this.watchRow(w.id)?.lifecycle === 'ACTIVE') {
          this.db.run("UPDATE watches SET next_check_at = ?, degraded = 1, degraded_reasons = '[\"RECHECK_FAILED\"]' WHERE id = ? AND lifecycle = 'ACTIVE'", Date.now() + 2 * RECHECK_INTERVAL_MS, w.id);
          this.store!.appendEvent(w.id, 'BUDGET_DEGRADED', this.store!.subjectRevision(w.subject_key), { reason: code }, Date.now());
        }
      }
    }
    // Retention runs after the watch work and can never stall it: a failed purge (e.g. a storage limit on a large backlog)
    // is retried with backoff, while expiry, re-checks, the stream and the next alarm proceed as usual.
    this.runPurgeIfDue();
    let next: number | null = null;
    if (this.stream) {
      const mints = this.db.all<{ mint: string }>("SELECT DISTINCT mint FROM watches WHERE lifecycle = 'ACTIVE' AND expires_at > ?", Date.now()).map((r) => r.mint);
      next = await this.stream.sync(mints);
    }
    const r = this.db.first<{ n: number | null; x: number | null }>("SELECT MIN(next_check_at) AS n, MIN(expires_at) AS x FROM watches WHERE lifecycle = 'ACTIVE'");
    const purgeAt = hasRetainedData(this.db) ? Number(this.db.getMeta(NEXT_PURGE_META) ?? '0') || null : null;
    const cands = [r?.n ?? null, r?.x ?? null, next, purgeAt].filter((v): v is number => typeof v === 'number');
    if (cands.length) await this.ctx.storage.setAlarm(Math.max(Date.now() + 500, Math.min(...cands)));
    else await this.ctx.storage.deleteAlarm();
  }

  /** Runs the retention purge when due. Never throws: a failure moves next_purge_at forward with exponential backoff. */
  private runPurgeIfDue(): void {
    const now = Date.now();
    if (now < Number(this.db.getMeta(NEXT_PURGE_META) ?? '0')) return;
    try {
      purgeExpired(this.db, now, retentionMsFor(this.environment!));
      this.db.setMeta(NEXT_PURGE_META, String(now + PURGE_INTERVAL_MS));
      this.db.setMeta(PURGE_FAILURES_META, '0');
      this.db.setMeta(LAST_PURGE_META, String(now));
    } catch {
      try {
        const failures = Math.min(20, (Number(this.db.getMeta(PURGE_FAILURES_META) ?? '0') || 0) + 1);
        this.db.setMeta(PURGE_FAILURES_META, String(failures));
        this.db.setMeta(NEXT_PURGE_META, String(now + Math.min(PURGE_INTERVAL_MS, PURGE_RETRY_MS * 2 ** (failures - 1))));
      } catch { /* storage unavailable: the next pass tries again */ }
    }
  }

  // ---------- SSE (fetch) ----------
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const environment = request.headers.get('x-sentinel-env');
    const principal = request.headers.get('x-sentinel-principal');
    const rid = request.headers.get('x-request-id') ?? '';
    // Same REST error envelope and cache-control: no-store as every other route (docs/API.md).
    const notFound = () => errorResponse(new ApiError('NOT_FOUND', 'watch not found'), /^req_[A-Za-z0-9_-]{1,40}$/.test(rid) ? rid : '');
    const m = /^\/api\/v1\/(?:replay\/)?watches\/(wch_[A-Za-z0-9_-]{16,40})\/events$/.exec(url.pathname);
    if ((environment !== 'live' && environment !== 'replay') || !principal || !m) return notFound();
    try { this.init(environment); } catch { return notFound(); }
    const w = this.watchRow(m[1]!);
    if (!w || w.principal !== principal) return notFound();
    // Concurrent streams: at most SSE_STREAMS_PER_SESSION per session and SSE_STREAMS_PER_CLIENT per client (the Worker forwards
    // the session's keyed client hash; without one the session counts as its own client).
    const client = bucketOf({ kind: principal.startsWith('key_') ? 'api_key' : 'session', sessionId: principal, bucket: request.headers.get('x-sentinel-bucket') ?? undefined });
    const open = (counts: Map<string, number>, k: string) => counts.get(k) ?? 0;
    if (open(this.streamsBySession, principal) >= SSE_STREAMS_PER_SESSION) {
      return errorResponse(new ApiError('QUOTA_EXCEEDED', `at most ${SSE_STREAMS_PER_SESSION} open event streams per session; close one first`, SSE_RETRY_AFTER_SEC), /^req_[A-Za-z0-9_-]{1,40}$/.test(rid) ? rid : '');
    }
    if (open(this.streamsByClient, client) >= SSE_STREAMS_PER_CLIENT) {
      return errorResponse(new ApiError('QUOTA_EXCEEDED', `at most ${SSE_STREAMS_PER_CLIENT} open event streams per client address (IPv6 /64 or IPv4 address); close one first`, SSE_RETRY_AFTER_SEC), /^req_[A-Za-z0-9_-]{1,40}$/.test(rid) ? rid : '');
    }
    const add = (counts: Map<string, number>, k: string, d: number) => { const v = open(counts, k) + d; if (v > 0) counts.set(k, v); else counts.delete(k); };
    add(this.streamsBySession, principal, 1);
    add(this.streamsByClient, client, 1);
    let held = true;
    let gone = false;
    const release = () => {
      if (!held) return;
      held = false;
      add(this.streamsBySession, principal, -1);
      add(this.streamsByClient, client, -1);
    };
    // Resume point: the Last-Event-ID header wins; otherwise ?after=<seq>. An empty header counts as absent.
    const lastId = request.headers.get('last-event-id') || url.searchParams.get('after') || '0';
    let after = /^\d{1,15}$/.test(lastId) ? Number(lastId) : 0;
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const enc = new TextEncoder();
    const started = Date.now();
    const TTL = 300_000;
    const write = async (s: string) => { await writer.write(enc.encode(s)); };
    // The client went away (the response body was cancelled): free the slot at once; the loop stops at its next step.
    writer.closed.then(release, () => { gone = true; release(); });
    const watchId = w.id;
    const loop = async () => {
      try {
        const oldest = this.store!.oldestRetainedSeq(watchId);
        if (after > 0 && oldest !== null && after < oldest - 1) {
          await write(`event: reset\ndata: ${JSON.stringify({ reason: 'requested sequence is older than the retained window; fetch GET /watches/:id' })}\n\n`);
          after = oldest - 1;
        }
        await write(`retry: 3000\n: connected ${toRfc3339(Date.now())}\n\n`);
        let lastPing = Date.now();
        while (!gone && Date.now() - started < TTL) {
          const evs = this.store!.events(watchId, after, 100);
          for (const e of evs) {
            await write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
            after = e.seq;
          }
          if (Date.now() - lastPing > 15_000) { await write(`: keepalive ${toRfc3339(Date.now())}\n\n`); lastPing = Date.now(); }
          await new Promise((r) => setTimeout(r, 1000));
        }
        if (!gone) await write(`event: ttl\ndata: {"reason":"connection TTL reached; reconnect with Last-Event-ID"}\n\n`);
      } catch { /* a write failed: the client went away; stop at once */ }
      release();
      try { await writer.close(); } catch { /* ignore */ }
    };
    this.ctx.waitUntil(loop());
    return new Response(readable, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
  }

  // ---------- additive: Solana devnet tx assessment guard & Ed25519 signing (WS-3A) ----------
  /** The STOP epoch persisted in this object's storage (0 when none): never throws. */
  private devnetStoredStopEpoch(): number {
    const rawMeta = this.db.getMeta('devnet_stop_epoch');
    const metaEpoch = rawMeta !== null && /^\d{1,15}$/.test(rawMeta) ? Number(rawMeta) : 0;
    return Number.isSafeInteger(metaEpoch) && metaEpoch >= 0 ? metaEpoch : 0;
  }

  /** R-04 / R-05: writes `devnet_stop_epoch` only forward and only as a safe integer readable by `devnetStoredStopEpoch`. */
  private persistDevnetStopEpochMonotonic(nextEpoch: number): void {
    if (!Number.isSafeInteger(nextEpoch) || nextEpoch < 1) return;
    if (nextEpoch > this.devnetStoredStopEpoch()) {
      this.db.setMeta('devnet_stop_epoch', String(nextEpoch));
    }
  }

  private devnetActiveStopEpoch(envStopEpochOverride?: number): number {
    const envEpoch =
      typeof envStopEpochOverride === 'number' && Number.isSafeInteger(envStopEpochOverride) && envStopEpochOverride >= 0
        ? envStopEpochOverride
        : parseDevnetStopEpochEnv(this.env.SENTINEL_DEVNET_STOP_EPOCH);
    return Math.max(envEpoch, this.devnetStoredStopEpoch());
  }

  private devnetActiveStopEpochBestEffort(envStopEpochOverride?: number): number {
    const envEpoch =
      typeof envStopEpochOverride === 'number' && Number.isSafeInteger(envStopEpochOverride) && envStopEpochOverride >= 0
        ? envStopEpochOverride
        : parseDevnetStopEpochEnvBestEffort(this.env.SENTINEL_DEVNET_STOP_EPOCH);
    return Math.max(envEpoch, this.devnetStoredStopEpoch());
  }

  private devnetTxEntryLimits(p: Principal, envGuestCap?: number): Limit[] {
    return devnetTxEntryLimitsFor(p, envGuestCap ?? resolveDevnetTxGuestCap(this.env.SENTINEL_DEVNET_TX_GUEST_PER_HOUR));
  }

  private devnetTxRpcLimits(p: Principal, envGuestCap?: number): Limit[] {
    return devnetTxRpcLimitsFor(p, envGuestCap ?? resolveDevnetTxGuestCap(this.env.SENTINEL_DEVNET_TX_GUEST_PER_HOUR));
  }

  async devnetTxGuardState(
    environment: Environment,
    p: Principal,
    opts?: { envStopEpoch?: number; envPolicyRevision?: string; envGuestCap?: number },
  ): Promise<RpcResult<DevnetTxGuardState>> {
    return this.call(environment, () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'devnet tx assessments require live issuer');
      if (this.store!.principalRevoked(p.sessionId)) {
        throw new ApiError('UNAUTHORIZED', 'credential was revoked');
      }
      const activeStopEpoch = this.devnetActiveStopEpoch(opts?.envStopEpoch);
      const refused = this.db.tx(() => {
        const limitErr = consumeAllInTx(this.db, this.devnetTxEntryLimits(p, opts?.envGuestCap), 1, Date.now(), HOUR);
        if (limitErr) return limitErr;
        this.persistDevnetStopEpochMonotonic(activeStopEpoch);
        return null;
      });
      if (refused) throw new ApiError('QUOTA_EXCEEDED', refused.message, 600);
      return {
        killSwitchActive: this.killSwitch(),
        activeStopEpoch,
        policyRevision: opts?.envPolicyRevision ?? resolveDevnetTxPolicyRevision(this.env),
      };
    });
  }

  /** R-01: charges the shared guest provider-call ceiling (`rl:devnet_tx:guests`) only right before outbound Devnet RPC. */
  async devnetTxAdmitRpc(
    environment: Environment,
    p: Principal,
    opts?: { envGuestCap?: number },
  ): Promise<RpcResult<void>> {
    return this.call(environment, () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'devnet tx assessments require live issuer');
      if (this.store!.principalRevoked(p.sessionId)) {
        throw new ApiError('UNAUTHORIZED', 'credential was revoked');
      }
      const rpcLimits = this.devnetTxRpcLimits(p, opts?.envGuestCap);
      if (rpcLimits.length === 0) return;
      const refused = this.db.tx(() => consumeAllInTx(this.db, rpcLimits, 1, Date.now(), HOUR));
      if (refused) throw new ApiError('QUOTA_EXCEEDED', refused.message, 600);
    });
  }

  /** Reads durable DO verified-genesis map (`meta['devnet_rpc_genesis_v1']`, keyless canonical URLs only) to eliminate cold-start `getGenesisHash` calls. */
  async devnetTxReadDurableGenesisCache(
    environment: Environment,
  ): Promise<RpcResult<Record<string, number>>> {
    return this.call(environment, () => {
      if (environment !== 'live') return {};
      const raw = this.db.getMeta('devnet_rpc_genesis_v1');
      if (!raw) return {};
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const now = Date.now();
        const out: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (
            typeof k === 'string' &&
            k.startsWith('https://') &&
            !k.includes('?') &&
            !k.includes('#') &&
            k.length <= 256 &&
            typeof v === 'number' &&
            Number.isSafeInteger(v) &&
            v > now
          ) {
            out[k] = v;
          }
        }
        return out;
      } catch {
        return {};
      }
    });
  }

  /** Persists a newly verified clean Devnet RPC URL genesis timestamp into `meta['devnet_rpc_genesis_v1']` (bounded <= 16 entries, zero query/secret). */
  async devnetTxRecordDurableGenesisVerified(
    environment: Environment,
    cleanUrl: string,
    verifiedUntilMs: number,
  ): Promise<RpcResult<void>> {
    return this.call(environment, () => {
      if (environment !== 'live') return;
      if (
        typeof cleanUrl !== 'string' ||
        !cleanUrl.startsWith('https://') ||
        cleanUrl.includes('?') ||
        cleanUrl.includes('#') ||
        cleanUrl.length > 256 ||
        typeof verifiedUntilMs !== 'number' ||
        !Number.isSafeInteger(verifiedUntilMs)
      ) {
        return;
      }
      const maxUntil = Date.now() + 3_600_000;
      const clampedUntil = Math.min(verifiedUntilMs, maxUntil);
      if (clampedUntil <= Date.now()) return;
      this.db.tx(() => {
        const raw = this.db.getMeta('devnet_rpc_genesis_v1');
        const next: Record<string, number> = {};
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const now = Date.now();
              for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
                if (
                  typeof k === 'string' &&
                  k.startsWith('https://') &&
                  !k.includes('?') &&
                  !k.includes('#') &&
                  k.length <= 256 &&
                  typeof v === 'number' &&
                  Number.isSafeInteger(v) &&
                  v > now &&
                  Object.keys(next).length < 15
                ) {
                  next[k] = v;
                }
              }
            }
          } catch {
            /* overwrite corrupt cache */
          }
        }
        next[cleanUrl] = clampedUntil;
        this.db.setMeta('devnet_rpc_genesis_v1', JSON.stringify(next));
      });
    });
  }

  /** Read-only devnet STOP-epoch & kill-switch guard inspection (authenticated, zero quota consumption). */
  async devnetTxGuardReadOnly(
    environment: Environment,
    p: Principal,
    opts?: { envStopEpoch?: number; envPolicyRevision?: string },
  ): Promise<RpcResult<DevnetTxGuardState>> {
    return this.call(environment, () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'devnet tx guard requires live issuer');
      if (this.store!.principalRevoked(p.sessionId)) {
        throw new ApiError('UNAUTHORIZED', 'credential was revoked');
      }
      return {
        killSwitchActive: this.killSwitch(),
        activeStopEpoch: this.devnetActiveStopEpoch(opts?.envStopEpoch),
        policyRevision: opts?.envPolicyRevision ?? resolveDevnetTxPolicyRevision(this.env),
      };
    });
  }

  /**
   * Monotonically advances `meta['devnet_stop_epoch']` inside an atomic SQLite transaction.
   * Strictly fail-closed:
   *  - NEVER downgrades below activeStopEpoch (`stale: true` -> HTTP 409 STALE_STOP_EPOCH).
   *  - NEVER clears or alters `kill_switch` (kill-switch supremacy preserved).
   *  - Enforces bounded single-step advance (`<= MAX_DEVNET_STOP_EPOCH_STEP`) to prevent epoch-exhaustion DoS.
   */
  async syncDevnetStopEpoch(
    environment: Environment,
    opts: { requestedStopEpoch: number; envStopEpoch?: number; envPolicyRevision?: string },
  ): Promise<RpcResult<DevnetStopEpochSyncResult>> {
    return this.call(environment, () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'devnet stop epoch sync requires live issuer');
      const requested = opts?.requestedStopEpoch;
      if (
        typeof requested !== 'number' ||
        !Number.isSafeInteger(requested) ||
        requested < 1 ||
        requested > MAX_DEVNET_STOP_EPOCH_VALUE
      ) {
        throw new ApiError('INVALID_REQUEST', `stopEpoch must be an integer 1..${MAX_DEVNET_STOP_EPOCH_VALUE}`);
      }
      const policyRevision = opts.envPolicyRevision ?? resolveDevnetTxPolicyRevision(this.env);
      return this.db.tx(() => {
        // U-02: emergency STOP-epoch sync must succeed even when SENTINEL_DEVNET_STOP_EPOCH is malformed.
        const previousStopEpoch = this.devnetActiveStopEpochBestEffort(opts.envStopEpoch);
        const killSwitchActive = this.killSwitch();
        if (requested < previousStopEpoch) {
          return {
            ok: false,
            stale: true,
            advanced: false,
            previousStopEpoch,
            activeStopEpoch: previousStopEpoch,
            requestedStopEpoch: requested,
            killSwitchActive,
            policyRevision,
          };
        }
        if (requested - previousStopEpoch > MAX_DEVNET_STOP_EPOCH_STEP) {
          throw new ApiError('INVALID_REQUEST', `devnet stopEpoch advance exceeds single-step safety bound (${MAX_DEVNET_STOP_EPOCH_STEP})`);
        }
        if (requested === previousStopEpoch) {
          this.persistDevnetStopEpochMonotonic(previousStopEpoch);
          return {
            ok: true,
            stale: false,
            advanced: false,
            previousStopEpoch,
            activeStopEpoch: previousStopEpoch,
            requestedStopEpoch: requested,
            killSwitchActive,
            policyRevision,
          };
        }
        this.persistDevnetStopEpochMonotonic(requested);
        return {
          ok: true,
          stale: false,
          advanced: true,
          previousStopEpoch,
          activeStopEpoch: requested,
          requestedStopEpoch: requested,
          killSwitchActive,
          policyRevision,
        };
      });
    });
  }

  async signDevnetTxDecision(
    environment: Environment,
    p: Principal,
    decisionInput: DevnetTxAssessmentDecision,
    opts?: { envStopEpoch?: number; envPolicyRevision?: string },
  ): Promise<RpcResult<SignedDevnetTxReceipt>> {
    return this.call(environment, async () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'devnet tx assessments require live issuer');
      // S2-01 + R1 + R2 + R-05: revocation, kill switch, STOP epoch and policy revision are read synchronously AFTER
      // the signing key await and re-checked after signing; signed ALLOW ratchets stored devnet_stop_epoch monotonically.
      return signDevnetTxDecisionGuarded(decisionInput, {
        now: () => Date.now(),
        signingKey: (now) => this.keys!.signingKey(now),
        readLive: () => ({
          principalRevoked: this.store!.principalRevoked(p.sessionId),
          killSwitchActive: this.killSwitch(),
          activeStopEpoch: this.devnetActiveStopEpoch(opts?.envStopEpoch),
          policyRevision: opts?.envPolicyRevision ?? resolveDevnetTxPolicyRevision(this.env),
        }),
        newReceiptId: () => randomId('dtx_', 16),
        audience: principalAudienceFor(p),
        onSignedAllow: (ep) => this.db.tx(() => this.persistDevnetStopEpochMonotonic(ep)),
      });
    });
  }
}
