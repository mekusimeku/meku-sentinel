/** Screen 2 — Autonomous watch: real rechecks, receipt status and a streamed event timeline. */
import type { ReceiptStatus, SignedReceipt, WatchEvent, WatchState } from '@sentinel/contracts';
import type { CurrentReceipt } from '../bind';
import type { AppCtx } from '../context';
import type { Child, El } from '../dom';
// Runtime values that live in app.js come through the first-paint ABI (shared.ts -> "./app.js").
import {
  ApiFailure, POLICY_ID, announce, bindCurrentReceipt, bindWatch, button, copyable, errorBox, fmtAge, fmtCountdown, fmtDuration, fmtTime, fmtUsd, h,
  intentForm, intentHash, kv, normalize, notice, num, parseRfc3339, randomId, readWatchEvent, runConsumer, safeText, sameIntent, sectionHead, setBusy, tag,
} from '../shared';
import { abortableSleep, consumeEventStream, type StreamState } from '../sse';
import type { Scope } from '../ui';
import { renderAssessment, renderReport, retireDecision, statusLine } from './assessment';

/** Human label for an event type: NO_CHANGE is spelled out so it is never confused with "no data". */
export const eventText = (t: string): string =>
  t === 'NO_CHANGE' ? 'Recheck complete — no change' : t === 'BUDGET_DEGRADED' ? 'Budget limit reached — degraded' : `${t[0]}${t.slice(1).toLowerCase().replace(/_/g, ' ')}`;
const STRONG = /DECISION_CHANGED|RECEIPT_|WATCH_STOPPED|WATCH_EXPIRED|REPLAY_INJECTION/;
const QUIET = /WATCH_STARTED|RECHECK_TRIGGERED|STREAM_UPDATE/;

export const eventRow = (e: WatchEvent, fresh = false): El =>
  h(`li.event.ev-${e.type}`, { class: `${STRONG.test(e.type) ? 'ev-strong' : ''} ${fresh ? 'is-new' : ''}` },
    h('span.ev-time.num', fmtTime(e.at)),
    h('span.ev-body', h('b', eventText(e.type)), h('span.ev-meta.mono', `#${e.seq} · ${e.type} · rev ${e.revision} ${Object.entries(e.data).slice(0, 12).map(([k, v]) => `${safeText(k, 32)}=${safeText(String(v), 80)}`).join(' ')}`)));

const head = (title: string, lede?: string): El => h('header.view-head', h('p.eyebrow', 'Autonomous monitoring'), h('h1', { tabindex: -1 }, title), lede && h('p.lede', lede));

export function watchView(ctx: AppCtx, scope: Scope, id: string | null): El {
  if (id) return liveView(ctx, scope, id);
  const out = h('div.result');
  const form = intentForm(ctx, scope, {
    id: 'watch', submit: 'Start watch', cls: 'btn-primary', duration: true,
    onSubmit: (v) => {
      const intent = { chain: 'solana', mint: v.mint, side: 'ACQUIRE', usdNotional: v.usdNotional, policyId: POLICY_ID, requestId: randomId('req_') } as const;
      const want = { intent: normalize(intent), env: 'live' as const };
      return ctx.api.startWatch(intent, v.durationSec ?? 900).then((r) => bindWatch(r, want)).then((r) => {
        ctx.watches.remember(r.watch.watchId, want.intent, r.assessment);
        ctx.navigate(`#/watch/${r.watch.watchId}`);
      }, (e) => scope.disposed || out.replaceChildren(errorBox(e)));
    },
  });
  return h('div.view', head('Watch an intent', 'SENTINEL re-checks the evidence by itself, issues a new receipt when anything changes and revokes the old one. Time-limited; two active watches per guest session.'), h('section.panel', form.el, out));
}

