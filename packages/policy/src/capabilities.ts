/**
 * Explainable Token-2022 / SPL capability assessment (calibration C5).
 *
 * A capability is a power that an issuer, authority or program holds over the token. SENTINEL reports who holds which
 * power; it does not label a token or its issuer good or bad. Holding a power is neither evidence of malicious behavior
 * nor evidence of legitimacy. What matters for an AUTONOMOUS agent is that someone else can affect the asset after
 * acquisition, so the policy never lets such an intent proceed without a human. Provider listing context (a CoinGecko
 * coin id or GeckoTerminal-verified metadata, as CoinGecko reports it) only chooses the refusal type for a contextual
 * capability, REVIEW (provider-listed: a human must verify the issuer) vs BLOCK (not listed, or listing unknown), and can
 * never produce ALLOW. A provider listing is not vetting of the issuer and does not establish legitimacy.
 */
import { isSolanaAddress, type CapabilityAssessment, type CapabilityClass, type ExtensionDisposition, type IssuerContextInput, type PolicyConfig, type ReasonCode } from '@sentinel/contracts';
import { classifyExtension, type ValidatedExtension } from './extensions';

interface CatalogEntry {
  capability: string;
  class: CapabilityClass;
  effect: string;
  legitimateUses: string;
  agentRisk: string;
  /** Decoded detail key holding the authority / delegate / program that controls the capability (final review TOKEN2022-4). */
  controllerKey?: string;
  /** Who controls a LATENT capability (not configured yet, but switchable at any time), e.g. the transfer hook authority. */
  latentControllerKey?: string;
  /** Administrative capabilities whose BLOCK becomes REVIEW when the token is provider-listed (never ALLOW). */
  contextual?: boolean;
  /** Contextual capabilities: what the power lets its holder do to every holder (server text for the basis). */
  holderPower?: string;
}

