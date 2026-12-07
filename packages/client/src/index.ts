/**
 * @sentinel/client - independent SENTINEL receipt consumer.
 * Uses only public endpoints (live keyset + receipt status) and decides PROCEED / REFUSE for a hypothetical action.
 * It never trades, never signs transactions and never holds signing material.
 */
export * from './verify';
export * from './devnet-tx-verify';
export { fetchJsonNoStore, type FetchFailure, type FetchJsonResult } from './http';
export { parseLiveKeySet, parseStatus, LIVE_KID_RE, type TrustedKey } from './parse';
