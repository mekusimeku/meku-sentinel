# Policy calibration log — demo-conservative-v1 (pre-release)

Thresholds are illustrative risk controls, not investment advice or empirical fraud thresholds. Changes before the first public release
are made from non-cherry-picked live samples and recorded here; any change after release requires a new policy id/version.

| # | Parameter | Proposed (handoff) | Live evidence | Decision |
|---|---|---|---|---|
| C1 | marketPriceMaxAgeSec | 60 s | CAL-1 (7 tokens) and CAL-2 (4 pools × 6 rounds, p50 25.7 s, 16/24 ≤ 60 s; one pool stale 372→690 s) | keep 60 s |
| C2 | concentration source | chain top-20 token accounts, required | Public mainnet RPC returns 429 "Too many requests for a specific RPC call" for getTokenLargestAccounts on every probe (2026-12-02T12:50Z) | keep required, but accept either defined source: chain top-20 **accounts** (preferred) or CoinGecko top-20 **holders** distribution (`/tokens/{mint}/info`, `holders.distribution_percentage.top_10 + 11_20`, provider `last_updated` ≤ 24 h). If both are available the larger share is used. Neither → REVIEW. Labels never conflate accounts and owners. |
| C3 | priceAlignmentToleranceSec | not specified | to be measured on hosted assessments | 60 s pending hosted samples |

All other values are the handoff defaults (min reserve $50,000; exposure ≤ 0.005; divergence ≤ 0.05; |5m return| ≤ 0.15 when available;
top-20 share ≤ 0.75; RPC max age 90 s; receipt TTL ≤ 30 s; skew 5 s; notional cap $10,000).

C2 source facts (DOCS https://docs.coingecko.com/reference/token-info-contract-address.md, read 2026-12-02): `holders` data is in **Beta**;
`distribution_percentage` "is based on total supply and includes all wallet types (CEX, treasury, etc.)"; Solana buckets are `top_10`,
`11_20`, `21_40`, `rest`. SENTINEL's holder share = (`top_10` + `11_20`) / 100, labeled "top-20 holders (CoinGecko holders data, beta;
includes CEX/treasury wallets)". Errors doc: every request counts toward the per-minute limit, including 4xx/5xx — SENTINEL's budget counts
every attempt including retries.

## Applied at lead integration (2026-12-02 ~13:07 UTC)
- C2 implemented: `holderConcentrationMaxAgeSec: 86400`; holder data satisfies the concentration slot only when valid, fresh,
  not future-dated and 0–100 %; INFO reason `CONCENTRATION_FROM_HOLDERS` when used; both sources present → larger share decides.
  Receipt window (release review CORRECTNESS-5 and its follow-up; code only, policy hash unchanged): when holder data stands in
  for the chain top accounts (unavailable, inconsistent, or present but older than `rpcMaxAgeSec`), an ALLOW expires no later than
  `lastUpdated + holderConcentrationMaxAgeSec`; with fresh chain top accounts the RPC deadline bounds it and the holder data's age does not.
- C4 (new): `eligibleCounterpartMints` = WSOL, USDC, USDT. Live sample (evidence lane, 12:31–12:33 UTC): CoinGecko's top USDC pools
  by reported reserve were RIVER/USDC ($7.69B), MONERO/USDC ($8.08B), GRAM/USDC ($9.96B) — USD reserve of a pool against an
  obscure counterpart can be inflated through that counterpart's own price. Evidence ignores such pools; policy treats one that
  slips through as INVALID (REVIEW), so it can drive neither BLOCK nor ALLOW.
