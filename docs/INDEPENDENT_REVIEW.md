# Independent technical review

## Who reviewed, and what "independent" means here
Every review below was done by **AI agents (Claude) separate from the agents that wrote the code**, not by human auditors. Each
reviewer:
- started with no access to the implementer's conversation or reasoning, only the code, the mission specification and the
  hosted deployment;
- worked in its own git worktree, detached at the reviewed commit;
- had to back every finding with a file and line, a command and its output, or a failing test it wrote.

Every finding was then given to a **second, adversarial agent** whose instructions were to refute it. A finding counts only if that
agent could not refute it. Fixes were made by further agents in isolated worktrees. Each fix branch was re-verified by yet another
separate agent before it was merged. The lead merged only branches whose verifier answered MERGE or MERGE_WITH_FOLLOWUPS, then
closed the follow-ups.

What this does not replace: a human security audit, real-money testing (SENTINEL never moves money), and browser coverage
outside Chromium.

## Rounds

| Round | Date (UTC) | Scope and commit | Reported → confirmed | Outcome |
|---|---|---|---|---|
| 1. Lane reviews | 2026-12-02 | policy 8051832, evidence 830409b, receipts-client 7704c1b, agent 0ff6f42, web 35534a4, MCP cc6b416 | 51 findings: 2 high, 14 medium, 35 low; 0 critical | fixed in round 2 |
| 2. Lane fixes + verification | 2026-12-02 | web 84d52ad → db70d63 (2 rounds), MCP a1a3308, agent 86f0fdb, evidence 6e9e42b | 45 fixes; the first web verifier answered DO_NOT_MERGE (SRI fail-open with code splitting), fixed in a second web round | merged with follow-ups |
| 3. Release review | 2026-12-02 | 38f9727 (hosted 7039975); 4 dimensions: security, correctness, claims, hosted | 54 reported + 4 found by verifiers. Confirmed: 1 high, 14 medium, 36 low; 3 refuted (CLAIMS-22, HOSTED-3, HOSTED-13) | fixed in round 4 |
| 4. Release fixes + verification | 2026-12-02 | matrix 3424e71, ops 0e3d10a, decision 2573e82 | all confirmed findings fixed or documented; the fix lanes also found and fixed 2 new bugs (below) | merged with follow-ups |
| 5. Follow-ups | 2026-12-03 | worker 6854af5, client 51bcb87; lead commits 8e9f377, ce18e8b, a909f00 | 15 items fixed, each re-verified; the last 4 verifier notes closed in a909f00 | merged |
| 6. Final release review | 2026-12-03 | a909f00 (hosted a909f00); 5 dimensions: code delta since round 3, security/privacy/licensing, claims, Token-2022 policy, test integrity | see "Round 6" | see "Round 6" |

## The findings that mattered most
- **The verification matrix ran 850 of 1,000 cases** (round 3, CLAIMS-1, high). Three families (watch_race, authorization,
  budget) had no harness. All 1,000 now execute against the real implementation. Reports are bound to one clean run at the current
  HEAD, so stale or partial reports never total 1000/1000. Building those harnesses found two real bugs, both fixed:
  - concurrent duplicates of one `requestId` each committed an assessment;
  - the CoinGecko WebSocket ignored its daily message budget.
- **Pool selection by largest reported reserve** (round 1, evidence, high): inflated or fake reserves could pick the pool. Now:
  eligible counterparts only, activity checks, and a two-pool cross-check.
- **The browser verifier checked the server's echo of the intent, not the intent the user submitted** (round 1, web, high). It
  now binds to the submitted intent and screen.
- **Kill switch vs. an assessment already in flight** (round 3, CORRECTNESS-1): an assessment in flight could still commit an
  ALLOW. Now the commit refuses it, and the sweep revokes every current live ALLOW.
- **WebSocket price fusion could replace an invalid REST price**, turning REVIEW into ALLOW (CORRECTNESS-2). Fusion now only
  refreshes a valid REST price.
