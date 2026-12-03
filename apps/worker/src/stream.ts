import { isSolanaAddress, parseProviderDecimal, type StreamStatus } from '@sentinel/contracts';
import { CG_PRO_KEY_HEADER, type CgPlan } from '@sentinel/evidence';
import type { StreamObservation } from './engine';

export interface StreamDeps {
  url: string; // https://stream.coingecko.com/v1 (fetch-upgrade form of wss://)
  apiKey: () => string | null;
  /**
   * Effective CoinGecko plan (cgplan.ts); default 'pro'. The WebSocket API needs a paid plan (Basic and above; not on Demo:
   * https://docs.coingecko.com/websocket), so under 'demo' the stream never connects and the paid-plan key header is never sent.
   */
  plan?: () => CgPlan;
  /**
   * Whether the key is confirmed for its plan (cgplan.ts keyConfirmed: CoinGecko REST has accepted the key in this instance and
   * has not refused it since); default true. While false sync() closes any open socket, reports DISCONNECTED, opens no connection
   * and asks for no extra tick: the next scheduler pass, after its REST rechecks, tries again.
   */
  keyConfirmed?: () => boolean;
  allowed: () => boolean; // live enabled, key present, kill switch off, access not ended, WS budget available
  now: () => number;
  onObservation: (o: StreamObservation) => void;
  onStateChange: (s: StreamStatus, reason: string) => void;
  countMessage: () => boolean; // budget accounting (0.1 credit/response per docs); false => budget exhausted
  connect?: (url: string, headers: Record<string, string>) => Promise<WebSocket | null>; // injectable for tests
}

const CHANNEL = JSON.stringify({ channel: 'OnchainSimpleTokenPrice' });
const MAX_SUBSCRIPTIONS = 100; // per channel per socket (docs)
const MAX_FRAME_BYTES = 16_384;

/** Exact-number JSON parse: numbers keep their source text (no float rounding). */
export function parseExact(text: string): unknown {
  return JSON.parse(text, (_k, v, ctx?: { source?: string }) => (typeof v === 'number' && ctx?.source ? ctx.source : v));
}

export interface StreamDiagnostics {
  state: StreamStatus;
  connectedAt: string | null;
  lastMessageAt: string | null;
  lastObservationAt: string | null;
  messagesReceived: number;
  observations: number;
  subscriptions: number;
  reconnectAttempts: number;
  nextReconnectAt: string | null;
  lastError: string | null;
  handshake: { connectionEstablished: boolean; welcome: boolean; subscriptionConfirmed: boolean; tokensAcknowledged: number };
  observedMessageKinds: string[];
}

export class StreamSupervisor {
  private ws: WebSocket | null = null;
  private state: StreamStatus = 'DISCONNECTED';
  private desired = new Set<string>();
  private subscribed = new Set<string>();
  private confirmed = false;
  private connectedAt: number | null = null;
  private lastMessageAt: number | null = null;
  private lastObservationAt: number | null = null;
  private messages = 0;
  private observations = 0;
  private attempt = 0;
  private nextReconnectAt: number | null = null;
  private lastError: string | null = null;
  private kinds = new Set<string>();
  private handshake = { connectionEstablished: false, welcome: false, subscriptionConfirmed: false, tokensAcknowledged: 0 };
  private connecting = false;

  constructor(private readonly deps: StreamDeps) {}

  status(): StreamStatus { return this.state; }

  diagnostics(): StreamDiagnostics {
    const iso = (t: number | null) => (t ? new Date(t).toISOString() : null);
    return {
      state: this.state, connectedAt: iso(this.connectedAt), lastMessageAt: iso(this.lastMessageAt), lastObservationAt: iso(this.lastObservationAt),
      messagesReceived: this.messages, observations: this.observations, subscriptions: this.subscribed.size, reconnectAttempts: this.attempt,
      nextReconnectAt: iso(this.nextReconnectAt), lastError: this.lastError, handshake: { ...this.handshake }, observedMessageKinds: [...this.kinds].slice(0, 20),
    };
  }

