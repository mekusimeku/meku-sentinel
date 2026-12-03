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
| `pool` | `GET /onchain/networks/solana/tokens/{mint}?include=top_pools` | Eligible (`pools.ts`) = intent mint is exactly base or quote, reserve parses and is > 0, the counterpart is in the policy's `eligibleCounterpartMints` (WSOL, USDC, USDT in `demo-conservative-v1`; a pool against an obscure counterpart can report an inflated USD reserve through that counterpart's own price), and the pool is **active**: a snapshot reporting 0 buys and 0 sells in the last hour makes it inactive (missing counters are not a zero). Greatest reserve among the active eligible pools wins, ties by address; pools are never summed; `candidates` = active eligible pools. If every eligible pool is inactive, the largest is reported for its reserve only (a small reserve still BLOCKs) and **no price or candle is taken from it**, so the required primary price is `MISSING` and the decision cannot be ALLOW. If no eligible pool has a positive reserve but an eligible-counterpart pool reports exactly `0`, it is reported (reserve `0`, `candidates: 0`) so policy blocks on reserve. Exclusions are facts: `ev:market.pools_excluded_counterpart` and `ev:market.pools_excluded_inactive` (count, plus up to 8 excluded pool addresses with their counterpart / reserve in `limitations`); both ids are in the `pool` field's `factIds`. |
| `pricePrimary` / `priceSecondary` | `GET /onchain/networks/solana/pools/{pool}/trades?per_page=50` | Newest non-anomalous trade; `price_from_in_usd` when the mint was sold, `price_to_in_usd` when bought; `observedAt` = block timestamp. Secondary uses the 2nd **active** eligible pool (`MISSING` if none; an inactive pool is never the cross-check). |
| `return5m` | `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&limit=10&currency=usd&token=base\|quote&include_empty_intervals=true` | Exact decimal source text of JSON numbers is kept; candle times above 9999-12-31T23:59:59Z are `INVALID` (`ohlcv timestamp out of range`). `tNow` = newest candle; `close5m` = close of the newest candle with `t <= tNow-300` (never a newer one). Minute candles exist only for traded minutes unless the provider fills empty intervals with the previous close, so that close is the pool price at `tNow-300`. If the candle lies in `[tNow-300-tol, tNow-300]`, `t5m` is its time; if it is older (sparse candles), the close is **carried forward** exactly like a provider-filled empty minute: `t5m = tNow-300`, the field `note` says so and the `close_5m` fact keeps the candle's own time as `observedAt`. Either way `abs(tNow - t5m - 300 s) <= return5mToleranceSec`, the policy's timing rule. `MISSING` only when no candle reaches back to `tNow-300` (list truncated, or no earlier trade). |
| `network` | RPC `getGenesisHash` | Must equal mainnet-beta; otherwise `INVALID` (value kept with `matchesMainnet: false`), never a devnet fallback. |
| `mintAccount` | RPC `getAccountInfo` (base64, `confirmed`) | Decoded locally (`mint-decoder.ts`); `null` account => `NOT_FOUND` at `context.slot`. Any decoded state (including `INVALID_LAYOUT`) is status `OK`; policy maps states to reasons. |
| `supplyCheck` | RPC `getTokenSupply` | Decimals must equal the decoded mint's decimals, else `INVALID` with no value. |
| `topAccounts` | RPC `getTokenLargestAccounts` | Up to 20 unique token accounts (not owners). A refusing public RPC yields `ERROR`; coverage is never assumed. The accounts' decimals must equal the decoded mint's decimals, else `INVALID` with no value (identity mismatch); the observed amounts stay in `INVALID` facts for display. |

RPC calls start immediately and run concurrently with the CoinGecko token lookup; trades (x2) and OHLCV run in
parallel once a pool is selected. Staleness is decided by policy from `observedAt` / `fetchedAt`; evidence never
hides an old provider timestamp (CoinGecko trade feeds can lag 80-170 s on busy pools).

Overall deadline: `EvidenceDeps.limits.collectionBudgetMs` (optional, injected clock, capped at 120 s) bounds one
`collectMandatoryEvidence` or `runOptionalTool` call from its start. A request is not started with less than
`MIN_ATTEMPT_MS` (250 ms) left: its field becomes `ERROR` with note `not started: evidence collection deadline reached`
(no budget reservation, no call record, no network call). Attempt timeouts are clamped to the time left, and a retry is
not scheduled if it could not start before the deadline (note suffix `no retry: evidence collection deadline`). The
Worker passes 10 s for interactive and 20 s for background collections; without a budget the worst case stays
3 x timeout + 2 x 4 s per request, with the token lookup and the trades/OHLCV stage in sequence.

## Transport guarantees (`http.ts`)

- Hosts: `pro-api.coingecko.com` (paid plans), `api.coingecko.com` (Demo) and the configured RPC host only, `https` on 443,
  no credentials in URLs. The CoinGecko base URL must be `https://pro-api.coingecko.com/api/v3` or `https://api.coingecko.com/api/v3`.
