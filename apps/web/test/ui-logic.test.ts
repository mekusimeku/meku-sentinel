/** Environment: unit (Node). Formatting, validation, guards, routing, badge and server-clock logic. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fixedClock } from '@sentinel/contracts';
import { ServerClock } from '../src/clock';
import { fmtCountdown, fmtDuration, fmtFactValue, fmtUsd, groupDecimal, safeText, validateMint, validateUsd } from '../src/format';
import { GuardError, readAssessment, readHealth, readReceipt, readWatchEvent } from '../src/guards';
import { HOSTILE_NAME, event, health, makeAssessment, makeWorld } from '../../../tests/ui/fixtures/factory';

describe('USD and mint validation (mirrors the API contract)', () => {
  it('accepts exact decimals and rejects everything else', () => {
    for (const ok of ['250', '0.5', '0.000001', '999999999999.999999', '1.10']) expect(validateUsd(ok).ok, ok).toBe(true);
    for (const bad of ['', '0', '0.0', '-1', '1e3', '01', '1,000', '1.', '.5', '1.1234567', '1000000000000', 'NaN', 'Infinity', '0x10', '１']) expect(validateUsd(bad).ok, bad).toBe(false);
  });
  it('accepts only canonical base58 32-byte addresses', () => {
    expect(validateMint('So11111111111111111111111111111111111111112').ok).toBe(true);
    for (const bad of ['', 'SOL', 'So1111111111111111111111111111111111111111O', '0x' + 'a'.repeat(40), 'So11111111111111111111111111111111111111112 extra']) expect(validateMint(bad).ok, bad).toBe(false);
  });
});

describe('formatting never uses floats for money', () => {
  it('groups decimal strings exactly', () => {
    expect(groupDecimal('1843250.125')).toBe('1 843 250.125');
    expect(groupDecimal('999999999123456789')).toBe('999 999 999 123 456 789');
    expect(fmtUsd('0.000123456789')).toBe('$0.000123456789');
    expect(fmtFactValue({ type: 'decimal', value: '123456789012345678901234567890.000000000000000001' }, 'USD').text).toBe('$123 456 789 012 345 678 901 234 567 890.000000000000000001');
  });
  it('formats durations and countdowns', () => {
    expect(fmtDuration(850)).toBe('850 ms');
    expect(fmtDuration(4249)).toBe('4.2 s');
    expect(fmtDuration(185_000)).toBe('3 min 05 s');
    expect(fmtCountdown(61_999)).toBe('01:01');
    expect(fmtCountdown(-5)).toBe('00:00');
    expect(fmtCountdown(3_723_000)).toBe('1:02:03');
  });
  it('neutralises control and bidi characters in hostile text and bounds length', () => {
    expect(safeText('a‮b\u0000c')).toBe('a�b�c');
    expect(safeText('x'.repeat(500), 10)).toBe(`${'x'.repeat(10)}…`);
    expect(fmtFactValue({ type: 'text', value: HOSTILE_NAME }, 'NONE').text).toContain('<script>');
  });
});

describe('guards', () => {
  it('accepts fixture documents and rejects malformed ones', async () => {
    const w = await makeWorld();
    const a = await makeAssessment(w, { decision: 'REVIEW' });
    expect(readAssessment(structuredClone(a)).decision).toBe('REVIEW');
    expect(() => readAssessment({ ...a, decision: 'SAFE' })).toThrow(GuardError);
    expect(() => readAssessment({ ...a, reasons: [{ ...a.reasons[0], message: 42 }] })).toThrow(GuardError);
    expect(() => readAssessment({ ...a, evidence: { ...a.evidence, facts: 'x' } })).toThrow(GuardError);
    expect(() => readAssessment({ ...a, schemaVersion: 2 })).toThrow(GuardError);
    expect(() => readReceipt({ ...a.receipt, extra: 1 })).toThrow(GuardError);
    expect(() => readReceipt({ ...a.receipt, payload: { ...a.receipt.payload, issuer: 'http://insecure.example' } })).toThrow(GuardError);
    expect(readHealth(health(w)).status).toBe('ok');
    expect(() => readHealth(health(w, { liveEnabled: 'yes' }))).toThrow(GuardError);
    expect(readWatchEvent(event(w, 'wch_x', 3, 'NO_CHANGE', { decision: 'ALLOW' })).seq).toBe(3);
    expect(() => readWatchEvent({ ...event(w, 'w', 1, 'NO_CHANGE'), type: 'HACKED' })).toThrow(GuardError);
    expect(() => readWatchEvent({ ...event(w, 'w', 1, 'NO_CHANGE'), data: { nested: { a: 1 } } })).toThrow(GuardError);
  });
});

describe('ServerClock', () => {
  it('estimates the server offset from the tightest sample (Date header and RFC 3339)', () => {
    const local = fixedClock(1_000_000);
    const c = new ServerClock(local);
    expect(c.synced).toBe(false);
    c.observeDateHeader(new Date(1_060_000).toUTCString(), 999_800, 1_000_000);
    expect(c.synced).toBe(true);
    expect(Math.abs(c.now() - 1_060_600)).toBeLessThanOrEqual(1);
    c.observeRfc3339('1970-01-01T00:17:41.000Z', 999_990, 1_000_000); // tighter sample wins
    expect(c.now()).toBe(1_061_006); // 1_061_000 + 0.5 ms precision midpoint - RTT midpoint 999_995
    c.observeRfc3339('1970-01-01T00:30:00.000Z', 900_000, 1_000_000); // looser sample ignored
    expect(c.now()).toBe(1_061_006); // 1_061_000 + 0.5 ms precision midpoint - RTT midpoint 999_995
  });
});

/** WCAG 2.x relative luminance contrast, computed from the actual :root palette in app.css. */
function lum(hex: string): number {
  const c = hex.replace('#', '');
  const v = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * v[0]! + 0.7152 * v[1]! + 0.0722 * v[2]!;
}
const contrast = (a: string, b: string): number => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };

