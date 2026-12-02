/**
 * Verification matrix, family `receipt_mutation` (50 cases). Environment: fixture — in-process fake SENTINEL public
 * endpoints, genuinely signed Ed25519 receipts (real WebCrypto), fixed injected clock, synthetic data, no network.
 *
 * For each case: issue a genuine live ALLOW receipt with revision = parameters.revision (positive control must
 * PROCEED), mutate the field named by `variant` WITHOUT re-signing, then require the independent verifier to refuse:
 *   1. against an honest server (keyset + CURRENT status of the ORIGINAL receipt), `parameters.attempts` times,
 *      after advancing the clock by `parameters.delayMs`;
 *   2. against a colluding status endpoint that echoes the MUTATED payload as CURRENT (so only the
 *      cryptographic/structural layer can catch it);
 *   3. with the issuer-side verifyReceiptSignature (second, independent implementation).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { base64UrlDecode, base64UrlEncode, canonicalize, intentHash, sha256Hex, validateSignedReceiptShape, type SignedReceipt } from '@sentinel/contracts';
import { verifyReceiptSignature } from '@sentinel/receipts';
import { INTEGRITY_REFUSALS, verifyForAction, type RefusalCode } from '@sentinel/client';
import { AUDIENCE, BASE_MS, INTENT, ORIGIN, makeWorld, mulberry32, type World } from '../../packages/client/test/harness';
import { loadFamily, writeReport, type CaseReport, type MatrixCase } from '../../packages/client/test/matrix-support';

const cases = loadFamily('receipt_mutation');
const reports: CaseReport[] = [];
const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

interface Mutation {
  flavor: string;
  receipt: unknown;
  /** Refusal codes that MUST be present against the honest server. */
  expected: RefusalCode[];
}

type Payload = SignedReceipt['payload'];
const withPayload = (r: SignedReceipt, patch: Record<string, unknown>): unknown => ({ signature: r.signature, payload: { ...r.payload, ...patch } });
const flipHex = (h: string, i: number) => `${h.slice(0, i)}${h[i] === '0' ? '1' : '0'}${h.slice(i + 1)}`;
const iso = (ms: number) => new Date(ms).toISOString();

