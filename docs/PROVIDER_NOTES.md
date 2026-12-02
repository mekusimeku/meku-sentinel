# Provider notes — verified facts and how they were verified

All timestamps UTC. "LIVE" = observed against the real provider with the project's key; "DOCS" = read from the official
documentation page named (fetched via Cloudflare Browser Rendering on the project owner's Cloudflare account because the
build container's network policy does not allow docs.coingecko.com).

## CoinGecko REST (Analyst plan)
- LIVE 2026-12-02T12:08:21Z `GET /api/v3/ping` -> 200. `GET /api/v3/key`: plan reported as "Other", 500 requests/minute,
  500,000 monthly call credits.
- LIVE: `GET /onchain/networks` lists `solana` ("Solana") — the network id used by SENTINEL (not `sol`).
- LIVE: `GET /onchain/networks/solana/tokens/{mint}?include=top_pools` returns token attributes and `included[]` pools with
  `reserve_in_usd`, `base_token_price_usd`, `quote_token_price_usd`, `price_change_percentage`, `transactions`, and
  `relationships.base_token/quote_token/dex` ids of the form `solana_<address>`.
- LIVE: `GET /onchain/networks/solana/pools/{pool}/trades` returns up to 300 trades (~285 KB for busy pools) with
  `block_timestamp`, `from_token_address`, `to_token_address`, `price_from_in_usd`, `price_to_in_usd`, `is_anomalous`.
- LIVE: `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&limit=N&currency=usd&token=base` returns
  `ohlcv_list` rows `[unix_seconds, o, h, l, c, v]` as JSON numbers (parsed by SENTINEL from source text, never via float),
  newest first; minutes without trades are absent. SENTINEL requests `include_empty_intervals=true` (the provider then fills an
  empty minute with the previous close) and, for sparse lists, carries the newest close at or before `tNow-300` forward to that
  point the same way (see packages/evidence/README.md, `return5m`). Saved live samples (limit 10) had no candle inside the strict
  `[tNow-300-60, tNow-300]` window for JUP (offsets 0, -120, -180, -1560 s; 0, -60, -120, -180, -660 s) or USDC/GRAM (0, -60, -4140 s),
  so a strict window alone left the return MISSING for most tokens.
- LIVE (evidence review, USDC top pools 2026-12-02): GRAM/USDC reported reserve_in_usd 9,957,381,942 with 0 buys and 0 sells in h1;
  RIVER/USDC 7,689,444,275 with 0/0; MONERO/USDC 8,077,225,140 with 3/3. Pool eligibility therefore requires a recognized counterpart
  (policy `eligibleCounterpartMints`) and h1 activity (packages/evidence/src/pools.ts).
- LIVE: `GET /onchain/networks/solana/tokens/{mint}/info` reports `mint_authority`/`freeze_authority` as strings such as `"no"`,
  and a holder distribution with its own `last_updated`.
- LIVE calibration sample 2026-12-02T12:10:17Z (7 tokens: JUP + 3 from `trending_pools` + 3 from `new_pools`, first page,
  no outcome-based selection): newest-trade age at fetch time 4.4 s – 166.7 s for active tokens (JUP 79 s then 166.7 s on a
  repeat fetch, i.e. the REST trades response is cached by the provider), and 52,512 s for an inactive pool. Consequence:
  with the proposed 60 s market max age, REST-only assessments of active tokens are frequently REVIEW (PRICE_STALE).
  SENTINEL keeps 60 s for policy v1 and reports staleness honestly; watches additionally use WebSocket observations.
- Provider decimals arrive with up to ~90 significant digits (e.g. `total_reserve_in_usd`); SENTINEL parses them exactly.

## CoinGecko WebSocket (beta) — DOCS https://docs.coingecko.com/websocket/index.md and /websocket/onchainsimpletokenprice.md (read 2026-12-02)
- Endpoint `wss://stream.coingecko.com/v1`; key as query `x_cg_pro_api_key` **or** header `x-cg-pro-api-key` (SENTINEL uses the header only).
- Analyst plan: 10 concurrent connections, 100 subscriptions per channel per socket, 0.1 credit per response returned.
- Server pings every 10 s; connection closed if no pong within 20 s. Reconnect with exponential backoff on planned disconnects.
- Beta; excluded from the CoinGecko API SLA.
- Handshake: `{"code":3000,"message":"Connection established","uuid":...}` then `{"type":"welcome","sid":...}`.
- Subscribe: `{"command":"subscribe","identifier":"{\"channel\":\"OnchainSimpleTokenPrice\"}"}` -> `{"type":"confirm_subscription",...}`;
  then `{"command":"message","identifier":...,"data":"{\"network_id:token_addresses\":[\"solana:<mint>\"],\"action\":\"set_tokens\"}"}`
  -> `{"code":2000,"message":"Subscription successful for ..."}`. `unset_tokens` / `unsubscribe` to stop.
- G1 payload: `c` channel type, `n` network, `ta` token address, `p` USD price (top pool), `pp` 24h %, `m` market cap,
  `v` 24h volume, `r` reserve of most liquid pool, `tr` total reserve, `pa` top pool address, `t` last_updated_at UNIX seconds.
  Fields may be null; keys in any order. Updates as fast as ~1 s for active tokens.

## Solana
- Program ids and Token-2022 extension discriminators are cross-checked in tests against the official `@solana/spl-token` package.
- Mainnet genesis hash `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d` is required; no devnet fallback.
- The build container reached public Solana RPC for the live probes below (12:50Z) and for G05; the hosted Worker produces chain evidence through its own endpoints, where keyless public RPCs often refuse data methods (see the ledger).
- LIVE calibration sample 2 (2026-12-02 12:39–12:46 UTC; 25 calls): JUP's top pool (Meteora) + the first 3 pools of
  `/onchain/networks/solana/trending_pools`, newest-trade age at fetch, 6 rounds 60 s apart. n=24: p50 25.7 s, p90 563 s, max 689.9 s;
  16/24 ≤ 60 s, 18/24 ≤ 120 s. Three trending pools stayed fresh (5–82 s). JUP's Meteora pool aged monotonically 372 s → 690 s (no newer
  trade returned for >11 min). **Decision:** keep `marketPriceMaxAgeSec = 60` for policy v1 — it passes typical active pools and
  correctly flags a stale feed as REVIEW instead of silently using an old price. Watches can use fresher WebSocket observations.

## Solana mainnet public RPC — LIVE probe 2026-12-02T12:50:36Z (session environment `meku-sentinel`)
- `getGenesisHash` → `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d` (mainnet) at 12:50:11Z.
- `getAccountInfo` (base64, confirmed) 127–147 ms: JUP owner Tokenkeg…, 82 bytes, decimals 6 (slot 476574765); PYUSD owner Tokenz…(Token-2022),
  866 bytes, byte[165] = 1 (AccountType Mint, TLV extensions follow); USDC owner Tokenkeg…, 82 bytes.
- `getTokenSupply` → 200 for all three.
- `getTokenLargestAccounts` → HTTP 429 `{"code":429,"message":"Too many requests for a specific RPC call"}` for JUP, PYUSD, USDC and ai16z,
  including the first call and a retry 3 s later. **Consequence:** on the public endpoint chain top-account concentration is usually
  unavailable. SENTINEL never fakes it: the field becomes ERROR. Policy calibration (see docs/POLICY_CALIBRATION.md): concentration may come
  from chain top-20 *accounts* (preferred) or CoinGecko's timestamped top-20 *holder* distribution; if neither is available → REVIEW.
