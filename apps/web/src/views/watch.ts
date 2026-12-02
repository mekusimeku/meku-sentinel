/** Screen 2 — Autonomous watch: real rechecks, receipt status and a streamed event timeline. */
import { POLICY_ID, parseRfc3339, randomId, type ReceiptStatus, type SignedReceipt, type WatchEvent, type WatchState } from '@sentinel/contracts';
import { ApiFailure } from '../api';
import { runConsumer, type AppCtx } from '../context';
import { h, type El } from '../dom';
import { fmtAge, fmtCountdown, fmtDuration, fmtTime, fmtUsd, safeText } from '../format';
import { readWatchEvent } from '../guards';
import { abortableSleep, consumeEventStream, type StreamState } from '../sse';
import { announce, button, copyable, errorBox, kv, num, sectionHead, setBusy, tag, type Scope } from '../ui';
import { renderAssessment, renderReport } from './assessment';
import { intentForm } from './intentForm';

/** Human label for an event type: NO_CHANGE is spelled out so it is never confused with "no data". */
export const eventText = (t: string): string =>
  t === 'NO_CHANGE' ? 'Recheck complete — no change' : t === 'BUDGET_DEGRADED' ? 'Budget limit reached — degraded' : `${t[0]}${t.slice(1).toLowerCase().replace(/_/g, ' ')}`;
const STRONG = /DECISION_CHANGED|RECEIPT_|WATCH_STOPPED|WATCH_EXPIRED|REPLAY_INJECTION/;
const QUIET = /WATCH_STARTED|RECHECK_TRIGGERED|STREAM_UPDATE/;

export const eventRow = (e: WatchEvent, fresh = false): El =>
  h(`li.event.ev-${e.type}`, { class: `${STRONG.test(e.type) ? 'ev-strong' : ''} ${fresh ? 'is-new' : ''}` },
    h('span.ev-time.num', fmtTime(e.at)),
    h('span.ev-body', h('b', eventText(e.type)), h('span.ev-meta.mono', `#${e.seq} · ${e.type} · rev ${e.revision} ${Object.entries(e.data).slice(0, 12).map(([k, v]) => `${safeText(k, 32)}=${safeText(String(v), 80)}`).join(' ')}`)));

export const statusLine = (s: ReceiptStatus): El =>
  h('span', tag(s.state, s.state === 'CURRENT' ? 'ok' : 'BLOCK'),
    ` ${s.decision} · rev ${s.revision} of ${s.currentRevision} · policy ${s.policyCurrent ? 'current' : 'NOT current'}${s.revokedReason ? ` · ${safeText(s.revokedReason, 120)}` : ''} · checked ${fmtTime(s.checkedAt)}`);

const head = (title: string, lede?: string): El => h('header.view-head', h('p.eyebrow', 'Autonomous monitoring'), h('h1', { tabindex: -1 }, title), lede && h('p.lede', lede));

