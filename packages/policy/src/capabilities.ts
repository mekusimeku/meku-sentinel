/**
 * Explainable Token-2022 / SPL capability assessment (calibration C5).
 *
 * A capability is a power that an issuer, authority or program holds over the token. Holding such a power is NOT evidence
 * of malicious behavior: regulated stablecoins and real-world-asset tokens legitimately use freeze authorities, permanent
 * delegates and transfer hooks. What matters for an AUTONOMOUS agent is that someone else can affect the asset after
 * acquisition, so the policy never lets such an intent proceed without a human. Context (provider-reported issuer
 * context) only chooses the refusal type — REVIEW (issuer-administered asset, human decision) vs BLOCK (unestablished
 * issuer) — and can never produce ALLOW.
 */
import type { CapabilityAssessment, CapabilityClass, ExtensionDisposition, IssuerContextInput, PolicyConfig, ReasonCode } from '@sentinel/contracts';
import { classifyExtension, type ValidatedExtension } from './extensions';

interface CatalogEntry {
  capability: string;
  class: CapabilityClass;
  effect: string;
  legitimateUses: string;
  agentRisk: string;
  controllerKey?: string;
  /** Who controls a LATENT capability (not configured yet, but switchable at any time), e.g. the transfer hook authority. */
  latentControllerKey?: string;
  /** Administrative capabilities whose BLOCK becomes REVIEW when the issuer context is established. */
  contextual?: boolean;
}

const CATALOG: Readonly<Record<number, CatalogEntry>> = Object.freeze({
  1: { capability: 'TRANSFER_FEE', class: 'ECONOMIC_TERMS', effect: 'A fee in basis points is withheld on every transfer.', legitimateUses: 'Protocol revenue, creator royalties, treasury funding.', agentRisk: 'The agent would receive, and later be able to send, less than the nominal amount.' },
  3: { capability: 'MINT_CLOSE_AUTHORITY', class: 'SUPPLY_CONTROL', effect: 'An authority can close the mint account once its supply is zero.', legitimateUses: 'Reclaiming rent for retired mints.', agentRisk: 'None for holders while supply is outstanding.' },
  4: { capability: 'CONFIDENTIAL_TRANSFERS', class: 'PRIVACY', effect: 'Balances and transfer amounts can be encrypted.', legitimateUses: 'Payroll and business payments that need privacy.', agentRisk: 'Holdings and flows may be invisible to evidence checks such as concentration.' },
  6: { capability: 'DEFAULT_FROZEN_ACCOUNTS', class: 'TRANSFER_RESTRICTION', effect: 'New token accounts start frozen until the freeze authority thaws them.', legitimateUses: 'Permissioned / KYC assets that allow-list holders.', agentRisk: 'A newly created account for the agent would be unusable until the issuer thaws it.' },
  9: { capability: 'NON_TRANSFERABLE', class: 'TRANSFER_RESTRICTION', effect: 'Tokens cannot be transferred after they are minted.', legitimateUses: 'Soulbound credentials, badges, memberships.', agentRisk: 'An acquired position could never be sold or moved.' },
  10: { capability: 'INTEREST_BEARING', class: 'ECONOMIC_TERMS', effect: 'Displayed amounts accrue interest at a configured rate; raw balances do not change.', legitimateUses: 'Yield-bearing representations.', agentRisk: 'Displayed and raw amounts differ; valuation needs care.' },
  12: { capability: 'PERMANENT_DELEGATE', class: 'ISSUER_ADMINISTRATION', controllerKey: 'delegate', contextual: true, effect: 'A permanent delegate can transfer or burn tokens from any holder account without the holder signing.', legitimateUses: 'Regulated stablecoins and tokenized real-world assets (court orders, sanctions compliance, recovery); expiring or subscription assets.', agentRisk: 'Holdings acquired by the agent could be moved or burned unilaterally.' },
  14: { capability: 'TRANSFER_HOOK', class: 'TRANSFER_LOGIC', controllerKey: 'programId', latentControllerKey: 'authority', contextual: true, effect: 'Every transfer invokes an external program chosen by the hook authority; with no program set, the hook authority can install one at any time.', legitimateUses: 'Royalty enforcement, compliance checks, allow-lists.', agentRisk: 'Program logic can restrict or block later transfers, including selling.' },
  16: { capability: 'CONFIDENTIAL_TRANSFER_FEES', class: 'PRIVACY', effect: 'Transfer fees can be withheld confidentially.', legitimateUses: 'Fee collection for confidential tokens.', agentRisk: 'Fee amounts may not be observable.' },
  24: { capability: 'CONFIDENTIAL_MINT_BURN', class: 'PRIVACY', effect: 'Mint and burn amounts can be confidential.', legitimateUses: 'Privacy-preserving issuance.', agentRisk: 'Supply changes may not be observable.' },
  25: { capability: 'SCALED_UI_AMOUNT', class: 'ECONOMIC_TERMS', effect: 'Displayed amounts are scaled by a multiplier an authority can update.', legitimateUses: 'Stock splits, rebasing representations.', agentRisk: 'Displayed value can change without any transfer.' },
  26: { capability: 'PAUSABLE', class: 'ISSUER_ADMINISTRATION', effect: 'An authority can pause all transfers, mints and burns.', legitimateUses: 'Incident response, regulatory holds.', agentRisk: 'Positions could be frozen market-wide; while paused nothing can move.' },
  28: { capability: 'PERMISSIONED_BURN', class: 'SUPPLY_CONTROL', effect: 'Burning requires an authority signature.', legitimateUses: 'Controlled redemption flows.', agentRisk: 'The agent could not burn or redeem on its own.' },
});

