# @sentinel/evidence

Evidence collection for SENTINEL: CoinGecko onchain (GeckoTerminal) REST market evidence plus Solana mainnet
mint evidence, normalized into provenance-carrying `NormalizedFact`s and the `PolicyEvidence` input of the
deterministic policy. It never trades, holds keys, signs transactions or moves funds. No runtime dependencies
(fetch, WebCrypto, bigint only).

## Public surface (see `docs/INTERFACES.md`)

- `collectMandatoryEvidence(deps, mint, policy)` — never throws for provider failures (only for a non-canonical
  mint, which callers validate first). Failures become field statuses (`MISSING` / `INVALID` / `ERROR`) with a
  server-generated `note`, and every attempt is a `ProviderCallRecord`.
- `OPTIONAL_TOOLS`, `runOptionalTool(deps, bundle, tool, args)` — read-only planner tools; unknown tools or args
  throw `EvidenceToolError` (`UNKNOWN_TOOL` / `BAD_ARGS`). Findings are downgrade-only with server text.
- `buildSyntheticBundle(mint, params, nowMs)` — `REPLAY_FIXTURE` bundles for the Replay / Challenge Lab;
  `applyReplayChange` maps `LOWER_RESERVE | REMOVE_PRICE | STALE_PRICE | DIVERGE_PRICE | RESTORE` onto params.

## Collection

| Field | Source | Notes |
| --- | --- | --- |
| `pool` | `GET /onchain/networks/solana/tokens/{mint}?include=top_pools` | Eligible = intent mint is exactly base or quote, reserve parses and is > 0. Greatest reserve wins, ties by address; pools are never summed. If no pool is eligible but a mint pool reports reserve exactly `0`, it is reported (reserve `0`, `candidates: 0`) so policy blocks on reserve. |
| `pricePrimary` / `priceSecondary` | `GET /onchain/networks/solana/pools/{pool}/trades?per_page=50` | Newest non-anomalous trade; `price_from_in_usd` when the mint was sold, `price_to_in_usd` when bought; `observedAt` = block timestamp. Secondary uses the 2nd eligible pool (`MISSING` if none). |
| `return5m` | `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&limit=10&currency=usd&token=base\|quote` | Exact decimal source text of JSON numbers is kept. `tNow` = newest candle; `t5m` = newest candle in `[tNow-300-tol, tNow-300]`, else `MISSING`. |
| `network` | RPC `getGenesisHash` | Must equal mainnet-beta; otherwise `INVALID` (value kept with `matchesMainnet: false`), never a devnet fallback. |
| `mintAccount` | RPC `getAccountInfo` (base64, `confirmed`) | Decoded locally (`mint-decoder.ts`); `null` account => `NOT_FOUND` at `context.slot`. Any decoded state (including `INVALID_LAYOUT`) is status `OK`; policy maps states to reasons. |
| `supplyCheck` | RPC `getTokenSupply` | Decimals must equal the decoded mint's decimals, else `INVALID` with no value. |
| `topAccounts` | RPC `getTokenLargestAccounts` | Up to 20 unique token accounts (not owners). A refusing public RPC yields `ERROR`; coverage is never assumed. |

RPC calls start immediately and run concurrently with the CoinGecko token lookup; trades (x2) and OHLCV run in
parallel once a pool is selected. Staleness is decided by policy from `observedAt` / `fetchedAt`; evidence never
hides an old provider timestamp (CoinGecko trade feeds can lag 80-170 s on busy pools).

## Transport guarantees (`http.ts`)

- Hosts: `pro-api.coingecko.com` and the configured RPC host only, `https` on 443, no credentials in URLs.
  The CoinGecko base URL must be `https://pro-api.coingecko.com/api/v3`.
- The API key is sent only as `x-cg-pro-api-key` and only to `pro-api.coingecko.com`; routes in records/facts
  are fixed templates (`GET /onchain/networks/solana/pools/{pool}/trades`, `RPC getAccountInfo`), never URLs.
- `budget.reserve()` before every attempt (retries included); denial => `BUDGET_DENIED` / `CIRCUIT_OPEN` record
  and no network call; every outcome is `report()`ed.
- Timeout per attempt (default 8 s) covers headers and body; streamed body cap (600 KB CG, 256 KB RPC) =>
  `TOO_LARGE`; bad UTF-8/JSON => `INVALID`.
- At most 2 retries, full-jitter backoff (cap 4 s) honouring `Retry-After` (no retry when the server asks for
  more than 4 s); retried: timeouts, network errors, 408/429/500/502/503/504. Never retried: other 4xx,
  `INVALID`, `TOO_LARGE`, JSON-RPC errors. Worst case per request: 3 x timeout + 2 x 4 s.
- Redirects are never followed: `redirect: 'manual'` and any non-2xx is an error (Workers reject
  `redirect: 'error'`).

## Fact ids

`ev:market.token_name|token_symbol|pool_selected|pool_orientation|pool_counterpart|pool_reserve_usd|pool_candidates|price_primary|price_secondary|return_5m.close_now|return_5m.close_5m`,
`ev:chain.genesis|mint_account|mint_program|mint_decimals|mint_supply|mint_authority|freeze_authority|mint_extensions|token_supply|token_supply_decimals|top_accounts|top_account.NN`.
Tool facts: `ev:tool.<tool>.<n>` (no-arg tools) and `ev:tool.<tool>.pool<rank>.<n>` (pool tools; rank in
`bundle.pools`). Facts hold only normalized values; token/pool names are hostile text (control, bidi and
zero-width characters and angle brackets removed, capped at 64 code points) — renderers must still escape.

## Tests

- `test/*.test.ts` — unit and fixture suites (synthetic schema-shaped payloads; no network). The decoder is
  cross-checked against buffers built with the official `@solana/spl-token` layouts (dev dependency only).
- `tests/matrix/provider-fault-matrix.test.ts` — all 50 `provider_fault` cases; report in
  `test-results/matrix-provider_fault.json`.
- `test/live.coingecko.test.ts` — LIVE, opt-in: `SENTINEL_LIVE_TESTS=1 COINGECKO_API_KEY=... NODE_USE_ENV_PROXY=1`
  (the last only where egress goes through an HTTPS proxy).
