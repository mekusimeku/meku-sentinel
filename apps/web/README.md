# apps/web — MEKU SI · SENTINEL judge UI

Vanilla TypeScript and plain CSS, bundled by esbuild into `dist/index.html`, `dist/app.js` (the whole
first paint, one file), `dist/app.css` and content-hashed lazy files (`dist/<module>-*.js`, shared
`dist/c-*.js`, `dist/<module>-*.css`). The page has no framework, web fonts,
CDN, images, cookies, analytics or third-party requests. It talks only to the same-origin endpoints in
`docs/API.md`.

## Screens (hash routes)

| Route | What it shows |
| --- | --- |
| `#/` | Judge mode: curated mints from `/api/v1/demo/mints` or an exact address, USD amount (same regex as the API), the fixed policy preset. A guest session is created automatically. The page shows the elapsed time while it waits and nothing else, then the decision word (taken from the **signed receipt**) with reason text, coverage, a countdown computed from server timestamps, the receipt id and a **Verify** button. Below that come the token capabilities, the server timeline (`providerCalls`), the AI trace (`agent`) and the evidence drawer with the GeckoTerminal/CoinGecko attribution and per-pool GeckoTerminal links. When the receipt expires by server time the decision is struck through and labelled **EXPIRED**, its text says it no longer applies, and the status line is rewritten. |
| `#/watch`, `#/watch/<id>` | Starts a watch (5/15/30/60 min) and shows `WatchState`. The event timeline streams over `fetch()` SSE with the `Authorization` header and resumes with `Last-Event-ID`; `reset` triggers a re-fetch, and the reconnect waits for it so it resumes from the new head (never the stale id). A stream the server refused (401/403/404/410) is not reopened by later reloads, and no stream is opened or kept past the watch's logical `expiresAt`. A `NO_CHANGE` event and receiving no data are shown as two different things. "Current decision" is the **signed** `payload.decision` of the current receipt, never the unsigned `watch.currentDecision`: it is shown only when the receipt is the one the watch names, agrees with `currentDecision`, is a `live` receipt and its `intentHash` equals the locally recomputed hash of the intent this tab submitted (`bindCurrentReceipt`); otherwise the grid (and the consumer panel) mark it **INVALID** with `DECISION_MISMATCH`, `INTENT_MISMATCH`, `ENVIRONMENT_MISMATCH`, `RECEIPT_MISMATCH` or `RECEIPT_MISSING`, and a watch this tab did not start shows no decision (`not shown — …`). It reads `none current (STOPPED/EXPIRED)` or `none current (receipt expired)` whenever the watch is not active or its receipt has expired; the opening assessment is marked STOPPED/EXPIRED/SUPERSEDED. Stop asks for confirmation first. A read-only consumer panel shows the receipt status and verifies against the intent this tab submitted. |
| `#/lab` | REPLAY / CONTROLLED TEST. Starts from the baseline, pins the baseline's intent, then injects `LOWER_RESERVE`, `STALE_PRICE`, `REMOVE_PRICE`, `DIVERGE_PRICE` or `RESTORE`. Shows the old receipt going SUPERSEDED or REVOKED and runs three independent consumers with environments fixed by the screen: replay/old (refuses), live/new (refuses with `NOT_LIVE`), replay/new. An injected receipt for another intent is refused. |
| `#/developers` | curl examples with no credentials (`<SESSION_TOKEN>` placeholder), MCP Streamable HTTP config, verification steps and the CLI, plus the build SHA and policy hash from `/api/v1/health`. Also the privacy and terms note and the non-affiliation statement. |

The header badge says **LIVE** only when `/api/v1/health` reports `status: "ok"` and `liveEnabled: true`.
It says **DEGRADED** for any other valid health document and **UNKNOWN** when health is unreachable or
malformed. On the Lab it always says **REPLAY**.

## Binding responses to what the user asked (`src/bind.ts`)

The server's echo of the intent and its environment label are never trusted:

- The **intent** is the one the user submitted, normalized in the page (`normalize`). Judge mode keeps it
  from the form; a watch keeps it per watch id for this tab (`WatchMemory`, memory plus
  `sessionStorage`, so a reload can still verify). The Lab, which submits no intent, pins the baseline's
  intent after checking that the baseline binds it, and holds every injected receipt to it.
- The **environment** comes from the screen: Judge and Watch are `live`, the Lab is `replay` (plus its
  explicit live cross-check, which must refuse).
- Before anything is rendered, `bindAssessment` requires: `environment` and `receipt.payload.environment`
  equal the screen's; `intentHash` and `payload.intentHash` equal the locally recomputed hash of the
  submitted intent (and `intent` matches it); `decision === payload.decision`;
  `policy.hash === payload.policyHash`; `evidence.digest === payload.evidenceDigest`;
  `subject.revision === payload.revision`. `bindWatch` also checks the watch's environment, intent and
  `intentHash`. Any mismatch is an `INVALID_RESPONSE` error (`INTENT_MISMATCH`, `ENVIRONMENT_MISMATCH`,
  `DECISION_MISMATCH`, `RECEIPT_MISMATCH`) and **no decision is shown**.
