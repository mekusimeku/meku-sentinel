/**
 * FIXTURE support for the fable_second_mind_* unit tests: a valid devnet payout request (exact 95/5 split + memo), a scripted
 * stand-in for the devnet RPC provider and small helpers. No network, no real provider, no real key.
 */
import {
  SENTINEL_DEVNET_TX_SCHEMA_VERSION,
  SOLANA_DEVNET_GENESIS_HASH,
  SOLANA_MEMO_PROGRAM_ID,
  SOLANA_SYSTEM_PROGRAM_ID,
  base58Decode,
  base58Encode,
  computeDevnetCanonicalSplit,
  encodeBase64,
  sha256HexSync,
  type DevnetTxAssessmentDecision,
  type DevnetTxAssessmentRequest,
} from '@sentinel/contracts';
import { evaluateDevnetTxPolicy } from '@sentinel/policy';
import type { DevnetTxAssessmentReceipt } from '@sentinel/receipts';

export const NOW_MS = Date.UTC(2026, 11, 8, 12, 0, 0);
export const DAY_MS = 86_400_000;
export const POLICY_REVISION = 'sentinel-devnet-tx-v1';

export function makePubkey(seed: number): string {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = ((seed * 47 + i * 13 + 11) & 0xff) || 1;
  return base58Encode(b);
}

export const FEE_PAYER = makePubkey(31);
export const HUMAN_WALLET = makePubkey(32);
export const FEE_TREASURY = makePubkey(33);
const RECENT_BLOCKHASH = makePubkey(34);
const utf8 = new TextEncoder();

function systemTransferData(lamports: bigint): Uint8Array {
  const buf = new Uint8Array(12);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 2, true);
  dv.setBigUint64(4, lamports, true);
  return buf;
}

export function buildPayoutRequest(opts: { stopEpoch?: number; expiresAtMs?: number; grossLamports?: bigint } = {}): {
  request: DevnetTxAssessmentRequest;
  messageBytes: Uint8Array;
} {
  const split = computeDevnetCanonicalSplit({ grossLamports: opts.grossLamports ?? 1_000_000n, feePolicyMode: 'STANDARD_95_5' });
  const memoText = 'meku:second-mind:task-7';
  const keys = [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID];
  const ixs: Array<{ prog: number; accts: number[]; data: Uint8Array }> = [
    { prog: 3, accts: [0, 1], data: systemTransferData(split.humanLamports) },
    { prog: 3, accts: [0, 2], data: systemTransferData(split.mekuFeeLamports) },
    { prog: 4, accts: [], data: utf8.encode(memoText) },
  ];
  const bytes: number[] = [1, 0, 2, keys.length, ...keys.flatMap((k) => [...base58Decode(k)]), ...base58Decode(RECENT_BLOCKHASH), ixs.length];
  for (const ix of ixs) bytes.push(ix.prog, ix.accts.length, ...ix.accts, ix.data.length, ...ix.data);
  const messageBytes = Uint8Array.from(bytes);
  const request: DevnetTxAssessmentRequest = {
    schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
    cluster: 'devnet',
    correlationId: 'corr-second-mind-001',
    taskId: 'task-second-mind-001',
    serializedMessageBase64: encodeBase64(messageBytes),
    txMessageSha256: sha256HexSync(messageBytes),
    feePayer: FEE_PAYER,
    expectedTransfers: [
      { recipient: HUMAN_WALLET, lamports: split.humanLamports.toString() },
      { recipient: FEE_TREASURY, lamports: split.mekuFeeLamports.toString() },
    ],
    grossLamports: split.grossLamports.toString(),
    humanLamports: split.humanLamports.toString(),
    mekuFeeLamports: split.mekuFeeLamports.toString(),
    feePolicyMode: split.feePolicyMode,
    expectedMemo: memoText,
    stopEpoch: opts.stopEpoch ?? 0,
    expiresAtMs: opts.expiresAtMs ?? NOW_MS + 120_000,
  };
  return { request, messageBytes };
}

/** A policy ALLOW decision for `request` (genesis verified, simulation passed), as the route hands it to the signer. */
export function allowDecision(
  request: DevnetTxAssessmentRequest,
  over: { nowMs?: number; activeStopEpoch?: number; policyRevision?: string } = {},
): DevnetTxAssessmentDecision {
  const d = evaluateDevnetTxPolicy({
    request,
    observedGenesisHash: SOLANA_DEVNET_GENESIS_HASH,
    nowMs: over.nowMs ?? NOW_MS,
    killSwitchActive: false,
    activeStopEpoch: over.activeStopEpoch ?? request.stopEpoch,
    policyRevision: over.policyRevision ?? POLICY_REVISION,
    simulatedOk: true,
  });
  if (d.decision !== 'ALLOW') throw new Error(`fixture is not an ALLOW: ${d.reasonCodes.join(',')}`);
  return d;
}

export interface SeenRpcCall {
  url: string;
  method: string;
  body: string;
  headers: Record<string, string>;
  redirect: RequestRedirect | undefined;
}

export interface RpcStep {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  /** Throw this instead of answering. */
  throws?: Error;
  /** Never answer; reject when the request is aborted. */
  hang?: boolean;
}

/** A provider that answers `plan[method][n]` for the n-th call of a JSON-RPC method and succeeds for every other call. */
export function scriptedRpc(seen: SeenRpcCall[], plan: Partial<Record<string, RpcStep[]>> = {}, genesisHash: string = SOLANA_DEVNET_GENESIS_HASH): typeof fetch {
  const counts: Record<string, number> = {};
  return async (input, init) => {
    const bodyText = String(init?.body ?? '{}');
    const parsed = JSON.parse(bodyText) as { id: number; method: string };
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k.toLowerCase()] = v; });
    seen.push({ url: String(input), method: parsed.method, body: bodyText, headers, redirect: init?.redirect });
    const n = counts[parsed.method] ?? 0;
    counts[parsed.method] = n + 1;
    const step = plan[parsed.method]?.[n];
    if (step?.throws) throw step.throws;
    if (step?.hang) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }
    if (step) return new Response(step.body ?? '', { status: step.status ?? 200, headers: step.headers ?? {} });
    const result =
      parsed.method === 'getGenesisHash'
        ? genesisHash
        : { context: { slot: 350_002_000 }, value: { err: null, unitsConsumed: 450 } };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

export interface TxAssessmentApiResponse {
  ok: boolean;
  receipt: DevnetTxAssessmentReceipt;
  signature: string;
  keyId: string;
}

/** Every header name and value of a response, as one string (to search for something that must not be there). */
export function headerDump(resp: Response): string {
  const parts: string[] = [];
  resp.headers.forEach((v, k) => { parts.push(`${k}: ${v}`); });
  return parts.join('\n');
}

export interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

export function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
