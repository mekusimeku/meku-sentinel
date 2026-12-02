/** Renders a full Assessment: decision, reasons, receipt, server timeline, AI trace and evidence. */
import { parseRfc3339, type AgentTrace, type Assessment, type CapabilityAssessment, type Decision, type DerivedMetric, type NormalizedFact, type Reason } from '@sentinel/contracts';
import { runConsumer, type AppCtx } from '../context';
import { extLink, h, prefersReducedMotion, type Child, type DetailsEl, type El } from '../dom';
import { fmtCountdown, fmtDuration, fmtFactValue, fmtTime, fmtUsd, fmtUtc, safeText, shortHash } from '../format';
import { announce, button, copyable, kv, label, mono, num, sectionHead, setBusy, tag, type Scope } from '../ui';
import type { VerificationReport } from '../verify';

export const ALLOW_MEANING = 'ALLOW means only: passes this configured policy at this instant — not advice, not a guarantee, not a spending permission.';
export const CG_ATTRIBUTION = 'On-chain data provided by GeckoTerminal · Powered by CoinGecko API';
export const CG_API_URL = 'https://www.coingecko.com/en/api';

const DECISION_TEXT: Record<Decision, string> = {
  ALLOW: 'Every required check passed under this policy.',
  REVIEW: 'Not approved: evidence is incomplete, stale or conflicting, or a review rule fired.',
  BLOCK: 'Not approved: a verified rule violation.',
};
const ok = (s: string): string => (s === 'OK' ? 'ok' : 'REVIEW');

/** Index of rendered fact rows so evidence chips can jump to them. */
class FactIndex {
  readonly rows = new Map<string, El>();
  drawer: DetailsEl | null = null;
  constructor(readonly facts: Map<string, NormalizedFact>) {}
  chips(ids: readonly string[]): El {
    return h('span.chips', ...ids.slice(0, 24).map((id) => {
      const f = this.facts.get(id);
      if (!f) return h('span.chip.chip-missing', { title: 'Evidence id not present in this assessment' }, mono(shortHash(id, 18)));
      const b = h('button.chip', { type: 'button', 'aria-label': `Show evidence ${f.metric}` }, mono(f.metric));
      b.addEventListener('click', () => this.focus(id));
      return b;
    }));
  }
  focus(id: string): void {
    if (this.drawer) this.drawer.open = true;
    const row = this.rows.get(id);
    if (!row) return;
    row.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
    row.focus({ preventScroll: true });
    row.classList.add('flash');
    setTimeout(() => row.classList.remove('flash'), 1600);
  }
}

export function renderAssessment(ctx: AppCtx, scope: Scope, a: Assessment, o: { actions?: El[]; heading?: string; replayed?: boolean } = {}): El {
  const idx = new FactIndex(new Map(a.evidence.facts.map((f) => [f.id, f])));
  return h(`article.assessment.env-${a.environment}`, { 'aria-label': o.heading ?? 'Assessment result' },
    a.environment === 'replay' && h('p.replay-ribbon', 'REPLAY RECEIPT — synthetic fixture and replay key; live consumers must refuse it'),
    decisionCard(ctx, scope, a, o.actions ?? [], o.replayed),
    reasonsBlock(a.reasons, idx),
    capabilitiesBlock(a.capabilities ?? [], idx),
    timelineBlock(a),
    agentBlock(a.agent, idx),
    evidenceBlock(a, idx),
    h('section.block', sectionHead('05', 'Limitations'),
      h('ul.limits', ...a.limitations.slice(0, 30).map((l) => h('li', safeText(l, 400))),
        h('li', 'Reserves are provider-reported totals, not executable depth. SENTINEL never trades or moves funds. Not financial advice.'))),
  );
}

