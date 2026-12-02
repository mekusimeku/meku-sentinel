import { DurableObject } from 'cloudflare:workers';
import {
  ApiError, base58Encode, isPlainObject, exactKeys, normalizeIntent, intentHash as computeIntentHash, parseProviderDecimal, randomId, systemClock,
  toRfc3339, validateIntent, type ApiErrorCode, type Assessment, type Environment, type KeySet, type NormalizedIntent, type PolicyEvidence,
  type ReceiptStatus, type SignedReceipt, type StreamStatus, type WatchEvent, type WatchState,
} from '@sentinel/contracts';
import type { SyntheticParams, EvidenceBundle } from '@sentinel/evidence';
import { Db } from './db';
import { settings, type Env, type Settings } from './env';
import { SqlBudget } from './budget';
import { KeyRing } from './keys';
import { KILL_SWITCH_META, Store, toWatchState, type WatchRow } from './store';
import { currentPolicyHash, runAssessment, subjectKeyFor, type EngineContext, type StreamObservation } from './engine';
import { StreamSupervisor, type StreamDiagnostics } from './stream';
import { authenticateToken, createSession, ASSESSMENTS_PER_SESSION_PER_HOUR, SESSION_TTL_MS } from './sessions';
import { HOUR, tryConsume, DAY } from './counters';
import type { Principal } from './service';

export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: { code: ApiErrorCode; message: string; retryAfterSec: number | null } };

