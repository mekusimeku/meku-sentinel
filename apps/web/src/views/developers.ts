/** Screen 4 — Developers: REST, MCP and verification instructions (static template) plus live build info. */
import type { AppCtx } from '../context';
import type { El } from '../dom';
import type { Health } from '../guards';
// Runtime values that live in app.js come through the first-paint ABI (shared.ts -> "./app.js").
import { copyButton, fmtUtc, fromTemplate, h, kv, mono, tag } from '../shared';
import type { Scope } from '../ui';

const st = (s: string): El => tag(s, s === 'OK' || s === 'ok' || s === 'CONNECTED' ? 'ok' : 'REVIEW');

export function developersView(ctx: AppCtx, scope: Scope): El {
  const root = fromTemplate('t-dev');
  root.className = 'view view-dev';
  const codes: Array<{ el: El; raw: string }> = [];
  // Fill placeholders and attach copy buttons to every code block.
  const blocks = root.querySelectorAll('.code');
  for (let i = 0; i < blocks.length; i++) {
    const box = blocks[i]!;
    const code = box.querySelector('code');
    if (!code) continue;
    const raw = code.textContent ?? '';
    codes.push({ el: code, raw });
    box.append(copyButton(() => code.textContent ?? '', 'command'));
  }
  const fill = (mint: string): void => {
    for (const c of codes) c.el.textContent = c.raw.replaceAll('{{ORIGIN}}', ctx.origin).replaceAll('{{MINT}}', mint);
  };
  fill('<MINT>');
  void ctx.api.demoMints().then((m) => m[0] && !scope.disposed && fill(m[0].mint), () => undefined);

  const build = root.querySelector('#dev-build');
  const render = (hl: Health | null): void => {
    const cg = hl?.providers.coingeckoRest;
    const ws = hl?.providers.coingeckoWs;
    const wsIdle = !!hl && !!ws && (ws.idle === true || (ws.state === 'DISCONNECTED' && !ws.reason && hl.watches.active === 0));
    build?.replaceChildren(
      hl && cg && ws
        ? kv([
            ['Build SHA', mono(hl.buildSha, 'break')],
            ['Policy', `${hl.policy.id} v${hl.policy.version}`],
            ['Policy hash', mono(hl.policy.hash, 'break')],
            ['Service', st(hl.status)],
            ['Live data', hl.liveEnabled ? 'enabled' : 'disabled'],
            ['CoinGecko REST', st(cg.state)],
            // CoinGecko plan support (additive health fields; absent on older servers)
            ...(cg.plan === undefined ? [] : [['CoinGecko plan', `${cg.plan === 'demo' ? 'Demo (REST only, no price stream)' : cg.plan === 'pro' ? 'paid' : 'no key'}${cg.reason ? ` · ${cg.reason}` : ''}`] as [string, string]]),
            ['CoinGecko WebSocket', wsIdle ? [tag('IDLE', 'neutral'), h('span.muted.small', ' connects during active watches')] : st(ws.state)],
            ['Solana RPC', st(hl.providers.solanaRpc.state)],
            ['AI', `${hl.ai.state}${hl.ai.model ? ` · ${hl.ai.model}` : ''}`],
            ['Watches', `${hl.watches.active} active of ${hl.watches.max}`],
            ['Provider access ends', fmtUtc(hl.accessEndsAt)],
            ['Reported at', fmtUtc(hl.time)],
          ])
        : 'Health endpoint unavailable — build information unknown.',
    );
  };
  render(ctx.health());
  void ctx.refreshHealth().then(() => scope.disposed || render(ctx.health()));
  return root;
}
