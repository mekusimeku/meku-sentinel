# License scope notice

The MIT License in `LICENSE` applies **only** to the original MEKU SENTINEL code and its documentation written for the
CoinGecko × Superteam "Long Tail" hackathon and contained in this repository (first commit 2026-12-02).

- No proprietary MEKU SI source code is included in this repository, and nothing here relicenses, exposes or grants rights
  to any other MEKU SI software, model, data, design system, logo or trademark. "MEKU", "MEKU SI" and "SENTINEL" names are
  used as project identity only; no trademark license is granted.
- Third-party packages keep their own licenses (see each package in `node_modules` / `pnpm-lock.yaml`).
  - **Hosted Worker and web UI:** no third-party runtime dependencies. Everything in the deployed bundle is original code in this
    repository.
  - **Optional local stdio MCP bridge (`packages/mcp-stdio`), runtime dependencies:** `@modelcontextprotocol/server` 2.4.0
    (Apache-2.0) and `zod` 4.6.7 (MIT). They are installed from npm and are not vendored into this repository.
  - **Development and test tools:** TypeScript, Vitest, esbuild, Wrangler, `@cloudflare/vitest-plugin`, Playwright, the official
    `@modelcontextprotocol/client` (used only in interoperability tests) and `@solana/spl-token` (used only in tests to cross-check
    decoder constants). Each is used under its own license and none ships in the hosted bundle.
- CoinGecko / GeckoTerminal and Solana names refer to third-party services used as data sources; no affiliation or endorsement
  is implied. Market data is attributed as required by the CoinGecko attribution guide and is not redistributed in bulk.

## CoinGecko-derived data retention

- SENTINEL requests CoinGecko onchain data only to decide a single assessment. The values it keeps are the normalized evidence facts
  of that assessment (each with its source route, timestamps and digest), shown only to the guest session that requested it.
  The public demo catalog shows one token address chosen from CoinGecko trending pools; that choice is cached for 15 minutes.
  It does not build a market-data history, offer a data feed or export, or redistribute CoinGecko data in bulk.
- Retention: assessments with their evidence facts, receipts, idempotency records and watch events are deleted automatically
  7 days after they were created or ended; the last CoinGecko WebSocket price per watched token (kept for diagnostics only) is
  deleted after 1 day. The purge runs from the Durable Object alarm (`apps/worker/src/retention.ts`; docs/API.md "Data retention").
- Signed receipts contain no CoinGecko values: only digests (`evidenceDigest`, `intentHash`, `policyHash`) and the decision.
- The 7-day period is this project's own choice for a short-lived hackathon demo (long enough to review a judged run). It has not
  been confirmed by CoinGecko or by the hackathon organizers; if CoinGecko's API terms for the plan in use require a shorter period or
  forbid storing derived values, that requirement wins and the period must be shortened.
