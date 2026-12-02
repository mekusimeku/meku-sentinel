# @sentinel/client: independent SENTINEL receipt consumer

A small verifier that a machine runs **before** a hypothetical action. It decides `PROCEED` or `REFUSE` from public data
only. It never trades, never builds or signs transactions, and holds no signing material. A source-scan test fails the
build if trading, transaction, wallet or key-generation identifiers appear in `src/`.

## What a receipt is

```jsonc
{
  "payload": {
    "version": 1, "receiptId": "...", "issuer": "https://<origin>", "audience": "...", "environment": "live",
    "intentHash": "<sha256 hex of JCS(normalized intent)>", "policyHash": "<sha256 hex>", "evidenceDigest": "<sha256 hex>",
    "revision": 1, "decision": "ALLOW|REVIEW|BLOCK", "issuedAt": "RFC3339", "expiresAt": "RFC3339",
    "kid": "live-yyyymmdd-xxxxxxxx", "alg": "Ed25519"
  },
  "signature": "<86-char base64url Ed25519 signature over UTF-8 bytes of RFC 8785 JCS(payload)>"
}
```

Kids have exactly one form: `${environment}-YYYYMMDD-` followed by 8 base64url characters (for example `live-20261202-O5c5_NNW`). An
operator-provisioned key gets a kid derived from its own public key, in the same form. A live keyset containing any other kid is refused
whole (`KEYSET_UNAVAILABLE`).
The receipt never names a key URL. The verifier resolves `kid` only in the keyset it fetched from the configured
origin (`/.well-known/sentinel-keys.json`). Replay (Challenge Lab) receipts use `environment: "replay"`, issuer
`<origin>/replay` and `replay-` kids. A live consumer always refuses them.

## `verifyForAction(receipt, expectedIntent, cfg)`

It returns `{ proceed, refusals, checkedAt }`. `proceed` is true only when there are no refusals. Every failed check
is reported, in this fixed order:

| Code | Refused when |
| --- | --- |
| `SCHEMA` | the receipt shape is not exactly v1 (unknown fields, wrong types, non-canonical sizes, or `expiresAt <= issuedAt`) |
| `ALG` | `alg` is not `Ed25519` |
| `UNKNOWN_KID` | `kid` is not a trusted `live-` key in the fetched keyset |
| `REVOKED_KEY` | the key is `revoked`, or outside `[notBefore, notAfter)` at check time or at `issuedAt`. A `retiring` key still verifies during rotation overlap |
| `BAD_SIGNATURE` | Ed25519 verification over JCS(payload) fails, or the base64url signature is not canonical |
| `WRONG_ISSUER` / `WRONG_AUDIENCE` | the value is not an exact match for the consumer's configuration |
| `NOT_LIVE` | `environment` is not `live`, or `kid` does not start with `live-` |
| `INTENT_MISMATCH` | `intentHash` is not the hash of the consumer's **own** expected intent |
| `POLICY_MISMATCH` | the pinned `expectedPolicyHash` differs, or the status reports another policy hash |
| `POLICY_NO_LONGER_CURRENT` | the status says `policyCurrent: false` |
| `NOT_YET_VALID` / `EXPIRED` / `TTL_TOO_LONG` | `issuedAt` is later than now + 5 s; `expiresAt <= now`; the lifetime exceeds `maxTtlSec` |
| `STATUS_UNAVAILABLE` | the status could not be fetched fresh (network error, timeout, non-200, redirect, wrong content type, more than 8 KiB, invalid JSON, another receipt's or a replay status, a `checkedAt` more than 5 s before the request began or more than 5 s after it ended, or an unsafe receipt id) |
| `STATUS_NOT_CURRENT` | `state` is not `CURRENT`, or the decision or timestamps differ from the receipt |
| `REVISION_MISMATCH` | `status.revision`, `status.currentRevision` and `payload.revision` are not all equal |
| `NOT_ALLOW` | `decision` is not `ALLOW` |
| `KEYSET_UNAVAILABLE` | the keyset could not be fetched, or it is not the live keyset of `cfg.issuer` |

On every call, the verifier fetches both documents with `cache: 'no-store'`, `redirect: 'manual'`, an abort signal and a
hard deadline. The deadline holds even if the injected `fetch` ignores the signal. Nothing is cached. An optional
fourth argument `{ timeoutMs }` sets the per-request deadline (default 5000 ms).

### TOCTOU limitation

The status can change (revoked, superseded, or policy rotated) immediately after the check. A positive result covers
only a short window. Act within `DEFAULT_MAX_ACTION_DELAY_MS` (2 s) of `checkedAt`, which `withinActionWindow` checks,
and re-verify after that. Short receipt TTLs limit the exposure but do not remove it. No client-side check can make a
check-then-act sequence atomic.

## CLI

Node 22.18 or later runs the TypeScript sources directly:

```sh
node packages/client/src/cli.ts verify        --receipt receipt.json --intent my-intent.json --origin https://<deployment>
node packages/client/src/cli.ts consumer-demo --receipt -            --intent my-intent.json --origin https://<deployment> \
     [--audience <s>] [--policy-hash <hex64>] [--issuer <https uri>] [--max-ttl-sec 300] [--timeout-ms 5000]
```

- `--receipt` accepts a `SignedReceipt`, `{"receipt": ...}` or `{"assessment": {"receipt": ...}}`, from a file or stdin (`-`).
- `--intent` is **your** expected intent (`Intent` or `NormalizedIntent`). It is never taken from the server's response.
- `verify` prints a JSON report. `consumer-demo` prints a HYPOTHETICAL verdict line: `WOULD PROCEED (no action taken)`
  or `REFUSE: CODE,CODE`.
- Exit codes: `0` = would proceed, `1` = refuse, `2` = usage or input error (including `--help`).
- The CLI contacts only `GET /.well-known/sentinel-keys.json` and `GET /api/v1/receipts/:id/status`. Receipt text is
  sanitized before printing (control, bidi and line-separator characters are escaped).
- `--allow-insecure-localhost` permits an `http://127.0.0.1`/`localhost` origin for local development only.
  Receipts always carry an https issuer, so pass `--issuer` as well.
