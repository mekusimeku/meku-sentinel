# SENTINEL2 engineering record: authenticated devnet RPC access and human-authority boundaries

Worker SENTINEL2, Operation Eternal: Second Mind, round 2. Date 2026-12-08.

- Repository: `meku-sentinel`. Branch: `fable/second-mind-sentinel-rpc-auth-20261208`, cut from `origin/main` at `1b7b61f`.
- Not pushed, no pull request, not deployed. The chief pushes.
- The branch of draft PR #6 (`fable/second-mind-sentinel3-guard-reread-20261208`, `6c1be43`) was not modified.

## Evidence tier: LOCAL only

Everything below was run in a session with no `node_modules`, no TypeScript compiler, no Workers runtime and no network
use by the tests.

- Tests ran under plain node with a local resolver and a small shim for `vitest` (`describe`/`it`/`expect` over
  `node:test`). They are written in the repository's vitest style so CI can run them; **CI has not run them**.
- "Probe" means: the real `SentinelCore` class and the real router loaded under node with a stand-in for
  `cloudflare:workers` and `node:sqlite` in place of Durable Object SQLite. That is **not workerd**: no input/output
  gates, no RPC serialisation between Worker and Durable Object, node's event loop and node's WebCrypto.
- The devnet provider is always a scripted function. No real provider, key, Cloudflare account or deployed Worker was
  touched. Nothing here is hosted, physical or chain-verified evidence.
- **Typecheck NOT RUN.** Types were kept simple and reviewed by reading; two likely errors found that way were
  corrected (`1a1180a`). `pnpm build` NOT RUN.

## Commits (oldest first)

| Commit | Subject |
|---|---|
| `c839307` | D-07: optional host-bound RPC provider key, bounded 429 retry, sanitized failure detail |
| `043cfe6` | S2-01: kill switch, STOP epoch and revocation are read after the signing key is obtained |
| `3a08be9` | S2-02: one hourly ceiling for all guest sessions on tx-assessments |
| `5aaf519` | S2-03: stop-epoch sync parser no longer repeats caller-supplied field names; boundary tests |
| `ed2b4d7` | S2-04: a malformed `SENTINEL_DEVNET_STOP_EPOCH` can no longer block the operator kill switch |
| `52b341b` | S2-05: one quota unit per assessment, however often the route reads the guard |
| `1a1180a` | Founder steps for the RPC key; local probes; two test typing corrections |
| (this file) | this record |

## Task 1: D-07 for SENTINEL

Founder decision: a free authenticated RPC key per Worker, zero spend, secure secret storage.

### What was built