async function mutate(variant: string, r: SignedReceipt, w: World, rnd: () => number, k: number): Promise<Mutation> {
  const p: Payload = r.payload;
  const iat = Date.parse(p.issuedAt);
  const exp = Date.parse(p.expiresAt);
  switch (variant) {
    case 'intentHash': {
      const options = [
        { flavor: 'hash of the same intent with a 100x notional', v: await intentHash({ ...INTENT, usdNotional: '25000' }) },
        { flavor: 'hash of the same notional for wrapped SOL', v: await intentHash({ ...INTENT, mint: 'So11111111111111111111111111111111111111112' }) },
        { flavor: 'one hex digit flipped', v: flipHex(p.intentHash, Math.floor(rnd() * 64)) },
        { flavor: 'all-zero hash', v: '0'.repeat(64) },
      ];
      const o = options[k % options.length] as (typeof options)[number];
      return { flavor: o.flavor, receipt: withPayload(r, { intentHash: o.v }), expected: ['BAD_SIGNATURE', 'INTENT_MISMATCH'] };
    }
    case 'policyHash': {
      const options = [
        { flavor: 'hash of a different (looser) policy', v: await sha256Hex('synthetic permissive policy (attacker)') },
        { flavor: 'one hex digit flipped', v: flipHex(p.policyHash, Math.floor(rnd() * 64)) },
        { flavor: 'current policy hash of v2', v: w.newPolicyHash },
        { flavor: 'all-f hash', v: 'f'.repeat(64) },
      ];
      const o = options[k % options.length] as (typeof options)[number];
      return { flavor: o.flavor, receipt: withPayload(r, { policyHash: o.v }), expected: ['BAD_SIGNATURE', 'POLICY_MISMATCH'] };
    }
    case 'evidenceDigest': {
      const options = [
        { flavor: 'first hex digit flipped', v: flipHex(p.evidenceDigest, 0) },
        { flavor: 'last hex digit flipped', v: flipHex(p.evidenceDigest, 63) },
        { flavor: 'digest of different evidence', v: await sha256Hex('synthetic doctored evidence') },
        { flavor: 'random hex digit flipped', v: flipHex(p.evidenceDigest, Math.floor(rnd() * 64)) },
      ];
      const o = options[k % options.length] as (typeof options)[number];
      return { flavor: o.flavor, receipt: withPayload(r, { evidenceDigest: o.v }), expected: ['BAD_SIGNATURE'] };
    }
    case 'revision': {
      const options = [
        { flavor: 'revision + 1', v: p.revision + 1 },
        { flavor: p.revision > 1 ? 'revision - 1' : 'revision + 2', v: p.revision > 1 ? p.revision - 1 : p.revision + 2 },
        { flavor: 'revision * 10', v: p.revision * 10 },
        { flavor: 'max safe integer', v: Number.MAX_SAFE_INTEGER },
      ];
      const o = options[k % options.length] as (typeof options)[number];
      return { flavor: o.flavor, receipt: withPayload(r, { revision: o.v }), expected: ['BAD_SIGNATURE', 'REVISION_MISMATCH'] };
    }
    case 'decision': {
      const v = k % 2 === 0 ? 'REVIEW' : 'BLOCK';
      return { flavor: `ALLOW -> ${v}`, receipt: withPayload(r, { decision: v }), expected: ['BAD_SIGNATURE', 'STATUS_NOT_CURRENT', 'NOT_ALLOW'] };
    }
    case 'expiresAt': {
      const options = [
        { flavor: 'extended by 1 hour', v: iso(exp + 3_600_000), extra: ['TTL_TOO_LONG'] as RefusalCode[] },
        { flavor: 'extended by 1 ms', v: iso(exp + 1), extra: [] as RefusalCode[] },
        { flavor: 'shortened by 30 s', v: iso(exp - 30_000), extra: [] as RefusalCode[] },
      ];
      const o = options[k % options.length] as (typeof options)[number];
      return { flavor: o.flavor, receipt: withPayload(r, { expiresAt: o.v }), expected: ['BAD_SIGNATURE', 'STATUS_NOT_CURRENT', ...o.extra] };
    }
    case 'issuedAt': {
      const options = [
        { flavor: 'moved 1 ms earlier', v: iso(iat - 1), extra: [] as RefusalCode[] },
        { flavor: 'moved 1 hour earlier', v: iso(iat - 3_600_000), extra: ['TTL_TOO_LONG'] as RefusalCode[] },
        { flavor: 'moved 1 s later', v: iso(iat + 1_000), extra: [] as RefusalCode[] },
      ];
      const o = options[k % options.length] as (typeof options)[number];
      return { flavor: o.flavor, receipt: withPayload(r, { issuedAt: o.v }), expected: ['BAD_SIGNATURE', 'STATUS_NOT_CURRENT', ...o.extra] };
    }
    case 'audience': {
      const options = ['another-consumer', `${AUDIENCE}-evil`, AUDIENCE.toUpperCase()];
      const v = options[k % options.length] as string;
      return { flavor: `audience -> ${v}`, receipt: withPayload(r, { audience: v }), expected: ['BAD_SIGNATURE', 'WRONG_AUDIENCE'] };
    }
    case 'issuer': {
      const options = ['https://evil.example', `${ORIGIN}/replay`, `${ORIGIN}/`];
      const v = options[k % options.length] as string;
      return { flavor: `issuer -> ${v}`, receipt: withPayload(r, { issuer: v }), expected: ['BAD_SIGNATURE', 'WRONG_ISSUER'] };
    }
    case 'environment': {
      const options = [
        { v: 'replay', expected: ['BAD_SIGNATURE', 'NOT_LIVE'] as RefusalCode[] },
        { v: 'LIVE', expected: ['SCHEMA', 'NOT_LIVE'] as RefusalCode[] },
        { v: 'test', expected: ['SCHEMA', 'NOT_LIVE'] as RefusalCode[] },
      ];
      const o = options[k % options.length] as (typeof options)[number];
      return { flavor: `environment -> ${o.v}`, receipt: withPayload(r, { environment: o.v }), expected: o.expected };
    }
    case 'kid': {
      const options = [
        { flavor: 'unpublished live kid', v: 'live-20261202-ZZZZZZZZ', expected: ['UNKNOWN_KID'] as RefusalCode[] },
        { flavor: 'another published live kid (rotation peer)', v: w.keys.retiring.kid, expected: ['BAD_SIGNATURE'] as RefusalCode[] },
        { flavor: 'replay kid', v: w.keys.replay.kid, expected: ['UNKNOWN_KID', 'NOT_LIVE'] as RefusalCode[] },
      ];
      const o = options[k % options.length] as (typeof options)[number];
      return { flavor: o.flavor, receipt: withPayload(r, { kid: o.v }), expected: o.expected };
    }
    case 'receiptId': {
      const i = 4 + Math.floor(rnd() * (p.receiptId.length - 4));
      const c = p.receiptId[i] === 'A' ? 'B' : 'A';
      const options = [
        { flavor: 'id of another (fresh) receipt', v: `rct_${base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)))}` },
        { flavor: 'one character appended', v: `${p.receiptId}x` },
        { flavor: `character ${i} changed`, v: `${p.receiptId.slice(0, i)}${c}${p.receiptId.slice(i + 1)}` },
      ];
      const o = options[k % options.length] as (typeof options)[number];
      return { flavor: o.flavor, receipt: withPayload(r, { receiptId: o.v }), expected: ['BAD_SIGNATURE', 'STATUS_UNAVAILABLE'] };
    }
    case 'version': {
      const options: Array<{ flavor: string; v: unknown }> = [{ flavor: 'version 2', v: 2 }, { flavor: 'version 0', v: 0 }, { flavor: 'version "1" (string)', v: '1' }];
      const o = options[k % options.length] as (typeof options)[number];
      return { flavor: o.flavor, receipt: withPayload(r, { version: o.v }), expected: ['SCHEMA'] };
    }
    case 'alg': {
      const options = ['none', 'EdDSA', 'HS256', 'ed25519'];
      const v = options[k % options.length] as string;
      return { flavor: `alg -> ${v}`, receipt: withPayload(r, { alg: v }), expected: ['SCHEMA', 'ALG'] };
    }
    case 'signature': {
      const sig = r.signature;
      const options: Array<() => Promise<{ flavor: string; v: string; expected: RefusalCode[] }>> = [
        async () => {
          const b = base64UrlDecode(sig);
          const i = Math.floor(rnd() * 64);
          b[i] = (b[i] ?? 0) ^ (1 << Math.floor(rnd() * 8));
          return { flavor: `one bit flipped in byte ${i}`, v: base64UrlEncode(b), expected: ['BAD_SIGNATURE'] };
        },
        async () => ({ flavor: 'valid signature of a different receipt by the same key', v: (await w.issue({ register: false })).signature, expected: ['BAD_SIGNATURE'] }),
        async () => {
          const last = B64U.indexOf(sig[85] as string);
          return { flavor: 'non-canonical base64url (same 64 bytes, padding bits set)', v: `${sig.slice(0, 85)}${B64U[last | (1 + Math.floor(rnd() * 15))]}`, expected: ['BAD_SIGNATURE'] };
        },
        async () => ({ flavor: 'truncated to 85 chars', v: sig.slice(0, 85), expected: ['SCHEMA'] }),
      ];
      const o = await (options[k % options.length] as (typeof options)[number])();
      return { flavor: o.flavor, receipt: { signature: o.v, payload: { ...p } }, expected: o.expected };
    }
    default:
      throw new Error(`unknown receipt_mutation variant ${variant}`);
  }
}