function decisionCard(ctx: AppCtx, scope: Scope, a: Assessment, actions: El[], replayed?: boolean): El {
  const p = a.receipt.payload;
  const exp = parseRfc3339(p.expiresAt) ?? 0;
  const iat = parseRfc3339(p.issuedAt) ?? 0;
  const left = h('span.num');
  const bar = h('span.ttl-bar', { 'aria-hidden': 'true' }, h('span.ttl-fill'));
  const expRow = h('span.expiry', left, h('span.muted', ` · at ${fmtTime(p.expiresAt)}`), bar);
  let told = false;
  scope.every(250, () => {
    const ms = exp - ctx.clock.now();
    left.textContent = ms > 0 ? `in ${fmtCountdown(ms)}` : 'EXPIRED';
    expRow.classList.toggle('is-expired', ms <= 0);
    bar.style.setProperty('--remaining', (exp > iat ? Math.max(0, Math.min(1, ms / (exp - iat))) : 0).toFixed(4));
    if (ms <= 0 && !told) announce(`Receipt ${p.receiptId} has expired by server time.`), (told = true);
  });
  const unc = ctx.clock.uncertaintyMs;
  const out = h('div.verify-out', { 'aria-live': 'polite' });
  const env = a.environment;
  const vb = button('Verify receipt', 'btn-solid', () => {
    setBusy(vb, true, 'Verifying…');
    out.replaceChildren(h('p.muted', 'Fetching public keys and live status…'));
    const who = env === 'replay' ? 'Replay consumer' : 'Live consumer';
    runConsumer(ctx, a.receipt, a.intent, env, who)
      .then((r) => {
        out.replaceChildren(renderReport(r));
        announce(`${who}: ${r.proceed ? 'would proceed' : `refuses, ${r.refusals.join(', ')}`}`);
      }, () => out.replaceChildren(h('p.notice.notice-error', 'Verification could not run. A consumer must refuse.')))
      .finally(() => setBusy(vb, false));
  });
  return h(`section.decision.decision-${a.decision}`, { 'aria-label': `Policy decision ${a.decision}` },
    h('div.decision-head', label('Policy decision'), h('span.decision-env', env === 'replay' ? 'REPLAY' : 'LIVE EVIDENCE')),
    h('p.decision-word', a.decision),
    h('p.decision-text', DECISION_TEXT[a.decision]),
    h('p.decision-caveat', ALLOW_MEANING),
    kv([
      ['Coverage', num(`${a.coverage.valid} / ${a.coverage.required} required evidence fields valid`)],
      ['Receipt expires', [expRow, h('span.hint', unc === null ? 'server time unsynchronized' : `server time ±${fmtDuration(unc)}`)]],
      ['Receipt id', copyable(p.receiptId, 'receipt id')],
      ['Revision', num(p.revision)],
    ]),
    h('div.actions', vb, ...actions),
    replayed && h('p.hint', 'Idempotent replay of the stored assessment.'),
    out,
    h('details.ids', h('summary', 'Hashes and identifiers'), kv([
      ['Intent', `Hypothetical ACQUIRE · ${fmtUsd(a.intent.usdNotional)} · ${a.policy.id} v${a.policy.version}`],
      ['Mint', copyable(a.intent.mint, 'mint address')],
      ['Assessment id', copyable(a.assessmentId, 'assessment id')],
      ['Intent hash', copyable(a.intentHash, 'intent hash')],
      ['Policy hash', copyable(a.policy.hash, 'policy hash')],
      ['Evidence digest', copyable(a.evidence.digest, 'evidence digest')],
      ['Signature', mono(a.receipt.signature, 'break')],
    ])),
  );
}

export function renderReport(r: VerificationReport): El {
  const v = r.proceed ? 'PROCEED' : 'REFUSE';
  return h(`section.report.report-${v}`, { 'aria-label': `${r.consumer} verification` },
    label(`${r.consumer} · ${r.environment} keyset`),
    h('p.report-verdict', v, h('span.report-sub', r.proceed ? ' — would proceed (hypothetically; nothing executes)' : ' — refuses the receipt')),
    r.refusals.length > 0 && h('p.refusals', label('Refusal codes'), ...r.refusals.map((c) => tag(c, 'refusal'))),
    h('ol.checks', ...r.checks.map((c) => h(`li.check.check-${c.outcome}`, h('span.check-mark', c.outcome), h('span.check-label', c.label), h('span.check-detail', c.detail)))),
    h('p.hint', `Checked ${fmtUtc(r.checkedAt)} in this browser: WebCrypto Ed25519 over RFC 8785 JCS.`),
  );
}

