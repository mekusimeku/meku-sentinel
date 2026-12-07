/**
 * @sentinel/policy — deterministic, versioned decision policy for hypothetical Solana acquisition intents.
 * Pure: no network, no model, no storage, no wall clock. See docs/INTERFACES.md.
 */
export { DEMO_CONSERVATIVE_V1, EXTENSION_NAMES, ACCOUNT_ONLY_EXTENSION_TYPES, getPolicy, validatePolicyConfig } from './config';
export { evaluatePolicy, compareReasons, severityOf, displayRational, PLAUSIBILITY } from './evaluate';
export { classifyExtension, validateExtensions, type ExtensionVerdict, type ValidatedExtension } from './extensions';
export { assessCapabilities, issuerContextView, type CapabilityOutcome, type IssuerContextView } from './capabilities';
export { evaluateDevnetTxPolicy, type EvaluateDevnetTxPolicyInput } from './devnet-tx-policy';
