# Threat model and safeguards

| Threat | Safeguard (implemented) | Tested by |
|---|---|---|
| Adversarial token metadata / prompt injection | Names/symbols are hostile `text` facts, length-capped; passed to the model only as JSON data in `*_untrusted` fields; model output validated (allowlisted tools, typed args, known evidence ids; prose NFKC-normalized and limited to ASCII letters and basic punctuation, no digits or number words, no reassurance, no decision word other than the decision and never a negated one); linear-time JSON parsing; an empty or failed challenge plan is flagged in the trace note; decision is deterministic | agent unit tests, agent_fault matrix |
| Model tries to override decision/policy | Model has no write path to decision, policy, budgets, URLs, keys or signing; never-upgrade guard | agent_fault matrix (real policy; mutation checks prove an upgrading or finding-dropping planner is caught), engine guard |
| Missing / stale / conflicting data → false ALLOW | Every required field must be OK; staleness, future timestamps, alignment, divergence, supply mismatch → REVIEW; BLOCK precedence | 600 policy + 50 numeric + 50 provider_fault cases |
| Float errors at thresholds | Exact bigint rationals; equality-passes boundaries tested | policy boundary tests |
| API key leak | Server-only secret, header-only, never logged/returned; secret scan of tree, full history, build output and deployed bundle | scripts/secret-scan.mjs |
| Provider outage / 429 / 5xx | ≤2 retries with jitter honoring Retry-After; circuit breaker (401/403 10 min, 429 60 s, 3×5xx 30 s); fields become ERROR → REVIEW | provider_fault matrix |
| Budget exhaustion / cost | Persisted minute/day caps for CoinGecko REST (60/min, 5,000/day; background ≤80 %), RPC, AI calls/day, WS messages/day | budget tests |
| Stale or replayed receipts | ≤30 s TTL, read-time expiry, revision CAS, supersede/revoke on adverse re-check or stop; consumer checks live status every time | receipt_mutation + environment matrices |
| Receipt tampering / key confusion | Ed25519 over RFC 8785 JCS of the full payload; pinned alg, issuer, audience, environment, kid prefix; unknown/revoked keys refused | receipt matrices |
| TOCTOU between check and action | Documented: status can change after a check; consumers must re-check per action and cap check-to-action time | docs |
| Cross-tenant access / IDOR | Opaque random ids; assessments/watches scoped to the session principal; others get 404 | authorization tests |
| Anonymous unbounded monitoring | Guest sessions (per-IP and global rate limits), 2 watches/session, 10 global, ≤60 min | quota tests |
| SSRF / arbitrary proxy | Fixed provider hosts and path templates; mint/pool validated base58 before use; redirects refused; bounded body sizes | evidence tests |
| XSS | UI builds DOM with textContent only; strict CSP (`script-src 'self'`, no inline) | UI tests |
| Receipt outliving its evidence | ALLOW expiry is the minimum of the 30 s TTL and every required field's freshness deadline, including the CoinGecko holder data's `lastUpdated + holderConcentrationMaxAgeSec` when it fills the concentration slot | policy boundary tests |
| Out-of-order commits (an assessment that awaited the model commits after a newer re-check of the same intent) | The subject's current decision is ordered by evidence time: a commit whose evidence is older than the current decision's is refused in the same SQLite transaction (`STALE_EVIDENCE`); the engine collects the mandatory evidence again (once) before signing, else `409` | tests/unit/decision-races.test.ts (fixture interleavings) |
| Kill switch racing an in-flight assessment | Conditions are re-read before every signing attempt and the commit refuses an ALLOW while the switch is on; turning it on revokes every current live ALLOW (interactive included) and every active watch's receipt in one transaction | decision-races unit tests; worker integration test |
| WebSocket price substituting for rejected REST evidence | The stream only refreshes a REST primary price that is OK, of the same pool and older; INVALID / ERROR / MISSING prices (integrity failure, provider error, anomalous trades) stay REVIEW | tests/unit/stream-fusion.test.ts |
| Watch or MCP status presenting a dead receipt as current | `currentDecision` / `currentReceipt` only for a CURRENT receipt of an ACTIVE watch (`currentReceiptState` otherwise); commits from any origin are announced on every active watch of the subject; a BLOCK followed by a REVIEW for missing evidence is labelled `basis: EVIDENCE_UNAVAILABLE` (not a clearance) | decision-races unit tests; MCP tests |
| Latent Token-2022 powers | A transfer hook with no program but a live hook authority (installable at any time) is REVIEW, never ALLOW; see docs/TOKEN_CAPABILITIES.md | policy extension/capability tests; real-decoder test |
| Wrong network / lying or degraded RPC endpoint | Each endpoint must return the mainnet genesis hash before any mint data is read from it. Ordered per-method failover (PublicNode → OnFinality → Omnia → Solana Foundation, or a founder-provided keyed RPC first). Supply/decimals are cross-checked against the decoded mint; disagreement → SUPPLY_MISMATCH (REVIEW). Endpoint refusals (403/429) never trip the shared circuit; call records name the endpoint host only. Residual risk: a mainnet endpoint that returns false account data is trusted infrastructure, so operators are reputable named providers | rpc-failover tests; hosted call records |
| AI provider slow or unavailable | Per-call caps inside one shared deadline; one bounded repair attempt for malformed plans only; the circuit opens after 3 consecutive failures; the deterministic decision always stands and the trace says what happened | planner tests; hosted G16 rows |
| Replay presented as live | Separate DO/storage/keys/issuer/routes/UI banner; live verifier refuses | environment matrix |
| Accidental private-code publication | Standalone repo, no imported MEKU code; scan before publication | release checklist |

Not implied: an external security audit, protection of third parties that ignore receipts, or any guarantee of market truth.
SENTINEL's signature proves what SENTINEL issued, not that the market data was correct.

## Verification matrix coverage (tests/verification_matrix.json, 1,000 cases)
| Family (cases) | Threats exercised | Harness |
|---|---|---|
| policy (600), numeric (50) | Missing / stale / conflicting data, float errors | tests/matrix (node) |
| provider_fault (50) | Provider outage / 429 / 5xx | tests/matrix (node) |
| agent_fault (50) | Prompt injection, model overriding the decision | tests/matrix (node) |
| receipt_mutation (50), environment (50) | Receipt tampering, key confusion, replay presented as live | tests/matrix (node) |
| watch_race (50) | Stale or replayed receipts under duplicate, concurrent, out-of-order, stopped, restarted, expired and stream-disconnected re-checks; stale writers | apps/worker/test/matrix (workerd, real Durable Object) |
| authorization (50) | Cross-tenant access, missing / bad / expired credentials, oversize bodies, unknown tools, caller-supplied URLs (SSRF), rate exhaustion; REST and MCP, each checked for no side effect | apps/worker/test/matrix (workerd, real Worker) |
| budget (50) | Budget exhaustion: minute and daily caps, retries, restarts, watch capacity, WebSocket message budget | apps/worker/test/matrix (workerd, real Durable Object) |

`node scripts/matrix-total.mjs` totals the per-family reports; see docs/RUNBOOK.md.