function reasonsBlock(reasons: Reason[], idx: FactIndex): El {
  return h('section.block', sectionHead('01', 'Why', 'Deterministic reasons, canonical order.'),
    reasons.length
      ? h('ul.reasons', ...reasons.map((r) => h(`li.reason.sev-${r.severity}`,
          h('div.reason-head', tag(r.severity, r.severity), mono(r.code, 'reason-code')),
          h('p', r.message),
          (r.field || r.factIds.length > 0) && h('p.reason-meta', r.field && h('span.muted', `field ${r.field}`), idx.chips(r.factIds)))))
      : h('p.muted', 'No reasons: every rule passed.'));
}

const CAP_NAME = (c: string): string => c.replace(/_/g, ' ').toLowerCase();

/** Token capabilities: powers someone holds over the token, explained; administrative authority is not an allegation. */
function capabilitiesBlock(caps: CapabilityAssessment[], idx: FactIndex): El | false {
  const shown = caps.filter((c) => c.capability !== 'METADATA');
  if (shown.length === 0) return false;
  return h('section.block.capabilities', sectionHead('01b', 'Token capabilities', 'Administrative authority is not an allegation of malicious behavior.'),
    h('p.small.muted', 'A capability is a power an issuer, authority or program holds over this token. Regulated assets use many of them legitimately; the policy only stops an autonomous agent from acquiring what others can control without a human.'),
    h('ul.caps', ...shown.map((c) => h(`li.cap.disp-${c.disposition}`,
      h('div.reason-head', tag(c.disposition, c.disposition === 'ALLOW' ? 'INFO' : c.disposition), mono(CAP_NAME(c.capability), 'reason-code'), tag(c.active ? 'active' : 'inactive', c.active ? 'REVIEW' : 'INFO')),
      kv([
        ['What it enables', safeText(c.effect, 300)],
        ['Common legitimate uses', safeText(c.legitimateUses, 300)],
        ['Why it matters to an agent', safeText(c.agentRisk, 300)],
        ...(c.controller ? [['Controlled by', copyable(c.controller, 'controller address')] as [string, El]] : []),
        ['Policy basis', safeText(c.basis, 600)],
      ]),
      idx.chips(c.factIds)))));
}

const PROVIDER: Record<string, string> = { COINGECKO_REST: 'CoinGecko REST', COINGECKO_WS: 'CoinGecko WebSocket', SOLANA_RPC: 'Solana RPC', WORKERS_AI: 'AI model' };

function timelineBlock(a: Assessment): El {
  const calls = a.providerCalls;
  const start = calls.map((c) => parseRfc3339(c.at) ?? 0);
  const t0 = Math.min(...start);
  const span = Math.max(1, ...calls.map((c, i) => start[i]! + Math.max(0, c.ms) - t0));
  return h('section.block', sectionHead('02', 'Server timeline', 'Provider calls recorded by the server.'),
    kv([['Total', num(fmtDuration(a.timings.totalMs))], ['Evidence', num(fmtDuration(a.timings.collectMs))], ['AI', num(fmtDuration(a.timings.aiMs))], ['Calls', num(calls.length)]], 'kv-inline'),
    calls.length
      ? h('ol.waterfall', ...calls.map((c, i) => {
          const bar = h(`span.wf-bar.out-${c.outcome === 'OK' ? 'ok' : 'bad'}`, { 'aria-hidden': 'true' });
          bar.style.setProperty('--l', `${((start[i]! - t0) / span) * 100}%`);
          bar.style.setProperty('--w', `${Math.max(0.6, (Math.max(0, c.ms) / span) * 100)}%`);
          return h('li.wf-row',
            h('span.wf-provider', PROVIDER[c.provider] ?? safeText(c.provider, 30)),
            h('span.wf-route.mono', safeText(c.route, 120)),
            h('span.wf-track', bar),
            h('span.wf-meta.num', `+${fmtDuration(start[i]! - t0)} · ${fmtDuration(c.ms)}`),
            tag(`${c.outcome}${c.httpStatus ? ` ${c.httpStatus}` : ''}`, ok(c.outcome)));
        }))
      : h('p.muted', 'No provider calls (replay fixture or kill switch).'));
}

