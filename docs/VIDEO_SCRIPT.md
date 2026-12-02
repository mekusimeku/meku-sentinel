# Demo video script (≤ 180 s, record the actual hosted build only)

Rules:
- **Precondition: record only after** `GET /api/v1/health` shows `coingeckoRest: OK` (the CoinGecko key is installed as a Worker secret)
  **and** `GET /api/v1/demo/mints` lists a long-tail sample. Without the key there are no pools, trades, WebSocket updates or AI tools to
  show. If you must record before that, replace the 00:15–00:55 segment with an honest "degraded" segment showing the REVIEW reasons,
  the health badge and the server timeline, and say why.
- Record the deployed app at https://meku-sentinel.mekusi-team.workers.dev, with the build SHA visible in the footer.
- Use no fake footage, stock clips or third-party logos implying partnership.
- Never manufacture an ALLOW. If live evidence gives REVIEW or BLOCK, explain why: that is the product working.
- Before recording, redact session tokens and keys from the screen. Use a fresh guest session.

| Time | Screen | Narration (suggested) |
|---|---|---|
| 00:00–00:15 | Home hero | "AI agents can act on incomplete market data. SENTINEL is the step before the spend: a decision firewall. Everything here is a hypothetical intent, with no wallet and no money moving." |
| 00:15–00:55 | **Assess** (LIVE) | Pick the live long-tail sample and enter $250. Show the pipeline status, then the decision headline and the reason text. Open the evidence drawer: CoinGecko pool, trade timestamps and reserve, with attribution; Solana mint, slot and authorities; the Token capabilities panel. Open the AI trace: the tools the planner chose and the explanation with evidence ids. "The model chooses checks and explains. It never decides. The policy is deterministic and published." |
| 00:55–01:25 | **Watch** (LIVE) | Start a 5-minute watch. Show SSE updates arriving: rechecks, NO_CHANGE or a change, and SUPERSEDED receipts. Click Verify on the current receipt. "Receipts live 30 seconds at most. Status is checked fresh on every verification." |
| 01:25–02:00 | **Challenge Lab** (REPLAY banner visible) | Start the baseline (ALLOW on synthetic data), inject *Lower reserve*, and show the old receipt REVOKED. The independent verifier refuses it: NOT_LIVE / REVOKED. "Replay has its own keys and issuer, so a live verifier can never accept it." |
| 02:00–02:30 | **Developers** + terminal | Show the MCP config. In a terminal, run the official MCP client transcript (`node scripts/mcp-client-transcript.mjs …`) against hosted: assess, then receipt_verify. Then run the CLI verifier, which exits 1 with `NOT_ALLOW` or `EXPIRED`. "Any agent can call SENTINEL over MCP, and anyone can verify a receipt without trusting us." |
| 02:30–02:55 | README / repo | "New work this month. Public repo, live URL, verification matrix (state the executed count from the ledger) and independent reviews. CoinGecko supplies the onchain market evidence; Solana mainnet supplies mint truth. No custody, no guaranteed safety: a policy at an instant." |

Capture 2–4 screenshots from the same session for docs/SUBMISSION.md: live assess, watch timeline, Challenge Lab refusal, developer view.