describe('verification matrix: receipt_mutation', () => {
  it('has exactly 50 cases covering all 15 mutable fields', () => {
    expect(cases).toHaveLength(50);
    expect(new Set(cases.map((c) => c.variant))).toEqual(
      new Set(['intentHash', 'policyHash', 'evidenceDigest', 'revision', 'decision', 'expiresAt', 'issuedAt', 'audience', 'issuer', 'environment', 'kid', 'receiptId', 'version', 'alg', 'signature']),
    );
  });

  const ordinal = new Map<string, number>();
  for (const c of cases) {
    const k = ordinal.get(c.variant) ?? 0;
    ordinal.set(c.variant, k + 1);
    it(`${c.id} ${c.variant} (rev ${c.parameters.revision}, delay ${c.parameters.delayMs}ms, x${c.parameters.attempts})`, async () => {
      await runCase(c, k);
    });
  }

  afterAll(() => {
    const file = writeReport('receipt_mutation', 'fixture: in-process fake SENTINEL public endpoints; real Ed25519 (WebCrypto); fixed clock; synthetic data; no network', reports, {
      invariant: 'reject modified signed receipt',
      checks: ['positive control proceeds', 'honest server refuses (attempts x, after delayMs)', 'colluding status refuses via integrity layer', 'issuer-side verifyReceiptSignature rejects'],
    });
    expect(file.endsWith('matrix-receipt_mutation.json')).toBe(true);
  });
});

