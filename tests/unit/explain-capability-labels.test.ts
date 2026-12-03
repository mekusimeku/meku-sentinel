/**
 * Environment: unit (pure; no network). The EXPLAIN input names the capabilities that triggered a decision as server
 * labels (final review TOKEN2022-3). Model prose may not contain allegation wording, so a server label that reads as an
 * allegation ("provider honeypot flag") would make the model lose the sentence that echoes it. This test takes every
 * capability name and class the real policy kernel can emit (every known extension type, an unknown one, mint and
 * freeze authority, the provider honeypot flag), passes them through the real EXPLAIN input builder, and checks that a
 * model sentence echoing each label passes the real prose rules. Reason descriptions are checked word by word for the
 * same vocabulary.
 */
import { describe, expect, it } from 'vitest';
import { REASON_CODES, type PolicyResult } from '@sentinel/contracts';
import { buildExplainUser, checkProse } from '@sentinel/agent';
import { DEMO_CONSERVATIVE_V1, EXTENSION_NAMES, assessCapabilities, issuerContextView, type ValidatedExtension } from '@sentinel/policy';
import { INTENT, makeResult } from '../../packages/agent/test/fixtures';

const AUTHORITY = 'So11111111111111111111111111111111111111112';
const FACT = 'ev:chain.mint_account';

function everyCapability() {
  const types = [...Object.keys(EXTENSION_NAMES).map(Number), 999];
  const extensions: ValidatedExtension[] = types.map((type) => ({ type, detail: {} }));
  const issuer = issuerContextView({ status: 'OK', value: { listedOnCoinGecko: false, gtVerified: false, honeypot: 'yes' }, factIds: ['ev:market.issuer_context'] });
  return assessCapabilities(extensions, AUTHORITY, AUTHORITY, DEMO_CONSERVATIVE_V1, issuer, [FACT]).capabilities;
}

function explainCapabilities(): Array<{ name: string; class: string }> {
  const result: PolicyResult = { ...makeResult('BLOCK'), capabilities: everyCapability().map((c) => ({ ...c, disposition: 'BLOCK' as const })) };
  return JSON.parse(buildExplainUser({ intent: INTENT, result, facts: [] })).capabilities;
}

describe('EXPLAIN capability labels never read as allegation wording', () => {
  it('covers every capability the kernel emits, the provider honeypot flag included', () => {
    const names = new Set(everyCapability().map((c) => c.capability));
    for (const n of ['PROVIDER_HONEYPOT_FLAG', 'PERMANENT_DELEGATE', 'TRANSFER_HOOK', 'TRANSFER_FEE', 'MINT_AUTHORITY', 'FREEZE_AUTHORITY', 'METADATA', 'UNKNOWN_EXTENSION']) {
      expect(names.has(n), n).toBe(true);
    }
    expect(explainCapabilities().length).toBe(Math.min(16, everyCapability().length));
  });

  it('the provider honeypot flag is labelled as provider-reported transfer restrictions', () => {
    const result: PolicyResult = { ...makeResult('BLOCK'), capabilities: everyCapability().filter((c) => c.capability === 'PROVIDER_HONEYPOT_FLAG') };
    const caps = JSON.parse(buildExplainUser({ intent: INTENT, result, facts: [] })).capabilities;
    expect(caps).toEqual([{ name: 'provider reported transfer restrictions', class: 'provider security flag', disposition: 'BLOCK', active: true, evidence_ids: [] }]);
  });

  it('a model sentence that echoes any capability name or class passes the prose rules', () => {
    const all = everyCapability().map((c) => ({ ...c, disposition: 'BLOCK' as const }));
    // buildExplainUser keeps at most 16 entries: check every capability in windows of 16.
    for (let i = 0; i < all.length; i += 16) {
      const result: PolicyResult = { ...makeResult('BLOCK'), capabilities: all.slice(i, i + 16) };
      for (const c of JSON.parse(buildExplainUser({ intent: INTENT, result, facts: [] })).capabilities as Array<{ name: string; class: string }>) {
        const sentence = `The ${c.name} in the class ${c.class} drives the BLOCK.`;
        expect(checkProse(sentence, 'BLOCK', 240), sentence).toMatchObject({ ok: true });
      }
    }
  });

  it('no reason description sent to the model contains allegation wording', () => {
    const result: PolicyResult = { ...makeResult('BLOCK'), reasons: REASON_CODES.map((code) => ({ code, severity: 'REVIEW' as const, field: null, message: 'm', factIds: [] })) };
    const reasons = JSON.parse(buildExplainUser({ intent: INTENT, result, facts: [] })).reasons as Array<{ meaning: string }>;
    expect(reasons.length).toBe(REASON_CODES.length);
    for (const { meaning } of reasons) {
      for (const word of meaning.split(/[^A-Za-z-]+/).filter((w) => w.length > 0)) {
        const r = checkProse(word, null, 240);
        expect(r.ok === false && /allegation/.test(r.detail), `${word} in "${meaning}"`).toBe(false);
      }
    }
  });
});
