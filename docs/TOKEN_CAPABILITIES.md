# Administrative authority is not malicious behavior

Solana's Token-2022 program lets issuers attach powerful controls to a token. Regulated stablecoins and tokenized real-world
assets use them for legitimate reasons — sanctions and court-order compliance, recovery, allow-listing, royalties. The same
controls in the hands of an anonymous issuer of a long-tail token can be used to confiscate holdings or block selling.

SENTINEL therefore does **not** label tokens as good or bad. It reports *capabilities* — powers someone holds over the token —
and asks one narrow question: **may an autonomous agent acquire this asset without a human, under this policy, right now?**

## How a capability is explained
Every assessment returns `capabilities[]`, each with: what it technically enables, who controls it (decoded authority /
delegate / program address), common legitimate uses, why it matters to an autonomous agent, the disposition, and the basis.

| Capability | Class | Legitimate uses | Why it matters to an agent | demo-conservative-v1 |
|---|---|---|---|---|
| Mint authority | supply control | stablecoins minting against reserves, emissions | dilution | REVIEW |
| Freeze authority | issuer administration | sanctions / court-order compliance (major stablecoins) | the agent's account can be frozen | REVIEW |
| Permanent delegate (set) | issuer administration | regulated stablecoins & RWAs, recovery, expiring assets | holdings can be moved or burned unilaterally | **REVIEW** if issuer context is established, otherwise **BLOCK** |
| Transfer hook (program set) | transfer logic | royalties, compliance, allow-lists | program can restrict later transfers (incl. selling) | **REVIEW** if established, otherwise **BLOCK** |
| Pausable (not paused) | issuer administration | incident response, regulatory holds | positions can be frozen market-wide | REVIEW |
| Paused now / default-frozen accounts / non-transferable | transfer restriction | holds, KYC assets, soulbound credentials | the position could not be used or sold | BLOCK (any context) |
| Transfer fee > 0, interest-bearing, scaled UI amount | economic terms | revenue, yield, splits | amounts received / displayed differ | REVIEW |
| Confidential transfers / fees / mint-burn | privacy | private payments | flows invisible to evidence checks | REVIEW |
| Metadata / group pointers, mint-close authority | metadata | names, collections | none | ALLOW |
| Inert config (zero fee, no delegate, no hook program) | — | — | no active power | ALLOW (reported as inactive) |
| CoinGecko `is_honeypot = yes` | provider security flag | — | position might not be sellable | BLOCK (attributed to CoinGecko) |
| Unknown extension | unknown | — | behavior cannot be assessed | REVIEW |

## Context-aware, without weakening security
"Issuer context established" means CoinGecko reports a main-aggregator coin listing **or** a GeckoTerminal verification badge
(provider-reported, published as `administrativeCapabilityContext: ESTABLISHED_ISSUER_SELECTS_REVIEW` in the policy config and
covered by the policy hash). Context only chooses **which refusal** applies:

- established issuer → `REVIEW` with `ISSUER_ADMINISTERED_ASSET` ("needs a human decision, not a prohibition");
- unestablished or unavailable context → `BLOCK` with an explicit note that it is a policy decision, not an allegation.

Context can **never** produce `ALLOW`. REVIEW and BLOCK are both refusals for an autonomous agent: the independent consumer
proceeds only on a current, valid, live `ALLOW`. A property test checks every combination of context and active administrative
capability and asserts the decision is never `ALLOW`. Every assessment that involves an administrative capability also carries
the INFO reason `ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION`.

Live example (2026-12-02, Solana mainnet, real decoder): PYUSD is a Token-2022 mint with a permanent delegate, transfer hook,
transfer-fee config, confidential-transfer extensions and both authorities set. Without CoinGecko context (the run had no
CoinGecko access) SENTINEL returns BLOCK under this policy; with established issuer context it returns REVIEW as an
issuer-administered asset. In neither case is it called malicious.
