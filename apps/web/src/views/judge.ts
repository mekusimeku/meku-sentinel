/** Screen 1 — Judge mode: state a hypothetical intent, get an evidence-backed signed decision. */
import { POLICY_ID, randomId, type Intent } from '@sentinel/contracts';
import type { AppCtx } from '../context';
import { h, prefersReducedMotion, type El, type InputEl } from '../dom';
import { fmtDuration } from '../format';
import { button, errorBox, fromTemplate, sectionHead, setBusy, type Scope } from '../ui';
import { renderAssessment } from './assessment';
import { intentForm } from './intentForm';

export const elapsedText = (ms: number): string => (ms < 60_000 ? `${(Math.floor(ms / 100) / 10).toFixed(1)} s` : fmtDuration(ms));
const scrollOpts = (): { behavior: 'auto' | 'smooth'; block: 'start' } => ({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });

export function judgeView(ctx: AppCtx, scope: Scope): El {
  // Only `msg` is a live region; the ticking counter beside it is never announced.
  const msg = h('span', { role: 'status', 'aria-live': 'polite' });
  const elapsed = h('span.num');
  const status = h('div.status-line', msg, elapsed);
  const result = h('div.result');
  let last: Intent | null = null;

  const run = async (intent: Intent): Promise<void> => {
    last = intent;
    result.replaceChildren();
    const t0 = ctx.clock.localNow();
    status.prepend(h('span.pulse', { 'aria-hidden': 'true' }));
    msg.textContent = 'Request sent — gathering live evidence…';
    const stop = scope.every(100, () => (elapsed.textContent = `${elapsedText(ctx.clock.localNow() - t0)} elapsed`));
    const done = (text: string): void => {
      stop();
      status.querySelector('.pulse')?.remove();
      elapsed.textContent = '';
      msg.textContent = text;
    };
    try {
      const { assessment: a, replayed } = await ctx.api.assess(intent);
      if (scope.disposed) return stop();
      done(`Decision received in ${fmtDuration(ctx.clock.localNow() - t0)}: ${a.decision} — ${a.reasons.length} reason(s).`);
      result.append(renderAssessment(ctx, scope, a, { actions: [watchAction(ctx, scope, intent)], replayed }));
      const word = result.querySelector('.decision-word');
      word?.setAttribute('tabindex', '-1');
      word?.focus({ preventScroll: true });
      result.firstElementChild?.scrollIntoView(scrollOpts());
    } catch (e) {
      if (scope.disposed) return stop();
      done('The request did not produce a decision.');
      result.append(errorBox(e, () => last && void run(last)));
    }
  };

  const form = intentForm(ctx, scope, {
    id: 'judge',
    submit: 'Run assessment',
    cls: 'btn-solid',
    duration: false,
    onSubmit: (v) => run({ chain: 'solana', mint: v.mint, side: 'ACQUIRE', usdNotional: v.usdNotional, policyId: POLICY_ID, requestId: randomId('req_') }),
  });
  const section = h('section.panel#assess', { 'aria-label': 'Assess a hypothetical intent' },
    sectionHead('→', 'Assess a hypothetical intent', 'Judge mode · a guest session is created automatically, no signup.'),
    form.el, status, result);
  const root = h('div.view.view-judge', fromTemplate('t-hero'), section);
  root.querySelector('#hero-cta')?.addEventListener('click', () => {
    section.scrollIntoView(scrollOpts());
    form.focusFirst();
  });
  return root;
}

/** Secondary action under a result: start an autonomous watch for the same intent. */
function watchAction(ctx: AppCtx, scope: Scope, intent: Intent): El {
  const sel = h('select.input.input-inline', { 'aria-label': 'Watch duration' }, ...[5, 15, 30, 60].map((m) => h('option', { value: m * 60, selected: m === 15 }, `${m} min`))) as InputEl;
  const out = h('span.inline-status', { role: 'status' });
  const b = button('Watch this intent', 'btn-ghost', () => {
    setBusy(b, true, 'Starting watch…');
    out.replaceChildren();
    ctx.api
      .startWatch({ ...intent, requestId: randomId('req_') }, Number(sel.value))
      .then(({ watch, assessment }) => {
        ctx.watchAssessments.set(watch.watchId, assessment);
        ctx.navigate(`#/watch/${watch.watchId}`);
      }, (e) => scope.disposed || out.replaceChildren(errorBox(e)))
      .finally(() => setBusy(b, false));
  });
  return h('span.watch-action', b, sel, out);
}
