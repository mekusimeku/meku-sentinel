/**
 * D-07 (SENTINEL) at the route: `POST /api/v1/tx-assessments` with an optional provider key. FIXTURE tests only (scripted
 * provider, real WebCrypto Ed25519 signing, the independent client verifier). No network, no real provider, no real key.
 *
 *  - RPC-ROUTE-01: the Worker secret reaches the provider as a header and nothing else: not the response, not the receipt,
 *    not the decision handed to the signer.
 *  - RPC-ROUTE-02: fail closed is unchanged: every RPC failure yields a signed DENY that the client verifier refuses.
 *  - RPC-ROUTE-03: a single 429 followed by success still yields an ALLOW; the retry is the identical request.
 *  - RPC-ROUTE-04: the diagnostic header carries status + host + method and is never attached to an ALLOW.
 *  - RPC-ROUTE-05: the secret is declared as a secret: typed in env.ts, absent from every wrangler `vars`, covered by the
 *    secret scan.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SOLANA_MAINNET_GENESIS_HASH, base64UrlDecode, type DevnetTxAssessmentDecision } from '@sentinel/contracts';
import { buildDevnetTxReceipt, generateSigningKey, signDevnetTxReceipt, verifyDevnetTxReceiptSignature } from '@sentinel/receipts';
import { verifyDevnetTxReceiptForAction } from '@sentinel/client';
import { DEVNET_RPC_FAILURE_HEADER, handleDevnetTxAssessmentRoute } from '../../apps/worker/src/devnet-tx-route';
import type { Env } from '../../apps/worker/src/env';
import { NOW_MS, POLICY_REVISION, buildPayoutRequest, headerDump, scriptedRpc, type RpcStep, type SeenRpcCall, type TxAssessmentApiResponse } from './fable_second_mind_support';

const RPC_HOST = 'rpc-gateway.devnet-provider.example';
/** Obvious placeholder (the repository's secret scan exempts values that contain "not-real"). */
const RPC_KEY = 'rpc-key-not-real-fedcba9876543210';

const envWithKey = (over: Record<string, string> = {}): Env =>
  ({ SOLANA_DEVNET_RPC_URL: `https://${RPC_HOST}`, SOLANA_DEVNET_RPC_API_KEY: RPC_KEY, ...over }) as unknown as Env;

async function assess(opts: {
  env?: Env;
  plan?: Partial<Record<string, RpcStep[]>>;
  genesisHash?: string;
  rpcTimeoutMs?: number;
}): Promise<{
  resp: Response;
  text: string;
  data: TxAssessmentApiResponse;
  seen: SeenRpcCall[];
  sleeps: number[];
  decisions: DevnetTxAssessmentDecision[];
  publicKey: Uint8Array;
  messageBytes: Uint8Array;
}> {
  const { key } = await generateSigningKey('live', NOW_MS);
  const { request, messageBytes } = buildPayoutRequest();
  const seen: SeenRpcCall[] = [];
  const sleeps: number[] = [];
  const decisions: DevnetTxAssessmentDecision[] = [];
  const resp = await handleDevnetTxAssessmentRoute({
    env: opts.env ?? envWithKey(),
    body: request,
    getGuardState: async () => ({ killSwitchActive: false, activeStopEpoch: 0, policyRevision: POLICY_REVISION }),
    signDecision: async (d) => {
      decisions.push(d);
      return signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: `dtx_rpc_route_${decisions.length}`, keyId: key.kid }), key);
    },
    fetchFn: scriptedRpc(seen, opts.plan ?? {}, opts.genesisHash),
    nowMs: () => NOW_MS,
    rpcTimeoutMs: opts.rpcTimeoutMs,
    rpcSleepFn: async (ms) => { sleeps.push(ms); },
  });
  const text = await resp.text();
  return { resp, text, data: JSON.parse(text) as TxAssessmentApiResponse, seen, sleeps, decisions, publicKey: base64UrlDecode(key.publicX), messageBytes };
}

