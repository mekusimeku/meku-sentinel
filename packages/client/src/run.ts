/**
 * CLI logic for the independent consumer (portable: all I/O is injected; see cli.ts for the Node entry point).
 *
 *   verify        --receipt <file|-> --intent <file> --origin <https url> [options]  -> JSON report
 *   consumer-demo --receipt <file|-> --intent <file> --origin <https url> [options]  -> HYPOTHETICAL verdict
 *
 * Exit codes: 0 = WOULD PROCEED (only), 1 = REFUSE, 2 = usage/input error (including help).
 * Only public endpoints are contacted: /.well-known/sentinel-keys.json and /api/v1/receipts/:id/status.
 */
import {
  HASH_RE,
  isPlainObject,
  normalizeIntent,
  parseRfc3339,
  toRfc3339,
  validateIntent,
  validateSignedReceiptShape,
  type Clock,
  type FetchLike,
  type NormalizedIntent,
  type SignedReceipt,
} from '@sentinel/contracts';
import { DEFAULT_MAX_ACTION_DELAY_MS, DEFAULT_TIMEOUT_MS, SAFE_RECEIPT_ID_RE, liveEndpoints, verifyForAction, type RefusalCode, type VerifierConfig } from './verify';

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
  /** Reads a local file as UTF-8 text, refusing anything larger than maxBytes. */
  readText(path: string, maxBytes: number): Promise<string>;
  readStdin(maxBytes: number): Promise<string>;
  fetch: FetchLike;
  clock: Clock;
}

/** Audience the consumer expects unless --audience is given. Must match the deployment's verifier audience. */
export const DEFAULT_AUDIENCE = 'sentinel-consumer-v1';
export const DEFAULT_MAX_TTL_SEC = 300;
export const MAX_INPUT_BYTES = 64 * 1024;

export const USAGE = `MEKU SENTINEL independent consumer (HYPOTHETICAL; never trades, never signs transactions, holds no signing material)

Usage:
  node packages/client/src/cli.ts verify        --receipt <file|-> --intent <file> --origin <https url> [options]
  node packages/client/src/cli.ts consumer-demo --receipt <file|-> --intent <file> --origin <https url> [options]

Options:
  --audience <s>              expected receipt audience (default: ${DEFAULT_AUDIENCE})
  --policy-hash <hex64>       pin the expected policy hash
  --issuer <https uri>        expected issuer (default: the origin)
  --max-ttl-sec <n>           refuse receipts whose lifetime exceeds n seconds (default: ${DEFAULT_MAX_TTL_SEC})
  --timeout-ms <n>            per-request timeout (default: ${DEFAULT_TIMEOUT_MS})
  --allow-insecure-localhost  permit an http://127.0.0.1|localhost origin (local development only)

Receipt input may be a SignedReceipt, {"receipt": SignedReceipt} or {"assessment": {"receipt": ...}}.
The intent file holds YOUR expected intent (Intent or NormalizedIntent); it is never taken from the server.
Exit codes: 0 = WOULD PROCEED (no action taken), 1 = REFUSE, 2 = usage/input error.
`;

const VALUE_FLAGS = new Set(['--receipt', '--intent', '--origin', '--audience', '--policy-hash', '--issuer', '--max-ttl-sec', '--timeout-ms']);
const BOOL_FLAGS = new Set(['--allow-insecure-localhost']);

class UsageError extends Error {}

/** Neutralises terminal control sequences, bidi overrides and line separators in hostile strings. */
export function sanitizeText(s: unknown, max = 160): string {
  const str = typeof s === 'string' ? s : String(s);
  const clipped = str.length > max ? `${str.slice(0, max)}...` : str;
  return clipped.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function parseArgs(argv: readonly string[]): { command: string; flags: Map<string, string> } {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') throw new UsageError('');
  if (command !== 'verify' && command !== 'consumer-demo') throw new UsageError(`unknown command: ${sanitizeText(command, 40)}`);
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (a === '--help' || a === '-h') throw new UsageError('');
    if (BOOL_FLAGS.has(a)) {
      if (flags.has(a)) throw new UsageError(`duplicate flag ${a}`);
      flags.set(a, 'true');
      continue;
    }
    if (!VALUE_FLAGS.has(a)) throw new UsageError(`unknown argument: ${sanitizeText(a, 40)}`);
    const v = rest[i + 1];
    if (v === undefined || (v.startsWith('--') && v.length > 2)) throw new UsageError(`missing value for ${a}`);
    if (flags.has(a)) throw new UsageError(`duplicate flag ${a}`);
    flags.set(a, v);
    i++;
  }
  for (const req of ['--receipt', '--intent', '--origin']) if (!flags.has(req)) throw new UsageError(`missing required ${req}`);
  return { command, flags };
}