const CATALOG: Readonly<Record<number, CatalogEntry>> = Object.freeze({
  1: { capability: 'TRANSFER_FEE', class: 'ECONOMIC_TERMS', controllerKey: 'transferFeeConfigAuthority', effect: 'A fee in basis points, capped by a maximum fee, is withheld on every transfer; the transfer fee config authority can change both.', legitimateUses: 'Protocol revenue, creator royalties, treasury funding.', agentRisk: 'The agent would receive, and later be able to send, less than the nominal amount; a fee config authority can raise the fee (up to 100%) after the agent acquires.' },
  3: { capability: 'MINT_CLOSE_AUTHORITY', class: 'SUPPLY_CONTROL', controllerKey: 'closeAuthority', effect: 'An authority can close the mint account once its supply is zero.', legitimateUses: 'Reclaiming rent for retired mints.', agentRisk: 'None for holders while supply is outstanding.' },
  4: { capability: 'CONFIDENTIAL_TRANSFERS', class: 'PRIVACY', controllerKey: 'authority', effect: 'Balances and transfer amounts can be encrypted; an authority configures the extension and approves accounts.', legitimateUses: 'Payroll and business payments that need privacy.', agentRisk: 'Holdings and flows may be invisible to evidence checks such as concentration.' },
  6: { capability: 'DEFAULT_FROZEN_ACCOUNTS', class: 'TRANSFER_RESTRICTION', effect: 'New token accounts start frozen until the freeze authority thaws them.', legitimateUses: 'Permissioned / KYC assets that allow-list holders.', agentRisk: 'A newly created account for the agent would be unusable until the issuer thaws it.' },
  9: { capability: 'NON_TRANSFERABLE', class: 'TRANSFER_RESTRICTION', effect: 'Tokens cannot be transferred after they are minted.', legitimateUses: 'Soulbound credentials, badges, memberships.', agentRisk: 'An acquired position could never be sold or moved.' },
  10: { capability: 'INTEREST_BEARING', class: 'ECONOMIC_TERMS', controllerKey: 'rateAuthority', effect: 'Displayed amounts accrue interest at a rate the rate authority can change; raw balances do not change.', legitimateUses: 'Yield-bearing representations.', agentRisk: 'Displayed and raw amounts differ; valuation needs care.' },
  12: { capability: 'PERMANENT_DELEGATE', class: 'ISSUER_ADMINISTRATION', controllerKey: 'delegate', contextual: true, holderPower: 'The delegate can move or burn the tokens of every holder, the agent included, without their signature.', effect: 'A permanent delegate can transfer or burn tokens from any holder account without the holder signing.', legitimateUses: 'Regulated stablecoins and tokenized real-world assets (court orders, sanctions compliance, recovery); expiring or subscription assets.', agentRisk: 'Holdings acquired by the agent could be moved or burned unilaterally.' },
  14: { capability: 'TRANSFER_HOOK', class: 'TRANSFER_LOGIC', controllerKey: 'programId', latentControllerKey: 'authority', contextual: true, holderPower: "The hook program runs on every holder's transfers and can restrict or block them, selling included.", effect: 'Every transfer invokes an external program chosen by the hook authority; with no program set, the hook authority can install one at any time.', legitimateUses: 'Royalty enforcement, compliance checks, allow-lists.', agentRisk: 'Program logic can restrict or block later transfers, including selling.' },
  16: { capability: 'CONFIDENTIAL_TRANSFER_FEES', class: 'PRIVACY', controllerKey: 'authority', effect: 'Transfer fees can be withheld confidentially.', legitimateUses: 'Fee collection for confidential tokens.', agentRisk: 'Fee amounts may not be observable.' },
  // ConfidentialMintBurn stores no authority of its own (the decoder emits only its length): controller stays null.
  24: { capability: 'CONFIDENTIAL_MINT_BURN', class: 'PRIVACY', effect: 'Mint and burn amounts can be confidential.', legitimateUses: 'Privacy-preserving issuance.', agentRisk: 'Supply changes may not be observable.' },
  25: { capability: 'SCALED_UI_AMOUNT', class: 'ECONOMIC_TERMS', controllerKey: 'authority', effect: 'Displayed amounts are scaled by a multiplier an authority can update.', legitimateUses: 'Stock splits, rebasing representations.', agentRisk: 'Displayed value can change without any transfer.' },
  26: { capability: 'PAUSABLE', class: 'ISSUER_ADMINISTRATION', controllerKey: 'authority', effect: 'An authority can pause all transfers, mints and burns.', legitimateUses: 'Incident response, regulatory holds.', agentRisk: 'Positions could be frozen market-wide; while paused nothing can move.' },
  28: { capability: 'PERMISSIONED_BURN', class: 'SUPPLY_CONTROL', controllerKey: 'authority', effect: 'Burning requires an authority signature.', legitimateUses: 'Controlled redemption flows.', agentRisk: 'The agent could not burn or redeem on its own.' },
});

const METADATA = new Set([18, 19, 20, 21, 22, 23]);

export interface IssuerContextView {
  usable: boolean;
  /** Provider-listed: CoinGecko reports a coin id or GeckoTerminal-verified metadata. Not vetting; not legitimacy. */
  providerListed: boolean;
  listedOnCoinGecko: boolean;
  gtVerified: boolean;
  honeypot: 'yes' | 'no' | 'unknown' | null;
  factIds: string[];
}

export function issuerContextView(field: unknown): IssuerContextView {
  const none: IssuerContextView = { usable: false, providerListed: false, listedOnCoinGecko: false, gtVerified: false, honeypot: null, factIds: [] };
  if (typeof field !== 'object' || field === null || Array.isArray(field)) return none;
  const f = field as { status?: unknown; value?: unknown; factIds?: unknown };
  if (f.status !== 'OK' || typeof f.value !== 'object' || f.value === null) return none;
  const ids = Array.isArray(f.factIds) && f.factIds.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 200) ? (f.factIds as string[]).slice(0, 16) : [];
  const v = f.value as Partial<IssuerContextInput>;
  const honeypot = v.honeypot === 'yes' || v.honeypot === 'no' || v.honeypot === 'unknown' ? v.honeypot : null;
  const listedOnCoinGecko = v.listedOnCoinGecko === true;
  const gtVerified = v.gtVerified === true;
  return { usable: true, providerListed: listedOnCoinGecko || gtVerified, listedOnCoinGecko, gtVerified, honeypot, factIds: ids };
}