const METADATA = new Set([18, 19, 20, 21, 22, 23]);

export interface IssuerContextView {
  usable: boolean;
  established: boolean; // listed on CoinGecko or GeckoTerminal-verified (provider-reported)
  honeypot: 'yes' | 'no' | 'unknown' | null;
  factIds: string[];
}

export function issuerContextView(field: unknown): IssuerContextView {
  const none: IssuerContextView = { usable: false, established: false, honeypot: null, factIds: [] };
  if (typeof field !== 'object' || field === null || Array.isArray(field)) return none;
  const f = field as { status?: unknown; value?: unknown; factIds?: unknown };
  if (f.status !== 'OK' || typeof f.value !== 'object' || f.value === null) return none;
  const ids = Array.isArray(f.factIds) && f.factIds.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 200) ? (f.factIds as string[]).slice(0, 16) : [];
  const v = f.value as Partial<IssuerContextInput>;
  const honeypot = v.honeypot === 'yes' || v.honeypot === 'no' || v.honeypot === 'unknown' ? v.honeypot : null;
  return { usable: true, established: v.listedOnCoinGecko === true || v.gtVerified === true, honeypot, factIds: ids };
}

export interface CapabilityOutcome {
  capabilities: CapabilityAssessment[];
  reasons: Array<{ code: ReasonCode; message: string; extraIds: string[] }>;
}

function controllerOf(e: ValidatedExtension, key: string | undefined): string | null {
  if (!key) return null;
  const v = e.detail[key];
  return typeof v === 'string' && v !== '11111111111111111111111111111111' ? v : null;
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
  const ctxText = issuer.usable
    ? issuer.established ? 'CoinGecko reports an established issuer context (listed coin or GeckoTerminal-verified)' : 'CoinGecko reports no established issuer context (not listed, not verified)'
    : 'issuer context is unavailable';

  for (const e of extensions) {
    const verdict = classifyExtension(e, policy);
    const cat = CATALOG[e.type];
    if (METADATA.has(e.type)) {
      caps.push({ capability: 'METADATA', class: 'UNKNOWN', active: true, controller: null, effect: 'Metadata or token-group pointers.', legitimateUses: 'Names, symbols, collections.', agentRisk: 'None for transferability.', disposition: 'ALLOW', basis: verdict.message, factIds: mintFactIds });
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
      if (issuer.established && policy.administrativeCapabilityContext === 'ESTABLISHED_ISSUER_SELECTS_REVIEW') {
        disposition = 'REVIEW';
        code = 'ISSUER_ADMINISTERED_ASSET';
        basis = `${verdict.message} ${ctxText}: treated as an issuer-administered asset that needs a human decision, not a prohibition. An autonomous agent still may not proceed.`;
        extraIds.push(...issuer.factIds);
      } else {
        basis = `${verdict.message} ${ctxText}: a token whose controller can affect holder balances or transfers without an established issuer context is blocked under this policy. This is a policy decision, not an allegation of malicious behavior.`;
        extraIds.push(...issuer.factIds);
      }
    } else if ((cat.class === 'ISSUER_ADMINISTRATION' || verdict.latent) && verdict.disposition !== 'ALLOW') {
      // A latent power (e.g. a hook authority with no program yet) is administrative too: REVIEW, never an allegation.
      administrative = true;
    }
    const controller = verdict.latent ? controllerOf(e, cat.latentControllerKey) : controllerOf(e, cat.controllerKey);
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
    reasons.push({ code: 'ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION', message: 'Administrative capabilities describe powers held by an issuer, authority or program. They are common in regulated assets and are not evidence of malicious behavior; the policy only prevents an autonomous agent from acquiring an asset others can control without human review.', extraIds: [] });
  }
  return { capabilities: caps, reasons };
}