| Property | Where | Test |
|---|---|---|
| Optional secret `SOLANA_DEVNET_RPC_API_KEY`, typed in `apps/worker/src/env.ts`, never a wrangler var | `env.ts`, `devnet-tx-route.ts` | RPC-ROUTE-05 |
| Sent as one header (default `x-api-key`; `SOLANA_DEVNET_RPC_API_KEY_HEADER` is a plain var) | `packages/evidence/src/devnet-tx-rpc.ts` `bindDevnetRpcApiKey` | RPC-AUTH-01, RPC-ROUTE-01 |
| Only https, only the exact host of the validated `SOLANA_DEVNET_RPC_URL` | `headersFor` | RPC-AUTH-02 |
| Never a look-alike host (suffix, prefix, subdomain, parent, userinfo trick, trailing dot, other port, typo, homoglyph) | `headersFor` | RPC-AUTH-02 |
| Never on a redirect (`redirect: "manual"`; a 3xx is a failure) | `postJsonRpc` | RPC-AUTH-03, RPC-ROUTE-02 |
| Never over http or to a loopback / non-public host, even in localhost test mode | `bindDevnetRpcApiKey` | RPC-AUTH-04 |
| A malformed key (spaces, line break, under 8 or over 512 characters, non-ASCII, non-string) attaches nothing | `bindDevnetRpcApiKey` | RPC-AUTH-05 |
| Reserved or malformed header names are refused (no silent fallback) | `bindDevnetRpcApiKey` | RPC-AUTH-05 |
| HTTP 429 with absent or short (<= 2 s) Retry-After: one retry of the byte-identical request, inside the same deadline | `postJsonRpc`, `classifyDevnetRpcRetryAfter` | RPC-AUTH-06, RPC-AUTH-07, RPC-ROUTE-03 |
| Long, dated or malformed Retry-After, or a wait that does not fit the deadline: no retry | same | RPC-AUTH-08 |
| 400, 401, 402, 403, 404, 408, 409, 425, 500, 502, 503, 504, timeout, network error: never retried | same | RPC-AUTH-09 |
| Failure detail = fixed vocabulary + HTTP status + host name + JSON-RPC method (+ attempts, Retry-After class, key sent or not) | `DevnetRpcFailureDetail`, `formatDevnetRpcFailureDetail` | RPC-AUTH-10 |
| Detail reaches the caller as response header `x-sentinel-rpc-failure`, on a DENY only | `devnet-tx-route.ts` | RPC-ROUTE-02, RPC-ROUTE-03 |
| Key never in a result, receipt, response body, response header, signer input or thrown error, even when the provider echoes it | all of the above | RPC-AUTH-11, RPC-ROUTE-01, RPC-ROUTE-02, RPC-ROUTE-04 |
| Provider simulation-error text is redacted before it is cut to length (no partial key at the cut) | `formatSimulationErr` | RPC-AUTH-11 |
| Nothing is logged in the two modules that handle the key | source check + console capture | RPC-AUTH-12, RPC-ROUTE-05 |
| Fail closed unchanged: every RPC failure yields a signed DENY that the client verifier refuses | `devnet-tx-route.ts` | RPC-ROUTE-02 (17 failure kinds x with/without key) |
| Secret scan knows the new name, also in the JSON form used by wrangler vars | `scripts/secret-scan.mjs` | RPC-ROUTE-05; scan run: 0 findings |

Reason codes of the signed DENY were compared between `1b7b61f` and this branch for genesis 500 / 429 and simulation
500 / 429: identical. Only the number of requests differs for a 429 (the one retry).

Eleven source mutations (host check removed, https check removed, retry on 503, unbounded retries, redirect follow,
no redaction, loopback binding, long Retry-After waited, deadline ignored, body changed on retry, key exposed as a
property) each make at least one new test fail.

Founder steps: `docs/second-mind-sentinel/RPC_SECRET_ENTRY.md`.

### Limits of Task 1

- The header name the real provider expects, and the real limits of the account, are **NOT VERIFIED**.
- A provider that only accepts the key inside the URL or as `Authorization: Bearer` is not supported by this mechanism.
- The key is bound to whatever host `SOLANA_DEVNET_RPC_URL` names. Changing that variable re-binds the key to the new
  host. This is written in `env.ts` and in the Founder steps (see decision D-c).
- Behaviour on a deployed Worker, and whether this project's deploy keeps a dashboard-entered secret: NOT VERIFIED.

## Task 2: boundary review

### Defects found and fixed

| ID | Severity | Where (at `1b7b61f` unless stated) | What | Regression | Fix |
|---|---|---|---|---|---|
| S2-01 | MED | `apps/worker/src/core.ts:1304-1330` | `signDevnetTxDecision` read revocation, kill switch and STOP epoch, built the decision, and only then awaited the signing key. A change during that await was signed as ALLOW. | SIGN-01, SIGN-02, SIGN-03; DO-PROBE-01..03 | `043cfe6` |
| S2-02 | MED | `apps/worker/src/core.ts:1167` | No ceiling on the total of guest tx assessments: per-session, per-client and per-network caps multiply with free guest sessions. Each assessment can spend RPC calls on the provider key. | LIMIT-01..04; DO-PROBE-10 | `3a08be9` |
| S2-03 | LOW | `apps/worker/src/devnet-tx-route.ts:57` | 400 body of the stop-epoch sync route repeated up to 40 characters of a caller-chosen field name. | SYNC-02; ROUTE-PROBE-03 | `5aaf519` |
| S2-04 | HIGH, needs a malformed variable | `apps/worker/src/core.ts:676` | With `SENTINEL_DEVNET_STOP_EPOCH` malformed, `adminKillSwitch(true)` threw inside its transaction: 503 and the kill switch stayed OFF for the whole service. | SYNC-04; DO-PROBE-11 | `ed2b4d7` |
| S2-05 | MED, in the combination with PR #6 | `6c1be43` `apps/worker/src/devnet-tx-route.ts:230` with `apps/worker/src/index.ts:145` | The SENTINEL-3 re-read uses the quota-consuming guard: two quota units per assessment (measured). With an odd cap the refused read can be the second one, after the RPC calls were spent (by reading the code; not measured). | LIMIT-05; QUOTA-PROBE-01 | `52b341b` |