function liveView(ctx: AppCtx, scope: Scope, id: string): El {
  const summary = h('div', h('p.muted', 'Loading watch…'));
  const stopArea = h('div.stop-area');
  const grid = h('div');
  const conn = h('p.conn');
  const timeline = h('ol.events', { 'aria-label': 'Watch events, newest first' });
  const consumer = h('section.panel.consumer');
  const latest = h('div');
  const root = h('div.view', head('Autonomous watch'), summary, stopArea, grid,
    h('section.block', sectionHead('01', 'Event stream', 'fetch() streaming; resumes with Last-Event-ID.'), conn, timeline), consumer, latest);

  // The intent this tab submitted for this watch (never the server's copy); null if another tab started it.
  const want = ctx.watches.intent(id);
  const opening = ctx.watches.assessments.get(id);
  let watch: WatchState | null = null;
  let current: SignedReceipt | null = null;
  // Locally recomputed hash of the intent this tab submitted (null: none); computed before the first render.
  let wantHash: string | null | undefined;
  /** The current receipt checked against the watch, this tab's intent and the live screen (bind.ts). */
  const binding = (): CurrentReceipt | null => (watch && current && wantHash !== undefined ? bindCurrentReceipt(watch, current, { intentHash: wantHash, env: 'live' }) : null);
  const invalid = (b: { code: string; why: string }, lead = ' receipt not shown as current —'): Child[] => [tag('INVALID', 'BLOCK'), `${lead} ${b.code}: ${b.why}`];
  let status: ReceiptStatus | null | undefined;
  const events = new Map<number, WatchEvent>();
  let lastEventAt: number | null = null;
  let stream: StreamState = { kind: 'CLOSED', reason: 'not started' };
  let streaming = false;
  let refused = false; // the server refused the stream (401/403/404/410): never restarted automatically
  let queued = false;
  let resumeFrom: string | null = null;
  let pendingReset: Promise<void> | null = null;
  let streamCtl: AbortController | null = null;
  let endedReason: string | null = null;

  const renderEvents = (fresh = -1): void => {
    const list = [...events.values()].sort((a, b) => b.seq - a.seq).slice(0, 200);
    timeline.replaceChildren(...(list.length ? list.map((e) => eventRow(e, e.seq === fresh)) : [h('li.event', 'No events yet. No events means no data was received — not that nothing changed.')]));
  };

  const renderState = (): void => {
    const now = ctx.clock.now();
    const l = ctx.clock.localNow();
    const s = stream;
    conn.replaceChildren(h('b', `Event stream: ${s.kind === 'OPEN' ? 'connected' : s.kind === 'CONNECTING' ? `connecting (attempt ${s.attempt})` : s.kind === 'WAITING' ? `reconnecting in ${fmtDuration(Math.max(0, s.retryAt - l))} (${s.reason})` : `closed — ${endedReason ?? s.reason}`}.`),
      ` ${lastEventAt === null ? 'No events received on this connection yet.' : `Last event ${fmtDuration(l - lastEventAt)} ago.`}`);
    const w = watch;
    if (!w) return;
    const active = w.lifecycle === 'ACTIVE';
    const ends = parseRfc3339(w.expiresAt);
    // Past its logical expiry the watch cannot issue anything new: stop streaming even without a WATCH_EXPIRED event.
    if (ends !== null && now > ends && streamCtl && !endedReason) {
      endedReason = 'the watch reached its logical expiry';
      streamCtl.abort();
    }
    const until = (iso: string | null, past: string): string => {
      const t = iso ? parseRfc3339(iso) : null;
      return t === null || !active ? '—' : t > now ? `in ${fmtCountdown(t - now)}` : past;
    };
    // The decision shown is the SIGNED decision of the current receipt, and only while the watch is ACTIVE, the
    // receipt binds this tab's intent on the live screen and agrees with the watch, and it is unexpired by server time.
    const b = binding();
    const signedExp = current ? parseRfc3339(current.payload.expiresAt) : null;
    const watchExp = w.currentReceiptExpiresAt ? parseRfc3339(w.currentReceiptExpiresAt) : null;
    const expired = signedExp === null || signedExp <= now || (watchExp !== null && watchExp <= now);
    const cur: Child | Child[] = !active ? `none current (${w.lifecycle})`
      : !current ? (w.currentDecision ? invalid({ code: 'RECEIPT_MISSING', why: `the watch says ${w.currentDecision} but returned no current receipt` }) : 'none')
      : !b ? 'checking…'
      : b.state === 'INVALID' ? invalid(b)
      : expired ? 'none current (receipt expired)'
      : b.state === 'UNBOUND' ? `not shown — ${b.why}`
      : h(`b.dec.dec-${b.decision}`, b.decision);
    if (opening && latest.childElementCount) {
      if (!active) retireDecision(latest, w.lifecycle, 'the watch ended and its receipts are revoked; this decision no longer applies.');
      else if (w.currentReceiptId && w.currentReceiptId !== opening.receipt.payload.receiptId) retireDecision(latest, 'SUPERSEDED', 'a newer receipt replaced it; see the current status above.');
    }
    grid.replaceChildren(kv([
      ['Lifecycle', tag(w.lifecycle, active ? 'ok' : 'neutral')],
      ['Current decision', cur],
      ['Revision · checks', num(`${w.revision} · ${w.checks} checks`)],
      ['Last check', w.lastCheckAt ? `${fmtTime(w.lastCheckAt)} (${fmtAge(w.lastCheckAt, now)})` : 'none yet'],
      ['Next check', until(w.nextCheckAt, 'due — waiting for the server')],
      // The earlier of the signed expiry and the watch's own claim, and only for a receipt that binds this tab.
      ['Receipt expires', b && b.state !== 'INVALID' && current && Number.isFinite(Math.min(signedExp ?? Infinity, watchExp ?? Infinity)) ? until(new Date(Math.min(signedExp ?? Infinity, watchExp ?? Infinity)).toISOString(), 'expired') : '—'],
      ['Watch ends', until(w.expiresAt, 'ended (logical expiry)')],
      ['Market stream', tag(w.stream, w.stream === 'CONNECTED' ? 'ok' : 'REVIEW')],
      ['Degraded', w.degraded ? `yes: ${w.degradedReasons.map((r) => safeText(r, 60)).join(', ')}` : 'no'],
    ], 'kv-grid'));
  };

  const renderStop = (): void => {
    if (watch!.lifecycle !== 'ACTIVE') return stopArea.replaceChildren(h('p.muted', `This watch is ${watch!.lifecycle}. Its receipts are no longer current.`));
    stopArea.replaceChildren(button('Stop watch', 'btn-danger', () => {
      const yes = button('Confirm: stop and revoke', 'btn-solid', () => {
        setBusy(yes, true, 'Stopping…');
        ctx.api.stopWatch(id).then(() => {
          announce('Watch stopped. The current receipt is revoked.');
          return reload();
        }, (e) => stopArea.append(errorBox(e))).finally(() => setBusy(yes, false));
      });
      stopArea.replaceChildren(h('div.confirm', { role: 'group', 'aria-label': 'Confirm stop' },
        h('p', h('b', 'Stop monitoring? '), 'The current receipt is revoked at once and consumers will refuse it.'),
        h('div.actions', yes, button('Cancel', 'btn-ghost', renderStop))));
      yes.focus();
    }));
  };

  const renderConsumer = (): void => {
    const r = current;
    const out = h('div', { 'aria-live': 'polite' });
    consumer.replaceChildren(sectionHead('02', 'Read-only consumer', 'What an independent service sees when it asks whether the receipt is still current.'));
    if (!r) return consumer.append(h('p.muted', 'No current receipt.'));
    const check = button('Check status', 'btn-ghost', () => {
      setBusy(check, true);
      void refreshStatus().finally(() => setBusy(check, false));
    });
    const verify = button('Verify signature + status', 'btn-solid', () => {
      setBusy(verify, true, 'Verifying…');
      // Verified against the intent this tab submitted; without one the consumer refuses (INTENT_MISMATCH).
      runConsumer(ctx, r, want, 'live', 'Live consumer').then((rep) => out.replaceChildren(renderReport(rep)), () => out.replaceChildren('Verification could not run — refuse.')).finally(() => setBusy(verify, false));
    });
    const expired = (parseRfc3339(r.payload.expiresAt) ?? 0) <= ctx.clock.now();
    const b = binding();
    consumer.append(kv([
      ['Receipt id', copyable(r.payload.receiptId, 'receipt id')],
      ['Signed decision', [h(`b.dec.dec-${r.payload.decision}`, r.payload.decision), expired ? ' (receipt EXPIRED — no longer applies)' : '', ...(b?.state === 'INVALID' ? [' ', ...invalid(b, '')] : [])]],
      ['Status', status === undefined ? 'not checked yet' : status === null ? h('span', tag('UNAVAILABLE', 'REVIEW'), ' consumers must refuse') : statusLine(status)],
    ]), want ? '' : notice('Not started from this tab', h('p', 'This tab has no intent of its own for this watch, so the consumer refuses with INTENT_MISMATCH. A consumer must verify against the action it is about to take.')), h('div.actions', verify, check), out);
  };

  const refreshStatus = async (): Promise<void> => {
    if (!current) return;
    const sent = ctx.clock.localNow();
    status = await ctx.api.receiptStatus(current.payload.receiptId, 'live').catch(() => null);
    if (status) ctx.clock.observeRfc3339(status.checkedAt, sent, ctx.clock.localNow());
    if (!scope.disposed) renderConsumer();
  };

  const reload = async (replace = false): Promise<void> => {
    try {
      const r = await ctx.api.getWatch(id);
      if (scope.disposed) return;
      const prev = current?.payload.receiptId;
      // This is the live Watch screen: a replay watch, or one for another intent than this tab submitted, is not shown.
      if (r.watch.environment !== 'live' || (want && !sameIntent(r.watch.intent, want))) {
        throw new ApiFailure(0, 'INVALID_RESPONSE', r.watch.environment !== 'live' ? 'ENVIRONMENT_MISMATCH: the live Watch screen received a replay watch.' : 'INTENT_MISMATCH: this watch is not for the intent submitted from this tab.');
      }
      if (wantHash === undefined) wantHash = want ? await intentHash(normalize(want)) : null;
      if (scope.disposed) return;
      watch = r.watch;
      current = r.currentReceipt;
      if (replace) events.clear();
      for (const e of r.events) if (e.watchId === id) events.set(e.seq, e);
      const shown = want ?? watch.intent;
      summary.replaceChildren(h('p.intent-line', `Hypothetical ACQUIRE · ${fmtUsd(shown.usdNotional)} · ${shown.policyId}`), kv([['Mint', copyable(shown.mint, 'mint address')], ['Watch id', copyable(watch.watchId, 'watch id')]]));
      if (opening && want && !latest.childElementCount) latest.append(h('section.block', sectionHead('03', 'Assessment that opened this watch'), renderAssessment(ctx, scope, opening, { expect: { intent: want, env: 'live' } })));
      renderStop();
      renderState();
      renderEvents();
      await refreshStatus();
      if (prev && current && prev !== current.payload.receiptId) {
        const b = binding();
        announce(b?.state === 'VALID' ? `New receipt issued: ${b.decision}. The previous receipt is no longer current.`
          : b?.state === 'INVALID' ? `A new receipt was returned but it is invalid (${b.code}); it is not shown as current.`
          : 'A new receipt was issued; this tab cannot bind it to an intent it submitted.');
      }
      const ends = parseRfc3339(watch.expiresAt);
      if (ends !== null && ctx.clock.now() > ends) endedReason ??= 'the watch reached its logical expiry';
      if (watch.lifecycle === 'ACTIVE' && !streaming && !refused && !endedReason) startStream(watch.lastEventSeq);
      else if (!streaming) renderState();
    } catch (e) {
      if (!scope.disposed) summary.replaceChildren(e instanceof ApiFailure && (e.status === 404 || e.status === 401)
        ? h('div.notice', h('b', 'Watch unavailable'), h('p', 'Not found for this guest session. Watches are private to the session that started them.'))
        : errorBox(e, () => void reload()));
    }
  };

  const startStream = (lastSeq: number): void => {
    streaming = true;
    const ctl = (streamCtl = new AbortController());
    scope.signal.addEventListener('abort', () => ctl.abort(), { once: true });
    void consumeEventStream({
      open: async (last, signal) => {
        // A reset re-fetch in flight decides the resume point: never reconnect with the stale id.
        while (pendingReset) await pendingReset;
        const from = resumeFrom ?? last;
        resumeFrom = null;
        return ctx.api.openWatchEvents(id, from, signal);
      },
      onMessage: (m) => {
        // The requested sequence fell out of the retained window: re-fetch, then resume from the new head.
        if (m.event === 'reset') {
          pendingReset ??= reload(true)
            .then(() => void (resumeFrom = watch ? String(watch.lastEventSeq) : null))
            .finally(() => (pendingReset = null));
          return;
        }
        let ev: WatchEvent;
        try {
          ev = readWatchEvent(JSON.parse(m.data));
        } catch {
          return; // malformed events are ignored, never rendered
        }
        if (ev.watchId !== id) return;
        lastEventAt = ctx.clock.localNow();
        if (!events.has(ev.seq)) {
          events.set(ev.seq, ev);
          renderEvents(ev.seq);
          if (STRONG.test(ev.type)) announce(eventText(ev.type));
        }
        if (!QUIET.test(ev.type) && !queued) {
          queued = true;
          scope.later(400, () => ((queued = false), void reload()));
        }
        return /WATCH_STOPPED|WATCH_EXPIRED/.test(ev.type) ? 'stop' : undefined;
      },
      onState: (s) => {
        if (s.kind !== stream.kind && (s.kind === 'OPEN' || s.kind === 'CLOSED')) announce(`Event stream ${s.kind === 'OPEN' ? 'connected' : 'closed'}.`);
        if (s.kind === 'CLOSED' && s.refused) refused = true;
        stream = s;
        if (!scope.disposed) renderState();
      },
      signal: ctl.signal,
      now: () => ctx.clock.localNow(),
      sleep: abortableSleep,
      initialLastEventId: String(lastSeq),
    }).finally(() => (streaming = false));
  };

  scope.every(1000, renderState);
  void reload();
  return root;
}
