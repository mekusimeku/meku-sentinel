/**
 * Environment: unit (Node WebCrypto). Response binding (bind.ts), local verifier pins (context.ts),
 * per-type fact values, per-purpose link allowlists, invisible-character neutralisation and the
 * per-tab watch memory. All data is synthetic (tests/ui/fixtures).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { fixedClock, intentHash, toRfc3339, type Assessment } from '@sentinel/contracts';
import { ApiFailure } from '../src/api';
import { bindAssessment, bindCurrentReceipt, bindWatch, normalize } from '../src/bind';
import { PIN, WatchMemory, consumerPins } from '../src/context';
import { LINK_RULES, hostLabel, safeExternalUrl } from '../src/dom';
import { fmtFactValue, safeText } from '../src/format';
import { factValueOk, readAssessment } from '../src/guards';
import { verifyReceiptInBrowser } from '../src/verify';
import { POLICY, intentFor, keyset, makeAssessment, makeWorld, receiptFor, sign, statusFor, watchFor, type World } from '../../../tests/ui/fixtures/factory';

let w: World;
beforeAll(async () => {
  w = await makeWorld(Date.parse('2026-12-02T12:00:00.000Z'));
});

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ApiFailure);
    return `${(e as ApiFailure).code}: ${(e as ApiFailure).message}`;
  }
  throw new Error('expected a refusal');
}

describe('bindAssessment: the page binds what it submitted, never the server echo', () => {
  it('accepts a consistent live assessment for the submitted intent (canonical decimal)', async () => {
    const a = await makeAssessment(w, { decision: 'ALLOW' });
    await expect(bindAssessment(a, { intent: intentFor(w.mints[0]!, '250.000'), env: 'live' })).resolves.toBe(a);
  });

  it('refuses a receipt about another mint even when the server echoes that mint consistently (probe P2)', async () => {
    const other = await makeAssessment(w, { decision: 'ALLOW', mint: w.mints[1] });
    const msg = await refusal(bindAssessment(other, { intent: normalize(intentFor(w.mints[0]!)), env: 'live' }));
    expect(msg).toMatch(/^INVALID_RESPONSE: INTENT_MISMATCH/);
    expect(await refusal(bindAssessment(await makeAssessment(w, { decision: 'ALLOW', usd: '251' }), { intent: intentFor(w.mints[0]!), env: 'live' }))).toMatch(/INTENT_MISMATCH/);
  });

  it('refuses a replay assessment on a live screen and a live one in the Lab (probe P8)', async () => {
    const replay = await makeAssessment(w, { decision: 'ALLOW', env: 'replay' });
    expect(await refusal(bindAssessment(replay, { intent: intentFor(w.mints[0]!), env: 'live' }))).toMatch(/ENVIRONMENT_MISMATCH/);
    const live = await makeAssessment(w, { decision: 'ALLOW' });
    expect(await refusal(bindAssessment(live, { intent: intentFor(w.mints[0]!), env: 'replay' }))).toMatch(/ENVIRONMENT_MISMATCH/);
    // A relabelled body around a replay receipt is still refused: the signed payload decides.
    expect(await refusal(bindAssessment({ ...replay, environment: 'live' }, { intent: intentFor(w.mints[0]!), env: 'live' }))).toMatch(/ENVIRONMENT_MISMATCH/);
  });

  it('refuses an unsigned decision that disagrees with the signed receipt (probe P1)', async () => {
    const review = await makeAssessment(w, { decision: 'REVIEW' });
    const forged: Assessment = { ...review, decision: 'ALLOW', reasons: [] };
    expect(readAssessment(structuredClone(forged)).decision).toBe('ALLOW'); // shape alone cannot catch it
    expect(await refusal(bindAssessment(forged, { intent: intentFor(w.mints[0]!), env: 'live' }))).toMatch(/DECISION_MISMATCH.*signed receipt says REVIEW/);
  });

  it('refuses intent hash, policy hash, evidence digest and revision that disagree with the receipt', async () => {
    const a = await makeAssessment(w, { decision: 'ALLOW' });
    const want = { intent: intentFor(w.mints[0]!), env: 'live' as const };
    for (const bad of [
      { ...a, intentHash: 'f'.repeat(64) },
      { ...a, intent: { ...a.intent, mint: w.mints[1]! } },
      { ...a, policy: { ...a.policy, hash: 'e'.repeat(64) } },
      { ...a, evidence: { ...a.evidence, digest: 'd'.repeat(64) } },
      { ...a, subject: { ...a.subject, revision: 7 } },
    ]) await refusal(bindAssessment(bad, want));
  });

  it('bindWatch refuses a watch for another intent or environment', async () => {
    const a = await makeAssessment(w, { decision: 'REVIEW' });
    const want = { intent: intentFor(w.mints[0]!), env: 'live' as const };
    await expect(bindWatch({ watch: watchFor(w, a), assessment: a }, want)).resolves.toBeTruthy();
    const b = await makeAssessment(w, { decision: 'REVIEW', mint: w.mints[1] });
    expect(await refusal(bindWatch({ watch: watchFor(w, b), assessment: b }, want))).toMatch(/INTENT_MISMATCH/);
    expect(await refusal(bindWatch({ watch: { ...watchFor(w, a), intentHash: '0'.repeat(64) }, assessment: a }, want))).toMatch(/INTENT_MISMATCH/);
    expect(await refusal(bindWatch({ watch: { ...watchFor(w, a), environment: 'replay' }, assessment: a }, want))).toMatch(/ENVIRONMENT_MISMATCH/);
  });
});

describe('bindCurrentReceipt: the Watch grid shows only a signed decision bound to this tab and screen (probe D)', () => {
  it('shows the signed decision of the receipt the watch names, for the submitted intent on the live screen', async () => {
    const a = await makeAssessment(w, { decision: 'REVIEW' });
    const want = { intentHash: await intentHash(intentFor(w.mints[0]!)), env: 'live' as const };
    expect(bindCurrentReceipt(watchFor(w, a), a.receipt, want)).toEqual({ state: 'VALID', decision: 'REVIEW' });
  });

  it('is INVALID when the unsigned currentDecision disagrees with the signed receipt', async () => {
    const a = await makeAssessment(w, { decision: 'REVIEW' });
    const want = { intentHash: await intentHash(intentFor(w.mints[0]!)), env: 'live' as const };
    const b = bindCurrentReceipt(watchFor(w, a, { currentDecision: 'ALLOW' }), a.receipt, want);
    expect(b).toMatchObject({ state: 'INVALID', code: 'DECISION_MISMATCH' });
    expect(JSON.stringify(b)).toContain('signed receipt says REVIEW');
  });

  it('is INVALID for another intent, a replay receipt, or a receipt the watch does not name', async () => {
    const want = { intentHash: await intentHash(intentFor(w.mints[0]!)), env: 'live' as const };
    const other = await makeAssessment(w, { decision: 'ALLOW', mint: w.mints[1] });
    expect(bindCurrentReceipt(watchFor(w, other), other.receipt, want)).toMatchObject({ state: 'INVALID', code: 'INTENT_MISMATCH' });
    const replay = await makeAssessment(w, { decision: 'ALLOW', env: 'replay' });
    expect(bindCurrentReceipt(watchFor(w, replay), replay.receipt, want)).toMatchObject({ state: 'INVALID', code: 'ENVIRONMENT_MISMATCH' });
    expect(bindCurrentReceipt(watchFor(w, replay), replay.receipt, { ...want, intentHash: null })).toMatchObject({ state: 'INVALID', code: 'ENVIRONMENT_MISMATCH' });
    const a = await makeAssessment(w, { decision: 'ALLOW' });
    expect(bindCurrentReceipt(watchFor(w, a, { currentReceiptId: 'rcp_some_other_receipt_01' }), a.receipt, want)).toMatchObject({ state: 'INVALID', code: 'RECEIPT_MISMATCH' });
  });

  it('is UNBOUND (decision not shown) when this tab submitted no intent for the watch', async () => {
    const a = await makeAssessment(w, { decision: 'ALLOW' });
    expect(bindCurrentReceipt(watchFor(w, a), a.receipt, { intentHash: null, env: 'live' })).toMatchObject({ state: 'UNBOUND' });
  });
});

describe('consumerPins: local trust anchors the server cannot loosen', () => {
  const pol = { config: POLICY, hash: '' };
  beforeAll(() => {
    pol.hash = w.policyHash;
  });

  it('uses the published policy only when its hash recomputes locally', async () => {
    expect((await consumerPins('http://127.0.0.1:1', 'live', pol)).expectedPolicyHash).toBe(w.policyHash);
    const tampered = await consumerPins('http://127.0.0.1:1', 'live', { config: { ...POLICY, receiptTtlSec: 1_000_000_000 }, hash: w.policyHash });
    expect(tampered).toMatchObject({ expectedPolicyHash: null, maxTtlSec: null });
    expect((await consumerPins('http://127.0.0.1:1', 'live', null)).expectedPolicyHash).toBeNull();
  });

  it('the real published policy (as served over JSON) recomputes to the server hash, within the local clamps', async () => {
    const { DEMO_CONSERVATIVE_V1 } = await import('@sentinel/policy');
    const { policyHash } = await import('@sentinel/contracts');
    const served = { config: JSON.parse(JSON.stringify(DEMO_CONSERVATIVE_V1)), hash: await policyHash(DEMO_CONSERVATIVE_V1) };
    const p = await consumerPins('https://sentinel.example', 'live', served);
    expect(p.expectedPolicyHash).toBe(served.hash);
    expect(p.maxTtlSec).toBe(DEMO_CONSERVATIVE_V1.receiptTtlSec); // 30 s today, under the 900 s pin
    expect(p.maxClockSkewSec).toBe(DEMO_CONSERVATIVE_V1.maxClockSkewSec);
  });

  it('clamps TTL and clock skew to local maxima even for a correctly hashed policy', async () => {
    const loose = { ...POLICY, receiptTtlSec: 1_000_000_000, maxClockSkewSec: 3600 };
    const { sha256Hex, canonicalize } = await import('@sentinel/contracts');
    const p = await consumerPins('http://127.0.0.1:1', 'live', { config: loose, hash: await sha256Hex(canonicalize(loose)) });
    expect(p).toMatchObject({ maxTtlSec: PIN.maxTtlSec, maxClockSkewSec: PIN.maxClockSkewSec });
    expect(await consumerPins('http://127.0.0.1:1', 'live', pol)).toMatchObject({ maxTtlSec: POLICY.receiptTtlSec, maxClockSkewSec: POLICY.maxClockSkewSec });
  });

  it('pins the audience always and the issuer to this origin over https', async () => {
    expect(await consumerPins('https://sentinel.example', 'live', pol)).toMatchObject({ expectedIssuer: 'https://sentinel.example', expectedAudience: PIN.audience });
    expect((await consumerPins('https://sentinel.example', 'replay', pol)).expectedIssuer).toBe('https://sentinel.example/replay');
    expect((await consumerPins('http://127.0.0.1:8787', 'live', pol)).expectedIssuer).toBeNull();
  });

  it('a pinned audience refuses a receipt for another audience; the https issuer pin refuses another issuer', async () => {
    const r = await receiptFor(w, { decision: 'ALLOW', env: 'live', intent: intentFor(w.mints[0]!) });
    const base = {
      consumer: 'live', environment: 'live' as const, keysetUrl: '/.well-known/sentinel-keys.json', statusUrl: (id: string) => `/api/v1/receipts/${id}/status`,
      expectedIntent: intentFor(w.mints[0]!), requireAllow: true, clock: fixedClock(w.now),
      fetch: async (url: string) => new Response(JSON.stringify(url.includes('keys') ? keyset(w.live, w.now) : statusFor(r, w.now)), { status: 200 }),
    };
    const ok = await verifyReceiptInBrowser(r, { ...base, ...(await consumerPins('https://sentinel.example', 'live', pol)) });
    expect(ok.refusals).toEqual([]);
    const other = await sign({ ...r.payload, audience: 'someone-else' }, w.live);
    const aud = await verifyReceiptInBrowser(other, { ...base, ...(await consumerPins('https://sentinel.example', 'live', pol)) });
    expect(aud.refusals).toEqual(['WRONG_AUDIENCE']);
    const iss = await verifyReceiptInBrowser(r, { ...base, ...(await consumerPins('https://evil.example', 'live', pol)) });
    expect(iss.refusals).toContain('WRONG_ISSUER');
  });

  it('report details quoting receipt strings neutralise bidi and invisible characters', async () => {
    const r = await sign({ ...(await receiptFor(w, { decision: 'ALLOW', env: 'live', intent: intentFor(w.mints[0]!) })).payload, issuer: 'https://sentinel.example‮/moc.live', audience: 'aud​ience' }, w.live);
    const rep = await verifyReceiptInBrowser(r, {
      consumer: 'live', environment: 'live', keysetUrl: '/k', statusUrl: () => '/s', expectedIssuer: null, expectedAudience: PIN.audience,
      expectedPolicyHash: w.policyHash, expectedIntent: intentFor(w.mints[0]!), maxTtlSec: 120, maxClockSkewSec: 5, requireAllow: true, clock: fixedClock(w.now),
      fetch: async (url: string) => new Response(JSON.stringify(url === '/k' ? keyset(w.live, w.now) : statusFor(r, w.now)), { status: 200 }),
    });
    expect(rep.refusals).toEqual(expect.arrayContaining(['WRONG_ISSUER', 'WRONG_AUDIENCE']));
    const text = rep.checks.map((c) => c.detail).join('\n');
    expect(text).not.toMatch(/[‮​]/);
    expect(text).toContain('�');
  });
});

describe('fact values are validated per type and degrade one row only (probe P5)', () => {
  it('accepts every well-formed type', () => {
    for (const v of [
      { type: 'decimal', value: '1843250.125' }, { type: 'decimal', value: '-0.015' }, { type: 'u64', value: '18446744073709551615' }, { type: 'integer', value: 6 },
      { type: 'address', value: null }, { type: 'address', value: 'So11111111111111111111111111111111111111112' }, { type: 'boolean', value: false },
      { type: 'enum', value: 'SPL_TOKEN' }, { type: 'timestamp', value: '2026-12-02T12:00:00.000Z' }, { type: 'text', value: 'Fixture' },
      { type: 'extensions', value: [{ type: 3, name: 'MintCloseAuthority', known: true, detail: { authority: null } }] },
    ]) expect(factValueOk(v), JSON.stringify(v)).toBe(true);
  });
  it('rejects malformed values and unknown types', () => {
    for (const v of [
      { type: 'extensions', value: 'oops' }, { type: 'decimal', value: '1e9' }, { type: 'decimal', value: 12 }, { type: 'u64', value: '-1' }, { type: 'integer', value: 1.5 },
      { type: 'address', value: 'not-an-address' }, { type: 'boolean', value: 'true' }, { type: 'timestamp', value: 'yesterday' }, { type: 'mystery', value: 1 },
      { type: 'text' }, { type: 'text', value: 'x', extra: 1 }, 'text', null,
    ]) expect(factValueOk(v), JSON.stringify(v)).toBe(false);
  });
  it('formats a malformed value as an inert placeholder instead of throwing', () => {
    expect(fmtFactValue({ type: 'extensions', value: 'oops' } as never, 'NONE').text).toBe('unrenderable value (malformed extensions)');
    expect(fmtFactValue({ type: 'u‮evil', value: 1 } as never, 'NONE').text).toContain('�');
  });
});

describe('per-purpose link allowlists (host and path must fit the label)', () => {
  const pool = 'https://www.geckoterminal.com/solana/pools/So11111111111111111111111111111111111111112';
  it('binds each purpose to its destinations', () => {
    expect(safeExternalUrl(pool, 'pool')?.hostname).toBe('www.geckoterminal.com');
    expect(safeExternalUrl(pool.replace('pools', 'tokens'), 'pool')).toBeNull();
    expect(safeExternalUrl(pool.replace('pools', 'tokens'), 'market')).not.toBeNull();
    expect(safeExternalUrl('https://github.com/attacker/x', 'market')).toBeNull();
    expect(safeExternalUrl('https://github.com/attacker/x', 'attribution')).toBeNull();
    expect(safeExternalUrl('https://www.coingecko.com/en/api', 'pool')).toBeNull();
    expect(safeExternalUrl('https://explorer.solana.com/address/So11111111111111111111111111111111111111112', 'chain')).not.toBeNull();
    expect(safeExternalUrl('https://explorer.solana.com/address/So11111111111111111111111111111111111111112', 'market')).toBeNull();
    expect(safeExternalUrl('https://www.coingecko.com/en/api?utm_source=meku-sentinel&utm_medium=referral', 'attribution')).not.toBeNull();
    expect(safeExternalUrl('https://www.geckoterminal.com?utm_source=meku-sentinel&utm_medium=referral', 'attribution')).not.toBeNull();
    for (const bad of ['javascript:alert(1)', 'http://www.coingecko.com/en/api', 'https://user@www.coingecko.com/', 'https://www.coingecko.com:8443/', 'https://www.coingecko.com/#x', 'https://coingecko.com.evil.example/']) {
      for (const kind of Object.keys(LINK_RULES) as Array<keyof typeof LINK_RULES>) expect(safeExternalUrl(bad, kind), `${kind} ${bad}`).toBeNull();
    }
    expect(safeExternalUrl(`${pool}?ref=x`, 'pool')).toBeNull();
  });
  it('derives the visible label from the validated host', () => {
    expect(hostLabel('www.geckoterminal.com')).toBe('GeckoTerminal');
    expect(hostLabel('explorer.solana.com')).toBe('Solana Explorer');
    expect(hostLabel('www.coingecko.com')).toBe('CoinGecko');
  });
});

describe('safeText neutralises every bidi and invisible character class', () => {
  it('replaces controls, bidi overrides/isolates, zero-width, separators, BOM, variation selectors and tags', () => {
    const nasty = ['\u0000', '\u0085', '­', '͏', '؜', 'ᅟ', '឴', '᠎', '​', '‏', ' ', ' ', '‪', '‮', '⁠', '⁤', '⁦', '⁩', 'ㅤ', '️', '﻿', 'ﾠ', '￹', '\u{e0041}', '\u{e0100}'];
    for (const c of nasty) expect(safeText(`a${c}b`), JSON.stringify(c)).toBe('a�b');
    expect(safeText('Plain ASCII, ümlaut, 日本語 and emoji 🙂 stay.')).toBe('Plain ASCII, ümlaut, 日本語 and emoji 🙂 stay.');
  });

  it('replaces EVERY code point of categories Cc, Cf, Zl and Zp, every lone surrogate, and the listed fillers and variation selectors', () => {
    const byProperty = /^[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]$/u;
    const explicit: Array<[number, number]> = [
      [0x034f, 0x034f], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x2060, 0x206f], [0x3164, 0x3164],
      [0xfe00, 0xfe0f], [0xffa0, 0xffa0], [0xfff9, 0xfffb], [0xe0000, 0xe007f], [0xe0100, 0xe01ef],
    ];
    const missed: string[] = [];
    const scanned = { property: 0, surrogate: 0, explicit: 0 };
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      const c = String.fromCodePoint(cp);
      if (cp >= 0xd800 && cp <= 0xdfff) scanned.surrogate++;
      else if (byProperty.test(c)) scanned.property++;
      else if (explicit.some(([lo, hi]) => cp >= lo && cp <= hi)) scanned.explicit++;
      else continue;
      if (safeText(`a${c}b`, 10) !== 'a\ufffdb') missed.push(cp.toString(16));
    }
    expect(missed).toEqual([]);
    // Every Cc/Cf/Zl/Zp code point this engine's Unicode tables know (237 in Unicode 15.1), all 2048 surrogates, and the other listed characters.
    expect(scanned.property).toBeGreaterThanOrEqual(237);
    expect(scanned.surrogate).toBe(2048);
    expect(scanned.explicit).toBeGreaterThan(250);
    // The ones the previous character list missed (musical, shorthand, Egyptian, Arabic/Syriac/Kaithi format controls).
    for (const cp of [0x1d173, 0x1d17a, 0x1bca0, 0x1bca3, 0x13430, 0x1343f, 0x0600, 0x0605, 0x06dd, 0x070f, 0x0890, 0x0891, 0x08e2, 0x110bd, 0x110cd]) {
      expect(safeText(String.fromCodePoint(cp)), cp.toString(16)).toBe('\ufffd');
    }
    // Visible text, including ordinary spaces and astral letters, is left alone.
    for (const keep of [' ', '\u00a0', '\u3000', 'A', '٣', '𝔸', '🙂', '\u{1d15e}']) expect(safeText(keep)).toBe(keep);
  });
  it('replaces every Default_Ignorable_Code_Point (assigned or not; browsers draw them at zero width)', () => {
    const di = /^\p{Default_Ignorable_Code_Point}$/u;
    const missed: string[] = [];
    let n = 0;
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      if (!di.test(c)) continue;
      n++;
      if (safeText(`a${c}b`, 10) !== 'a\ufffdb') missed.push(cp.toString(16));
    }
    expect(missed).toEqual([]);
    expect(n).toBeGreaterThan(4000); // includes U+FFF0-FFF8, U+E0080-E00FF and U+E01F0-E0FFF, which the verifier found unreplaced
    for (const cp of [0xfff0, 0xfff8, 0xe0080, 0xe00ff, 0xe01f0, 0xe0fff]) expect(safeText(String.fromCodePoint(cp)), cp.toString(16)).toBe('\ufffd');
  });
});

describe('WatchMemory keeps the submitted intent per watch for this tab only', () => {
  it('persists validated intents to the tab storage and ignores tampered entries', async () => {
    const data = new Map<string, string>();
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
    const a = await makeAssessment(w, { decision: 'ALLOW' });
    new WatchMemory(store).remember('wch_live_fixture0000001', normalize(intentFor(w.mints[0]!, '250.50')), a);
    const again = new WatchMemory(store);
    expect(again.intent('wch_live_fixture0000001')).toEqual({ chain: 'solana', mint: w.mints[0], side: 'ACQUIRE', usdNotional: '250.5', policyId: 'demo-conservative-v1' });
    expect(again.assessments.size).toBe(0); // assessments are memory-only
    data.set('sentinel.watchIntents.v1', JSON.stringify({ wch_bad_entry_0001: { mint: 'nope', usd: '1' }, 'bad id': { mint: w.mints[0], usd: '1' }, wch_good_entry_001: { mint: w.mints[1], usd: '1e3' } }));
    expect(new WatchMemory(store).intent('wch_bad_entry_0001')).toBeNull();
    expect(new WatchMemory(store).intent('wch_good_entry_001')).toBeNull();
    data.set('sentinel.watchIntents.v1', '{not json');
    expect(new WatchMemory(store).intent('wch_live_fixture0000001')).toBeNull();
    expect(toRfc3339(w.now)).toBe('2026-12-02T12:00:00.000Z');
  });
});
