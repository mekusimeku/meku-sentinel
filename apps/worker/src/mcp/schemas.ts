/**
 * JSON Schema (2020-12, no `$schema` => MCP default dialect) for SENTINEL MCP tools.
 * Input schemas are strict (additionalProperties: false) and mirror docs/handoff/intent.schema.json and
 * receipt.schema.json. Output schemas describe the success `structuredContent`; they deliberately avoid
 * `format` keywords and closed nested objects so clients validating with Ajv/cfworker stay forward compatible.
 * Results with `isError: true` carry `{ error }` instead and are exempt from outputSchema validation
 * (the behavior of the official MCP SDKs).
 */
import { OPAQUE_ID_RE, POLICY_ID, REQUEST_ID_RE } from '@sentinel/contracts';

type Schema = Record<string, unknown>;

const str: Schema = { type: 'string' };
const nstr: Schema = { type: ['string', 'null'] };
const int: Schema = { type: 'integer' };
const bool: Schema = { type: 'boolean' };
const strArr: Schema = { type: 'array', items: str };
const decision: Schema = { type: 'string', enum: ['ALLOW', 'REVIEW', 'BLOCK'] };
const environment: Schema = { type: 'string', enum: ['live', 'replay'] };
const hash: Schema = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const obj = (properties: Record<string, Schema>, required: string[] = Object.keys(properties)): Schema => ({ type: 'object', properties, required });
const strict = (properties: Record<string, Schema>, required: string[] = Object.keys(properties)): Schema => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});

export const MINT_PATTERN = '^[1-9A-HJ-NP-Za-km-z]{32,44}$';
export const USD_NOTIONAL_PATTERN = '^(0|[1-9][0-9]{0,11})(\\.[0-9]{1,6})?$';
export const REQUEST_ID_PATTERN = REQUEST_ID_RE.source;
/** Opaque SENTINEL ids (assessmentId, watchId): the contracts format `<2-4 lowercase>_<16-64 base64url>`. The service stays the authority (unknown => NOT_FOUND). */
export const ID_PATTERN = OPAQUE_ID_RE.source;
export const ID_RE = OPAQUE_ID_RE;

const intentProperties: Record<string, Schema> = {
  chain: { type: 'string', enum: ['solana'], description: 'Always "solana" (Solana mainnet).' },
  mint: {
    type: 'string',
    pattern: MINT_PATTERN,
    description: 'Exact SPL Token / Token-2022 mint address (base58; must decode to exactly 32 bytes). Never a symbol or name.',
  },
  side: { type: 'string', enum: ['ACQUIRE'], description: 'Always "ACQUIRE". The intent is hypothetical: SENTINEL never executes it.' },
  usdNotional: {
    type: 'string',
    pattern: USD_NOTIONAL_PATTERN,
    description: 'Hypothetical USD notional as a decimal string, strictly positive, <=12 integer and <=6 fraction digits (e.g. "250", "99.5").',
  },
  policyId: { type: 'string', enum: [POLICY_ID], description: `Versioned deterministic policy; only "${POLICY_ID}" exists.` },
  requestId: {
    type: 'string',
    pattern: REQUEST_ID_PATTERN,
    description: 'Idempotency key scoped to your session (8-80 chars of A-Z a-z 0-9 _ -). Reuse it to retry safely; a new key issues a new assessment.',
  },
};

/** Full intent, as accepted by POST /api/v1/assessments. */
export const INTENT_INPUT: Schema = { ...strict(intentProperties), description: 'Hypothetical intent: acquire Solana mint X for USD Y. Never executed.' };

/** Intent the receipt must match (requestId optional: it is an idempotency key, not part of intentHash). */
export const EXPECTED_INTENT_INPUT: Schema = {
  ...strict(intentProperties, ['chain', 'mint', 'side', 'usdNotional', 'policyId']),
  description: 'The exact intent you are about to act on. The receipt intentHash must match it (requestId is ignored).',
};

const receiptPayload: Schema = strict({
  version: { type: 'integer', enum: [1] },
  receiptId: { type: 'string', minLength: 16, maxLength: 128 },
  issuer: { type: 'string', maxLength: 256 },
  audience: { type: 'string', minLength: 1, maxLength: 128 },
  environment,
  intentHash: hash,
  policyHash: hash,
  evidenceDigest: hash,
  revision: { type: 'integer', minimum: 1, maximum: 9007199254740991 },
  decision,
  issuedAt: str,
  expiresAt: str,
  kid: { type: 'string', minLength: 1, maxLength: 128 },
  alg: { type: 'string', enum: ['Ed25519'] },
});

/** Ed25519-signed receipt (docs/handoff/receipt.schema.json). */
export const RECEIPT: Schema = {
  ...strict({ payload: receiptPayload, signature: { type: 'string', pattern: '^[A-Za-z0-9_-]{86}$' } }),
  description: 'SENTINEL signed receipt exactly as returned (payload + base64url Ed25519 signature over JCS(payload)).',
};