export const RECHECK_INTERVAL_MS = 30_000;
export const STREAM_DEBOUNCE_MS = 15_000;
export const STREAM_MATERIAL_CHANGE = '0.0025'; // 0.25 % price move vs. last observation triggers an early recheck
export const DEFAULT_WATCH_SEC = 900;
export const MIN_WATCH_SEC = 60;
export const MAX_WATCH_SEC = 3600;
/** CoinGecko WebSocket messages counted per UTC day (budget:cg_ws:day); the stream stays closed once they are spent. */
export const WS_DAILY_MESSAGES = 20_000;
export const REPLAY_BASELINE: SyntheticParams = { reserveUsd: '1000000', priceStale: false, unknownExtension: false, priceDivergence: '0', removePrice: false };
export const REPLAY_CHANGES = ['LOWER_RESERVE', 'REMOVE_PRICE', 'STALE_PRICE', 'DIVERGE_PRICE', 'RESTORE'] as const;
export type ReplayChange = (typeof REPLAY_CHANGES)[number];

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
  private stream: StreamSupervisor | null = null;
  private obs = new Map<string, StreamObservation>();
  private lastTriggerPrice = new Map<string, string>();
  private running: Promise<void> | null = null;
  /** Interactive assessments in progress, by principal|requestId (in-memory: a restart aborts them anyway). */
  private inflight = new Map<string, { intentHash: string; done: Promise<Assessment> }>();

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
    this.budget = new SqlBudget(
      this.db,
      { restMinute: cfg.restRpmCap, restDaily: cfg.restDailyCap, rpcMinute: cfg.rpcRpmCap, aiDaily: cfg.aiDailyCap, wsDailyMessages: WS_DAILY_MESSAGES },
      () => Date.now(),
      (provider) => this.providerGate(provider),
    );
    if (environment === 'live') {
      this.stream = new StreamSupervisor({
        url: cfg.coingeckoWsUrl,
        apiKey: () => this.env.COINGECKO_API_KEY ?? null,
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
      if (Date.now() >= cfg.accessEndsAtMs) return 'ACCESS_ENDED';
    }
    if (provider === 'WORKERS_AI' && !cfg.hasAi) return 'DISABLED';
    if (provider === 'COINGECKO_WS' && !cfg.wsEnabled) return 'DISABLED';
    return null;
  }

  private killSwitch(): boolean { return this.db.getMeta(KILL_SWITCH_META) === '1'; }

  private conditions(): PolicyEvidence['conditions'] {
    const c: PolicyEvidence['conditions'] = [];
    if (this.killSwitch()) c.push('KILL_SWITCH_ACTIVE');
    if (this.environment === 'live' && Date.now() >= this.cfg!.accessEndsAtMs) c.push('PROVIDER_ACCESS_ENDED');
    return c;
  }

  private engine(): EngineContext {
    return {
      environment: this.environment!, settings: this.cfg!, env: this.env, store: this.store!, keys: this.keys!, budget: this.budget!,
      clock: systemClock, fetch: (i, init) => fetch(i, init), conditions: () => this.conditions(),
      streamObservation: (mint) => {
        const o = this.obs.get(mint);
        return o && Date.now() - o.receivedAtMs < 60_000 ? o : null;
      },
      aiEnabled: () => this.db.getMeta('ai_disabled') !== '1',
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
  async sessionCreate(environment: Environment, ipHash: string): Promise<RpcResult<{ sessionToken: string; expiresAt: string; limits: Record<string, number> }>> {
    return this.call(environment, async () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'sessions are issued by the live service');
      const s = await createSession(this.db, ipHash.slice(0, 64), Date.now());
      return {
        sessionToken: s.sessionToken, expiresAt: toRfc3339(s.expiresAt),
        limits: { assessmentsPerHour: ASSESSMENTS_PER_SESSION_PER_HOUR, maxActiveWatches: this.cfg!.maxWatchesPerSession, maxWatchSec: MAX_WATCH_SEC, sessionTtlSec: SESSION_TTL_MS / 1000 },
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
      if (!tryConsume(this.db, `rl:assess:${p.sessionId}`, 1, ASSESSMENTS_PER_SESSION_PER_HOUR, Date.now(), HOUR)) throw new ApiError('QUOTA_EXCEEDED', 'session assessment quota reached', 600);
      const done = runAssessment(this.engine(), intent, { principal: p.sessionId, requestId: v.value.requestId, watchId: null, priority: 'interactive', nextCheckAt: null })
        .then((a) => { this.store!.recordIdempotency(p.sessionId, v.value.requestId, ih, a.assessmentId, Date.now()); return a; });
      this.inflight.set(key, { intentHash: ih, done });
      try {
        return { status: 201 as const, assessment: await done };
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
    return toWatchState(w, this.environment!, this.store!, this.db, this.stream?.status() ?? 'DISABLED', Date.now());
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

  private createWatchRow(p: Principal, intent: NormalizedIntent, ih: string, durationSec: number, replayState: SyntheticParams | null): string {
    const now = Date.now();
    const id = randomId('wch_', 16);
    this.db.tx(() => {
      if (this.activeCount() >= this.cfg!.maxWatches) throw new ApiError('QUOTA_EXCEEDED', 'global watch capacity reached; try later', 120);
      if (this.activeCount(p.sessionId) >= this.cfg!.maxWatchesPerSession) throw new ApiError('QUOTA_EXCEEDED', 'per-session active watch limit reached');
      this.db.run(
        `INSERT INTO watches (id, principal, subject_key, intent, intent_hash, mint, lifecycle, created_at, expires_at, next_check_at, replay_state)
         VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`,
        id, p.sessionId, subjectKeyFor(p.sessionId, ih), JSON.stringify(intent), ih, intent.mint, now, now + durationSec * 1000, now + RECHECK_INTERVAL_MS,
        replayState ? JSON.stringify(replayState) : null,
      );
      this.store!.appendEventInTx(id, 'WATCH_STARTED', this.store!.subjectRevision(subjectKeyFor(p.sessionId, ih)), { expiresAt: toRfc3339(now + durationSec * 1000), mint: intent.mint, environment: this.environment! }, now);
    });
    return id;
  }

  async startWatch(environment: Environment, p: Principal, body: unknown): Promise<RpcResult<{ watch: WatchState; assessment: Assessment }>> {
    return this.call(environment, async () => {
      if (environment !== 'live') throw new ApiError('FORBIDDEN', 'use the replay routes for controlled tests');
      if (this.killSwitch()) throw new ApiError('KILL_SWITCH', 'SENTINEL is paused by its operator (kill switch)');
      const { intentInput, durationSec } = this.parseWatchBody(body);
      const v = validateIntent(intentInput);
      if (!v.ok) throw new ApiError('INVALID_REQUEST', v.errors.join('; ').slice(0, 500));
      if (!tryConsume(this.db, `rl:assess:${p.sessionId}`, 1, ASSESSMENTS_PER_SESSION_PER_HOUR, Date.now(), HOUR)) throw new ApiError('QUOTA_EXCEEDED', 'session assessment quota reached', 600);
      const intent = normalizeIntent(v.value);
      const ih = await computeIntentHash(intent);
      const id = this.createWatchRow(p, intent, ih, durationSec, null);
      const assessment = await runAssessment(this.engine(), intent, { principal: p.sessionId, requestId: v.value.requestId, watchId: id, priority: 'interactive', nextCheckAt: Date.now() + RECHECK_INTERVAL_MS });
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

  /** Stop/expire a watch: lifecycle change + revoke current receipt + events, atomically. Idempotent. */
  private finishWatch(w: WatchRow, lifecycle: 'STOPPED' | 'EXPIRED', type: 'WATCH_STOPPED' | 'WATCH_EXPIRED'): void {
    const now = Date.now();
    this.db.tx(() => {
      const n = this.db.run("UPDATE watches SET lifecycle = ?, stopped_at = ?, next_check_at = NULL WHERE id = ? AND lifecycle = 'ACTIVE'", lifecycle, now, w.id);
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
      return s;
    });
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
      if (!tryConsume(this.db, `rl:replay:${p.sessionId}`, 1, 60, Date.now(), HOUR)) throw new ApiError('QUOTA_EXCEEDED', 'replay quota reached', 600);
      const intent: NormalizedIntent = { chain: 'solana', mint: await replayMint(), side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1' };
      const ih = await computeIntentHash(intent);
      const id = this.createWatchRow(p, intent, ih, 900, REPLAY_BASELINE);
      const assessment = await runAssessment(this.engine(), intent, { principal: p.sessionId, requestId: `replay_${id}`, watchId: id, priority: 'interactive', nextCheckAt: Date.now() + RECHECK_INTERVAL_MS, replay: REPLAY_BASELINE });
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
        extraEvents: [{ type: 'REPLAY_INJECTION', data: { change, label: 'CONTROLLED TEST INPUT (synthetic)' } }],
      });
      const previousReceiptStatus = prevId ? this.store!.receiptStatus(prevId, Date.now(), await currentPolicyHash()) : null;
      return { watch: this.state(this.watchRow(id)!), assessment, previousReceiptStatus };
    });
  }

  // ---------- admin ----------
  async adminKillSwitch(environment: Environment, enabled: boolean): Promise<RpcResult<{ killSwitch: boolean; revoked: number }>> {
    return this.call(environment, async () => {
      // One transaction: the switch and the sweep. The sweep revokes EVERY current, unexpired ALLOW receipt (interactive ones
      // included) plus every ACTIVE watch's current receipt; Store.commit refuses any ALLOW while the switch is on, so an
      // assessment already in flight cannot add one afterwards (release review CORRECTNESS-1).
      const now = Date.now();
      const revoked = this.db.tx(() => {
        this.db.setMeta(KILL_SWITCH_META, enabled ? '1' : '0');
        return enabled ? this.store!.killSwitchSweepInTx(now) : 0;
      });
      if (enabled) this.stream?.close('kill switch');
      await this.kick();
      return { killSwitch: enabled, revoked };
    });
  }

  // ---------- health ----------
  async health(environment: Environment): Promise<RpcResult<Record<string, unknown>>> {
    return this.call(environment, async () => {
      const cfg = this.cfg!;
      const now = Date.now();
      const ph = (prov: string) => this.db.first<{ last_success_at: number | null; last_failure_at: number | null; last_outcome: string | null }>('SELECT last_success_at, last_failure_at, last_outcome FROM provider_health WHERE provider = ?', prov);
      const circuit = (prov: string) => this.db.first<{ open_until: number }>('SELECT open_until FROM circuits WHERE provider = ?', prov);
      const coarse = (t: number | null | undefined) => (t ? new Date(Math.floor(t / 10_000) * 10_000).toISOString() : null);
      const pstate = (prov: 'COINGECKO_REST' | 'SOLANA_RPC' | 'WORKERS_AI') => {
        if (this.providerGate(prov)) return 'DISABLED';
        const h = ph(prov); const c = circuit(prov);
        if (c && c.open_until > now) return 'DOWN';
        if (!h) return 'UNKNOWN';
        if (h.last_success_at && (!h.last_failure_at || h.last_success_at >= h.last_failure_at)) return 'OK';
        return 'DEGRADED';
      };
      const u = this.budget!.usage();
      const providers = {
        coingeckoRest: { state: pstate('COINGECKO_REST'), lastSuccessAt: coarse(ph('COINGECKO_REST')?.last_success_at) },
        coingeckoWs: { state: this.providerGate('COINGECKO_WS') ? 'DISABLED' : this.stream?.status() ?? 'DISABLED', lastSuccessAt: coarse(this.stream ? Date.parse(this.stream.diagnostics().lastMessageAt ?? '') || null : null) },
        solanaRpc: { state: pstate('SOLANA_RPC'), lastSuccessAt: coarse(ph('SOLANA_RPC')?.last_success_at) },
      };
      const ai = { state: pstate('WORKERS_AI'), provider: 'cloudflare-workers-ai', model: cfg.aiModel, lastSuccessAt: coarse(ph('WORKERS_AI')?.last_success_at) };
      const degraded = this.killSwitch() || !cfg.liveEnabled || providers.coingeckoRest.state !== 'OK' || providers.solanaRpc.state !== 'OK';
      return {
        service: 'meku-sentinel', status: degraded ? 'degraded' : 'ok', buildSha: cfg.buildSha, environment, time: toRfc3339(now),
        liveEnabled: cfg.liveEnabled && !this.killSwitch(), killSwitch: this.killSwitch(), accessEndsAt: toRfc3339(cfg.accessEndsAtMs),
        policy: { id: 'demo-conservative-v1', version: 1, hash: await currentPolicyHash() }, ai, providers,
        budget: { restMinuteUsed: u.restMinuteUsed, restMinuteCap: cfg.restRpmCap, restDailyUsed: u.restDailyUsed, restDailyCap: cfg.restDailyCap, aiDailyUnitsUsed: u.aiDailyUsed, aiDailyUnitsCap: cfg.aiDailyCap, wsDailyMessages: u.wsDailyMessages },
        watches: { active: this.activeCount(), max: cfg.maxWatches },
      };
    });
  }

  /**
   * Demo catalog: JUP (liquid reference) + one long-tail sample selected LIVE from CoinGecko trending pools by a fixed,
   * outcome-blind rule. Cached 15 min; budget-gated; if unavailable the catalog simply omits the sample.
   */
  async demoMints(environment: Environment): Promise<RpcResult<Array<{ mint: string; label: string; selection: string }>>> {
    return this.call(environment, async () => {
      const base = [{ mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', label: 'JUP (liquid reference)', selection: 'Well-known liquid Solana token; used as the liquid reference. Outcome not predetermined.' }];
      const cached = this.db.getMeta('demo_longtail');
      if (cached) {
        const c = JSON.parse(cached) as { at: number; item: { mint: string; label: string; selection: string } | null };
        if (Date.now() - c.at < 15 * 60_000) return c.item ? [...base, c.item] : base;
      }
      let item: { mint: string; label: string; selection: string } | null = null;
      const gate = await this.budget!.reserve('COINGECKO_REST', 1, 'interactive');
      if (gate.ok && this.env.COINGECKO_API_KEY) {
        try {
          const ctl = new AbortController();
          const timer = setTimeout(() => ctl.abort(), 8000);
          const r = await fetch(`${this.cfg!.coingeckoBase}/onchain/networks/solana/trending_pools?page=1`, { headers: { 'x-cg-pro-api-key': this.env.COINGECKO_API_KEY, accept: 'application/json' }, redirect: 'error', signal: ctl.signal });
          clearTimeout(timer);
          this.budget!.report('COINGECKO_REST', r.ok ? 'OK' : 'HTTP_ERROR', r.status);
          if (r.ok) {
            const text = await r.text();
            if (text.length < 400_000) {
              const j = JSON.parse(text) as { data?: Array<{ attributes?: { reserve_in_usd?: unknown; name?: unknown }; relationships?: { base_token?: { data?: { id?: unknown } } } }> };
              const majors = new Set(['So11111111111111111111111111111111111111112', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN']);
              for (const p of j.data ?? []) {
                const id = p.relationships?.base_token?.data?.id;
                const mint = typeof id === 'string' && id.startsWith('solana_') ? id.slice(7) : '';
                const res = typeof p.attributes?.reserve_in_usd === 'string' ? p.attributes.reserve_in_usd : '';
                let reserveOk = false;
                try { reserveOk = parseProviderDecimal(res).lt(parseProviderDecimal('1000000')); } catch { reserveOk = false; }
                if (mint && !majors.has(mint) && reserveOk && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) {
                  item = { mint, label: 'Long-tail sample (selected live)', selection: `First pool in CoinGecko /onchain/networks/solana/trending_pools (page 1, fetched ${toRfc3339(Date.now())}) whose base token is not SOL/USDC/USDT/JUP and whose reported reserve is below $1,000,000. Outcome not predetermined; the token name is not shown here because it is untrusted text.` };
                  break;
                }
              }
            }
          }
        } catch { this.budget!.report('COINGECKO_REST', 'NETWORK_ERROR', null); }
      }
      this.db.setMeta('demo_longtail', JSON.stringify({ at: Date.now(), item }));
      return item ? [...base, item] : base;
    });
  }

  async streamStatus(environment: Environment): Promise<RpcResult<StreamDiagnostics | null>> {
    return this.call(environment, () => this.stream?.diagnostics() ?? null);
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
    const watches = this.db.all<{ id: string; last_check_at: number | null; next_check_at: number | null; subject_key: string }>(
      "SELECT id, last_check_at, next_check_at, subject_key FROM watches WHERE lifecycle = 'ACTIVE' AND mint = ? AND expires_at > ?", o.mint, now);
    let earliest: number | null = null;
    for (const w of watches) {
      const at = Math.max(now + 1_000, (w.last_check_at ?? 0) + STREAM_DEBOUNCE_MS);
      if (w.next_check_at === null || at < w.next_check_at) {
        this.db.run('UPDATE watches SET next_check_at = ? WHERE id = ?', at, w.id);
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

  private async tickInner(): Promise<void> {
    const now = Date.now();
    const expired = this.db.all<WatchRow & Record<string, SqlStorageValue>>("SELECT * FROM watches WHERE lifecycle = 'ACTIVE' AND expires_at <= ?", now) as unknown as WatchRow[];
    for (const w of expired) this.finishWatch(w, 'EXPIRED', 'WATCH_EXPIRED');
    const due = this.db.all<WatchRow & Record<string, SqlStorageValue>>("SELECT * FROM watches WHERE lifecycle = 'ACTIVE' AND expires_at > ? AND next_check_at IS NOT NULL AND next_check_at <= ? ORDER BY next_check_at ASC LIMIT 10", now, now) as unknown as WatchRow[];
    const cache = new Map<string, { at: number; bundle: EvidenceBundle }>();
    for (const w of due) {
      const fresh = this.watchRow(w.id);
      if (!fresh || fresh.lifecycle !== 'ACTIVE') continue; // stop raced the recheck: never resurrect
      const before = Date.now();
      try {
        await runAssessment(this.engine(), JSON.parse(w.intent) as NormalizedIntent, {
          principal: w.principal, requestId: `watch_${w.id}`, watchId: w.id, priority: 'background', nextCheckAt: before + RECHECK_INTERVAL_MS, bundleCache: cache,
          replay: w.replay_state ? (JSON.parse(w.replay_state) as SyntheticParams) : undefined,
        });
        const after = this.watchRow(w.id);
        if (after && after.lifecycle !== 'ACTIVE') {
          // stopped while the recheck ran: the new receipt must not stay current
          const rid = this.store!.revokeCurrent(after.subject_key, 'WATCH_STOPPED', Date.now());
          if (rid) this.store!.appendEvent(w.id, 'RECEIPT_REVOKED', this.store!.subjectRevision(after.subject_key), { receiptId: rid, reason: 'STOPPED_DURING_RECHECK' }, Date.now());
        }
        const usedBudgetDenied = false;
        void usedBudgetDenied;
      } catch (err) {
        const code = err instanceof ApiError ? err.code : 'INTERNAL';
        this.db.run("UPDATE watches SET next_check_at = ?, degraded = 1, degraded_reasons = '[\"RECHECK_FAILED\"]' WHERE id = ? AND lifecycle = 'ACTIVE'", Date.now() + 2 * RECHECK_INTERVAL_MS, w.id);
        this.store!.appendEvent(w.id, 'BUDGET_DEGRADED', this.store!.subjectRevision(w.subject_key), { reason: code }, Date.now());
      }
    }
    let next: number | null = null;
    if (this.stream) {
      const mints = this.db.all<{ mint: string }>("SELECT DISTINCT mint FROM watches WHERE lifecycle = 'ACTIVE' AND expires_at > ?", Date.now()).map((r) => r.mint);
      next = await this.stream.sync(mints);
    }
    const r = this.db.first<{ n: number | null; x: number | null }>("SELECT MIN(next_check_at) AS n, MIN(expires_at) AS x FROM watches WHERE lifecycle = 'ACTIVE'");
    const cands = [r?.n ?? null, r?.x ?? null, next].filter((v): v is number => typeof v === 'number');
    if (cands.length) await this.ctx.storage.setAlarm(Math.max(Date.now() + 500, Math.min(...cands)));
    else await this.ctx.storage.deleteAlarm();
  }

  // ---------- SSE (fetch) ----------
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const environment = request.headers.get('x-sentinel-env');
    const principal = request.headers.get('x-sentinel-principal');
    const m = /^\/api\/v1\/(?:replay\/)?watches\/(wch_[A-Za-z0-9_-]{16,40})\/events$/.exec(url.pathname);
    if ((environment !== 'live' && environment !== 'replay') || !principal || !m) return new Response('not found', { status: 404 });
    try { this.init(environment); } catch { return new Response('not found', { status: 404 }); }
    const w = this.watchRow(m[1]!);
    if (!w || w.principal !== principal) return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'watch not found', requestId: request.headers.get('x-request-id') ?? '', retryable: false } }), { status: 404, headers: { 'content-type': 'application/json' } });
    const lastId = request.headers.get('last-event-id') ?? url.searchParams.get('after') ?? '0';
    let after = /^\d{1,15}$/.test(lastId) ? Number(lastId) : 0;
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const enc = new TextEncoder();
    const started = Date.now();
    const TTL = 300_000;
    const write = async (s: string) => { await writer.write(enc.encode(s)); };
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
        while (Date.now() - started < TTL) {
          const evs = this.store!.events(watchId, after, 100);
          for (const e of evs) {
            await write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
            after = e.seq;
          }
          if (Date.now() - lastPing > 15_000) { await write(`: keepalive ${toRfc3339(Date.now())}\n\n`); lastPing = Date.now(); }
          await new Promise((r) => setTimeout(r, 1000));
        }
        await write(`event: ttl\ndata: {"reason":"connection TTL reached; reconnect with Last-Event-ID"}\n\n`);
      } catch { /* client went away */ }
      try { await writer.close(); } catch { /* ignore */ }
    };
    this.ctx.waitUntil(loop());
    return new Response(readable, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
  }
}