Reproduction results on the real classes (probes, LOCAL stand-in):

- S2-01 at `1b7b61f`, first signature (the key is generated, which awaits): kill switch engaged during the await ->
  signed ALLOW with `stopEpoch` 1 while the switch had moved the epoch to 2; epoch sync during the await -> signed ALLOW
  with the old epoch; session revoked during the await -> signed ALLOW. After the fix: DENY
  `[KILL_SWITCH_ACTIVE, STALE_STOP_EPOCH]`, DENY `[STALE_STOP_EPOCH]` with the live epoch, `UNAUTHORIZED`.
  Whether workerd can deliver another event during that particular await is **NOT VERIFIED**. The fix makes the order
  independent of the answer: key first, then one synchronous section that reads the guard and builds the receipt, then
  one more guard read after the signature (an ALLOW is discarded if anything changed).
- S2-02 at `1b7b61f`: 400 guest sessions from 400 networks were admitted 12,000 times in one hour. After: 120, then
  `QUOTA_EXCEEDED`. Partner API keys are outside that ceiling and keep their own cap.
- S2-04 at `1b7b61f` with the variable `ten`, `-1`, `1.5`, `1e3`: `adminKillSwitch` -> `PROVIDER_UNAVAILABLE`,
  `health.killSwitch` false. After: the switch engages, the stored epoch moves 6 -> 7, the switch can be released.
- S2-05: one guest session gets 30 ALLOWs per hour at `1b7b61f` and on this branch, 15 at `6c1be43` and on a trial
  merge of `6c1be43` with this branch before `52b341b`; 30 on a trial merge after `52b341b`.

### Review items