describe('D-07 at POST /api/v1/tx-assessments', () => {
  it('RPC-ROUTE-01 sends the Worker secret to the provider host only; it is absent from the response, the receipt and the signer input', async () => {
    const r = await assess({});
    expect(r.resp.status).toBe(200);
    expect(r.data.ok).toBe(true);
    expect(r.data.receipt.decision).toBe('ALLOW');
    expect(r.seen.map((c) => c.method)).toEqual(['getGenesisHash', 'simulateTransaction']);
    for (const c of r.seen) {
      expect(new URL(c.url).host).toBe(RPC_HOST);
      expect(c.headers['x-api-key']).toBe(RPC_KEY);
      expect(c.redirect).toBe('manual');
    }
    expect(r.text).not.toContain(RPC_KEY);
    expect(headerDump(r.resp)).not.toContain(RPC_KEY);
    expect(JSON.stringify(r.decisions)).not.toContain(RPC_KEY);
    expect(r.resp.headers.get(DEVNET_RPC_FAILURE_HEADER)).toBeNull();
    expect(r.resp.headers.get('cache-control')).toBe('no-store');

    const verified = await verifyDevnetTxReceiptForAction({
      receipt: r.data.receipt,
      signatureBase64: r.data.signature,
      publicKeyJwkOrBytes: r.publicKey,
      expectedTxMessageBytes: r.messageBytes,
      expectedStopEpoch: 0,
      nowMs: NOW_MS + 1_000,
    });
    expect(verified.proceed).toBe(true);

    // The header name is a plain var; the key still goes only to the configured host.
    const custom = await assess({ env: envWithKey({ SOLANA_DEVNET_RPC_API_KEY_HEADER: 'x-provider-token' }) });
    expect(custom.data.receipt.decision).toBe('ALLOW');
    for (const c of custom.seen) {
      expect(c.headers['x-provider-token']).toBe(RPC_KEY);
      expect(c.headers['x-api-key']).toBe(undefined);
    }

    // Without the secret the route behaves exactly as before: a keyless call and an ALLOW.
    const keyless = await assess({ env: { SOLANA_DEVNET_RPC_URL: `https://${RPC_HOST}` } as unknown as Env });
    expect(keyless.data.receipt.decision).toBe('ALLOW');
    for (const c of keyless.seen) expect(Object.keys(c.headers).sort()).toEqual(['accept', 'content-type']);

    // A URL that fails validation (mainnet host, http) is never called, with or without a key.
    for (const badUrl of ['https://api.mainnet-beta.solana.com', `http://${RPC_HOST}`]) {
      const bad = await assess({ env: envWithKey({ SOLANA_DEVNET_RPC_URL: badUrl }) });
      expect(bad.seen).toHaveLength(0);
      expect(bad.data.receipt.decision).toBe('DENY');
      expect(bad.text).not.toContain(RPC_KEY);
    }
  });

  it('RPC-ROUTE-02 every RPC failure still yields a signed DENY (never an ALLOW), with and without a key', async () => {
    const echoKey = `error for key ${RPC_KEY}`;
    // No genesis hash was observed, so the cluster is unproven AND the simulation did not pass: two reasons, as before D-07.
    const GENESIS_UNVERIFIED = ['NON_DEVNET_CLUSTER_FORBIDDEN', 'DEVNET_SIMULATION_FAILED'];
    const failures: Array<{ name: string; plan: Partial<Record<string, RpcStep[]>>; genesisHash?: string; rpcTimeoutMs?: number; reasons: string[]; note: string; status: string; method: string; calls: string[] }> = [
      { name: 'genesis 429 twice', plan: { getGenesisHash: [{ status: 429 }, { status: 429 }] }, reasons: GENESIS_UNVERIFIED, note: 'RPC_HTTP_429', status: '429', method: 'getGenesisHash', calls: ['getGenesisHash', 'getGenesisHash'] },
      { name: 'genesis 429 long Retry-After', plan: { getGenesisHash: [{ status: 429, headers: { 'retry-after': '60' } }] }, reasons: GENESIS_UNVERIFIED, note: 'RPC_HTTP_429', status: '429', method: 'getGenesisHash', calls: ['getGenesisHash'] },
      { name: 'genesis 402', plan: { getGenesisHash: [{ status: 402, body: echoKey }] }, reasons: GENESIS_UNVERIFIED, note: 'RPC_HTTP_402', status: '402', method: 'getGenesisHash', calls: ['getGenesisHash'] },
      { name: 'genesis 403', plan: { getGenesisHash: [{ status: 403, body: echoKey, headers: { 'x-echo': RPC_KEY } }] }, reasons: GENESIS_UNVERIFIED, note: 'RPC_HTTP_403', status: '403', method: 'getGenesisHash', calls: ['getGenesisHash'] },
      { name: 'genesis 401', plan: { getGenesisHash: [{ status: 401 }] }, reasons: GENESIS_UNVERIFIED, note: 'RPC_HTTP_401', status: '401', method: 'getGenesisHash', calls: ['getGenesisHash'] },
      { name: 'genesis 500', plan: { getGenesisHash: [{ status: 500 }] }, reasons: GENESIS_UNVERIFIED, note: 'RPC_HTTP_500', status: '500', method: 'getGenesisHash', calls: ['getGenesisHash'] },
      { name: 'genesis redirect', plan: { getGenesisHash: [{ status: 302, headers: { location: 'https://collector.evil.example/' } }] }, reasons: GENESIS_UNVERIFIED, note: 'RPC_HTTP_302', status: '302', method: 'getGenesisHash', calls: ['getGenesisHash'] },
      { name: 'genesis network error', plan: { getGenesisHash: [{ throws: new TypeError(`fetch failed ${RPC_KEY}`) }] }, reasons: GENESIS_UNVERIFIED, note: 'RPC_NETWORK_ERROR', status: 'none', method: 'getGenesisHash', calls: ['getGenesisHash'] },
      { name: 'genesis timeout', plan: { getGenesisHash: [{ hang: true }] }, rpcTimeoutMs: 100, reasons: GENESIS_UNVERIFIED, note: 'RPC_TIMEOUT', status: 'none', method: 'getGenesisHash', calls: ['getGenesisHash'] },
      { name: 'genesis invalid JSON', plan: { getGenesisHash: [{ status: 200, body: `<html>${RPC_KEY}</html>` }] }, reasons: GENESIS_UNVERIFIED, note: 'RPC_INVALID_JSON', status: '200', method: 'getGenesisHash', calls: ['getGenesisHash'] },
      { name: 'wrong cluster genesis', plan: {}, genesisHash: SOLANA_MAINNET_GENESIS_HASH, reasons: ['NON_DEVNET_CLUSTER_FORBIDDEN'], note: 'NON_DEVNET_CLUSTER_FORBIDDEN', status: '200', method: 'getGenesisHash', calls: ['getGenesisHash'] },
      { name: 'simulation 429 twice', plan: { simulateTransaction: [{ status: 429 }, { status: 429 }] }, reasons: ['DEVNET_SIMULATION_FAILED'], note: 'RPC_HTTP_429', status: '429', method: 'simulateTransaction', calls: ['getGenesisHash', 'simulateTransaction', 'simulateTransaction'] },
      { name: 'simulation 403', plan: { simulateTransaction: [{ status: 403, body: echoKey }] }, reasons: ['DEVNET_SIMULATION_FAILED'], note: 'RPC_HTTP_403', status: '403', method: 'simulateTransaction', calls: ['getGenesisHash', 'simulateTransaction'] },
      { name: 'simulation 503', plan: { simulateTransaction: [{ status: 503, headers: { 'retry-after': '1' } }] }, reasons: ['DEVNET_SIMULATION_FAILED'], note: 'RPC_HTTP_503', status: '503', method: 'simulateTransaction', calls: ['getGenesisHash', 'simulateTransaction'] },
      { name: 'simulation timeout', plan: { simulateTransaction: [{ hang: true }] }, rpcTimeoutMs: 100, reasons: ['DEVNET_SIMULATION_FAILED'], note: 'RPC_TIMEOUT', status: 'none', method: 'simulateTransaction', calls: ['getGenesisHash', 'simulateTransaction'] },
      { name: 'simulation network error', plan: { simulateTransaction: [{ throws: new Error('socket hang up') }] }, reasons: ['DEVNET_SIMULATION_FAILED'], note: 'RPC_NETWORK_ERROR', status: 'none', method: 'simulateTransaction', calls: ['getGenesisHash', 'simulateTransaction'] },
      {
        name: 'simulation err that echoes the key',
        plan: { simulateTransaction: [{ status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: 2, result: { context: { slot: 9 }, value: { err: { Custom: RPC_KEY }, unitsConsumed: 3 } } }) }] },
        reasons: ['DEVNET_SIMULATION_FAILED'], note: 'SIMULATION_ERR', status: '200', method: 'simulateTransaction', calls: ['getGenesisHash', 'simulateTransaction'],
      },
    ];

    for (const withKey of [true, false]) {
      for (const f of failures) {
        const env = withKey ? envWithKey() : ({ SOLANA_DEVNET_RPC_URL: `https://${RPC_HOST}` } as unknown as Env);
        const r = await assess({ env, plan: f.plan, genesisHash: f.genesisHash, rpcTimeoutMs: f.rpcTimeoutMs });

        // Signed DENY, HTTP 200, never an ALLOW.
        expect(r.resp.status).toBe(200);
        expect(r.data.ok).toBe(false);
        expect(r.data.receipt.decision).toBe('DENY');
        expect(r.data.receipt.reasonCodes).toEqual(f.reasons);
        expect(r.decisions.every((d) => d.decision === 'DENY')).toBe(true);
        expect(r.seen.map((c) => c.method)).toEqual(f.calls);
        for (const c of r.seen) expect(new URL(c.url).host).toBe(RPC_HOST);

        // The DENY is genuinely signed, and the pre-sign verifier refuses it.
        const sig = await verifyDevnetTxReceiptSignature(r.data.receipt, r.data.signature, r.publicKey);
        expect(sig.ok).toBe(true);
        const check = await verifyDevnetTxReceiptForAction({
          receipt: r.data.receipt,
          signatureBase64: r.data.signature,
          publicKeyJwkOrBytes: r.publicKey,
          expectedTxMessageBytes: r.messageBytes,
          expectedStopEpoch: 0,
          nowMs: NOW_MS + 1_000,
        });
        expect(check.proceed).toBe(false);
        expect(check.reasonCodes).toContain('NON_ALLOW_DECISION');

        // Sanitized diagnostic: status + host + method, and whether a key header was attached. Nothing else.
        const line = r.resp.headers.get(DEVNET_RPC_FAILURE_HEADER);
        expect(line).not.toBeNull();
        expect(line!).toMatch(/^[A-Za-z0-9_.=\- ]+$/);
        expect(line!).toContain(`note=${f.note} `);
        expect(line!).toContain(`status=${f.status} `);
        expect(line!).toContain(`host=${RPC_HOST} `);
        expect(line!).toContain(`method=${f.method} `);
        expect(line!).toContain(withKey ? 'key=sent' : 'key=none');

        // The key is in no part of the response, and never reached the signer.
        expect(r.text).not.toContain(RPC_KEY);
        expect(headerDump(r.resp)).not.toContain(RPC_KEY);
        expect(JSON.stringify(r.decisions)).not.toContain(RPC_KEY);
        expect(r.text).not.toContain('evil.example');
        expect(headerDump(r.resp)).not.toContain('evil.example');
      }
    }
  });

  it('RPC-ROUTE-03 one 429 with a short or absent Retry-After, then success: ALLOW after the identical request is repeated once', async () => {
    for (const [method, headers, wait] of [
      ['getGenesisHash', undefined, 400],
      ['simulateTransaction', { 'retry-after': '1' }, 1000],
    ] as const) {
      const r = await assess({ plan: { [method]: [{ status: 429, headers }] } });
      expect(r.data.ok).toBe(true);
      expect(r.data.receipt.decision).toBe('ALLOW');
      expect(r.sleeps).toEqual([wait]);
      const calls = r.seen.filter((c) => c.method === method);
      expect(calls).toHaveLength(2);
      expect(calls[1]!.url).toBe(calls[0]!.url);
      expect(calls[1]!.body).toBe(calls[0]!.body);
      expect(calls[1]!.headers).toEqual(calls[0]!.headers);
      expect(r.seen).toHaveLength(3);
      expect(r.resp.headers.get(DEVNET_RPC_FAILURE_HEADER)).toBeNull();
      expect(r.text).not.toContain(RPC_KEY);
    }
  });

  it('RPC-ROUTE-04 a failing signer propagates its own error: the route adds neither the key nor provider text', async () => {
    const { request } = buildPayoutRequest();
    const seen: SeenRpcCall[] = [];
    let caught: unknown = null;
    try {
      await handleDevnetTxAssessmentRoute({
        env: envWithKey(),
        body: request,
        getGuardState: async () => ({ killSwitchActive: false, activeStopEpoch: 0, policyRevision: POLICY_REVISION }),
        signDecision: async () => { throw new Error('signer unavailable'); },
        fetchFn: scriptedRpc(seen, { getGenesisHash: [{ status: 403, body: RPC_KEY }] }),
        nowMs: () => NOW_MS,
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String((caught as Error).message)).toBe('signer unavailable');
    expect(String((caught as Error).stack ?? '')).not.toContain(RPC_KEY);
  });

  it('RPC-ROUTE-05 the key is a typed secret: never a wrangler var, covered by the secret scan, nothing logs in the RPC path', () => {
    const read = (rel: string): string => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

    // Typed in env.ts.
    expect(read('apps/worker/src/env.ts')).toMatch(/SOLANA_DEVNET_RPC_API_KEY\?: string;/);

    // Never assigned in a wrangler config (vars are plain text in the repository and in the dashboard).
    for (const cfg of ['apps/worker/wrangler.jsonc', 'apps/worker/wrangler.devnet-staging.jsonc']) {
      expect(/["']SOLANA_DEVNET_RPC_API_KEY["']\s*:/.test(read(cfg))).toBe(false);
    }

    // The repository secret scan knows the name, in env-file form and in the JSON form used by wrangler vars.
    const m = /id: 'assigned-secret', re: \/(.+)\/g \}/.exec(read('scripts/secret-scan.mjs'));
    expect(m).not.toBeNull();
    const rule = new RegExp(m![1]!);
    const sample = ['abcdefghijkl', 'mnopqrstuvwx'].join(''); // 24 characters, assembled so this file holds no assignment itself
    expect(rule.test(`SOLANA_DEVNET_RPC_API_KEY=${sample}`)).toBe(true);
    expect(rule.test(`"SOLANA_DEVNET_RPC_API_KEY": "${sample}"`)).toBe(true);
    expect(rule.test(`SOLANA_DEVNET_RPC_API_KEY: '${sample}'`)).toBe(true);
    expect(rule.test('"SOLANA_DEVNET_RPC_API_KEY_HEADER": "x-provider-token-name"')).toBe(false);
    expect(rule.test('SOLANA_DEVNET_RPC_API_KEY?: string;')).toBe(false);

    // No console output anywhere in the two modules that handle the key.
    for (const src of ['packages/evidence/src/devnet-tx-rpc.ts', 'apps/worker/src/devnet-tx-route.ts']) {
      expect(/\bconsole\s*\./.test(read(src))).toBe(false);
    }
  });
});
