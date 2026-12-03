# Screenshots (hosted, taken at 9144faa; representative of the release commit 5bd7683)

`apps/web` is identical at 561271e, and the release commit 5bd7683 changes only how long unbroken tokens wrap in AI-trace
sentences (one CSS line), so these screenshots remain representative.

Taken by `node scripts/hosted-ui-check.mjs --shots <dir>` in external Chromium against
https://meku-sentinel.mekusi-team.workers.dev on 2026-12-03 at 08:16 UTC (`docs/evidence/hosted-ui-2026-12-03T0816Z.json`,
11/11 checks). They are cropped and downscaled, and nothing is edited. They show hypothetical intents only, and no session
token appears in them.

Hosted state at capture: CoinGecko key installed (REST `OK`, paid plan). The keyless public Solana RPC was intermittently rate
limited (health `degraded` at times; the badge reads `LIVE` only while health says `ok`). The WebSocket was `DISCONNECTED`
because no watch was active; it connects only while a watch runs. Since then the hosted Solana RPC has been the founder's keyed
Helius mainnet endpoint, with public fallbacks (docs/THREAT_MODEL.md) (HELIUS-9144faa onward; health `ok` at 561271e and at the
release commit 5bd7683, DEPLOY-561271e, DEPLOY-5bd7683).

| File | Shows |
| --- | --- |
| `1-assess-live-review.png` | Assess screen: a live JUP assessment, `REVIEW` in 7.1 s. Coverage was 6/7 and the primary trade price was 646 s old (`PRICE_STALE`, `PRICE_TIMESTAMPS_UNALIGNED`). It also shows the receipt expiry, the INFO findings and the start of the server timeline. |
| `2-challenge-lab-revocation.png` | Challenge Lab (REPLAY, synthetic): `LOWER_RESERVE` turns the replay ALLOW (rev 1) into BLOCK (rev 2) and revokes the old receipt. Three independent consumers refuse it with their own codes. |
| `3-developers-mcp.png` | Developers screen: this deployment's build SHA, policy hash and provider states (CoinGecko REST `OK`, paid plan), plus credential-free REST examples. |
| `4-phone-360.png` | Home screen at 360 px CSS width (no horizontal overflow). |

Maintenance note (low, not fixed in this release; UI-320-5bd7683): at exactly 320 px with the wide DejaVu Sans font, the live
long-tail line on the home screen (mint address plus the hint naming the CoinGecko trending-pools path) overflows by 10 px; none
at 340 or 360 px, and none at 320 px with Inter.
