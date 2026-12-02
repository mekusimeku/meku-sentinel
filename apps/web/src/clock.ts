import type { Clock } from '@sentinel/contracts';
import { parseRfc3339 } from '@sentinel/contracts';

/**
 * Server-anchored clock. Countdowns and validity checks in the UI use the server's notion of
 * time, estimated from response timestamps (HTTP `Date`, 1 s precision, or `checkedAt`,
 * millisecond precision) and the round trip of the request that carried them. The sample with
 * the tightest uncertainty wins. The local clock is injected so this stays testable.
 */
export class ServerClock implements Clock {
  private offsetMs = 0;
  private bestUncertaintyMs = Number.POSITIVE_INFINITY;
  constructor(private readonly local: Clock) {}

  now(): number {
    return this.local.now() + this.offsetMs;
  }

  localNow(): number {
    return this.local.now();
  }

  get synced(): boolean {
    return Number.isFinite(this.bestUncertaintyMs);
  }

  /** Uncertainty (± ms) of the current offset estimate, or null when unsynced. */
  get uncertaintyMs(): number | null {
    return this.synced ? Math.ceil(this.bestUncertaintyMs / 2) : null;
  }

  get offset(): number {
    return this.offsetMs;
  }

  /**
   * @param serverMs server timestamp carried by the response
   * @param precisionMs resolution of that timestamp (1000 for the HTTP Date header, 1 for RFC 3339 ms)
   */
  observe(serverMs: number, sentLocalMs: number, receivedLocalMs: number, precisionMs: number): void {
    if (!Number.isFinite(serverMs) || receivedLocalMs < sentLocalMs) return;
    const uncertainty = receivedLocalMs - sentLocalMs + precisionMs;
    if (uncertainty >= this.bestUncertaintyMs) return;
    this.bestUncertaintyMs = uncertainty;
    // The server value lies in [serverMs, serverMs + precision); assume the middle of that window,
    // observed at the midpoint of the round trip.
    this.offsetMs = Math.round(serverMs + precisionMs / 2 - (sentLocalMs + receivedLocalMs) / 2);
  }

  observeDateHeader(dateHeader: string | null, sentLocalMs: number, receivedLocalMs: number): void {
    if (!dateHeader || dateHeader.length > 64) return;
    const ms = Date.parse(dateHeader);
    if (Number.isFinite(ms)) this.observe(ms, sentLocalMs, receivedLocalMs, 1000);
  }

  observeRfc3339(ts: unknown, sentLocalMs: number, receivedLocalMs: number): void {
    const ms = parseRfc3339(ts);
    if (ms !== null) this.observe(ms, sentLocalMs, receivedLocalMs, 1);
  }
}