- **Commit order instead of evidence order** (CORRECTNESS-3): an ALLOW built from older evidence could supersede a newer BLOCK.
  Decisions are now ordered by evidence time (`subjects.evidence_at`).
- **A dormant transfer hook with a live authority got ALLOW** (CORRECTNESS-4): that authority can install a sell-blocking hook at
  any time. It is now REVIEW.
- **Hosted abuse limits** (SECURITY-1/2/3):
  - IPv6 address rotation bypassed per-IP limits, and one client could hold every watch slot or drain the shared AI and
    CoinGecko budgets;
  - now: keyed /64 client buckets and /48 network buckets (IPv4: the address and its /24), per-client and per-network
    shares, and caps that fail closed;
  - remaining residual: an attacker spread over several separate networks (docs/THREAT_MODEL.md).
- **Receipt status was not bound to the payload** (round 3, found by a verifier): a stolen key plus any live ALLOW could have
  vouched for another intent. `ReceiptStatus.payloadHash` now binds the status to the exact signed payload. This is a documented
  breaking change for strict parsers.

Full per-finding records (ids, evidence, fixes and verifier verdicts) are kept with the review runs. Where a finding changed a
contract or a documented behaviour, the commit message and docs/INTERFACES.md say so.

## Round 6: final release review at a909f00
Five reviewer agents, one per dimension: code delta since round 3, security/privacy/licensing, claims, Token-2022 policy, and test
integrity. They reported 36 findings, and the adversarial verifiers found 5 more. One was refuted (DELTA-2). **40 were confirmed:
0 critical, 0 high, 15 medium, 25 low.** Severity after verification:

| Group | Findings | Disposition |
|---|---|---|
| Challenge Lab and abuse limits | DELTA-1 (two Lab watches shared one subject), SECURITY-1 (anonymous demo-catalog refresh not single-flight), SECURITY-2 (no Lab injection quota), SECURITY-3 (no SSE stream cap), two SECURITY-MISSED (storage growth inside every quota; replay recheck storage) | Fixed in the worker lane: per-watch replay subject, single-flight catalog refresh, injection quotas and one-day Lab retention, per-session/per-client SSE caps, a per-network/per-environment storage guard. Verifier round 3: MERGE_WITH_FOLLOWUPS (round 2 had answered DO_NOT_MERGE on an under-measured storage bound, repaired in round 3). |
| Privacy text | DELTA-3, SECURITY-4, CLAIMS-8 (keyed client hashes kept with a watch for 7 days) | The stronger promise was made true: a watch's keyed client and network hashes are nulled when it ends; texts aligned. |
| Hygiene | SECURITY-5 (prototype names served as assets), SECURITY-6 (unauthenticated deploy-relay route) | Own-entry asset lookup; the relay needs a per-deploy stage token and bounds its KV use. |
| Publication | SECURITY-7 (Claude session URLs in commit messages), SECURITY-8 (operational notes, stale STATUS) | Founder decision recorded in docs/FOUNDER_STEPS.md C.5; STATUS refreshed at the release commit. |
| Token-2022 policy | TOKEN2022-1 to 6 and MISSED (latent fee authority was ALLOW; "established issuer" overstated a listing; model prose could allege malice; controllers missing; description out of date; metadata rules ignored; a synthetic example shown as live) | Fixed in the policy lane: latent fee authority is REVIEW, a provider listing is named as such and never vets an issuer, an allegation guard on model prose, controllers reported, description rewritten (new policy hash `3fb6309a…ebf3`). Verifier round 3: MERGE_WITH_FOLLOWUPS. |
| Tests | TESTS-1 to 7 and MISSED (engine findings, receipt expiry, kill-switch and access-end conditions, matrix pass recording, untracked-file run binding, verifier key window, agent_fault oracle) | Each now has a test that fails under the mutation the finding describes (worker and policy lanes). |
| Claims | CLAIMS-1 to 11 and MISSED, TESTS-8 | Lead fixes in 2992579 and 53dc68b: the Wrangler path deploys the built bundle, a CI workflow and a rollback drill exist, the submission packet's AI and CoinGecko claims are conditional on hosted rows, numbers corrected, the kill-switch var caveat documented. The gate table is refreshed at the release commit. |