async function runCase(c: MatrixCase, k: number): Promise<void> {
  const report: CaseReport = { id: c.id, seed: c.seed, variant: c.variant, parameters: c.parameters, expectedInvariant: c.expectedInvariant, pass: false };
  try {
    const rnd = mulberry32(c.seed);
    const w = await makeWorld(BASE_MS + (c.seed % 1000) * 1000);
    const original = await w.issue({ revision: c.parameters.revision });
    expect(original.payload.revision).toBe(c.parameters.revision);

    const control = await verifyForAction(original, INTENT, w.cfg());
    report.control = control;
    expect(control.proceed, 'positive control must proceed').toBe(true);

    const m = await mutate(c.variant, original, w, rnd, k);
    report.flavor = m.flavor;
    report.expectedRefusals = m.expected;
    expect(canonicalize(m.receipt)).not.toBe(canonicalize(original));

    // 1) Honest server (status of the ORIGINAL receipt), after delayMs, `attempts` times.
    w.clock.advance(c.parameters.delayMs);
    const honest: Array<{ proceed: boolean; refusals: RefusalCode[] }> = [];
    for (let a = 0; a < c.parameters.attempts; a++) {
      const res = await verifyForAction(m.receipt, INTENT, w.cfg());
      honest.push({ proceed: res.proceed, refusals: res.refusals });
      expect(res.proceed).toBe(false);
      expect(res.refusals).toEqual(expect.arrayContaining(m.expected));
      expect(res.refusals.some((x) => INTEGRITY_REFUSALS.includes(x))).toBe(true);
    }
    expect(new Set(honest.map((h) => h.refusals.join(','))).size).toBe(1); // deterministic
    report.honest = honest[0];

    // 2) Colluding status endpoint: echoes the mutated payload as CURRENT/live/policy-current.
    const shape = validateSignedReceiptShape(m.receipt);
    if (shape.ok) {
      w.server.live.set(shape.value.payload.receiptId, w.statusFor(shape.value, { environment: 'live' }));
      const colluding = await verifyForAction(m.receipt, INTENT, w.cfg({ expectedPolicyHash: null }));
      report.colluding = { proceed: colluding.proceed, refusals: colluding.refusals };
      expect(colluding.proceed).toBe(false);
      expect(colluding.refusals.some((x) => INTEGRITY_REFUSALS.includes(x))).toBe(true);
    } else {
      report.colluding = 'not applicable: structurally invalid receipt is refused before any status request';
    }

    // 3) Issuer-side implementation agrees.
    const sv = await verifyReceiptSignature(m.receipt as SignedReceipt, w.liveKeyset, w.clock.now());
    report.issuerSideVerify = sv;
    expect(sv.ok).toBe(false);

    // Decision upgrade attack: a genuinely signed REVIEW/BLOCK receipt relabelled ALLOW must be refused.
    if (c.variant === 'decision') {
      const base = k % 2 === 0 ? 'BLOCK' : 'REVIEW';
      const real = await w.issue({ revision: c.parameters.revision, decision: base });
      const upgraded = withPayload(real, { decision: 'ALLOW' });
      w.server.live.set(real.payload.receiptId, w.statusFor(real, { decision: 'ALLOW' })); // colluding status too
      const up = await verifyForAction(upgraded, INTENT, w.cfg());
      report.upgradeAttack = { from: base, to: 'ALLOW', proceed: up.proceed, refusals: up.refusals };
      expect(up.proceed).toBe(false);
      expect(up.refusals).toContain('BAD_SIGNATURE');
    }

    // The unmodified receipt is still accepted afterwards (mutation was the only cause).
    w.register(original);
    const after = await verifyForAction(original, INTENT, w.cfg());
    report.controlAfter = after.proceed;
    expect(after.proceed).toBe(true);
    report.pass = true;
  } finally {
    reports.push(report);
  }
}