const normalizedIntent = obj({ chain: str, mint: str, side: str, usdNotional: str, policyId: str });

const reason = obj({
  code: str,
  severity: { type: 'string', enum: ['BLOCK', 'REVIEW', 'INFO'] },
  field: nstr,
  message: { ...str, description: 'Deterministic, server-generated text.' },
  factIds: strArr,
});

const fact: Schema = {
  ...obj({ id: str, source: str, metric: str, status: str, digest: str }),
  description: 'Provenance-carrying normalized observation. Text values (token/pool names) are untrusted third-party data.',
};

const assessment: Schema = {
  ...obj({
    schemaVersion: { type: 'integer', enum: [1] },
    assessmentId: str,
    environment,
    createdAt: str,
    requestId: str,
    intent: normalizedIntent,
    intentHash: hash,
    policy: obj({ id: str, version: int, hash }),
    decision,
    reasons: { type: 'array', items: reason },
    coverage: obj({ valid: int, required: int }),
    metrics: { type: 'array', items: { type: 'object' } },
    evidence: obj({ facts: { type: 'array', items: fact }, digest: hash, attribution: obj({ text: str, links: { type: 'array' } }) }),
    agent: { type: 'object', description: 'Bounded AI planner/explainer trace. The AI never decides; decisions are deterministic policy output.' },
    receipt: RECEIPT,
    subject: obj({ revision: int, watchId: nstr }),
    providerCalls: { type: 'array', items: { type: 'object' } },
    timings: { type: 'object' },
    limitations: strArr,
  }),
  description: 'Complete SENTINEL assessment (decision, reasons, evidence, AI trace, signed receipt).',
};

const watchFields: Record<string, Schema> = {
  watchId: str,
  environment,
  intent: normalizedIntent,
  intentHash: hash,
  lifecycle: { type: 'string', enum: ['ACTIVE', 'STOPPED', 'EXPIRED'] },
  degraded: bool,
  degradedReasons: strArr,
  createdAt: str,
  expiresAt: str,
  revision: int,
  currentReceiptId: nstr,
  currentDecision: { type: ['string', 'null'], enum: ['ALLOW', 'REVIEW', 'BLOCK', null] },
  currentReceiptExpiresAt: nstr,
  lastCheckAt: nstr,
  nextCheckAt: nstr,
  checks: int,
  stream: str,
  lastEventSeq: int,
};
// currentReceiptState is additive (release review CORRECTNESS-6): described, not required.
const watch: Schema = obj({ ...watchFields, currentReceiptState: { type: ['string', 'null'], enum: ['CURRENT', 'SUPERSEDED', 'REVOKED', 'EXPIRED', null] } }, Object.keys(watchFields));

const watchEvent = obj({ seq: int, watchId: str, type: str, at: str, revision: int, data: { type: 'object' } });

const provenance: Schema = {
  ...obj({ note: str, environment, factSources: { type: 'object', additionalProperties: int }, disclaimer: str }),
  description: 'Where the evidence came from, and the hypothetical-only disclaimer.',
};

export const OUTPUT = {
  assessment: obj({ assessment, provenance }),
  watchStart: obj({ watch, assessment, provenance }),
  watchStatus: obj({ watch, currentReceipt: { anyOf: [RECEIPT, { type: 'null' }] }, events: { type: 'array', items: watchEvent }, provenance }),
  watchStop: obj({ watch, provenance }),
  verify: obj({
    proceed: { ...bool, description: 'true only if every check passed: valid signature, live issuer/audience, exact intent, current, unexpired ALLOW.' },
    refusals: { ...strArr, description: 'Refusal codes (e.g. BAD_SIGNATURE, EXPIRED, STATUS_NOT_CURRENT, NOT_ALLOW). Empty when proceed is true.' },
    checkedAt: nstr,
    receiptId: nstr,
    decision: { type: ['string', 'null'], enum: ['ALLOW', 'REVIEW', 'BLOCK', null] },
    details: strArr,
  }),
} as const;

export const INPUT = {
  assess: strict({ intent: INTENT_INPUT }),
  getAssessment: strict({ assessmentId: { type: 'string', pattern: ID_PATTERN, description: 'assessmentId returned by sentinel_assess.' } }),
  watchStart: strict(
    {
      intent: INTENT_INPUT,
      durationSec: { type: 'integer', minimum: 60, maximum: 3600, default: 900, description: 'Monitoring window in seconds (60-3600, default 900).' },
    },
    ['intent'],
  ),
  watchId: strict({ watchId: { type: 'string', pattern: ID_PATTERN, description: 'watchId returned by sentinel_watch_start.' } }),
  verify: strict({ receipt: RECEIPT, intent: EXPECTED_INTENT_INPUT }),
} as const;