export function watchView(ctx: AppCtx, scope: Scope, id: string | null): El {
  if (id) return liveView(ctx, scope, id);
  const out = h('div.result');
  const form = intentForm(ctx, scope, {
    id: 'watch', submit: 'Start watch', cls: 'btn-primary', duration: true,
    onSubmit: (v) => ctx.api.startWatch({ chain: 'solana', mint: v.mint, side: 'ACQUIRE', usdNotional: v.usdNotional, policyId: POLICY_ID, requestId: randomId('req_') }, v.durationSec ?? 900).then((r) => {
      ctx.watchAssessments.set(r.watch.watchId, r.assessment);
      ctx.navigate(`#/watch/${r.watch.watchId}`);
    }, (e) => scope.disposed || out.replaceChildren(errorBox(e))),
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

  let watch: WatchState | null = null;
  let current: SignedReceipt | null = null;
  let status: ReceiptStatus | null | undefined;
  const events = new Map<number, WatchEvent>();
  let lastEventAt: number | null = null;
  let stream: StreamState = { kind: 'CLOSED', reason: 'not started' };
  let streaming = false;
  let queued = false;
  let resumeFrom: string | null = null;

  const renderEvents = (fresh = -1): void => {
    const list = [...events.values()].sort((a, b) => b.seq - a.seq).slice(0, 200);
    timeline.replaceChildren(...(list.length ? list.map((e) => eventRow(e, e.seq === fresh)) : [h('li.event', 'No events yet. No events means no data was received — not that nothing changed.')]));
  };

  const renderState = (): void => {
    const now = ctx.clock.now();
    const l = ctx.clock.localNow();
    const s = stream;
    conn.replaceChildren(h('b', `Event stream: ${s.kind === 'OPEN' ? 'connected' : s.kind === 'CONNECTING' ? `connecting (attempt ${s.attempt})` : s.kind === 'WAITING' ? `reconnecting in ${fmtDuration(Math.max(0, s.retryAt - l))} (${s.reason})` : `closed — ${s.reason}`}.`),
      ` ${lastEventAt === null ? 'No events received on this connection yet.' : `Last event ${fmtDuration(l - lastEventAt)} ago.`}`);
    const w = watch;
    if (!w) return;
    const active = w.lifecycle === 'ACTIVE';
    const until = (iso: string | null, past: string): string => {
      const t = iso ? parseRfc3339(iso) : null;
      return t === null || !active ? '—' : t > now ? `in ${fmtCountdown(t - now)}` : past;
    };
    grid.replaceChildren(kv([
      ['Lifecycle', tag(w.lifecycle, active ? 'ok' : 'neutral')],
      ['Current decision', w.currentDecision ? h(`b.dec.dec-${w.currentDecision}`, w.currentDecision) : 'none'],
      ['Revision · checks', num(`${w.revision} · ${w.checks} checks`)],
      ['Last check', w.lastCheckAt ? `${fmtTime(w.lastCheckAt)} (${fmtAge(w.lastCheckAt, now)})` : 'none yet'],
      ['Next check', until(w.nextCheckAt, 'due — waiting for the server')],
      ['Receipt expires', until(w.currentReceiptExpiresAt, 'expired')],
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
      runConsumer(ctx, r, watch!.intent, 'live', 'Live consumer').then((rep) => out.replaceChildren(renderReport(rep)), () => out.replaceChildren('Verification could not run — refuse.')).finally(() => setBusy(verify, false));
    });
    consumer.append(kv([
      ['Receipt id', copyable(r.payload.receiptId, 'receipt id')],
      ['Signed decision', h(`b.dec.dec-${r.payload.decision}`, r.payload.decision)],
      ['Status', status === undefined ? 'not checked yet' : status === null ? h('span', tag('UNAVAILABLE', 'REVIEW'), ' consumers must refuse') : statusLine(status)],
    ]), h('div.actions', verify, check), out);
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
      watch = r.watch;
      current = r.currentReceipt;
      if (replace) events.clear();
      for (const e of r.events) if (e.watchId === id) events.set(e.seq, e);
      summary.replaceChildren(h('p.intent-line', `Hypothetical ACQUIRE · ${fmtUsd(watch.intent.usdNotional)} · ${watch.intent.policyId}`), kv([['Mint', copyable(watch.intent.mint, 'mint address')], ['Watch id', copyable(watch.watchId, 'watch id')]]));
      renderStop();
      renderState();
      renderEvents();
      await refreshStatus();
      if (prev && current && prev !== current.payload.receiptId) announce(`New receipt issued: ${current.payload.decision}. The previous receipt is no longer current.`);
      const a = ctx.watchAssessments.get(id);
      if (a && !latest.childElementCount) latest.append(h('section.block', sectionHead('03', 'Assessment that opened this watch'), renderAssessment(ctx, scope, a)));
      if (watch.lifecycle === 'ACTIVE' && !streaming) startStream(watch.lastEventSeq);
    } catch (e) {
      if (!scope.disposed) summary.replaceChildren(e instanceof ApiFailure && (e.status === 404 || e.status === 401)
        ? h('div.notice', h('b', 'Watch unavailable'), h('p', 'Not found for this guest session. Watches are private to the session that started them.'))
        : errorBox(e, () => void reload()));
    }
  };

  const startStream = (lastSeq: number): void => {
    streaming = true;
    void consumeEventStream({
      open: (last, signal) => {
        const from = resumeFrom ?? last;
        resumeFrom = null;
        return ctx.api.openWatchEvents(id, from, signal);
      },
      onMessage: (m) => {
        // The requested sequence fell out of the retained window: re-fetch, then resume from the new head.
        if (m.event === 'reset') return void reload(true).then(() => (resumeFrom = watch ? String(watch.lastEventSeq) : null));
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
        stream = s;
        if (!scope.disposed) renderState();
      },
      signal: scope.signal,
      now: () => ctx.clock.localNow(),
      sleep: abortableSleep,
      initialLastEventId: String(lastSeq),
    }).finally(() => (streaming = false));
  };

  scope.every(1000, renderState);
  void reload();
  return root;
}