  /** Reconcile with the set of mints that active watches need. Returns the next time the supervisor wants a tick (ms) or null. */
  async sync(mints: string[]): Promise<number | null> {
    this.desired = new Set(mints.filter((m) => isSolanaAddress(m)).slice(0, MAX_SUBSCRIPTIONS));
    const now = this.deps.now();
    if (this.desired.size === 0 || !this.deps.allowed() || !this.paidPlan()) {
      this.close(this.desired.size === 0 ? 'no active watches' : 'stream not allowed (disabled, no key, plan without WebSocket, kill switch, access ended or budget)');
      this.setState(this.desired.size === 0 ? 'DISCONNECTED' : 'DISABLED', 'sync');
      return null;
    }
    if (!(this.deps.keyConfirmed?.() ?? true)) {
      // key not confirmed yet, or refused by CoinGecko REST since: never send it as a paid-plan key, nor keep a socket opened with it
      this.suspend('key not confirmed by CoinGecko REST');
      return null;
    }
    if (!this.ws) {
      if (this.nextReconnectAt && now < this.nextReconnectAt) return this.nextReconnectAt;
      await this.open();
      return this.ws ? now + 30_000 : this.nextReconnectAt;
    }
    if (this.confirmed) this.reconcileTokens();
    // liveness: server pings every 10 s; no traffic for 45 s => treat as dead and reconnect
    if (this.lastMessageAt && now - this.lastMessageAt > 45_000) {
      this.fail('no traffic for 45 s');
      return this.nextReconnectAt;
    }
    return now + 30_000;
  }

  /** The WebSocket is a paid-plan feature: never connect (nor send the paid-plan key header) under the Demo plan. */
  private paidPlan(): boolean {
    return (this.deps.plan?.() ?? 'pro') === 'pro';
  }

