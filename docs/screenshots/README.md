# Screenshots (hosted, taken at 9144faa; `apps/web` is identical at the release commit 561271e)

Taken by `node scripts/hosted-ui-check.mjs --shots <dir>` in external Chromium against
https://meku-sentinel.mekusi-team.workers.dev on 2026-12-03 at 08:16 UTC (`docs/evidence/hosted-ui-2026-12-03T0816Z.json`,
11/11 checks). They are cropped and downscaled, and nothing is edited. They show hypothetical intents only, and no session
token appears in them.

Hosted state at capture: CoinGecko key installed (REST `OK`, paid plan). The keyless public Solana RPC was intermittently rate
limited (health `degraded` at times; the badge reads `LIVE` only while health says `ok`). The WebSocket was `DISCONNECTED`
because no watch was active; it connects only while a watch runs. Since then the hosted Solana RPC has been the founder's keyed
Helius mainnet endpoint, with public fallbacks (docs/THREAT_MODEL.md) (HELIUS-9144faa onward; health `ok` at 561271e, DEPLOY-561271e).

| File | Shows |
| --- | --- |
| `1-assess-live-review.png` | Assess screen: a live JUP assessment, `REVIEW` in 7.1 s. Coverage was 6/7 and the primary trade price was 646 s old (`PRICE_STALE`, `PRICE_TIMESTAMPS_UNALIGNED`). It also shows the receipt expiry, the INFO findings and the start of the server timeline. |
| `2-challenge-lab-revocation.png` | Challenge Lab (REPLAY, synthetic): `LOWER_RESERVE` turns the replay ALLOW (rev 1) into BLOCK (rev 2) and revokes the old receipt. Three independent consumers refuse it with their own codes. |
| `3-developers-mcp.png` | Developers screen: this deployment's build SHA, policy hash and provider states (CoinGecko REST `OK`, paid plan), plus credential-free REST examples. |
| `4-phone-360.png` | Home screen at 360 px CSS width (no horizontal overflow). |
