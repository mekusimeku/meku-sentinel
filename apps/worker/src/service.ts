/**
 * Internal service boundary shared by the REST router and the MCP handler (lead-owned contract).
 * Implementations live in the SentinelCore Durable Object; transports must not bypass it.
 */
import type { Assessment, KeySet, ReceiptStatus, SignedReceipt, WatchEvent, WatchState } from '@sentinel/contracts';

export interface Principal {
  kind: 'session';
  sessionId: string; // opaque id derived from the hashed bearer token; never the token itself
  /** Additive (ops review fix): keyed, daily-rotated hash of the session's client bucket (/64 or IPv4); quota key only. */
  bucket?: string;
  /** Additive: keyed, daily-rotated hash of the client's network (IPv6 /48 or IPv4 /24); quota key for network totals only. */
  network?: string;
}

export interface SentinelService {
  /** Validates the intent strictly; idempotent on (principal, requestId). Returns 201 for new, 200 for idempotent replay. */
  assess(p: Principal, intent: unknown): Promise<{ status: 200 | 201; assessment: Assessment }>;
  getAssessment(p: Principal, assessmentId: string): Promise<{ assessment: Assessment }>;
  startWatch(p: Principal, body: unknown): Promise<{ watch: WatchState; assessment: Assessment }>;
  getWatch(p: Principal, watchId: string): Promise<{ watch: WatchState; currentReceipt: SignedReceipt | null; events: WatchEvent[] }>;
  stopWatch(p: Principal, watchId: string): Promise<{ watch: WatchState }>;
  receiptStatus(receiptId: string): Promise<ReceiptStatus>;
  keyset(): Promise<KeySet>;
  /** Live verification configuration published for consumers (issuer, audience, current policy hash). */
  verifierInfo(): Promise<{ issuer: string; audience: string; policyHash: string; keysetPath: string; maxTtlSec: number }>;
}

/** Authenticates `Authorization: Bearer <token>`; returns null when missing/invalid/expired (caller maps to 401). */
export type Authenticate = (request: Request) => Promise<Principal | null>;