/** Server text describing the provider listing context (what CoinGecko reported, nothing more). */
function listingText(issuer: IssuerContextView): string {
  if (!issuer.usable) return 'Provider listing information is unavailable.';
  if (!issuer.providerListed) return 'CoinGecko reports no provider listing (no CoinGecko coin id, no GeckoTerminal-verified metadata).';
  const what = [issuer.listedOnCoinGecko ? 'a CoinGecko coin id' : null, issuer.gtVerified ? 'GeckoTerminal-verified metadata' : null].filter((x) => x !== null).join(' and ');
  return `CoinGecko reports a provider listing (${what}).`;
}

export interface CapabilityOutcome {
  capabilities: CapabilityAssessment[];
  reasons: Array<{ code: ReasonCode; message: string; extraIds: string[] }>;
}

/**
 * The decoded authority of a capability: a valid Solana address other than the all-zero key (`OptionalNonZeroPubkey`
 * "none"), the same semantics as the extension classifier. Anything else is not echoed as a controller. Only where the
 * classifier reads the authority to decide activation (transfer fee config authority, transfer hook authority while no
 * program is set, permanent delegate) does a malformed value also yield a "not decoded" basis and a non-ALLOW
 * disposition; for every other capability the controller is null and the policy rule applies unchanged (mint close
 * stays ALLOW). The decoder never emits a malformed address, so no real decision depends on this.
 */
function controllerOf(e: ValidatedExtension, key: string | undefined): string | null {
  if (!key) return null;
  const v = e.detail[key];
  return isSolanaAddress(v) && v !== '11111111111111111111111111111111' ? v : null;
}

