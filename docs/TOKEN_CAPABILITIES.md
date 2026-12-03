# Administrative authority is not malicious behavior

Solana's Token-2022 program lets an issuer attach powerful controls to a token: freeze, permanent delegate, transfer
hook, transfer fee, pause and others. Regulated stablecoins and tokenized real-world assets use them for compliance and
recovery; the same controls let whoever holds them move, burn or freeze holdings, raise fees or block selling. Whether a
holder of such a power will use it well is not something SENTINEL can observe.

SENTINEL therefore does **not** label tokens or issuers as good or bad, legitimate or malicious. It reports *capabilities*
— who holds which power over the token — and asks one narrow question: **may an autonomous agent acquire this asset
without a human, under this policy, right now?** A power held by someone else that can affect the asset after acquisition
is never ALLOW.

## How a capability is explained
Every assessment returns `capabilities[]`, each with: what it technically enables, who controls it (the decoded authority /
delegate / program address, when the extension stores one), typical uses, why it matters to an autonomous agent, the
disposition, and the basis. Controllers reported (final review TOKEN2022-4, 2026-12-03): transfer fee
`transferFeeConfigAuthority`, mint close `closeAuthority`, confidential transfers / confidential transfer fees / scaled UI
amount / pausable / permissioned burn `authority`, interest-bearing `rateAuthority`, permanent delegate `delegate`, transfer
hook `programId` (or the hook `authority` while no program is set), mint and freeze authority. ConfidentialMintBurn,
DefaultAccountState and NonTransferable store no authority of their own, so their `controller` is `null`; an authority
that is none (null or the all-zero key) is reported as `null` too, and so is a value that is not a valid Solana address
(never echoed). Where SENTINEL reads the authority to decide whether the power is live — the transfer fee config
authority, the transfer hook authority while no program is set, and the permanent delegate — such a value also makes the
basis say the authority was not decoded, and the capability is not ALLOW (it cannot be proven inert). For every other
capability the `controller` is `null` and the policy rule applies unchanged (mint close stays ALLOW; pausable and
interest-bearing stay REVIEW). The on-chain decoder never emits a malformed address, so no real decision depends on this.