- The headline decision is `receipt.payload.decision` (signed), never the unsigned `assessment.decision`.
- The evidence label reads `LIVE EVIDENCE` only when at least one CoinGecko or Solana RPC fact is `OK`;
  otherwise `LIVE · NO VALID EVIDENCE` (replay: `REPLAY`).

## Security properties

- No `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write` or `eval`. Every text node is built
  with `textContent`/`append(string)`. `h()` refuses `on*`, `style` and `srcdoc` attributes, and the build
  fails if a forbidden sink appears in `app.js`.
- Static prose (hero, lab intro, developer docs) lives in author-written `<template>` elements in
  `index.html`, which the page clones. No data is ever parsed as markup.
- CSP `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'` is
  set as a meta tag and, in tests, also as a header. Dynamic widths use CSSOM custom properties, never
  style attributes.
- Subresource Integrity (sha384) covers **every** file, and no byte of JavaScript runs unless it passed it:
  - **First paint is one file.** `app.js` is a single unsplit bundle (entry `src/app.ts`) with no
    imports, loaded by `<script type="module" integrity>`; `app.css` by `<link integrity>`. A tampered
    `app.js` is blocked by the browser and the static note "the interface did not start … nothing was
    executed" stays on screen. (The earlier code-split first paint failed open: when a
    `<link rel=modulepreload integrity>` failed, Chromium fetched the chunk again, unchecked, for
    `app.js`'s static import and ran it. The build now fails if `app.js` imports anything or if
    `index.html` loads any other script or a modulepreload.)
  - **Lazy files** (Watch, Lab, Developers, the result renderer, the verifier, their shared chunks and
    stylesheets) are listed with their sha384 in `<meta name="sentinel-lazy">`, dependencies first.
    `src/lazy.ts` inserts stylesheets as `<link rel=stylesheet integrity>` and scripts as
    `<script type=module integrity>`, **strictly one after another**: a script is inserted only after
    every script before it loaded, so its static imports (`./app.js`, shared `c-*.js` chunks) are already
    in the module map as the verified copies and are never fetched again; then the module is taken from
    the module map with `import()`. A digest mismatch, a missing or malformed entry, a network error, a
    browser that does not enforce `integrity` on scripts and stylesheets, or no answer within 30 s
    (`LAZY_TIMEOUT_MS`; `lazy()` always settles) shows `LOAD_FAILED`, and nothing later in the list is
    inserted. No `modulepreload` is used (Safari before 17 lacks it and `lazy()` used to wait forever
    there): only `integrity` on `<script>`/`<link>` and the module map, both standard on the declared
    Safari 16.4 target. Only Chromium is tested.
  - **One instance of every module.** Lazy code reaches first-paint code only through `src/shared.ts`,
    which the lazy build pass rewrites to `./app.js`. The build fails if a lazy file bundles its own copy
    of any module that is in `app.js`, imports anything but `./app.js` and other lazy files statically,
    imports a name `app.js` does not export, or if first-paint code imports a lazy module directly.
  - Browser tests (`tests/ui/sri.spec.ts`) tamper **each emitted JS file in turn** (and each lazy
    stylesheet): the tampered code never executes and the UI fails closed wherever the file is needed.
    A full walk through every screen and the verifier fetches every file exactly once.
- External links are allowlisted **per purpose** (`LINK_RULES` in `src/dom.ts`): pool links only to
  `(www.)geckoterminal.com/solana/pools/<address>` (and only for that same pool), CoinGecko fact
  provenance only to GeckoTerminal pool/token pages, RPC fact provenance only to
  `explorer.solana.com`/`solscan.io` address pages, attribution only to CoinGecko/GeckoTerminal. https only,
  no credentials, ports or fragments. The visible text is derived from the validated host, never from
  server text; anything else renders as plain text ("link withheld").
- Every response is checked against compact structural specs (`src/guards.ts`) before it is rendered.
  Fact values are validated per type (`factValueOk`: decimal, u64, integer, address, boolean, enum,
  timestamp, text, extensions; unknown types are malformed). A malformed fact degrades to one inert
  "unrenderable value" row; it never blanks the decision.
- Hostile provider, model **and receipt** text is bounded and `safeText` replaces, with U+FFFD, every
  code point of the Unicode categories Cc (controls), Cf (format: soft hyphen, bidi marks, embeddings,
  overrides and isolates, zero-width characters, word joiner and invisible operators, BOM, interlinear
  annotation, tags, Arabic/Syriac/Kaithi/Egyptian/shorthand/musical format controls), Zl, Zp and lone
  surrogates, plus the combining grapheme joiner, Hangul fillers, Khmer inherent vowels, Mongolian free
  variation selectors and all variation selectors (a unit test scans every code point of those
  categories). Verification report details (issuer, audience, kid, revocation reason) go through it as well.
- Keyboard focus is a 3 px ring: orange on white and charcoal surfaces, charcoal on orange and
  orange-wash surfaces (REVIEW card, DEGRADED badge, confirmations, warnings), so it stays at least 3:1
  against the surface behind it on every decision card (unit and browser tests).
