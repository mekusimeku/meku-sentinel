/** Screen 3 — Challenge Lab: labeled REPLAY / CONTROLLED TEST of supersede, revoke and refusal. */
import type { Assessment, NormalizedIntent, ReceiptStatus } from '@sentinel/contracts';
import type { ReplayChange } from '../api';
import type { AppCtx } from '../context';
import type { El } from '../dom';
// Runtime values that live in app.js come through the first-paint ABI (shared.ts -> "./app.js").
import { ApiFailure, bindAssessment, button, errorBox, fromTemplate, h, normalize, notice, runConsumer, sameIntent, sectionHead, setBusy, tag } from '../shared';
import type { Scope } from '../ui';
import { renderAssessment, renderReport, statusLine } from './assessment';

const CHANGES: Array<[ReplayChange, string, string]> = [
  ['LOWER_RESERVE', 'Lower reserve', 'Pool reserve falls below the policy minimum.'],
  ['STALE_PRICE', 'Stale price', 'The market price observation ages past its limit.'],
  ['REMOVE_PRICE', 'Remove price', 'The price observation disappears (missing evidence).'],
  ['DIVERGE_PRICE', 'Diverge price', 'Primary and cross-check prices disagree beyond tolerance.'],
  ['RESTORE', 'Restore', 'Return to the complete, passing baseline.'],
];

export function labView(ctx: AppCtx, scope: Scope): El {
  const out = h('div.lab-out');
  const controls = h('div.lab-controls');
  const status = h('p.status-line', { role: 'status', 'aria-live': 'polite' });
  let watchId: string | null = null;
  let current: Assessment | null = null;
  // The Lab is the replay screen. It submits no intent of its own, so it pins the baseline's intent
  // (after checking the baseline binds it) and holds every later receipt to that same intent.
  let pinned: NormalizedIntent | null = null;
  const say = (s: string): void => {
    status.textContent = s;
  };

  const start = button('Start controlled replay', 'btn-primary btn-lg', () => {
    setBusy(start, true, 'Starting replay…');
    say('Request sent — building the synthetic baseline…');
    ctx.api.replayStart().then(async (r) => {
      const intent = normalize(r.assessment.intent);
      if (r.watch.environment !== 'replay' || !sameIntent(r.watch.intent, intent)) throw new ApiFailure(0, 'INVALID_RESPONSE', 'The replay watch does not match the replay Lab or its baseline intent. No decision is shown.');
      const a = await bindAssessment(r.assessment, { intent, env: 'replay' });
      if (scope.disposed) return;
      watchId = r.watch.watchId;
      current = a;
      pinned = intent;
      say(`Replay baseline issued: ${a.receipt.payload.decision} (revision ${a.receipt.payload.revision}).`);
      renderControls();
      out.replaceChildren(renderAssessment(ctx, scope, a, { heading: 'Replay baseline assessment', expect: { intent, env: 'replay' } }));
    }).catch((e) => {
      say('Replay could not start.');
      if (!scope.disposed) out.replaceChildren(errorBox(e));
    }).finally(() => setBusy(start, false));
  });

  const renderControls = (): void => {
    const end = button('End replay', 'btn-ghost', () => {
      setBusy(end, true, 'Ending…');
      ctx.api.stopWatch(watchId!, 'replay').then(() => {
        say('Replay ended; its current receipt is revoked.');
        controls.replaceChildren(h('p.muted', 'Replay ended. Start again for a fresh baseline.'));
      }, (e) => controls.append(errorBox(e))).finally(() => setBusy(end, false));
    });
    controls.replaceChildren(h('h2.small-head', 'Inject one controlled change'),
      h('div.inject-grid', ...CHANGES.map(([change, title, text]) => {
        const b = h('button.inject', { type: 'button' }, h('strong', title), h('span', text), h('span.mono.small', change));
        b.addEventListener('click', () => void inject(change, b));
        return b;
      })),
      h('div.actions', end));
  };

  const inject = async (change: ReplayChange, b: El): Promise<void> => {
    const before = current;
    const intent = pinned;
    if (!watchId || !before || !intent) return;
    setBusy(b, true);
    say(`Injecting ${change}…`);
    try {
      const r = await ctx.api.replayInject(watchId, change);
      const a = await bindAssessment(r.assessment, { intent, env: 'replay' });
      if (scope.disposed) return;
      current = a;
      const d0 = before.receipt.payload, d1 = a.receipt.payload;
      say(`${change}: revision ${d0.revision} → ${d1.revision}; decision ${d0.decision} → ${d1.decision}.`);
      const reports = h('div.reports', { 'aria-live': 'polite' }, h('p.muted', 'Running independent consumers in this browser…'));
      out.replaceChildren(transition(before, r.previousReceiptStatus, a), reports, renderAssessment(ctx, scope, a, { heading: `Replay assessment after ${change}`, expect: { intent, env: 'replay' } }));
      // Environments are fixed by the screen: two replay consumers, plus an explicit live cross-check that must refuse.
      const reps = await Promise.all([
        runConsumer(ctx, before.receipt, intent, 'replay', 'Replay consumer — OLD receipt'),
        runConsumer(ctx, a.receipt, intent, 'live', 'Live consumer — replay receipt'),
        runConsumer(ctx, a.receipt, intent, 'replay', 'Replay consumer — NEW receipt'),
      ]);
      if (scope.disposed) return;
      reports.replaceChildren(sectionHead('!', 'Independent consumers', 'Each checks signature, keyset, issuer, intent, policy, time and live status.'), h('div.report-grid', ...reps.map(renderReport)));
    } catch (e) {
      say(`${change} failed.`);
      if (!scope.disposed) out.prepend(errorBox(e));
    } finally {
      setBusy(b, false);
    }
  };

  const root = fromTemplate('t-lab');
  root.className = 'view view-lab env-replay';
  root.append(h('section.panel', h('div.actions', start), status, controls), out, fromTemplate('t-lab-limits'));
  return root;
}

const transition = (old: Assessment, prev: ReceiptStatus | null, now: Assessment): El =>
  h('section.transition', { 'aria-label': 'Receipt transition' },
    h('div.tr-col.tr-old', h('span.label', 'Previous receipt'), h('p.tr-dec', old.receipt.payload.decision, h('span.tr-rev', ` rev ${old.receipt.payload.revision}`)),
      prev ? statusLine(prev) : notice('Status not returned', h('p', 'The server did not report the previous receipt status; consumers must re-check.'))),
    h('span.tr-arrow', { 'aria-hidden': 'true' }, '→'),
    h('div.tr-col.tr-new', h('span.label', 'New receipt'), h('p.tr-dec', now.receipt.payload.decision, h('span.tr-rev', ` rev ${now.receipt.payload.revision}`)), tag('REPLAY', 'replay')));