function agentBlock(t: AgentTrace, idx: FactIndex): El {
  const accepted = t.toolCalls.filter((c) => c.accepted).length;
  const list = (title: string, items: Child[]): Child[] => (items.length ? [h('h3', title), h('ul.plain.small', ...items)] : []);
  return h('section.block.agent', sectionHead('03', 'AI investigator', 'Read-only evidence tools and explanations only. It never decides.'),
    kv([
      ['Status', tag(t.status, ok(t.status))],
      ['Provider · model', mono(`${safeText(t.provider ?? 'none', 80)} · ${safeText(t.model ?? 'none', 120)}`, 'break')],
      ['Rounds', num(t.rounds)],
      ['Tool calls', num(`${accepted} accepted · ${t.toolCalls.length - accepted} rejected`)],
    ]),
    h('p.agent-note', safeText(t.note, 400)),
    h('h3', 'Explanation'),
    t.explanation.length
      ? h('ol.sentences', ...t.explanation.map((s) => h('li', tag(s.origin, s.origin === 'MODEL' ? 'model' : 'server'), h('span.sentence', safeText(s.text, 600)), idx.chips(s.evidenceIds))))
      : h('p.muted', 'No explanation produced.'),
    ...(t.toolCalls.length ? [h('h3', 'Tool requests'), h('ul.tools', ...t.toolCalls.map((c) => h('li',
      h('div.tool-head', mono(safeText(c.tool, 60)), tag(c.accepted ? 'ACCEPTED' : 'REJECTED', c.accepted ? 'ok' : 'REVIEW'), h('span.muted.num', `round ${c.round} · ${c.outcome}${c.ms !== null ? ` · ${fmtDuration(c.ms)}` : ''}`)),
      h('p.mono.small.break', Object.entries(c.args).map(([k, v]) => `${safeText(k, 30)}=${safeText(String(v), 60)}`).join(' ')),
      c.rejectionReason && h('p.small', `Rejected: ${safeText(c.rejectionReason, 200)}`),
      idx.chips(c.factIds))))] : []),
    ...list('Model output rejected by the server', t.rejected.map((r) => h('li', `${r.kind}: ${safeText(r.detail, 200)}`))),
    ...list('Model calls', t.modelCalls.map((m) => h('li.num', `${m.phase} ${m.ok ? 'ok' : 'failed'} · ${fmtDuration(m.ms)}${m.inputTokens !== null ? ` · ${m.inputTokens}/${m.outputTokens ?? '—'} tokens` : ''}${m.error ? ` · ${safeText(m.error, 120)}` : ''}`))),
  );
}

const GROUPS: Array<[string, string, string[]]> = [
  ['market', CG_ATTRIBUTION, ['CG_REST', 'CG_WS']],
  ['chain', 'Chain data: Solana mainnet RPC', ['SOLANA_RPC']],
  ['derived', 'Derived by SENTINEL', ['DERIVED']],
  ['replay', 'Synthetic replay fixture — not market data', ['REPLAY_FIXTURE']],
];