- The guest session token is kept in memory and `sessionStorage`. It is sent only as `Authorization: Bearer`
  and never appears in URLs, the DOM or logs.
- Money, supply, prices and ratios stay as decimal strings and are only regrouped for display.

## Independent verifier (`src/verify.ts`)

The verifier shares no code with `packages/receipts` or `packages/client`. Its inputs are the contracts' JCS,
base64url and SHA-256 helpers and WebCrypto Ed25519. The page calls it with the intent the user submitted
and the screen's environment (see above), never with values from the response. Its trust anchors
(keyset, status, policy) are fetched from this same origin; `consumerPins` (`src/context.ts`) adds local
pins the server cannot loosen: the published policy is used only if `policyHash(config)` recomputes to
the served hash, its TTL is clamped to at most 900 s and its clock skew to at most 30 s, the audience is
pinned to `sentinel-consumer-v1` (the deployment's `SENTINEL_AUDIENCE`), and over https the issuer is
pinned to this page's origin (`<origin>` live, `<origin>/replay` replay). Consequence: the page must be
served from `SENTINEL_PUBLIC_ORIGIN`; served from any other https origin, the browser consumer refuses
with `WRONG_ISSUER` (fail closed). It checks, in order:

1. Schema (exact keys) and `alg`.
2. Environment (a live consumer refuses replay receipts with `NOT_LIVE`).
3. Keyset, issuer (pinned to the origin over https), audience (pinned), `kid` and key validity.
4. Signature over `JCS(payload)`.
5. The intent hash recomputed from the submitted intent, and the locally verified policy hash.
6. Not-before (clock skew) and expiry, and the maximum TTL (from the verified policy, clamped locally), checked against a
   server-anchored clock.
7. Live status: CURRENT, latest revision, policy still current.
8. Decision must be ALLOW.

Any failure, including a network error, refuses.

## Size budget

Measured minified, uncompressed bytes (`node apps/web/build.mjs`, this revision):

| Budget | Measured | Limit |
| --- | ---: | ---: |
| First-paint JS: `app.js` (one bundle, no imports) | 35 520 | 46 080 (45 KB) |
| First-paint CSS: `app.css` | 12 263 | 15 360 (15 KB) |
| All JS (`app.js`, lazy entries and shared lazy chunks) | 71 632 | 76 800 (75 KB) |
| All CSS (`app.css` + lazy stylesheets) | 18 268 | 20 480 (20 KB) |

The earlier single bundle was 56.5 KB JS / 17.4 KB CSS, over the 45/15 KB first-paint budget. Instead
of raising the budget, everything the first paint does not need is now a lazy, SRI-checked chunk: the
Watch, Lab and Developers screens, the result renderer (loaded while the assessment request runs) and the
verifier, each with its own stylesheet. Making the first paint one unsplit file (for Subresource
Integrity, see above) grew first-paint JS by 1 288 bytes against the code-split first paint (34 232):
`app.js` now also carries the first-paint helpers only lazy screens use (exported through
`src/shared.ts`), the Watch receipt binding and the new loader. The budgets are unchanged. The two `total.*` budgets keep weight from silently moving
into lazy chunks. Over budget **fails the build by default** (also through the root `pnpm build` and
`pnpm test:ui`); `--report-only` only warns.

## Commands

```sh
node apps/web/build.mjs                                 # builds dist/, prints sizes, gzip, sha256; fails over budget
node apps/web/build.mjs --report-only                   # same, but an overage only warns
npx vitest run --project web                            # unit (Node): binding, pins, SSE, verifier, guards, formatting, links, clock, contrast, lazy loader
npx playwright test --config tests/ui/playwright.config.ts --trace off   # browser (Chromium) against dist + synthetic fixtures
pnpm test:ui                                            # strict build + the browser suite (part of `pnpm check`)
```

`buildWeb({ outdir, quiet, strictBudget = true })` is exported from `build.mjs` for a root build script.
`dist/web-manifest.json` lists each file's bytes, gzip size, sha256 and SRI, the first-paint file list,
each lazy module's files, and the measured budgets.

## Test data

`tests/ui/fixtures/factory.ts` produces **synthetic** fixtures only. Addresses are derived from hashes of
labels. Receipts are signed by a throwaway Ed25519 key generated per run. Fixtures never reach `dist/`.
Browser tests serve `dist/` (including every chunk) from a local static server with the production CSP.
They answer every API request through `page.route()` and save 1x screenshots to `test-results/ui/`
(gitignored). `tests/ui/binding.spec.ts` holds the regression tests for the review probes (foreign-mint
receipt, replay on the live screen, unsigned decision mismatch, expired ALLOW, malformed fact, evidence
label, link binding, Lab intent pin, Watch grid binding, SRI on a lazy chunk). `tests/ui/sri.spec.ts`
tampers every emitted JS file (and every lazy stylesheet) in turn, counts every request, and covers a
browser without integrity support and a file that never answers (`page.clock`); its steps wait for
explicit page states, never for fixed delays.
Browser emulation at 320–430 px is not evidence from a physical iPhone.