- Each key header is bound to its host (`cgplan.ts`): `x-cg-pro-api-key` only to `pro-api.coingecko.com`, `x-cg-demo-api-key` only
  to `api.coingecko.com`. `requestJson` refuses (CONFIG, no fetch) a key header for another host, both headers on one request, and a
  key query parameter. Under `COINGECKO_API_PLAN=auto` an HTTP 401 carrying the other plan's code (10011 at the paid root, 10010 at
  the Demo root) switches the root once per request and retries once, reserving its own budget unit first; a fixed plan never
  switches. A 403 carrying those codes does not switch: it is a key refusal (`WRONG_KEY_TYPE`, reported, auth circuit). Only the
  numeric `status.error_code` is read from a 401/403 (at most 4 KiB), never the message.
- Routes in facts are fixed templates (`GET /onchain/networks/solana/pools/{pool}/trades`, `RPC getAccountInfo`), never URLs;
  CoinGecko call records add the host (`GET /onchain/networks/solana/pools/{pool}/trades [api.coingecko.com]`).
- `budget.reserve()` before every attempt (retries included); a denial makes no network call and records its real
  cause: `DISABLED` (provider switched off or not configured, e.g. no CoinGecko key, live disabled, kill switch, access
  ended), `CIRCUIT_OPEN`, or `BUDGET_DENIED` (minute/daily cap exhausted, or the budget store failed); every outcome is
  `report()`ed. The supply cross-check fallback is recorded as `RPC getAccountInfo(jsonParsed) [host]`, distinct from
  the base64 mint read `RPC getAccountInfo [host]`.
- Timeout per attempt (default 8 s) covers headers and body; streamed body cap (600 KB CG, 256 KB RPC) =>
  `TOO_LARGE`; bad UTF-8/JSON => `INVALID`.
- At most 2 retries, full-jitter backoff (cap 4 s) honouring `Retry-After` (no retry when the server asks for
  more than 4 s); retried: timeouts, network errors, 408/429/500/502/503/504. Never retried: other 4xx,
  `INVALID`, `TOO_LARGE`, JSON-RPC errors. Worst case per request: 3 x timeout + 2 x 4 s, unless the overall
  collection deadline (above) cuts it short.
- RPC failover: while a later endpoint can still be tried, a 429 fails fast (no retry, 3.5 s attempt). If every later endpoint
  then fails or cannot prove mainnet, the first proven endpoint that only rate-limited gets one ordinary attempt with the normal
  429 retries (hosted, 2026-12-03: the only proven public endpoint 429'd the base64 mint read after serving the jsonParsed one).
- `getTokenLargestAccounts` is slow by nature for widely held mints (Helius, JUP: about 1.3-5.9 s, sometimes over 6 s). It
  gets one attempt of up to 6 s per endpoint (clamped by the collection deadline), a TIMEOUT is not retried, and its failures
  are reported with `circuit: false` (`circuitExempt`): recorded in provider health but never counted toward the shared RPC
  circuit, also when assessments overlap (hosted, 2026-12-03: three such failures in a row opened the circuit for 30 s and
  every later assessment lost its network check). Missing holder data is covered by CoinGecko holder data (policy C2).
- Redirects are never followed: `redirect: 'manual'` and any non-2xx is an error (Workers reject
  `redirect: 'error'`).

## Fact ids

`ev:market.token_name|token_symbol|pool_selected|pool_orientation|pool_counterpart|pool_reserve_usd|pool_candidates|pools_excluded_counterpart|pools_excluded_inactive|price_primary|price_secondary|return_5m.close_now|return_5m.close_5m|holders_top20_pct|issuer_context`,
`ev:chain.genesis|mint_account|mint_program|mint_decimals|mint_supply|mint_authority|freeze_authority|mint_extensions|token_supply|token_supply_decimals|top_accounts|top_account.NN`.
Tool facts: `ev:tool.<tool>.<n>` (no-arg tools) and `ev:tool.<tool>.pool<rank>.<n>` (pool tools; rank in
`bundle.pools`). Facts hold only normalized values; token/pool names are hostile text (control, bidi and
zero-width characters and angle brackets removed, capped at 64 code points) — renderers must still escape.

## Tests

- `test/*.test.ts` — unit and fixture suites (synthetic schema-shaped payloads; no network). The decoder is
  cross-checked against buffers built with the official `@solana/spl-token` layouts (dev dependency only).
  `test/review-fixes.test.ts` pins the independent review findings (counterpart and activity eligibility with the
  reviewer's GRAM/USDC-style case, sparse candles, largest-account decimals, collection deadline) through the real
  published policy.
- `tests/matrix/provider-fault-matrix.test.ts` — all 50 `provider_fault` cases, collected and evaluated with
  `demo-conservative-v1` on fixture pools against the real USDC mint. The fault-free baseline at each case's latency is
  asserted to be ALLOW, so "a fault that outlives the retries on required evidence never yields ALLOW" is not vacuous;
  recovered faults, a lost optional 5-minute return, and lost chain top accounts covered by CoinGecko holders (C2)
  reproduce the baseline decision. Report in `test-results/matrix-provider_fault.json`.
- `test/live.coingecko.test.ts` — LIVE, opt-in: `SENTINEL_LIVE_TESTS=1 COINGECKO_API_KEY=... NODE_USE_ENV_PROXY=1`
  (the last only where egress goes through an HTTPS proxy). Without both the opt-in and a key every test in the file is
  reported as skipped; there is no always-passing placeholder, so nothing live is ever counted as a unit pass.