Low-severity follow-ups that the verifiers left open are listed under "Known low-severity follow-ups" below. Per the founder's
release priority (2026-12-03), they are documented for maintenance instead of reopening approved modules.

## Hosted verification at the release commit (2026-12-03)
The hosted battery at `bc19d7f` (first deployment with the CoinGecko key installed) found one defect the reviews had not:
- **UI-bc19d7f (medium, user-visible):** the web health guard accepted only provider states, but the Worker reports the CoinGecko
  WebSocket with its stream status (`DISCONNECTED` while no watch runs). The guard rejected the whole health document, so the
  badge read UNKNOWN and the footer showed no build SHA. Fixed in `9144faa`: the guard accepts every contracts `StreamStatus`
  value and still rejects unknown ones; the recheck hint and the developers table treat `CONNECTED` as the usable stream. Retested
  with the full gates from a fresh clone and the hosted UI check (11/11, ledger G36-9144faa).

## Known low-severity follow-ups
- Policy lane (verifier round 3): the 240-character server sentence can cut the "a listing is not vetting" clause (the full text
  stays in the capability basis); the allegation vocabulary is a word list and cannot be complete.
- Policy lane: `IssuerContextView` is documented as internal in docs/INTERFACES.md although `@sentinel/policy` exports it.
- Worker lane (verifier round 3):
  - A docs overshoot figure ("about 108 MB at a 15 s WebSocket cadence") describes a case that the round-3 WebSocket
    re-check quota no longer allows.
  - The "byte figures are upper bounds" test does not measure the largest per-unit item (a live watch start and stop), which
    is within 0.8 % of the documented figure.
  - The bootstrap deploy relay (scripts/deploy) differs from `src/staging.ts` in two small ways that the deploy README reads as shared.
  - Quota tests use real time with fixed hourly windows: about a 0.01 % chance per run of failing when an hour boundary falls inside a test.
  - DELTA-2 (refuted as a review finding) still reproduces as a narrow race: an injection can be re-checked away while the same
    watch's re-check is in flight. Lab only; replay receipts are refused by live consumers.
  - Pre-existing timing-dependent matrix case F0231 (budget, per-session watch limit) flaked once in a full run.
- CoinGecko plan lane (Demo and paid keys; verifier round 3, MERGE_WITH_FOLLOWUPS):
  - A key refusal or a Demo detection during an in-flight WebSocket upgrade does not stop that socket; the next sync closes it.
  - Automatic plan detection switches only on HTTP 401 with error 10010/10011, which CoinGecko's docs do not state as the status.
    If CoinGecko answers otherwise, health reports `KEY_REJECTED` and `COINGECKO_API_PLAN` can pin the plan (docs/RUNBOOK.md).
  - The "no key in a URL" guard does not decode percent-encoded parameter names (defence in depth; keys are sent only as headers).
  - README's "no refusal ever produces ALLOW" is about required evidence: an optional field may be refused while ALLOW still holds.
- Hosted verification lane (2026-12-03, release `9144faa`):
  - The developers screen shows the idle WebSocket state `DISCONNECTED` with the warning style, although it is the normal state
    while no watch runs.
  - With keyless public RPCs, rate-limit retries can use most of the 10 s interactive evidence budget; AI PLAN is then skipped
    for time and the trace reads `TIMEOUT`, which is accurate but does not name the RPC as the cause. A keyed RPC removes this.
  - The developers screen labels the CoinGecko plan "paid" without the plan source (`planSource` is in the health JSON).