- Policy hash after calibration: `858117cb9c8491e9ab76d834a9a39c523fd94501ee0145d3c18c2490095476e8` (was `baabac46…343c`).
- Matrix re-run on the calibrated policy: policy 600/600, numeric 50/50, provider_fault 50/50 (fixture counterpart = real USDC mint,
  consistent with the oracle's "all other required facts valid").
- C5 (owner request 2026-12-02): explainable, context-aware Token-2022 capabilities (docs/TOKEN_CAPABILITIES.md). Active permanent
  delegate / transfer hook: REVIEW when CoinGecko reports an established issuer context (listed coin or GT-verified; renamed
  provider-listed on 2026-12-03, a listing is not vetting of the issuer, see the final-review section below), otherwise
  BLOCK; hard incompatibilities stay BLOCK; CoinGecko honeypot flag → BLOCK (attributed). Published as
  `administrativeCapabilityContext`; context never yields ALLOW (property-tested).
- Policy hash after C2+C4+C5: `aab0d56b342fa29e24e4a54b3788f42352cf777d4fd9b29020795c2088058bc3`.

## Kernel hardening from the independent policy review (reviewed SHA 8051832, applied 2026-12-02 ~14:10 UTC)
The reviewer's verdict was PASS WITH FIXES, with no critical or high findings. Every finding came from a probe that returned
ALLOW, or overstated coverage, before the fix. Each one is now pinned in `packages/policy/test/review-hardening.test.ts`,
which has 30 tests.

| Review | Finding | Fix |
|---|---|---|
| M1 | Two fail-open guards had no tests: deleting either one still passed all 1005 tests. One makes a missing `fetchedAt` on RPC or pool evidence REVIEW, the other makes a missing price `observedAt` REVIEW. | Parameterised tests now cover both null and absent keys for all five RPC/pool fields and both price fields. |
| M2 | Freshness of the secondary (cross-check) price was never checked, so an ALLOW could rest on a 119 s old price. | The secondary price now has the same `marketPriceMaxAgeSec` as the primary (`PRICE_STALE` on `priceSecondary`) and its deadline bounds the receipt window. The old test that pinned the weaker behaviour is inverted. |
| L | Evidence fields were not bound to each other. | The primary price must come from the selected pool, and the secondary must not. The pool counterpart must not be the intent mint. 5-minute candles must come from the selected pool, otherwise `RETURN_5M_UNAVAILABLE` (informational). A field with status OK and no fact ids has no provenance and is INVALID. |
| L | TransferFeeConfig with only a partial decode counted as a zero fee. | INACTIVE requires both exact keys `olderTransferFeeBasisPoints` and `newerTransferFeeBasisPoints` to be 0. Any other shape is UNVERIFIED, which means REVIEW. |
| L | Impossible timestamp orderings were accepted. | Price and return fields need `observedAt ≤ fetchedAt + maxClockSkewSec`, and price fields need a `fetchedAt`. |
| L | Result size grew without limit with the input. | At most 64 findings and 8 conditions. Overflow adds one `REQUIRED_EVIDENCE_INVALID` (REVIEW). |
| L | Coverage counted supply and top accounts even when the mint could not be decoded. | They count only when they were cross-checked against a decoded mint (`state = MINT`). |

The configuration is unchanged, so the policy hash stays `aab0d56b…8bc3`. The policy hash identifies the configuration, and the
kernel code is identified by the deployed git SHA, which `GET /api/v1/health` (`buildSha`) and the MCP `serverInfo.version` report. The synthetic fixtures were
corrected to be physically consistent: a trade is never observed after the response that reported it was fetched. The policy
matrix (600), numeric (50) and provider-fault (50) suites still pass unchanged with the corrected fixtures.

## Counterpart allowlist correction (evidence-lane verifier, applied 2026-12-02 ~15:45 UTC)
The verifier found that the USDT entry in `eligibleCounterpartMints` was not the canonical Solana USDT mint
(`Es9vMFrzaCERmJfrF4H2FYD4KCoNkY5KyHFdHLtyzQ7f` instead of `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`). The effect was fail-closed:
USDT pools were treated as ineligible and never used for reserve, price or exposure, so no decision could become more favourable.
The entry is now corrected in the policy config, the demo long-tail selector (apps/worker/src/core.ts) and the calibration test.
A regression test pins all three counterparts to their canonical mints.
- Policy hash after the correction: `d2eb236c0b807f25087147f74c73d0bb1fdcce2b15a31b301d7beb15cdc1815e` (was `aab0d56b…8bc3`).
  Receipts signed before the redeploy carry the old hash, so `policyCurrent: false` correctly marks them as issued under a superseded policy.
- Hosted transcripts in docs/evidence/ from before the correction are historical records and are not edited.

## Holder data never masks inconsistent chain accounts (evidence-lane verifier, applied 2026-12-02 ~16:10 UTC)
C2 lets CoinGecko holder data stand in for chain top accounts that are **unavailable**, for example when the public RPC refuses
the call. It must not stand in for chain accounts that are **inconsistent**, such as decimals that contradict the mint or amounts
above the supply, because an RPC answer like that is a data-integrity signal. The kernel now adds `REQUIRED_EVIDENCE_INVALID` on
`topAccounts` (REVIEW) in that case, and the INFO reason says "inconsistent" instead of "unavailable". The configuration is
unchanged, so the hash stays `d2eb236c…815e`. A test pins this in packages/policy/test/calibration.test.ts.

## Token-2022 capability model, final release review (applied 2026-12-03)
The final review (TOKEN2022-1 to -6) found the capability model stricter than described in places and too generous in one.
Every change makes a decision stricter or an explanation more accurate; none makes ALLOW easier to obtain.

- TransferFeeConfig with a zero fee and a live transfer fee config authority was ALLOW and shown inactive with no
  controller. It is now latent: REVIEW (`REVIEW_EXTENSION`), `active: true`, controller = the fee config authority. Only a
  zero fee with no fee config authority is ALLOW; an authority that was not decoded is REVIEW. The basis states the older
  and newer basis points and maximum fee and who can change them. The earlier "residual, accepted" rationale compared the
  two-epoch delay with the 30 s receipt, not with how long the agent holds the asset, and is withdrawn.
- "Established issuer context" is renamed to what it is, a provider listing (a CoinGecko coin id or GeckoTerminal-verified
  metadata). The outcome is unchanged (REVIEW instead of BLOCK for an active permanent delegate or transfer hook, never
  ALLOW), but the reason code is now `PROVIDER_LISTED_ADMIN_CAPABILITY` (was `ISSUER_ADMINISTERED_ASSET`), the config
  value is `PROVIDER_LISTED_SELECTS_REVIEW` (was `ESTABLISHED_ISSUER_SELECTS_REVIEW`), and every basis says a listing is not
  vetting of the issuer, what the power lets its holder do to every holder, and that a human must verify the issuer.
- Metadata and group types (18-23) now follow the policy's rule for their type (they ignored it before; only reachable
  with a non-published policy). With the published rules (ALLOW) nothing changes.
- Capabilities held by a decoded authority now report it as `controller` (transfer fee, mint close, confidential
  transfers and fees, interest-bearing, scaled UI amount, pausable, permissioned burn).
- The published description stated an older reading of the rules ("PermanentDelegate and TransferHook apply only when a
  delegate / hook program is set"), kept so the hash would not change. It now states the latent transfer-hook and
  transfer-fee REVIEW, the provider-listing context rule (REVIEW instead of BLOCK, never ALLOW; not vetting) and the
  provider honeypot BLOCK.
- Policy hash: `d2eb236c0b807f25087147f74c73d0bb1fdcce2b15a31b301d7beb15cdc1815e` ->
  `3fb6309ade1f7681409cbd4345e972a3c01e493744bb6822997c7d8fe4a7ebf3` (2026-12-03; description and context value changed).
  The policy id `demo-conservative-v1` and version 1 are kept. Receipts signed before the redeploy carry the old hash, so
  `policyCurrent: false` marks them as issued under a superseded policy. Pinned in packages/policy/test/config.test.ts.
- Matrix: no expected outcome changed (no matrix case carries a TransferFeeConfig extension).

