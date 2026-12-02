/**
 * Curated exact mint addresses for the judge demo. Selection is documented and made from live CoinGecko data
 * (not from expected outcomes). Judges can also enter any exact mint address within session quotas.
 */
export const DEMO_MINTS: Array<{ mint: string; label: string; selection: string }> = [
  {
    mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
    label: 'JUP (liquid reference)',
    selection: 'Well-known liquid Solana token used as the liquid reference; outcome not predetermined.',
  },
];
