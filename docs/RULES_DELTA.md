# Official rules check (G02) — read 2026-12-02 ~12:3x UTC

Source: https://superteam.fun/earn/listing/long-tail-ai-agents-with-coingecko-data/ (rendered via Cloudflare Browser Rendering;
the build container cannot reach superteam.fun). Status at read time: "Submissions Open", 17 submissions, ~13d 11h remaining,
winner announcement by December 22, 2026.

## Requirements mapped
| Official requirement (paraphrased closely) | SENTINEL mapping |
|---|---|
| Agents doing real work with live market + onchain data: research, monitoring, decisions, actions on Solana; grounded, every number traceable | Deterministic policy over normalized, provenance-carrying facts; every number links to an evidence id; autonomous watch loop |
| Track lens: acts reliably on its own; answers grounded in data | Durable Object monitor (alarms + CoinGecko WebSocket), receipts expire/revoke automatically; model output cannot contain numbers |
| Built during the hackathon; existing project only with a new separate feature built from 1 Dec, described in README | New standalone repo, first commit 2026-12-02; no prior MEKU code imported |
| One project, one track | AI Agents track only (founder submits) |
| CoinGecko API data must be core | Token/pools/trades/OHLCV/info REST + OnchainSimpleTokenPrice WebSocket drive every decision; without the key (hosted today) market evidence is missing and no decision can be ALLOW (README status box) |
| Must use Solana (onchain data qualifies) | Mainnet getGenesisHash/getAccountInfo/getTokenSupply/getTokenLargestAccounts; Token-2022 extension decoding |
| Never commit API keys; leaked keys or fabricated results disqualify | Server-only secret; secret scans of source/history/bundle/deployed assets; evidence ledger labels every result |
| Submit: live app link, public GitHub repo, <=3 min demo video, README with setup + .env.example, "How Coingecko API is used", "How Solana is used", 2–4 screenshots/GIFs, new-work description | Tracked in docs/SUBMISSION.md |
| CoinGecko data attributed wherever shown, per the attribution guide | UI attribution beside market data + per-pool GeckoTerminal links |
| Not eligible: mock-ups/concept videos; templates/Builder Kit recipe reskins; leaked keys; fabricated results | Original architecture; no Builder Kit code used |
| Judging: Usefulness; CoinGecko data at work; Execution (judge can run it from README); Solana integration; Design and demo (clear 3-minute story) | README quickstart, hosted demo without wallet/payment, Challenge Lab replay, MCP + verifier CLI |
| Prizes: 1st $3,000 USDC + 1-year Lite plan (worth $5,988); places can go unawarded | No prize is assumed or claimed |
| Analyst key: own project only; don't share/sell/publish; no rate-limit workarounds; access ends 31 Dec 2026 | Hard budget caps below plan limits; explicit access-end behavior (live favorable decisions disabled after 2026-12-31T23:59:59Z) |

## Corrections vs. the handoff
- Handoff said deadline Dec 15 23:59 UTC; listing countdown at read time is consistent with that. Winner announcement Dec 22 confirmed.
- Handoff described first prize correctly ($3,000 USDC + Lite plan). The page headline "$8,988" is total value, not cash.
- The listing FAQ allows agents that move funds; SENTINEL deliberately does not (design choice, not a rule).

## Attribution (G31) — https://brand.coingecko.com/resources/attribution-guide (read 2026-12-02 via Browser Rendering)
On-chain data must be attributed next to where it is shown, e.g. "On-chain data provided by GeckoTerminal" or "Powered by CoinGecko API",
linked to https://www.geckoterminal.com or https://www.coingecko.com/en/api (optional `?utm_source=<project>&utm_medium=referral`).
No claims of partnership, collaboration or endorsement. SENTINEL uses text attribution (no logo files) in API responses
(`evidence.attribution`), with the market evidence in each UI result (section "Evidence", with GeckoTerminal pool links) and in the
page footer, in the README and in the demo video.
