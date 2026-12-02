/**
 * Deadline handling. Time is read only from the injected Clock; the race itself needs a real timer
 * (setTimeout), because a never-settling provider promise must still be abandoned.
 */
import type { Clock } from '@sentinel/contracts';
import { AGENT_LIMITS } from './limits';

export class DeadlineExceeded extends Error {
  constructor() {
    super('deadline exceeded');
    this.name = 'DeadlineExceeded';
  }
}

/**
 * AgentInput.deadlineMs is an absolute Clock time (ms) shared by PLAN and EXPLAIN. Defensive reading:
 * a value below one day cannot be an epoch time, so it is taken as a duration from `startMs`.
 * Non-finite or negative values mean "no time left".
 */
export function resolveDeadline(deadlineMs: number, startMs: number): number {
  if (typeof deadlineMs !== 'number' || !Number.isFinite(deadlineMs) || deadlineMs <= 0) return startMs;
  if (deadlineMs < AGENT_LIMITS.relativeDeadlineThresholdMs) return startMs + deadlineMs;
  return deadlineMs;
}

export function remainingMs(clock: Clock, deadline: number): number {
  return Math.max(0, deadline - clock.now());
}

/**
 * Settle with `p` or reject with DeadlineExceeded after `ms` (real timer). The losing promise is
 * observed so it can never produce an unhandled rejection; `onTimeout` lets callers abort work.
 */
export function raceTimeout<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        onTimeout?.();
      } catch {
        /* abort hooks must not change the outcome */
      }
      reject(new DeadlineExceeded());
    }, Math.max(0, Math.floor(ms)));
    p.then(
      (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Call `fn` but convert a synchronous throw into a rejected promise. */
export function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (e) {
    return Promise.reject(e);
  }
}
