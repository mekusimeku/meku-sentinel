# STATUS — MEKU SENTINEL (keep current; used for resume)

Updated: 2026-12-02 ~12:40 UTC by lead.

## Done
- Isolated repo `/home/user/meku-sentinel` (baseline 967a029, 2026-12-02T12:19:18Z). Frozen contracts + docs/INTERFACES.md + docs/API.md.
- Live CoinGecko verification (ping, key, network id, endpoint schemas, latency calibration). WebSocket protocol verified from official docs.
- Official rules read and mapped (docs/RULES_DELTA.md).
- Worker hub: SentinelCore DO (SQLite), scheduler, stream supervisor, router, build + chunked deploy manifest, secret scan.

## In progress (Wave 1 workflow, lanes in /home/user/wt/<lane>, branches lane/<lane>)
policy · evidence · receipts-client · agent · web · mcp — each followed by an independent reviewer.

## Blockers / founder actions
1. GitHub: session token invalid; `mekusimeku/meku-sentinel` not accessible. Founder: create empty private repo + grant Claude GitHub App access.
2. Hosted CoinGecko key: after first deploy the founder must add Worker secret `COINGECKO_API_KEY` (Cloudflare dashboard) — the agent never sees the key.
3. Container network: Solana RPC + CoinGecko WS host blocked here (environment change declined) → live chain/WS evidence only from hosted Worker.

## Next
Merge lanes → integration tests in workerd → build → chunked deploy via Cloudflare MCP → hosted checks via Browser Rendering → review → release.
