# apps/web — MEKU SI · SENTINEL judge UI

Vanilla TypeScript and one stylesheet, bundled by esbuild into `dist/index.html`, `dist/app.js` and
`dist/app.css`. The page has no framework, web fonts, CDN, images, cookies, analytics or third-party
requests. It talks only to the same-origin endpoints in `docs/API.md`.

## Screens (hash routes)

| Route | What it shows |
| --- | --- |
| `#/` | Judge mode: curated mints from `/api/v1/demo/mints` or an exact address, USD amount (same regex as the API), the fixed policy preset. A guest session is created automatically. The page shows the elapsed time while it waits and nothing else, then the decision word with reason text, coverage, a countdown computed from server timestamps, the receipt id and a **Verify** button. Below that come the server timeline (`providerCalls`), the AI trace (`agent`) and the evidence drawer with CoinGecko attribution and per-pool GeckoTerminal links. |
| `#/watch`, `#/watch/<id>` | Starts a watch (5/15/30/60 min) and shows `WatchState`. The event timeline streams over `fetch()` SSE with the `Authorization` header and resumes with `Last-Event-ID`; `reset` triggers a re-fetch. A `NO_CHANGE` event and receiving no data are shown as two different things. Stop asks for confirmation first. A read-only consumer panel shows the receipt status. |
| `#/lab` | REPLAY / CONTROLLED TEST. Starts from the baseline, then injects `LOWER_RESERVE`, `STALE_PRICE`, `REMOVE_PRICE`, `DIVERGE_PRICE` or `RESTORE`. Shows the old receipt going SUPERSEDED or REVOKED and runs three independent consumers: replay/old (refuses), live/new (refuses with `NOT_LIVE`), replay/new. |
| `#/developers` | curl examples with no credentials (`<SESSION_TOKEN>` placeholder), MCP Streamable HTTP config, verification steps and the CLI, plus the build SHA and policy hash from `/api/v1/health`. Also the privacy and terms note and the non-affiliation statement. |

The header badge says **LIVE** only when `/api/v1/health` reports `status: "ok"` and `liveEnabled: true`.
It says **DEGRADED** for any other valid health document and **UNKNOWN** when health is unreachable or
malformed. On the Lab it always says **REPLAY**.

## Security properties

- No `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write` or `eval`. Every text node is built
  with `textContent`/`append(string)`. `h()` refuses `on*`, `style` and `srcdoc` attributes, and the build
  fails if a forbidden sink appears in `app.js`.
- Static prose (hero, lab intro, developer docs) lives in author-written `<template>` elements in
  `index.html`, which the page clones. No data is ever parsed as markup.
- CSP `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'` is
  set as a meta tag and, in tests, also as a header. `index.html` loads `app.js`/`app.css` with SRI
  (sha384). Dynamic widths use CSSOM custom properties, never style attributes.
- External links only go to allowlisted https hosts. Anything else, such as `javascript:` or unknown hosts,
  renders as plain text.
- Every response is checked against compact structural specs (`src/guards.ts`) before it is rendered.
  Hostile provider and model text is bounded, and control and bidi characters are neutralised.
- The guest session token is kept in memory and `sessionStorage`. It is sent only as `Authorization: Bearer`
  and never appears in URLs, the DOM or logs.
- Money, supply, prices and ratios stay as decimal strings and are only regrouped for display.

## Independent verifier (`src/verify.ts`)

The verifier shares no code with `packages/receipts` or `packages/client`. Its inputs are the contracts' JCS,
base64url and SHA-256 helpers and WebCrypto Ed25519. It checks, in order:

1. Schema (exact keys) and `alg`.
2. Environment (a live consumer refuses replay receipts with `NOT_LIVE`).
3. Keyset, issuer, `kid` and key validity.
4. Signature over `JCS(payload)`.
5. The recomputed intent hash and the pinned policy hash.
6. Not-before, expiry and maximum TTL (both from the published policy), checked against a
   server-anchored clock.
7. Live status: CURRENT, latest revision, policy still current.
8. Decision must be ALLOW.

Any failure, including a network error, refuses.

## Commands

```sh
node apps/web/build.mjs                                 # builds dist/ and prints sizes, gzip, sha256 and budget status
node apps/web/build.mjs --strict-budget                 # fails if app.js > 45 KB or app.css > 15 KB
npx vitest run --config apps/web/vitest.config.ts       # unit (Node): SSE, verifier, guards, formatting, clock, contrast
npx playwright test --config tests/ui/playwright.config.ts   # browser (Chromium) against dist + synthetic fixtures
```

`buildWeb({ outdir, quiet, strictBudget })` is exported from `build.mjs` for a root build script.
`dist/web-manifest.json` lists each file's bytes, gzip size, sha256 and SRI.

## Test data

`tests/ui/fixtures/factory.ts` produces **synthetic** fixtures only. Addresses are derived from hashes of
labels. Receipts are signed by a throwaway Ed25519 key generated per run. Fixtures never reach `dist/`.
Browser tests serve `dist/` from a local static server with the production CSP. They answer every API
request through `page.route()` and save 1x screenshots to `test-results/ui/` (gitignored).
Browser emulation at 320–430 px is not evidence from a physical iPhone.