describe('palette contrast (WCAG AA)', () => {
  const css = readFileSync(new URL('../src/app.css', import.meta.url), 'utf8');
  const v = (name: string): string => new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(css)![1]!;
  it('text pairs meet 4.5:1 and the focus ring meets 3:1', () => {
    const white = '#ffffff';
    expect(contrast(v('ink'), white)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v('ink2'), white)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v('ink3'), white)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v('ink3'), v('wash'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v('or-ink'), white)).toBeGreaterThanOrEqual(4.5); // small orange text
    expect(contrast(v('ink'), v('or'))).toBeGreaterThanOrEqual(4.5); // charcoal text on orange (REVIEW card, buttons)
    expect(contrast(v('ink'), v('or-wash'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast('#c9c9cf', v('ink'))).toBeGreaterThanOrEqual(4.5); // muted text on BLOCK card
    expect(contrast(v('or'), white)).toBeGreaterThanOrEqual(3); // focus ring / large text only
    expect(contrast(v('or'), white)).toBeLessThan(4.5); // documents why small text never uses #FF6000
  });
  it('every decision card keeps its text readable and a focus ring of at least 3:1 against its own surface', () => {
    const white = '#ffffff';
    // Text on each decision surface: ALLOW (white), REVIEW (orange), BLOCK (charcoal).
    expect(contrast(v('ink'), white)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v('ink'), v('or'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(white, v('ink'))).toBeGreaterThanOrEqual(4.5);
    // Focus ring: orange on white and on charcoal; charcoal on orange and orange-wash surfaces.
    expect(contrast(v('or'), white)).toBeGreaterThanOrEqual(3); // ALLOW card, page
    expect(contrast(v('or'), v('ink'))).toBeGreaterThanOrEqual(3); // BLOCK card
    expect(contrast(v('or'), v('or'))).toBeLessThan(3); // why REVIEW needs the override (probe P3: 1:1)
    expect(contrast(v('or'), v('or-wash'))).toBeLessThan(3); // and why orange-wash surfaces do too
    expect(contrast(v('ink'), v('or'))).toBeGreaterThanOrEqual(3); // REVIEW card
    expect(contrast(v('ink'), v('or-wash'))).toBeGreaterThanOrEqual(3); // confirm / warning notices
    const rule = /:is\(([^)]*)\) :focus-visible \{ outline-color: var\(--ink\); \}/.exec(css);
    expect(rule, 'charcoal focus-ring override').not.toBeNull();
    for (const surface of ['.decision-REVIEW', '.badge-DEGRADED', '.confirm', '.notice-warn']) expect(rule![1]).toContain(surface);
  });
});

describe('published repository links in index.html', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  it('removes all stale "publication pending" text and links to the public GitHub repository', () => {
    expect(html.toLowerCase()).not.toContain('publication pending');
    expect(html).toContain('<a href="https://github.com/mekusimeku/meku-sentinel" rel="noopener noreferrer external" target="_blank">github.com/mekusimeku/meku-sentinel</a>');
    expect(html).toContain('https://github.com/mekusimeku/meku-sentinel#readme');
    expect(html).toContain('Demo video: not yet published.');
  });
});