| Item | Result | Evidence |
|---|---|---|
| Kill switch: devnet ALLOW is re-checked at signing | DEFECT S2-01, fixed | SIGN-01..03, DO-PROBE-01, DO-PROBE-04, ROUTE-PROBE-05 |
| Kill switch: mainnet ACQUIRE ALLOW is refused at commit while the switch is on | VERIFIED | existing `tests/unit/decision-races.test.ts` 14/14 ("the commit itself refuses an ALLOW while the switch is on, even if the caller read stale conditions") |
| Kill switch: the Challenge Lab (replay) object is not covered | by design (docs/API.md: live environment only) | read only |
| Kill switch can always be engaged | DEFECT S2-04, fixed | SYNC-04, DO-PROBE-11 |
| STOP sync: who may call it | VERIFIED: sync token or admin token only; guest session, partner API key, near-miss tokens, other schemes and other headers are refused; the sync token is not an admin credential; unset or malformed secrets disable the route (503) | SYNC-01, ROUTE-PROBE-02 |
| STOP sync: monotonic | VERIFIED: lower -> stale (409), equal -> accepted without movement | DO-PROBE-05, ROUTE-PROBE-02 |
| STOP sync: bounded step | VERIFIED: +1000 accepted, +1001 refused | DO-PROBE-05 |
| STOP sync: cannot clear the kill switch | VERIFIED | DO-PROBE-05, DO-PROBE-06 |
| STOP sync: replay of an old request | VERIFIED: a replayed lower value is stale, a replayed equal value changes nothing. There is no nonce; none is needed while the write is monotonic. | DO-PROBE-05 |
| STOP sync: restart | VERIFIED in the stand-in (new instance on the same storage): stored epoch and kill switch survive | DO-PROBE-06 |
| STOP sync: env floor vs stored value | VERIFIED: the maximum wins; a malformed variable fails closed. Observation S2-O1 below. | DO-PROBE-06, DO-PROBE-07, SYNC-03 |
| Policy revision: evaluated under one, signed under another | VERIFIED within a request: the signer never changes the revision and the signature covers it. Across a deploy (old Worker, new object): NOT VERIFIED. | SIGN-03, SIGN-04, VERIFY-01 |
| Policy revision: format validation | VERIFIED at the receipt builder (a malformed revision is never signed). Observation S2-O3 below. | SIGN-04, VERIFY-06 |
| Receipts: canonical payload covers every field a verifier relies on | VERIFIED: 19 fields, all signed; a change or removal of any one is refused | VERIFY-01; existing `devnet-tx-receipt.test.ts` |
| Receipts: receiptId uniqueness | VERIFIED as far as a test can: 128 random bits, 200 signatures, no repeat. Not enforced by storage (devnet receipts are not stored). | SIGN-05 |
| Receipts: a DENY never verifies as ALLOW | VERIFIED, including issuer-signed inconsistent payloads | VERIFY-02 |
| Receipts: field order, duplicate keys, unicode | VERIFIED: order is irrelevant (canonical form); a duplicate key that changes a value breaks the signature; extra fields, non-ASCII look-alikes, full-width digits, zero-width characters and lone surrogates are refused | VERIFY-08 |
| Client verifier: key validity window | VERIFIED: notBefore inclusive, notAfter exclusive, for "now" and for the evaluation time | VERIFY-03 |
| Client verifier: keyId confusion or fallback | VERIFIED: exact kid match in the pinned keyset, no fallback, unusable keysets refused whole | VERIFY-04 |
| Client verifier: TTL, clock skew, exclusive expiry | VERIFIED: TTL cap 300,000 ms inclusive; skew capped at 5 s and never applied to expiry; last valid instant is expiry - 1 | VERIFY-05 |
| Client verifier: expected epoch required | VERIFIED | VERIFY-06 |
| Client verifier: malformed input | VERIFIED: never throws, never proceeds, for the receipt, signature, key and message arguments. A throwing getter on the caller's own options object is outside that guarantee. | VERIFY-07 |
| Revoked session or API key mid-flight | VERIFIED: refused at the guard read, at signing, during the key await and during the signature. Expiry (not revocation) during a request is not re-checked: observation S2-O9. | SIGN-01, SIGN-02, DO-PROBE-03, DO-PROBE-04, ROUTE-PROBE-05 |
| Rate limiting and budget | DEFECT S2-02 and S2-05, fixed. Per-session cap and zero-quota guard read VERIFIED. | LIMIT-01..05, DO-PROBE-09, DO-PROBE-10, QUOTA-PROBE-01 |
| Error bodies | DEFECT S2-03, fixed. Assessment route, signer errors and RPC failures carry fixed text; no secret in any body or header. | SYNC-02, SIGN-04, RPC-ROUTE-02, RPC-ROUTE-04, ROUTE-PROBE-03 |
| Authentication and origin checks of the three routes | VERIFIED in the stand-in: 401 without a valid credential, 403 for a foreign Origin before any work, 415 / 405 as expected | ROUTE-PROBE-01 |
| Honest semantics of the kill switch | VERIFIED and the code comment corrected (`ed2b4d7`): see below | ROUTE-PROBE-04 |

### What the kill switch does and does not do

Measured (ROUTE-PROBE-04): an ALLOW signed before the switch was engaged still verifies for a verifier that expects the
old STOP epoch; it is refused (`STOP_EPOCH_MISMATCH`) by a verifier that expects the new one.

- The switch prevents **future** decisions: new assessments are signed DENY with zero RPC calls, and an assessment
  already in flight cannot be signed as ALLOW.
- With epoch tracking on (>= 1), engaging the switch moves the STOP epoch by one. A verifier that follows the epoch
  then refuses earlier receipts, also after the switch is released.
- SENTINEL keeps no revocation list for devnet receipts and cannot recall one. A receipt that already left the signer
  stays a valid signature until it expires (at most 5 minutes) for any verifier that has not learned the new epoch.
- Nothing in SENTINEL reverses a transaction that was already submitted. No text in this branch claims otherwise.

### Observations, not changed (decisions needed)

