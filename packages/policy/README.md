# @sentinel/policy

Deterministic, versioned decision kernel for MEKU SENTINEL. Given a **hypothetical** intent ("acquire Solana mint X
for $Y"), the evidence the server gathered, a published policy and an injected `nowMs`, it returns
`ALLOW | REVIEW | BLOCK`, ordered reasons, coverage, derived metrics and a receipt expiry.

Pure: no network, no model, no storage, no wall clock, no floats for money, supply, prices or ratios (exact bigint
rationals from `@sentinel/contracts`). It never trades, holds keys, signs transactions or moves funds.

```ts
import { DEMO_CONSERVATIVE_V1, evaluatePolicy, getPolicy, EXTENSION_NAMES } from '@sentinel/policy';
const result = evaluatePolicy(normalizedIntent, evidence, DEMO_CONSERVATIVE_V1, clock.now());
```

## demo-conservative-v1 (version 1)

Illustrative demo risk controls, **not** investment advice, not a fraud or scam determination, and not a measure of
price impact or executable liquidity. Policy hash (SHA-256 of JCS): pinned in `test/config.test.ts`.

| Check | Rule (equality passes) | Severity |
| --- | --- | --- |
| Notional | `usdNotional > 10000` | BLOCK `NOTIONAL_ABOVE_CAP` |
| Pool reserve | `reserveUsd < 50000` (provider-reported) | BLOCK `RESERVE_BELOW_MINIMUM` |
| Exposure | reserve >= min and `notional / reserve > 0.005` | BLOCK `EXPOSURE_ABOVE_MAXIMUM` |
| Mint account | NOT_FOUND / not a mint / uninitialized | BLOCK |
| Token-2022 extensions | per-type rules below | ALLOW / REVIEW / BLOCK |
| Price cross-check | `|p1-p2| / ((p1+p2)/2) > 0.05` | REVIEW |
| Price alignment | observations more than 60 s apart | REVIEW |
| Price age | primary trade older than 60 s | REVIEW `PRICE_STALE` |
| Pool snapshot age | older than 60 s | REVIEW |
| Solana RPC age | any RPC field older than 90 s | REVIEW |
| Clock skew | any timestamp more than 5 s in the future | REVIEW, field invalid |
| 5-minute return | `|closeNow/close5m - 1| > 0.15` | REVIEW (unavailable is INFO only) |
| Concentration | top 20 **token accounts (not owners)** hold `> 0.75` of supply | REVIEW |
| Supply cross-check | `getTokenSupply` disagrees with the mint account | REVIEW |
| Authorities | mint or freeze authority set | REVIEW |
| Network | genesis hash is not Solana mainnet | REVIEW |
| Conditions / findings | kill switch, provider degraded or ended, challenge discrepancy | REVIEW |

Token-2022 extensions (type numbers verified against `@solana/spl-token` 0.4.15 in `test/extension-catalog.test.ts`):
ALLOW 3, 18-23. REVIEW 4, 10, 16, 24, 25, 28; 1 only with a nonzero fee; 26 (BLOCK while paused). BLOCK 9; 6 only
when the default state is Frozen; 12 only when a delegate is set; 14 only when a hook program is set (no program but a
hook authority is a latent power: REVIEW; ALLOW only when neither is set). A BLOCK rule
whose detail cannot be decoded is REVIEW. Unknown types are REVIEW. Account-only types (2, 5, 7, 8, 11, 13, 15, 17,
27), type 0, duplicates, or any extension on a classic SPL Token mint make the mint evidence INVALID.

## Guarantees

- **BLOCK > REVIEW > ALLOW.** BLOCK reasons come only from evidence with status `OK` that passed validation, so a
  verified BLOCK stays BLOCK when other evidence is missing, and unverified or contradictory evidence is REVIEW.
- **Never ALLOW on bad data.** Missing, errored, stale, future-dated, unparsable, NaN/Infinity, negative,
  out-of-range (u64, decimals 0..255, plausibility bounds), zero-supply or share-above-1 evidence is REVIEW.
- **Hostile text never reaches output.** Messages are fixed server text plus exact numbers; token names, provider
  notes, decoder names and finding summaries are ignored.
- **Receipt window.** ALLOW expires at `min(now + 30 s, each valid field's freshness deadline)` (including the
  CoinGecko holder data's `lastUpdated + holderConcentrationMaxAgeSec` when it fills the concentration slot); a window that is
  already closed becomes REVIEW `RECEIPT_WINDOW_CLOSED`. Non-ALLOW decisions expire at `now + 30 s`.
- **Downgrade-only.** Adding findings or conditions can only keep or worsen a decision.
- **Deterministic.** Reasons are totally ordered (`REASON_CODES` index, field, message, fact ids); inputs are not mutated.

## Tests

`npx vitest run --project unit` (policy unit suites) and `npx vitest run --project matrix` (600 policy and 50 numeric
verification-matrix cases; per-case reports in `test-results/matrix-<family>.json`). All fixtures are synthetic.
