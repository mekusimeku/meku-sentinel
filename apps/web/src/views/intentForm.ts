/** Hypothetical-intent form shared by Judge mode and Watch. */
import { POLICY_ID } from '@sentinel/contracts';
import type { AppCtx } from '../context';
import { h, type El, type InputEl } from '../dom';
import { validateMint, validateUsd } from '../format';
import type { Health } from '../guards';
import type { Scope } from '../ui';

export interface IntentValues {
  mint: string;
  usdNotional: string;
  durationSec: number | null;
}

const CUSTOM = '__custom__';

/** Watch recheck hint: claims price-triggered rechecks only while health says the CoinGecko price stream is usable. */
export function recheckHint(health: Health | null): string {
  const ws = health?.providers.coingeckoWs.state;
  if (!ws) return 'Rechecks every 30 s, and sooner on CoinGecko price updates when the price stream is available.';
  if (ws === 'CONNECTED' || ws === 'OK') return 'Rechecks every 30 s, sooner on CoinGecko price updates.';
  if (ws === 'DISABLED') return 'Rechecks every 30 s. The CoinGecko price stream is not available on this deployment, so there are no earlier, price-triggered rechecks.';
  return 'Rechecks every 30 s. Earlier, price-triggered rechecks resume when the CoinGecko price stream reconnects.';
}

export function intentForm(
  ctx: AppCtx,
  scope: Scope,
  o: { id: string; submit: string; cls: string; duration: boolean; onSubmit(v: IntentValues): Promise<unknown> },
): { el: El; focusFirst(): void } {
  const id = (s: string): string => `${o.id}-${s}`;
  const inp = (spec: string, a: Record<string, string | number | boolean>): InputEl => h(spec, a) as InputEl;
  const mintErr = h('p.field-error', { id: id('me') });
  const usdErr = h('p.field-error', { id: id('ue') });
  const options = h('div.mint-options', h('p.muted', 'Loading curated mints…'));
  const custom = inp('input.input.mono', { type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: 44, placeholder: 'Exact mint address (base58)', 'aria-label': 'Exact mint address', 'aria-describedby': id('me') });
  const customRadio = inp('input', { type: 'radio', name: id('m'), value: CUSTOM, id: id('mc') });
  custom.addEventListener('focus', () => (customRadio.checked = true));
  const radios = [customRadio];
  const usd = inp('input.input.num', { id: id('usd'), type: 'text', inputmode: 'decimal', autocomplete: 'off', maxlength: 19, value: '250', 'aria-describedby': `${id('uh')} ${id('ue')}` });
  const duration = o.duration ? (h('select.input', { id: id('d') }, ...[5, 15, 30, 60].map((m) => h('option', { value: m * 60, selected: m === 15 }, `${m} minutes`))) as InputEl) : null;
  const submit = h('button.btn', { type: 'submit', class: o.cls }, o.submit) as InputEl;
  const form = h('form.intent-form', { novalidate: true },
    h('fieldset.field', h('legend', 'Token — exact Solana mint'), options, h('div.mint-option.mint-custom', h('label.mint-choice', { for: id('mc') }, customRadio, 'Exact address'), custom), mintErr),
    h('div.field-row',
      h('div.field', h('label', { for: id('usd') }, 'USD amount (hypothetical)'), h('div.usd', h('span.usd-sign', { 'aria-hidden': 'true' }, '$'), usd),
        h('p.hint', { id: id('uh') }, 'Up to 12 digits and 6 decimals. Exact, never rounded.'), usdErr),
      h('div.field', h('label', { for: id('p') }, 'Policy preset'), h('select.input', { id: id('p') }, h('option', { value: POLICY_ID }, `${POLICY_ID} (published, versioned)`)))),
    duration && h('div.field', h('label', { for: id('d') }, 'Watch duration'), duration, h('p.hint', recheckHint(ctx.health()))),
    h('p.hypothetical', h('b', 'Hypothetical intent. '), 'No wallet, no signature, no money moves — SENTINEL only returns a signed, expiring decision receipt.'),
    h('div.actions', submit),
  );

  const useCustom = (msg: string): void => {
    options.replaceChildren(h('p.muted', msg));
    customRadio.checked = true;
  };
  ctx.api.demoMints().then((mints) => {
    if (scope.disposed) return;
    if (!mints.length) return useCustom('No curated mints published. Use an exact address.');
    options.replaceChildren(...mints.map((m, i) => {
      const r = inp('input', { type: 'radio', name: id('m'), value: m.mint, id: id(`m${i}`), checked: i === 0 });
      radios.push(r);
      return h('label.mint-option', { for: id(`m${i}`) }, r, h('span.mint-text', h('b', m.label), h('span.mono.mint-addr.break', m.mint), h('span.hint', m.selection)));
    }));
  }, () => useCustom('Curated mints are unavailable right now. Use an exact address.'));

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    const chosen = radios.find((r) => r.checked)?.value;
    const m = validateMint(!chosen || chosen === CUSTOM ? custom.value : chosen);
    const u = validateUsd(usd.value);
    mintErr.textContent = m.ok ? '' : m.error;
    usdErr.textContent = u.ok ? '' : u.error;
    for (const [el, ok] of [[custom, m.ok], [usd, u.ok]] as const) {
      if (ok) el.removeAttribute('aria-invalid');
      else el.setAttribute('aria-invalid', 'true');
    }
    if (!m.ok || !u.ok) return (m.ok ? usd : custom).focus();
    submit.disabled = true;
    submit.setAttribute('aria-busy', 'true');
    void o.onSubmit({ mint: m.value, usdNotional: u.value, durationSec: duration ? Number(duration.value) : null }).finally(() => {
      submit.disabled = false;
      submit.removeAttribute('aria-busy');
    });
  });

  return { el: form, focusFirst: () => (radios.find((r) => r.checked) ?? usd).focus() };
}