| ID | Observation | Why not changed |
|---|---|---|
| S2-O1 | The env floor of the STOP epoch is not stored. Removing or lowering `SENTINEL_DEVNET_STOP_EPOCH` lowers the active epoch when nothing higher was stored (DO-PROBE-07: 5 -> 0). | Storing it would make a mistyped high value permanent. Operator decision. |
| S2-O2 | With epoch tracking at 0 the kill switch does not move the epoch (DO-PROBE-08). Earlier ALLOWs then stay acceptable until they expire. | By design at `1b7b61f`. Staging sets the variable to 1. Recommendation: keep it >= 1 wherever devnet receipts are issued. |
| S2-O3 | A malformed `SENTINEL_DEVNET_TX_POLICY_REVISION` is silently replaced by `devnet-tx-policy-v1` instead of failing closed (`devnet-tx-route.ts:89`). | The existing test `devnet-tx-route.test.ts` asserts the fallback. Changing it needs an approved test update. A verifier that pins `expectedPolicyRevision` already refuses the mismatch. |
| S2-O4 | When the genesis check cannot be made at all (timeout, 429, 5xx), the signed DENY lists `NON_DEVNET_CLUSTER_FORBIDDEN` next to `DEVNET_SIMULATION_FAILED`, although the cluster is unproven, not proven wrong. | Unchanged behaviour; changing a reason code changes the contract with consumers. The new header `x-sentinel-rpc-failure` tells the two cases apart. |
| S2-O5 | The sync route parses `reason` and drops it. There is no record of who advanced the epoch or why. | Needs a storage decision. |
| S2-O6 | The provider key follows `SOLANA_DEVNET_RPC_URL`: a change of that variable sends the key to the new host. | Documented; an explicit host pin is decision D-c. |
| S2-O7 | The devnet receipt carries no issuer or audience. Binding to the issuer is by the pinned key only; one signing key provisioned in two Workers would make their receipts interchangeable. | Receipt format change. |
| S2-O8 | `expectedPolicyRevision` is optional in the client verifier. | API of the client package. |
| S2-O9 | A credential that expires (not: is revoked) during a request is still signed for. Bounded by the request duration. | Low value; noted. |

### NOT VERIFIED

- Anything in workerd: input/output gates, whether another event can be delivered during the key await (S2-01), the
  Worker-to-object RPC boundary, alarms.
- Behaviour across a real deploy (policy revision skew, secrets surviving a deploy).
- The real provider: header name, limits, responses.
- Type correctness and the production bundle.

## Tests

Harness (repository files, session-local resolver and shim):

```
SENTINEL_ROOT=<repo> node --experimental-transform-types --no-warnings \
  --import /home/claude/sm_tools/register.mjs --test <test files>
```

Probes (self-contained, from the repository root):

```
node --experimental-transform-types --no-warnings \
  --import ./docs/second-mind-sentinel/local-probes/harness/register.mjs \
  --test docs/second-mind-sentinel/local-probes/*.probe.ts
```

`SENTINEL_ROOT=<another checkout>` points the probes at another tree; `PROBE_EXPECT=baseline` prints what that tree
does instead of asserting the fixed behaviour.

### Run at `1a1180a` (focused)

| File | Result |
|---|---|
| `packages/evidence/test/fable_second_mind_rpc_auth.test.ts` (new) | 12 / 12 |
| `tests/unit/fable_second_mind_rpc_route.test.ts` (new) | 5 / 5 |
| `tests/unit/fable_second_mind_sign_guard.test.ts` (new) | 5 / 5 |
| `tests/unit/fable_second_mind_devnet_limits.test.ts` (new) | 5 / 5 |
| `tests/unit/fable_second_mind_stop_sync.test.ts` (new) | 4 / 4 |
| `packages/client/test/fable_second_mind_devnet_verify.test.ts` (new) | 8 / 8 |
| `packages/evidence/test/devnet-tx-rpc.test.ts` (existing) | 14 / 14 |
| `apps/worker/test/devnet-tx-route.test.ts` (existing) | 8 / 8 |
| `packages/client/test/devnet-tx-verify.test.ts` (existing) | 7 / 7 |
| `packages/receipts/test/devnet-tx-receipt.test.ts` (existing) | 4 / 4 |
| `packages/policy/test/devnet-tx-policy.test.ts` (existing) | 20 / 20 |
| `packages/contracts/test/devnet-tx.test.ts` (existing) | 17 / 17 |
| `tests/unit/decision-races.test.ts` (existing) | 14 / 14 |
| **Total (one run, 13 files)** | **123 / 123** (39 new, 84 existing) |
| Local probes (4 files, not CI tests) | 18 / 18 |
| `node scripts/secret-scan.mjs` | 0 findings |

