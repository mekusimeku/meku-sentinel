import type { Assessment, Decision, Environment, NormalizedIntent, ReceiptStatus, SignedReceipt, WatchEvent, WatchEventType, WatchState, StreamStatus } from '@sentinel/contracts';
import type { Db } from './db';

export const EVENTS_RETAINED_PER_WATCH = 500;

export interface PendingEvent { type: WatchEventType; data: WatchEvent['data'] }

export interface CommitInput {
  subjectKey: string;
  principal: string;
  intentHash: string;
  expectedRevision: number; // CAS: current subject revision observed before signing
  receipt: SignedReceipt; // payload.revision MUST equal expectedRevision + 1
  assessment: Assessment;
  watchId: string | null;
  nextCheckAt: number | null;
  extraEvents?: PendingEvent[];
}

export type CommitResult = { ok: true; previousReceiptId: string | null; previousState: 'SUPERSEDED' | 'REVOKED' | null } | { ok: false; currentRevision: number };

export class Store {
  constructor(private readonly db: Db, private readonly environment: Environment) {}

  subjectRevision(subjectKey: string): number {
    const r = this.db.first<{ revision: number }>('SELECT revision FROM subjects WHERE subject_key = ?', subjectKey);
    return r ? r.revision : 0;
  }

  /** Atomic: receipt + subject pointer + supersede/revoke previous + assessment + outbox events. Old revisions can never overwrite new ones. */
  commit(input: CommitInput, now: number): CommitResult {
    const p = input.receipt.payload;
    if (p.revision !== input.expectedRevision + 1) throw new Error('revision invariant violated');
    return this.db.tx((): CommitResult => {
      const subj = this.db.first<{ revision: number; current_receipt_id: string | null }>(
        'SELECT revision, current_receipt_id FROM subjects WHERE subject_key = ?', input.subjectKey);
      const currentRev = subj ? subj.revision : 0;
      if (currentRev !== input.expectedRevision) return { ok: false, currentRevision: currentRev };
      this.db.run(
        `INSERT INTO receipts (id, subject_key, revision, decision, issued_at, expires_at, policy_hash, payload, signature)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        p.receiptId, input.subjectKey, p.revision, p.decision, Date.parse(p.issuedAt), Date.parse(p.expiresAt), p.policyHash,
        JSON.stringify(p), input.receipt.signature,
      );
      let previousState: 'SUPERSEDED' | 'REVOKED' | null = null;
      let prevDecision: Decision | null = null;
      const prevId = subj?.current_receipt_id ?? null;
      if (prevId) {
        const prev = this.db.first<{ decision: Decision; revoked_at: number | null; superseded_by: string | null }>(
          'SELECT decision, revoked_at, superseded_by FROM receipts WHERE id = ?', prevId);
        if (prev) {
          prevDecision = prev.decision;
          if (!prev.revoked_at && !prev.superseded_by) {
            if (prev.decision === 'ALLOW' && p.decision !== 'ALLOW') {
              this.db.run('UPDATE receipts SET revoked_at = ?, revoked_reason = ?, superseded_by = ? WHERE id = ?', now, 'ADVERSE_RECHECK', p.receiptId, prevId);
              previousState = 'REVOKED';
            } else {
              this.db.run('UPDATE receipts SET superseded_by = ? WHERE id = ?', p.receiptId, prevId);
              previousState = 'SUPERSEDED';
            }
          }
        }
      }
      this.db.run(
        `INSERT INTO subjects (subject_key, principal, intent_hash, revision, current_receipt_id) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(subject_key) DO UPDATE SET revision = excluded.revision, current_receipt_id = excluded.current_receipt_id`,
        input.subjectKey, input.principal, input.intentHash, p.revision, p.receiptId,
      );
      this.db.run(
        'INSERT INTO assessments (id, principal, created_at, subject_key, revision, decision, watch_id, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        input.assessment.assessmentId, input.principal, now, input.subjectKey, p.revision, p.decision, input.watchId, JSON.stringify(input.assessment),
      );
      if (input.watchId) {
        const evs: PendingEvent[] = [...(input.extraEvents ?? [])];
        evs.push({ type: 'ASSESSMENT_ISSUED', data: { assessmentId: input.assessment.assessmentId, receiptId: p.receiptId, decision: p.decision, expiresAt: p.expiresAt, coverage: `${input.assessment.coverage.valid}/${input.assessment.coverage.required}` } });
        evs.push(prevDecision !== null && prevDecision !== p.decision
          ? { type: 'DECISION_CHANGED', data: { from: prevDecision, to: p.decision, reasons: input.assessment.reasons.filter((r) => r.severity !== 'INFO').map((r) => r.code).join(',') } }
          : { type: 'NO_CHANGE', data: { decision: p.decision, reasons: input.assessment.reasons.filter((r) => r.severity !== 'INFO').map((r) => r.code).join(',') } });
        if (prevId && previousState) evs.push({ type: previousState === 'REVOKED' ? 'RECEIPT_REVOKED' : 'RECEIPT_SUPERSEDED', data: { receiptId: prevId, by: p.receiptId, reason: previousState === 'REVOKED' ? 'ADVERSE_RECHECK' : 'NEWER_REVISION' } });
        for (const e of evs) this.appendEventInTx(input.watchId, e.type, p.revision, e.data, now);
        this.db.run('UPDATE watches SET last_check_at = ?, checks = checks + 1, next_check_at = ? WHERE id = ?', now, input.nextCheckAt, input.watchId);
      }
      return { ok: true, previousReceiptId: prevId, previousState };
    });
  }

  appendEventInTx(watchId: string, type: WatchEventType, revision: number, data: WatchEvent['data'], now: number): number {
    this.db.run('INSERT INTO events (watch_id, type, at, revision, data) VALUES (?, ?, ?, ?, ?)', watchId, type, now, revision, JSON.stringify(data));
    const seq = this.db.first<{ s: number }>('SELECT last_insert_rowid() AS s')!.s;
    this.db.run('DELETE FROM events WHERE watch_id = ? AND seq <= ?', watchId, seq - EVENTS_RETAINED_PER_WATCH);
    return seq;
  }

  appendEvent(watchId: string, type: WatchEventType, revision: number, data: WatchEvent['data'], now: number): number {
    return this.db.tx(() => this.appendEventInTx(watchId, type, revision, data, now));
  }

  /** Revoke the current receipt of a subject (watch stop, kill switch). Idempotent. */
  revokeCurrent(subjectKey: string, reason: string, now: number): string | null {
    return this.db.tx(() => {
      const s = this.db.first<{ current_receipt_id: string | null }>('SELECT current_receipt_id FROM subjects WHERE subject_key = ?', subjectKey);
      const id = s?.current_receipt_id ?? null;
      if (!id) return null;
      const n = this.db.run('UPDATE receipts SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL', now, reason, id);
      return n > 0 ? id : null;
    });
  }

  receiptStatus(receiptId: string, now: number, currentPolicyHash: string): ReceiptStatus | null {
    const r = this.db.first<{ subject_key: string; revision: number; decision: Decision; issued_at: number; expires_at: number; policy_hash: string; revoked_at: number | null; revoked_reason: string | null; superseded_by: string | null }>(
      'SELECT subject_key, revision, decision, issued_at, expires_at, policy_hash, revoked_at, revoked_reason, superseded_by FROM receipts WHERE id = ?', receiptId);
    if (!r) return null;
    const currentRevision = this.subjectRevision(r.subject_key);
    const state = r.revoked_at ? 'REVOKED' : r.superseded_by || currentRevision !== r.revision ? 'SUPERSEDED' : now >= r.expires_at ? 'EXPIRED' : 'CURRENT';
    return {
      receiptId, environment: this.environment, state, decision: r.decision, revision: r.revision, currentRevision,
      issuedAt: new Date(r.issued_at).toISOString(), expiresAt: new Date(r.expires_at).toISOString(), checkedAt: new Date(now).toISOString(),
      policyHash: r.policy_hash, policyCurrent: r.policy_hash === currentPolicyHash, revokedReason: r.revoked_reason,
    };
  }

  signedReceipt(receiptId: string): SignedReceipt | null {
    const r = this.db.first<{ payload: string; signature: string }>('SELECT payload, signature FROM receipts WHERE id = ?', receiptId);
    return r ? { payload: JSON.parse(r.payload), signature: r.signature } : null;
  }

  assessment(id: string, principal: string): Assessment | null {
    const r = this.db.first<{ body: string }>('SELECT body FROM assessments WHERE id = ? AND principal = ?', id, principal);
    return r ? (JSON.parse(r.body) as Assessment) : null;
  }

  idempotent(principal: string, requestId: string): { intent_hash: string; assessment_id: string } | null {
    return this.db.first('SELECT intent_hash, assessment_id FROM idempotency WHERE principal = ? AND request_id = ?', principal, requestId) as { intent_hash: string; assessment_id: string } | null;
  }

  recordIdempotency(principal: string, requestId: string, intentHash: string, assessmentId: string, now: number): void {
    this.db.run('INSERT OR IGNORE INTO idempotency (principal, request_id, intent_hash, assessment_id, created_at) VALUES (?, ?, ?, ?, ?)', principal, requestId, intentHash, assessmentId, now);
  }

  events(watchId: string, afterSeq: number, limit: number): WatchEvent[] {
    return this.db.all<{ seq: number; watch_id: string; type: WatchEventType; at: number; revision: number; data: string }>(
      'SELECT seq, watch_id, type, at, revision, data FROM events WHERE watch_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?', watchId, afterSeq, limit,
    ).map((e) => ({ seq: e.seq, watchId: e.watch_id, type: e.type, at: new Date(e.at).toISOString(), revision: e.revision, data: JSON.parse(e.data) }));
  }

  recentEvents(watchId: string, limit: number): WatchEvent[] {
    const rows = this.db.all<{ seq: number }>('SELECT seq FROM events WHERE watch_id = ? ORDER BY seq DESC LIMIT ?', watchId, limit);
    const min = rows.length ? rows[rows.length - 1]!.seq - 1 : 0;
    return this.events(watchId, min, limit);
  }

  oldestRetainedSeq(watchId: string): number | null {
    const r = this.db.first<{ s: number | null }>('SELECT MIN(seq) AS s FROM events WHERE watch_id = ?', watchId);
    return r?.s ?? null;
  }
}

export interface WatchRow {
  id: string; principal: string; subject_key: string; intent: string; intent_hash: string; mint: string; lifecycle: 'ACTIVE' | 'STOPPED' | 'EXPIRED';
  degraded: number; degraded_reasons: string; created_at: number; expires_at: number; last_check_at: number | null; next_check_at: number | null;
  checks: number; stopped_at: number | null; replay_state: string | null;
}

export function toWatchState(w: WatchRow, environment: Environment, store: Store, db: Db, stream: StreamStatus, now: number): WatchState {
  const subj = db.first<{ revision: number; current_receipt_id: string | null }>('SELECT revision, current_receipt_id FROM subjects WHERE subject_key = ?', w.subject_key);
  const rid = subj?.current_receipt_id ?? null;
  const rec = rid ? db.first<{ decision: Decision; expires_at: number }>('SELECT decision, expires_at FROM receipts WHERE id = ?', rid) : null;
  const last = db.first<{ s: number | null }>('SELECT MAX(seq) AS s FROM events WHERE watch_id = ?', w.id);
  const lifecycle = w.lifecycle === 'ACTIVE' && now >= w.expires_at ? 'EXPIRED' : w.lifecycle;
  return {
    watchId: w.id, environment, intent: JSON.parse(w.intent) as NormalizedIntent, intentHash: w.intent_hash, lifecycle,
    degraded: w.degraded === 1, degradedReasons: JSON.parse(w.degraded_reasons) as string[],
    createdAt: new Date(w.created_at).toISOString(), expiresAt: new Date(w.expires_at).toISOString(),
    revision: subj?.revision ?? 0, currentReceiptId: rid, currentDecision: rec?.decision ?? null,
    currentReceiptExpiresAt: rec ? new Date(rec.expires_at).toISOString() : null,
    lastCheckAt: w.last_check_at ? new Date(w.last_check_at).toISOString() : null,
    nextCheckAt: lifecycle === 'ACTIVE' && w.next_check_at ? new Date(w.next_check_at).toISOString() : null,
    checks: w.checks, stream: environment === 'replay' ? 'DISABLED' : stream, lastEventSeq: last?.s ?? 0,
  };
  void store;
}
