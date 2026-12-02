# MEKU SENTINEL — architecture

SENTINEL is a **decision firewall, not a trading bot**. A machine states a hypothetical intent ("acquire Solana mint X for $Y");
SENTINEL identifies the exact mint, gathers market evidence from CoinGecko and chain evidence from Solana mainnet, challenges
inconsistencies, applies a published deterministic policy, and issues a short-lived Ed25519-signed decision receipt. It keeps
watching, re-checks automatically and revokes the receipt when evidence changes or expires. It never executes trades, holds
keys, signs transactions or moves funds.

```
 agent / UI / MCP client
        │  HTTPS (same API for REST and MCP)
        ▼
 ┌───────────────────────────── Cloudflare Worker (thin, stateless) ─────────────────────────────┐
 │ routing · security headers · bounded JSON · origin checks · bearer session auth · static UI   │
 │ /mcp Streamable HTTP (JSON-RPC)                                                                │
 └───────────────┬───────────────────────────────────────────────┬────────────────────────────────┘
                 │ RPC                                            │ RPC
                 ▼                                                ▼
   SentinelCore DO "sentinel-live-v1"                SentinelCore DO "sentinel-replay-v1"
   (SQLite: sessions, budgets, circuits,             (separate storage, separate Ed25519 key,
    subjects/revisions, receipts, watches,            issuer <origin>/replay, synthetic fixtures only,
    outbox events, stream observations)               never calls providers)
        │
        ├── evidence: CoinGecko onchain REST (token+top_pools, trades, OHLCV, info)  ── budget gate + circuit breaker
        ├── evidence: Solana mainnet RPC (genesis, getAccountInfo base64 → own SPL/Token-2022 decoder, supply, largest accounts)
        ├── stream: CoinGecko WebSocket OnchainSimpleTokenPrice (header auth) → early re-check triggers + fresher primary price
        │           (refreshes only an OK REST price of the same pool; never stands in for INVALID / ERROR / MISSING)
        ├── agent: Workers AI planner/explainer (bounded tools, validated output, never decides)
        ├── policy: pure deterministic demo-conservative-v1 (exact rationals)
        └── receipts: RFC 8785 JCS + Ed25519, atomic revision CAS, supersede/revoke, read-time expiry
```

## Assessment pipeline (one bounded state machine)
PLAN/COLLECT → VALIDATE → CHALLENGE → EVALUATE → EXPLAIN → ISSUE → MONITOR → REASSESS

1. **Validate** the intent strictly (exact base58 32-byte mint, decimal notional, fixed policy id, unknown fields rejected).
2. **Collect mandatory evidence** regardless of the AI: CoinGecko token + top pools, newest trades of the selected and second pools,
   minute OHLCV; Solana genesis hash, mint account (decoded by SENTINEL), token supply, 20 largest token accounts.
3. **Provisional policy** evaluation (pure function, no network/LLM/storage).
4. **Planner** (Workers AI) may choose up to 6 typed read-only tools in up to 2 rounds within a 20 s budget. Tool results can only add
   downgrade-only findings. Unknown tools, bad arguments, unknown evidence ids and decision-like output are rejected and recorded.
5. **Final policy** evaluation with findings; a never-upgrade guard keeps the result at least as conservative as the provisional one.
6. **Explanation**: model prose must be number-free and cite valid evidence ids; every number shown comes from server-generated sentences.
7. **Issue**: the global conditions (kill switch, provider access) are re-read and the policy is re-evaluated at signing time (evidence
   that aged during AI calls cannot produce a stale ALLOW), the receipt is signed, and receipt + subject revision + supersede/revoke +
   assessment + outbox events commit in one SQLite transaction guarded by a compare-and-swap on the subject revision, an evidence-time
   check (a decision built from older evidence than the current one is refused and the evidence is collected again) and a kill-switch
   check (no ALLOW is committed while it is on). Events go to every active watch of the subject.

## Autonomous monitoring
Watches (≤60 min, default 15) live in the Durable Object. A single alarm drives: expiry (revokes the current receipt), re-checks every
30 s with per-mint de-duplication and a 10 s evidence cache, and stream supervision. CoinGecko WebSocket price moves ≥0.25 % schedule an
earlier re-check (debounced 15 s). Losing the stream marks watches degraded; receipts are always short-lived (≤30 s and never beyond the
oldest required evidence deadline), so missed re-checks fail safe. Receipt status is computed at read time, so expiry needs no tick.

## Live vs replay isolation
Different Durable Object instances (separate SQLite), different signing keys (`live-` / `replay-` kid prefixes), different issuers
(`<origin>` vs `<origin>/replay`), different key sets and routes, `environment` inside every signed payload, and a REPLAY banner in the UI.
The live verifier refuses replay receipts on several independent checks.

## Why Cloudflare Workers + Durable Objects
The project owner already operates a Cloudflare account. A Durable Object is a single, globally unique instance with transactional
SQLite storage and alarms, which gives a durable monitor that runs without any page open, survives deploys/restarts, and serializes
competing re-checks — without adding a new paid service.