No existing test was deleted, skipped or weakened. `tests/unit/fable_second_mind_support.ts` is a fixture helper.

### Trial merge with draft PR #6

`git merge-tree --write-tree HEAD fable/second-mind-sentinel3-guard-reread-20261208` reports no conflict. On an export of
that merged tree: the 13 files above 127 / 127 (the four extra tests are PR #6's), probes 18 / 18. This is a trial on
an exported tree, not an integrated baseline: nothing was merged.

### Broad comparison (regression signal only)

51 existing node-side test files (packages `contracts`, `policy`, `receipts`, `evidence`, `client`, `agent`,
`tests/unit`, two `apps/worker` unit files; live-network and CLI files excluded) were run on an export of `1b7b61f`
and on this branch at `52b341b`: **identical per file**, 564 passed and 111 failed in both. The failures are limits of
the session harness (missing matchers such as `toBeUndefined`, `it.each`, packages that are not installed). 29 files
are fully green in both trees; the other 22 are inconclusive here and count as NOT RUN.

### NOT RUN

- Every `apps/worker/test/*.integration.test.ts` and `apps/worker/test/matrix/*.matrix.test.ts` (they import
  `cloudflare:test`; Workers runtime). This includes `devnet-tx-route.integration.test.ts`, which is the CI home of the
  Durable Object behaviours touched by S2-01, S2-02 and S2-04. Its guest assessments (about 20 in the file) stay
  below the new ceiling of 120.
- `tests/live/**` and `packages/evidence/test/live.coingecko.test.ts` (network).
- `packages/client/test/cli.test.ts`, `packages/mcp-stdio/test`, `apps/worker/test/mcp*.test.ts`, `tests/matrix`,
  `tests/integration`, `apps/web/test`, Playwright UI tests: not attempted.
- `pnpm typecheck`, `pnpm build`.

## Files changed

Source: `packages/evidence/src/devnet-tx-rpc.ts`, `packages/evidence/src/index.ts`, `apps/worker/src/env.ts`,
`apps/worker/src/devnet-tx-route.ts`, `apps/worker/src/core.ts`, `apps/worker/src/index.ts`,
`apps/worker/src/devnet-tx-signing.ts` (new), `apps/worker/src/devnet-tx-limits.ts` (new), `scripts/secret-scan.mjs`.

No wrangler configuration was changed. No schema change. No new dependency.

Session tooling touched outside the repository: `/home/claude/sm_tools/vitest-shim.mjs` gained `toMatchObject`
(also under `rejects`) and `toBeLessThanOrEqual`; `/home/claude/sm_tools/sentinel2/` holds the first copy of the probes.

## Decisions needed

| ID | Decision | Default in this branch |
|---|---|---|
| D-a | Guest ceiling for devnet tx assessments. 120 per hour is an engineering choice, not a provider figure. Option: `0` (API key required). | 120, variable `SENTINEL_DEVNET_TX_GUEST_PER_HOUR` |
| D-b | Merge order with draft PR #6. Either order merges cleanly; S2-05 only has an effect once both are in. | none |
| D-c | Pin the provider key to a named host (a second plain variable) so that a change of `SOLANA_DEVNET_RPC_URL` cannot move the key (S2-O6). | not built |
| D-d | Store the env floor of the STOP epoch (S2-O1), or keep operator override. | operator override |
| D-e | Fail closed on a malformed policy revision (S2-O3). Needs an approved update of one existing assertion. | unchanged |
| D-f | Report an unreachable genesis check with its own reason instead of `NON_DEVNET_CLUSTER_FORBIDDEN` (S2-O4). | unchanged |
| D-g | Founder action: create the SENTINEL key and enter the secret (`RPC_SECRET_ENTRY.md`). The key has no effect until this branch is deployed by the implementation engineer. | not done |

## Continuation point

1. Run `pnpm typecheck` and `pnpm test:all` on this branch in an environment with the toolchain; fix what the
   compiler reports (the changes were written without one).
2. Add Workers-runtime cases for S2-01, S2-02 and S2-04 to `devnet-tx-route.integration.test.ts` once they can be run.
3. Verify in workerd whether the key await in S2-01 can interleave (closes the NOT VERIFIED above either way).