function evidenceBlock(a: Assessment, idx: FactIndex): El {
  const facts = a.evidence.facts;
  const market = facts.filter((f) => f.source === 'CG_REST' || f.source === 'CG_WS');
  const pools = new Map<string, string>();
  for (const f of market) if (f.pool && f.provenanceUrl && !pools.has(f.pool)) pools.set(f.pool, f.provenanceUrl);
  const drawer = h('details.drawer', h('summary', `Evidence drawer · ${facts.length} facts`, h('span.mono.muted', `digest ${shortHash(a.evidence.digest, 10)}`))) as DetailsEl;
  idx.drawer = drawer;
  for (const [key, title, sources] of GROUPS) {
    const fs = facts.filter((f) => sources.includes(f.source));
    if (fs.length) drawer.append(h(`div.fact-group.group-${key}`, h('h3', title),
      key === 'market' && h('p.small', 'Source: ', extLink(CG_API_URL, 'CoinGecko API')),
      h('ul.facts', ...fs.map((f) => factRow(f, idx)))));
  }
  if (a.metrics.length) drawer.append(h('div.fact-group', h('h3', 'Derived metrics and thresholds'), h('ul.metrics', ...a.metrics.map((m) => metricRow(m, idx)))));
  const srv = a.evidence.attribution;
  return h('section.block', sectionHead('04', 'Evidence', 'Every fact the policy read, with provenance.'),
    market.length > 0 && h('div.attribution',
      h('p', h('strong', CG_ATTRIBUTION), ' · ', extLink(CG_API_URL, 'coingecko.com/en/api')),
      pools.size > 0 && h('ul.pool-links', ...[...pools].map(([pool, url]) => h('li', extLink(url, `Pool ${pool.slice(0, 4)}…${pool.slice(-4)} on GeckoTerminal`)))),
      srv.text && h('p.small.muted', safeText(srv.text, 300), ...srv.links.slice(0, 6).flatMap((l) => [' · ', extLink(l.url, safeText(l.label, 60))]))),
    drawer);
}

function factRow(f: NormalizedFact, idx: FactIndex): El {
  const v = fmtFactValue(f.value, f.unit);
  const rows: Array<[string, Child]> = [
    ['Observed', f.observedAt ? fmtUtc(f.observedAt) : 'no provider timestamp'],
    ['Fetched', fmtUtc(f.fetchedAt)],
  ];
  if (f.slot) rows.push(['Slot', num(f.slot)]);
  rows.push(['Source', mono(`${f.source} · ${safeText(f.route, 140)}`, 'break')]);
  if (f.pool) rows.push(['Pool', copyable(f.pool, 'pool address')]);
  rows.push(['Mint', copyable(f.mint, 'mint address')]);
  if (f.provenanceUrl) rows.push(['Provenance', extLink(f.provenanceUrl, f.source === 'SOLANA_RPC' ? 'Explorer' : 'GeckoTerminal')]);
  rows.push(['Fact id', mono(f.id, 'break small')]);
  const li = h(`li.fact.status-${f.status}`, { tabindex: -1 },
    h('div.fact-head', mono(safeText(f.metric, 80), 'fact-metric'), tag(f.status, f.status === 'OK' ? 'ok' : f.status === 'MISSING' || f.status === 'STALE' ? 'REVIEW' : 'BLOCK')),
    h('p.fact-value', v.address ? copyable(v.address, `${f.metric} address`) : h('span.num.break', v.text)),
    kv(rows, 'kv-fact'),
    f.limitations.length > 0 && h('ul.limits.small', ...f.limitations.slice(0, 10).map((l) => h('li', safeText(l, 300)))));
  idx.rows.set(f.id, li);
  return li;
}

function metricRow(m: DerivedMetric, idx: FactIndex): El {
  return h(`li.metric.metric-${m.status}`,
    h('div.fact-head', h('strong', safeText(m.label, 120)), tag(m.status, m.status === 'OK' ? 'ok' : m.status === 'VIOLATION' ? 'BLOCK' : 'REVIEW')),
    h('p.metric-value.num', m.value === null ? 'unavailable' : `${m.approximate ? '≈ ' : ''}${m.value}`),
    kv([
      ['Formula', mono(safeText(m.formula, 300), 'break')],
      ['Rule', m.threshold === null ? 'informational' : m.comparator ? `violates when value ${m.comparator} ${m.threshold}` : `threshold ${m.threshold}`],
      ['Inputs', m.inputs.length ? idx.chips(m.inputs) : 'none'],
    ]));
}