| Capability | Class | Typical uses | Why it matters to an agent | demo-conservative-v1 |
|---|---|---|---|---|
| Mint authority | supply control | stablecoins minting against reserves, emissions | dilution | REVIEW |
| Freeze authority | issuer administration | sanctions / court-order compliance | the agent's account can be frozen | REVIEW |
| Permanent delegate (set) | issuer administration | regulated stablecoins & RWAs, recovery, expiring assets | the delegate can move or burn every holder's tokens without their signature | **BLOCK**; **REVIEW** (never ALLOW) if provider-listed |
| Transfer hook (program set) | transfer logic | royalties, compliance, allow-lists | the program runs on every holder's transfers and can restrict or block them (incl. selling) | **BLOCK**; **REVIEW** (never ALLOW) if provider-listed |
| Transfer hook (no program, hook authority set) — *latent* | transfer logic | issuers that plan to add royalties or compliance checks later | the hook authority can install a sell-blocking program at any time, effective immediately (TransferHook `Update`) | **REVIEW** in every context (never ALLOW); reported `active: true` with the hook authority as controller |
| Transfer fee > 0 | economic terms | protocol revenue, royalties | amounts received / sent are reduced; the fee config authority can change the fee | REVIEW; basis states bps and maximum fee |
| Transfer fee = 0, fee config authority set — *latent* | economic terms | issuers that keep the option to charge a fee | the authority can schedule up to 10000 bps (100%) with any maximum fee after acquisition (effective two epochs later) | **REVIEW** in every context (never ALLOW); `active: true` with the fee config authority as controller |
| Interest-bearing, scaled UI amount | economic terms | yield, splits | displayed amounts differ; the rate / multiplier authority can change them | REVIEW |
| Pausable (not paused) | issuer administration | incident response, regulatory holds | the authority can freeze positions market-wide | REVIEW |
| Permissioned burn | supply control | controlled redemption flows | burning needs the burn authority's signature | REVIEW |
| Paused now / default-frozen accounts / non-transferable | transfer restriction | holds, KYC assets, soulbound credentials | the position could not be used or sold | BLOCK (any context) |
| Confidential transfers / fees / mint-burn | privacy | private payments | flows invisible to evidence checks | REVIEW |
| Mint-close authority | supply control | reclaiming rent for retired mints | none while supply is outstanding (the mint can be closed only at zero supply); `controller` is the `closeAuthority` | ALLOW |
| Metadata / group pointers | metadata | names, collections | none | ALLOW (metadata types follow the policy's own rule for their type) |
| Inert config (zero fee **and** no fee config authority, no delegate, no hook program **and** no hook authority) | — | — | nobody can switch the power on | ALLOW (reported as inactive) |
| CoinGecko `is_honeypot = yes` | provider security flag | — | position might not be sellable | BLOCK (attributed to CoinGecko) |
| Unknown extension | unknown | — | behavior cannot be assessed | REVIEW |

### Latent powers (release review CORRECTNESS-4, final review TOKEN2022-1)
A capability is *inert* only when nobody can switch it on. Two Token-2022 extensions store an authority next to the
setting it controls:

- TransferHook stores a hook **authority** next to the hook **program**; the authority can set or replace the program at
  any time and the change applies to the very next transfer. "No program" with a live authority is a latent power:
  `REVIEW_EXTENSION` (message: "no transfer hook program is set, but the hook authority can install one at any time"),
  `TRANSFER_HOOK` `active: true` with the authority as `controller`.
- TransferFeeConfig stores a **transfer fee config authority** next to the older and newer fee. With both fees at zero
  and a live authority, the authority can run `SetTransferFee` after the agent acquires and raise the fee to 10000 bps
  (100%) with any maximum fee; Token-2022 applies it two epochs later (roughly four days). That is after the 30 s receipt,
  but not after the agent's holding: every later transfer of the acquired position could lose up to all of it to the
  fee. This is the same post-acquisition exposure as a mint or freeze authority, which the policy also REVIEWs, so a zero
  fee with a live authority is `REVIEW_EXTENSION` (`TRANSFER_FEE` `active: true`, controller = the fee config
  authority). The basis states the older and newer basis points and maximum fee (raw units) and who can change them.

Both add the INFO reason `ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION`. An authority the decoder did not decode (absent or
malformed) is `REVIEW` too: the extension cannot be proven inert. Only "no program and no hook authority" and "zero fee
and no fee config authority" are ALLOW.

The published description of `demo-conservative-v1` states both latent rules, the provider-listing context rule and the
provider honeypot BLOCK (final review TOKEN2022-5, 2026-12-03); the policy hash changed from `d2eb236c…815e` to
`3fb6309a…ebf3` (docs/POLICY_CALIBRATION.md). Policy id and version are unchanged.

## Context-aware, without weakening security
"Provider-listed" means CoinGecko reports a CoinGecko coin id **or** GeckoTerminal-verified metadata for the token
(provider-reported; published as `administrativeCapabilityContext: PROVIDER_LISTED_SELECTS_REVIEW` in the policy config and
covered by the policy hash). A listing is **not vetting of the issuer** and does not establish legitimacy: CoinGecko's own
token-info documentation says token metadata is unvetted unless GeckoTerminal-verified, and the example payload there (as
read during the final review) is a Pump.fun meme coin with both a coin id and GeckoTerminal-verified metadata. The listing only chooses **which refusal** applies to an active permanent delegate or transfer hook:

- provider-listed → `REVIEW` with `PROVIDER_LISTED_ADMIN_CAPABILITY`; the basis says what the power lets its holder do to
  every holder, that a listing is not vetting of the issuer, and that a human must verify the issuer independently;
- not listed, or listing unavailable → `BLOCK` with an explicit note that it is a policy decision about who holds which
  power, not an allegation. Under a policy without the context rule the basis says the capability is blocked whatever
  the listing.

Context can **never** produce `ALLOW`. REVIEW and BLOCK are both refusals for an autonomous agent: the independent consumer
proceeds only on a current, valid, live `ALLOW`. A property test checks every combination of context and active
administrative capability (latent hook and latent fee included) and asserts the decision is never `ALLOW`. Every
assessment that involves an administrative capability also carries the INFO reason
`ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION` ("holding one is neither evidence of malicious behavior nor evidence of
legitimacy"). SENTINEL does not detect malicious patterns: apart from CoinGecko's honeypot flag, the only context it uses
is the provider listing. The AI explanation may not call a token or issuer malicious or fraudulent either: such model
sentences are refused (docs/AI_PROVIDER.md, rule 6).

Live example (2026-12-02, Solana mainnet, real decoder, commit 0054bb2; docs/evidence/live-chain-2026-12-02T1308Z.json):
PYUSD decoded as a Token-2022 mint with MintCloseAuthority, PermanentDelegate, TransferFeeConfig,
ConfidentialTransferMint, ConfidentialTransferFeeConfig, TransferHook, MetadataPointer and TokenMetadata, and both a mint
and a freeze authority set. SENTINEL returned BLOCK (`DISALLOWED_EXTENSION` for the permanent delegate). That run had no
CoinGecko access (the token-info calls answered HTTP 401), so no provider listing was available and the live run says
nothing about the REVIEW outcome. The provider-listed REVIEW path is shown only on synthetic, PYUSD-shaped data in
packages/policy/test/capabilities.test.ts. The recorded run lists extension types, not their decoded authorities, so it
also does not show whether the transfer hook or transfer fee is latent under the current kernel.