/** Deterministic capability assessment for an initialized mint. */
export function assessCapabilities(
  extensions: readonly ValidatedExtension[],
  mintAuthority: string | null,
  freezeAuthority: string | null,
  policy: PolicyConfig,
  issuer: IssuerContextView,
  mintFactIds: string[],
): CapabilityOutcome {
  const caps: CapabilityAssessment[] = [];
  const reasons: CapabilityOutcome['reasons'] = [];
  let administrative = false;
  const ctxText = listingText(issuer);
  const contextRule = policy.administrativeCapabilityContext === 'PROVIDER_LISTED_SELECTS_REVIEW';

  for (const e of extensions) {
    const verdict = classifyExtension(e, policy);
    const cat = CATALOG[e.type];
    if (METADATA.has(e.type)) {
      // Metadata / group pointers follow the policy's own rule for their type (final review TOKEN2022-6): a policy that
      // restricts them, or has no rule for them, is never turned into ALLOW here.
      caps.push({ capability: 'METADATA', class: 'UNKNOWN', active: true, controller: null, effect: 'Metadata or token-group pointers.', legitimateUses: 'Names, symbols, collections.', agentRisk: 'None for transferability.', disposition: verdict.disposition, basis: verdict.message, factIds: mintFactIds });
      if (verdict.code) reasons.push({ code: verdict.code, message: verdict.message, extraIds: [] });
      continue;
    }
    if (!cat) {
      caps.push({ capability: verdict.known ? `EXTENSION_${e.type}` : 'UNKNOWN_EXTENSION', class: 'UNKNOWN', active: true, controller: null, effect: 'An extension SENTINEL does not have a rule for.', legitimateUses: 'Unknown.', agentRisk: 'Unknown behavior cannot be assessed.', disposition: verdict.disposition, basis: verdict.message, factIds: mintFactIds });
      if (verdict.code) reasons.push({ code: verdict.code, message: verdict.message, extraIds: [] });
      continue;
    }
    const active = verdict.active;
    let disposition: ExtensionDisposition = verdict.disposition;
    let code: ReasonCode | null = verdict.code;
    let basis = verdict.message;
    const extraIds: string[] = [];
    if (cat.contextual && verdict.disposition === 'BLOCK') {
      administrative = true;
      const power = cat.holderPower ?? '';
      if (issuer.providerListed && contextRule) {
        disposition = 'REVIEW';
        code = 'PROVIDER_LISTED_ADMIN_CAPABILITY';
        basis = `${verdict.message} ${ctxText} ${power} Under this policy a provider listing selects REVIEW instead of BLOCK, never ALLOW. A listing is not vetting of the issuer and does not establish legitimacy: a human must verify the issuer independently, and an autonomous agent may not proceed.`;
      } else if (contextRule) {
        basis = `${verdict.message} ${ctxText} ${power} Under this policy such a capability is blocked unless the token is provider-listed, and a listing would only select REVIEW. A policy decision about who holds which power, not an allegation of malicious behavior.`;
      } else {
        basis = `${verdict.message} ${ctxText} ${power} This policy blocks such a capability whatever the provider listing (it has no listing context rule). A policy decision about who holds which power, not an allegation of malicious behavior.`;
      }
      extraIds.push(...issuer.factIds);
    } else if ((cat.class === 'ISSUER_ADMINISTRATION' || verdict.latent) && verdict.disposition !== 'ALLOW') {
      // A latent power (a hook authority with no program yet, a fee authority over a zero fee) is administrative too:
      // REVIEW, never an allegation.
      administrative = true;
    }
    const controller = controllerOf(e, verdict.latent ? (cat.latentControllerKey ?? cat.controllerKey) : cat.controllerKey);
    caps.push({ capability: cat.capability, class: cat.class, active, controller, effect: cat.effect, legitimateUses: cat.legitimateUses, agentRisk: cat.agentRisk, disposition, basis, factIds: [...mintFactIds, ...extraIds] });
    if (code) reasons.push({ code, message: `${cat.capability.replace(/_/g, ' ').toLowerCase()}: ${basis}`, extraIds });
  }

  if (mintAuthority !== null) {
    const disposition: ExtensionDisposition = policy.mintAuthority === 'REVIEW' ? 'REVIEW' : 'ALLOW';
    caps.push({ capability: 'MINT_AUTHORITY', class: 'SUPPLY_CONTROL', active: true, controller: mintAuthority, effect: 'The mint authority can create new supply at any time.', legitimateUses: 'Stablecoins and wrapped assets minting against reserves; emission schedules.', agentRisk: 'Supply, and therefore value per token, can be diluted.', disposition, basis: `Mint authority is set; policy rule ${policy.mintAuthority}.`, factIds: mintFactIds });
  }
  if (freezeAuthority !== null) {
    administrative = true;
    const disposition: ExtensionDisposition = policy.freezeAuthority === 'REVIEW' ? 'REVIEW' : 'ALLOW';
    caps.push({ capability: 'FREEZE_AUTHORITY', class: 'ISSUER_ADMINISTRATION', active: true, controller: freezeAuthority, effect: 'The freeze authority can freeze any holder token account.', legitimateUses: 'Sanctions and court-order compliance, as used by major regulated stablecoins.', agentRisk: "The agent's token account could be frozen.", disposition, basis: `Freeze authority is set; policy rule ${policy.freezeAuthority}.`, factIds: mintFactIds });
  }
  if (issuer.usable && issuer.honeypot === 'yes') {
    caps.push({ capability: 'PROVIDER_HONEYPOT_FLAG', class: 'PROVIDER_SECURITY_FLAG', active: true, controller: null, effect: "CoinGecko's token security data reports is_honeypot = yes (sell restrictions).", legitimateUses: 'Not applicable.', agentRisk: 'An acquired position might not be sellable.', disposition: 'BLOCK', basis: 'Provider-reported security flag (CoinGecko), not a SENTINEL finding; policy blocks acquisitions the provider flags as honeypots.', factIds: issuer.factIds });
    reasons.push({ code: 'PROVIDER_HONEYPOT_FLAG', message: "CoinGecko's token security data flags this token as a honeypot (sell restrictions). This is provider-reported, not a SENTINEL determination.", extraIds: issuer.factIds });
  }
  if (administrative) {
    reasons.push({ code: 'ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION', message: 'Administrative capabilities are powers held by an issuer, authority or program. SENTINEL reports who holds which power: holding one is neither evidence of malicious behavior nor evidence of legitimacy. The policy never lets an autonomous agent acquire an asset that someone else can control without a human decision.', extraIds: [] });
  }
  return { capabilities: caps, reasons };
}