function intFlag(flags: Map<string, string>, name: string, dflt: number, min: number, max: number): number {
  const v = flags.get(name);
  if (v === undefined) return dflt;
  if (!/^[1-9][0-9]{0,6}$/.test(v)) throw new UsageError(`${name} must be a positive integer`);
  const n = Number(v);
  if (n < min || n > max) throw new UsageError(`${name} must be in ${min}..${max}`);
  return n;
}

/** Accepts the consumer's own Intent or NormalizedIntent. */
export function parseExpectedIntent(v: unknown): NormalizedIntent {
  if (!isPlainObject(v)) throw new UsageError('intent file must contain a JSON object');
  const candidate = 'requestId' in v ? v : { ...v, requestId: 'consumer-expected-intent' };
  const r = validateIntent(candidate);
  if (!r.ok) throw new UsageError(`intent invalid: ${r.errors.map((e) => sanitizeText(e, 80)).join('; ')}`);
  return normalizeIntent(r.value);
}

/** Extracts the receipt from the accepted wrappers. Anything else is passed through (and will be refused as SCHEMA). */
export function unwrapReceipt(v: unknown): unknown {
  if (isPlainObject(v) && !('payload' in v)) {
    if ('receipt' in v && Object.keys(v).length === 1) return v.receipt;
    if ('assessment' in v && isPlainObject(v.assessment) && 'receipt' in v.assessment) return v.assessment.receipt;
  }
  return v;
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function receiptSummary(r: SignedReceipt): Record<string, string | number> {
  const p = r.payload;
  return {
    receiptId: sanitizeText(p.receiptId),
    decision: p.decision,
    revision: p.revision,
    environment: p.environment,
    issuer: sanitizeText(p.issuer),
    audience: sanitizeText(p.audience),
    kid: sanitizeText(p.kid),
    issuedAt: sanitizeText(p.issuedAt),
    expiresAt: sanitizeText(p.expiresAt),
  };
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  let command: string;
  let flags: Map<string, string>;
  let cfg: VerifierConfig;
  let intent: NormalizedIntent;
  let receipt: unknown;
  let statusUrlFor: (id: string) => string;
  let timeoutMs: number;
  try {
    ({ command, flags } = parseArgs(argv));
    const allowInsecure = flags.get('--allow-insecure-localhost') === 'true';
    let ep: ReturnType<typeof liveEndpoints>;
    try {
      ep = liveEndpoints(flags.get('--origin') as string, { allowInsecureLoopback: allowInsecure });
    } catch (e) {
      throw new UsageError(`--origin: ${(e as Error).message}`);
    }
    const issuer = flags.get('--issuer') ?? ep.issuer;
    if (!/^https:\/\/[^\s]+$/.test(issuer) || issuer.length > 256) throw new UsageError('--issuer must be an https URI (receipts only carry https issuers)');
    const audience = flags.get('--audience') ?? DEFAULT_AUDIENCE;
    if (audience.length < 1 || audience.length > 128) throw new UsageError('--audience must be 1..128 chars');
    const policyHash = flags.get('--policy-hash') ?? null;
    if (policyHash !== null && !HASH_RE.test(policyHash)) throw new UsageError('--policy-hash must be 64 lowercase hex chars');
    const maxTtlSec = intFlag(flags, '--max-ttl-sec', DEFAULT_MAX_TTL_SEC, 1, 86_400);
    timeoutMs = intFlag(flags, '--timeout-ms', DEFAULT_TIMEOUT_MS, 1, 60_000);

    const receiptPath = flags.get('--receipt') as string;
    const intentPath = flags.get('--intent') as string;
    if (intentPath === '-') throw new UsageError('--intent must be a file (stdin is reserved for --receipt -)');
    let intentText: string;
    let receiptText: string;
    try {
      intentText = await io.readText(intentPath, MAX_INPUT_BYTES);
    } catch {
      throw new UsageError('cannot read --intent file (missing, unreadable or larger than 64 KiB)');
    }
    try {
      receiptText = receiptPath === '-' ? await io.readStdin(MAX_INPUT_BYTES) : await io.readText(receiptPath, MAX_INPUT_BYTES);
    } catch {
      throw new UsageError('cannot read --receipt input (missing, unreadable or larger than 64 KiB)');
    }
    const intentJson = parseJson(intentText);
    if (!intentJson.ok) throw new UsageError('intent file is not valid JSON');
    intent = parseExpectedIntent(intentJson.value);
    const receiptJson = parseJson(receiptText);
    receipt = receiptJson.ok ? unwrapReceipt(receiptJson.value) : null; // invalid JSON => refused as SCHEMA
    statusUrlFor = ep.statusUrl;
    cfg = { issuer, audience, keysetUrl: ep.keysetUrl, statusUrl: ep.statusUrl, fetch: io.fetch, clock: io.clock, expectedPolicyHash: policyHash, maxTtlSec };
  } catch (e) {
    if (e instanceof UsageError) {
      if (e.message) io.err(`error: ${e.message}\n\n`);
      io.err(USAGE);
      return 2;
    }
    io.err('error: unexpected failure while reading inputs\n');
    return 2;
  }

  let result: { proceed: boolean; refusals: RefusalCode[]; checkedAt: string };
  try {
    result = await verifyForAction(receipt, intent, cfg, { timeoutMs });
  } catch {
    io.err('error: verifier configuration rejected\n');
    return 2;
  }
  const shaped = validateSignedReceiptShape(receipt);
  const summary = shaped.ok ? receiptSummary(shaped.value) : null;
  const statusEndpoint = shaped.ok && SAFE_RECEIPT_ID_RE.test(shaped.value.payload.receiptId) ? statusUrlFor(shaped.value.payload.receiptId) : null;
  const checkedAtMs = parseRfc3339(result.checkedAt) as number;
  const windowCloses = toRfc3339(checkedAtMs + DEFAULT_MAX_ACTION_DELAY_MS);

  if (command === 'verify') {
    const report = {
      tool: 'meku-sentinel-verify',
      hypothetical: true,
      proceed: result.proceed,
      verdict: result.proceed ? 'WOULD PROCEED (no action taken)' : 'REFUSE',
      refusals: result.refusals,
      checkedAt: result.checkedAt,
      actionWindowClosesAt: result.proceed ? windowCloses : null,
      expected: { issuer: sanitizeText(cfg.issuer), audience: sanitizeText(cfg.audience), policyHash: cfg.expectedPolicyHash, maxTtlSec: cfg.maxTtlSec, intent },
      endpoints: { keyset: sanitizeText(cfg.keysetUrl, 300), status: statusEndpoint === null ? null : sanitizeText(statusEndpoint, 400) },
      receipt: summary,
      note: 'Verification only. No transaction was built, signed or sent. Status can change right after this check (TOCTOU): act within the window or re-verify.',
    };
    io.out(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const lines = [
      'MEKU SENTINEL :: independent consumer demo (HYPOTHETICAL)',
      '  This consumer never trades, never signs transactions and holds no signing material.',
      `  intent   ACQUIRE ${intent.usdNotional} USD of ${intent.mint} under ${intent.policyId}`,
      `  receipt  ${summary ? `${summary.receiptId} rev ${summary.revision} ${summary.decision} (${summary.environment}, kid ${summary.kid})` : 'malformed'}`,
      `  keyset   ${sanitizeText(cfg.keysetUrl, 300)}`,
      `  status   ${statusEndpoint === null ? 'not queried (receipt malformed or unsafe id)' : `${sanitizeText(statusEndpoint, 400)} (fetched fresh, cache: no-store)`}`,
      `  checked  ${result.checkedAt}`,
      result.proceed
        ? `  window   act before ${windowCloses} or re-verify (status may change right after this check)`
        : `  reasons  ${result.refusals.length} refusal(s)`,
      result.proceed ? 'WOULD PROCEED (no action taken)' : `REFUSE: ${result.refusals.join(',')}`,
    ];
    io.out(`${lines.join('\n')}\n`);
  }
  return result.proceed ? 0 : 1;
}