  private async open(): Promise<void> {
    if (this.connecting) return;
    const key = this.deps.apiKey();
    if (!key) { this.setState('DISABLED', 'no key'); return; }
    if (!this.paidPlan()) { this.setState('DISABLED', 'plan without WebSocket'); return; }
    this.connecting = true;
    this.setState('CONNECTING', 'open');
    try {
      const headers = { Upgrade: 'websocket', [CG_PRO_KEY_HEADER]: key };
      let ws: WebSocket | null;
      if (this.deps.connect) ws = await this.deps.connect(this.deps.url, headers);
      else {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 10_000);
        const resp = await Promise.race([
          fetch(this.deps.url, { headers, signal: ctl.signal }),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('connect timeout')), 10_500)),
        ]).finally(() => clearTimeout(timer));
        ws = (resp as Response & { webSocket?: WebSocket | null }).webSocket ?? null;
        if (!ws) throw new Error(`upgrade refused (HTTP ${resp.status})`);
      }
      if (!ws) throw new Error('upgrade refused');
      (ws as WebSocket & { accept?: () => void }).accept?.();
      this.ws = ws;
      this.connectedAt = this.deps.now();
      this.lastMessageAt = this.deps.now();
      this.confirmed = false;
      this.subscribed.clear();
      this.handshake = { connectionEstablished: false, welcome: false, subscriptionConfirmed: false, tokensAcknowledged: 0 };
      ws.addEventListener('message', (ev: MessageEvent) => this.onMessage(ev));
      // Only the current socket's end counts: one this supervisor closed itself (close(), suspend(), fail()) has already been let go,
      // and its later 'close' event must not turn a deliberate stop into DEGRADED with a reconnect.
      ws.addEventListener('close', (ev: CloseEvent) => { if (this.ws === ws) this.fail(`closed (${ev.code})`); });
      ws.addEventListener('error', () => { if (this.ws === ws) this.fail('socket error'); });
      this.send({ command: 'subscribe', identifier: CHANNEL });
    } catch (e) {
      this.fail(e instanceof Error ? e.message.replace(/[^\w .()-]/g, '').slice(0, 80) : 'connect failed');
    } finally {
      this.connecting = false;
    }
  }

  private send(obj: unknown): void {
    try { this.ws?.send(JSON.stringify(obj)); } catch { this.fail('send failed'); }
  }

  private reconcileTokens(): void {
    const add = [...this.desired].filter((m) => !this.subscribed.has(m));
    const remove = [...this.subscribed].filter((m) => !this.desired.has(m));
    if (add.length) {
      this.send({ command: 'message', identifier: CHANNEL, data: JSON.stringify({ 'network_id:token_addresses': add.map((m) => `solana:${m}`), action: 'set_tokens' }) });
      add.forEach((m) => this.subscribed.add(m));
    }
    if (remove.length) {
      this.send({ command: 'message', identifier: CHANNEL, data: JSON.stringify({ 'network_id:token_addresses': remove.map((m) => `solana:${m}`), action: 'unset_tokens' }) });
      remove.forEach((m) => this.subscribed.delete(m));
    }
  }

  private onMessage(ev: MessageEvent): void {
    const now = this.deps.now();
    this.lastMessageAt = now;
    this.messages++;
    if (typeof ev.data !== 'string' || ev.data.length > MAX_FRAME_BYTES) { this.kinds.add('non-text-or-oversized'); return; }
    let msg: unknown;
    try { msg = parseExact(ev.data); } catch { this.kinds.add('invalid-json'); return; }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) { this.kinds.add('non-object'); return; }
    const m = msg as Record<string, unknown>;
    if (m.code === '3000') { this.handshake.connectionEstablished = true; this.kinds.add('code:3000'); return; }
    if (m.code === '2000') { this.handshake.tokensAcknowledged++; this.kinds.add('code:2000'); return; }
    if (typeof m.code === 'string') { this.kinds.add(`code:${m.code.slice(0, 6)}`); return; }
    if (m.type === 'welcome') { this.handshake.welcome = true; this.kinds.add('type:welcome'); return; }
    if (m.type === 'ping') { this.kinds.add('type:ping'); return; }
    if (m.type === 'confirm_subscription') {
      this.kinds.add('type:confirm_subscription');
      this.handshake.subscriptionConfirmed = true;
      this.confirmed = true;
      this.attempt = 0;
      this.setState('CONNECTED', 'subscription confirmed');
      this.reconcileTokens();
      return;
    }
    if (m.type === 'reject_subscription' || m.type === 'disconnect') { this.kinds.add(`type:${String(m.type)}`); this.fail(String(m.type)); return; }
    if (m.c === 'G1') {
      this.kinds.add('channel:G1');
      if (!this.deps.countMessage()) { this.fail('WebSocket credit budget exhausted'); return; }
      const obs = this.toObservation(m, now);
      if (obs) { this.observations++; this.lastObservationAt = now; this.deps.onObservation(obs); }
      return;
    }
    this.kinds.add(`other:${Object.keys(m).sort().join(',').slice(0, 40)}`);
  }

  /** Strict validation of a G1 payload; anything malformed is ignored (never fabricates fields). */
  toObservation(m: Record<string, unknown>, now: number): StreamObservation | null {
    if (m.n !== 'solana' || typeof m.ta !== 'string' || !this.subscribed.has(m.ta)) return null;
    if (typeof m.p !== 'string' || typeof m.t !== 'string' || !/^\d{9,11}$/.test(m.t)) return null;
    try { if (!parseProviderDecimal(m.p).isPositive()) return null; } catch { return null; }
    const observedAtMs = Number(m.t) * 1000;
    if (observedAtMs > now + 5_000 || observedAtMs < now - 86_400_000) return null;
    const pool = typeof m.pa === 'string' && isSolanaAddress(m.pa) ? m.pa : null;
    let reserve: string | null = null;
    if (typeof m.r === 'string') { try { if (!parseProviderDecimal(m.r).isNegative()) reserve = m.r; } catch { reserve = null; } }
    return { mint: m.ta, price: m.p, pool, observedAtMs, receivedAtMs: now, reserveUsd: reserve };
  }

  private fail(reason: string): void {
    const now = this.deps.now();
    this.lastError = reason.slice(0, 80);
    try { this.ws?.close(1000, 'reconnect'); } catch { /* ignore */ }
    this.ws = null;
    this.confirmed = false;
    this.subscribed.clear();
    this.attempt = Math.min(this.attempt + 1, 10);
    const base = Math.min(60_000, 1000 * 2 ** (this.attempt - 1));
    this.nextReconnectAt = now + Math.floor(base / 2 + Math.random() * (base / 2));
    if (this.desired.size > 0) this.setState('DEGRADED', reason);
  }

  close(reason: string): void {
    if (this.ws) {
      try { this.ws.close(1000, 'closing'); } catch { /* ignore */ }
      this.ws = null;
    }
    this.subscribed.clear();
    this.confirmed = false;
    this.lastError = this.lastError ?? null;
    void reason;
  }

  /**
   * Closes the socket (if any) and reports DISCONNECTED: the key may not be used now (keyConfirmed() is false, e.g. CoinGecko REST
   * refused it). sync() opens no new connection until keyConfirmed() is true again.
   */
  suspend(reason: string): void {
    this.close(reason);
    this.setState('DISCONNECTED', reason);
  }

  private setState(s: StreamStatus, reason: string): void {
    if (s === this.state) return;
    this.state = s;
    this.deps.onStateChange(s, reason);
  }
}
