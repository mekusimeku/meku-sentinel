# License scope notice

The MIT License in `LICENSE` applies **only** to the original MEKU SENTINEL code and documentation written for the
CoinGecko × Superteam "Long Tail" hackathon and contained in this repository (first commit 2026-12-02).

- No proprietary MEKU SI source code is included in this repository, and nothing here relicenses, exposes or grants rights
  to any other MEKU SI software, model, data, design system, logo or trademark. "MEKU", "MEKU SI" and "SENTINEL" names are
  used as project identity only; no trademark license is granted.
- Third-party packages keep their own licenses (see each package in `node_modules` / `pnpm-lock.yaml`). Runtime code shipped in
  the Worker has no third-party runtime dependencies; development tools (TypeScript, Vitest, esbuild, Wrangler, Cloudflare
  vitest plugin, @solana/spl-token used only in tests for constant cross-checks, the official MCP SDK in `packages/mcp-stdio`)
  are used under their respective licenses.
- CoinGecko / GeckoTerminal and Solana names refer to third-party services used as data sources; no affiliation or endorsement
  is implied. Market data is attributed as required by the CoinGecko attribution guide and is not redistributed in bulk.
