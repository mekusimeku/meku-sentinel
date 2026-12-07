import type { Assessment, Decision, Environment, NormalizedIntent, ReceiptStatus, SignedReceipt, WatchEvent, WatchEventType, WatchState, StreamStatus } from '@sentinel/contracts';
import type { Db } from './db';

export const EVENTS_RETAINED_PER_WATCH = 500;
/** Durable Object meta key of the operator kill switch ('1' = on). Read by the commit guard and SentinelCore. */
export const KILL_SWITCH_META = 'kill_switch';

export interface PendingEvent { type: WatchEventType; data: WatchEvent['data'] }

const RANK: Record<Decision, number> = { ALLOW: 0, REVIEW: 1, BLOCK: 2 };

export type ReceiptState = ReceiptStatus['state'];

/** Read-time state of a stored receipt (same rule as GET /receipts/:id/status). */
export function receiptStateAt(r: { revision: number; expires_at: number; revoked_at: number | null; superseded_by: string | null }, currentRevision: number, now: number): ReceiptState {
  return r.revoked_at ? 'REVOKED' : r.superseded_by || currentRevision !== r.revision ? 'SUPERSEDED' : now >= r.expires_at ? 'EXPIRED' : 'CURRENT';
}

/**
 * DECISION_CHANGED payload. `direction` says whether the new decision is stricter; `basis` says whether it follows from
 * evidence that was observed (EVIDENCE_CHANGED) or from required evidence that was unavailable at this check
 * (EVIDENCE_UNAVAILABLE: a REVIEW with incomplete coverage). A BLOCK followed by such a REVIEW is not a clearance: the
 * BLOCK finding was not re-verified, and REVIEW still bars autonomous action (release review HOSTED-3).
 */
export function decisionChangedData(from: Decision, a: Assessment): WatchEvent['data'] {
  const to = a.decision;
  const stricter = RANK[to] > RANK[from];
  const unavailable = to === 'REVIEW' && a.coverage.valid < a.coverage.required;
  const note = unavailable
    ? stricter
      ? `Required evidence was unavailable at this check, so ${from} could not be re-confirmed; the decision is ${to}.`
      : `Required evidence was unavailable at this check, so the earlier ${from} was not re-verified. This is not a clearance: ${to} still bars autonomous action.`
    : stricter
      ? `New evidence produced ${to}.`
      : to === 'ALLOW'
        ? `Evidence at this check satisfies the policy: a new short-lived, revocable ALLOW for this instant.`
        : `Evidence at this check no longer produces ${from}; ${to} still bars autonomous action.`;
  return {
    from, to, reasons: a.reasons.filter((r) => r.severity !== 'INFO').map((r) => r.code).join(','),
    direction: stricter ? 'STRICTER' : 'LESS_STRICT', basis: unavailable ? 'EVIDENCE_UNAVAILABLE' : 'EVIDENCE_CHANGED', note,
  };
}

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
  /**
   * Additive (release review CORRECTNESS-3): when the evidence behind this decision was collected (epoch ms; the collection
   * start of its bundle). The subject's current decision is ordered by evidence time, not commit time: a candidate whose
   * evidence is older than the current decision's is refused (STALE_EVIDENCE) and never becomes current. The engine always
   * sends it; a caller that omits it gets no ordering check and leaves the subject's recorded evidence time unchanged.
   */
  evidenceAt?: number;
  /**
   * Additive (release review SECURITY-MISSED, low): a Challenge Lab (replay) background re-check whose decision equals the previous
   * one (a NO_CHANGE commit) stores only a compact record of the assessment, not its full body (evidence, calls, trace). Replay
   * assessment bodies are served by no route; `assessment()` treats a compact record as absent. Ignored for live.
   */
  compactUnchanged?: boolean;
}

/**
 * A lost revision CAS keeps its original shape `{ ok: false, currentRevision }`; the additive refusals carry `reason`:
 * STALE_EVIDENCE (older evidence than the current decision), KILL_SWITCH (an ALLOW while the switch is on), and
 * PRINCIPAL_REVOKED (the session or API key was revoked while the assessment was in flight).
 */
export type CommitRefusal = 'STALE_EVIDENCE' | 'KILL_SWITCH' | 'PRINCIPAL_REVOKED';
export type CommitResult = { ok: true; previousReceiptId: string | null; previousState: 'SUPERSEDED' | 'REVOKED' | null } | { ok: false; currentRevision: number; reason?: CommitRefusal };

/** The subject's revision and the evidence time of its current decision (null: unknown, e.g. a row from before the column). */
export interface SubjectHead { revision: number; evidenceAt: number | null }

export class Store {
  constructor(private readonly db: Db, private readonly environment: Environment) {}

  subjectRevision(subjectKey: string): number {
    const r = this.db.first<{ revision: number }>('SELECT revision FROM subjects WHERE subject_key = ?', subjectKey);
    return r ? r.revision : 0;
  }

  subjectHead(subjectKey: string): SubjectHead {
    const r = this.db.first<{ revision: number; evidence_at: number | null }>('SELECT revision, evidence_at FROM subjects WHERE subject_key = ?', subjectKey);
    return r ? { revision: r.revision, evidenceAt: typeof r.evidence_at === 'number' ? r.evidence_at : null } : { revision: 0, evidenceAt: null };
  }

  killSwitchOn(): boolean {
    return this.db.getMeta(KILL_SWITCH_META) === '1';
  }

  /** True on live when the principal's persisted session or API key row has been revoked. */
  principalRevoked(principal: string): boolean {
    if (this.environment !== 'live') return false;
    if (principal.startsWith('key_')) {
      const r = this.db.first<{ revoked_at: number | null }>('SELECT revoked_at FROM api_keys WHERE id = ?', principal);
      return r !== null && r.revoked_at !== null;
    }
    if (principal.startsWith('ses_')) {
      const r = this.db.first<{ revoked: number }>('SELECT revoked FROM sessions WHERE id = ?', principal);
      return r !== null && r.revoked !== 0;
    }
    return false;
  }

  /** Watches that report this subject's current receipt (ACTIVE and not logically expired), oldest first. */
  activeWatchIds(subjectKey: string, now: number): string[] {
    return this.db.all<{ id: string }>("SELECT id FROM watches WHERE subject_key = ? AND lifecycle = 'ACTIVE' AND expires_at > ? ORDER BY created_at ASC, id ASC", subjectKey, now).map((r) => r.id);
  }

  /**
   * Atomic: receipt + subject pointer + supersede/revoke previous + assessment + outbox events. Old revisions can never
   * overwrite new ones, a decision built from older evidence than the current one never becomes current, and no ALLOW is
   * committed while the kill switch is on. Every ACTIVE watch of the subject is told about the change.
   */
  commit(input: CommitInput, now: number): CommitResult {
    const p = input.receipt.payload;
    if (p.revision !== input.expectedRevision + 1) throw new Error('revision invariant violated');
    return this.db.tx((): CommitResult => {
      const subj = this.db.first<{ revision: number; current_receipt_id: string | null; evidence_at: number | null }>(
        'SELECT revision, current_receipt_id, evidence_at FROM subjects WHERE subject_key = ?', input.subjectKey);
      const currentRev = subj ? subj.revision : 0;
      // Principal revocation is re-checked inside the commit transaction: an assessment or watch start that was already in
      // flight when an admin revoked the API key or session must never persist a CURRENT receipt or event on a stopped watch.
      if (this.principalRevoked(input.principal)) return { ok: false, reason: 'PRINCIPAL_REVOKED', currentRevision: currentRev };
      if (currentRev !== input.expectedRevision) return { ok: false, currentRevision: currentRev };
      // Evidence order, not commit order: an assessment that collected its evidence before the current decision's
      // evidence (e.g. an interactive assessment that awaited the model while a watch re-check committed) must not
      // supersede it. The engine re-collects and tries again.
      const evidenceAt = typeof input.evidenceAt === 'number' && Number.isFinite(input.evidenceAt) ? input.evidenceAt : null;
      if (subj && typeof subj.evidence_at === 'number' && evidenceAt !== null && evidenceAt < subj.evidence_at) return { ok: false, reason: 'STALE_EVIDENCE', currentRevision: currentRev };
      // The kill switch is re-checked in the same transaction as the write: an assessment that was already in flight when
      // the operator turned it on can never commit an ALLOW (release review CORRECTNESS-1).
      if (p.decision === 'ALLOW' && this.killSwitchOn()) return { ok: false, reason: 'KILL_SWITCH', currentRevision: currentRev };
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
        `INSERT INTO subjects (subject_key, principal, intent_hash, revision, current_receipt_id, evidence_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(subject_key) DO UPDATE SET revision = excluded.revision, current_receipt_id = excluded.current_receipt_id,
           evidence_at = COALESCE(excluded.evidence_at, subjects.evidence_at)`,
        input.subjectKey, input.principal, input.intentHash, p.revision, p.receiptId, evidenceAt,
      );
      const compact = input.compactUnchanged === true && this.environment === 'replay' && input.watchId !== null && prevDecision === p.decision;
      const body = compact
        ? JSON.stringify({ compact: 'NO_CHANGE_RECHECK', assessmentId: input.assessment.assessmentId, receiptId: p.receiptId, decision: p.decision, revision: p.revision })
        : JSON.stringify(input.assessment);
      this.db.run(
        'INSERT INTO assessments (id, principal, created_at, subject_key, revision, decision, watch_id, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        input.assessment.assessmentId, input.principal, now, input.subjectKey, p.revision, p.decision, input.watchId, body,
      );
      // A watch reports its subject's current receipt, so a commit from ANY origin (this watch's re-check, an interactive
      // assessment of the same intent, another watch on it) is announced on every active watch of the subject.
      const targets = this.activeWatchIds(input.subjectKey, now);
      if (input.watchId && !targets.includes(input.watchId)) targets.unshift(input.watchId);
      const codes = input.assessment.reasons.filter((r) => r.severity !== 'INFO').map((r) => r.code).join(',');
      for (const wid of targets) {
        const own = wid === input.watchId;
        const origin = own ? 'THIS_WATCH' : input.watchId ? 'OTHER_WATCH' : 'INTERACTIVE';
        const evs: PendingEvent[] = own ? [...(input.extraEvents ?? [])] : [];
        evs.push({ type: 'ASSESSMENT_ISSUED', data: { assessmentId: input.assessment.assessmentId, receiptId: p.receiptId, decision: p.decision, expiresAt: p.expiresAt, coverage: `${input.assessment.coverage.valid}/${input.assessment.coverage.required}`, origin } });
        evs.push(prevDecision !== null && prevDecision !== p.decision
          ? { type: 'DECISION_CHANGED', data: { ...decisionChangedData(prevDecision, input.assessment), origin } }
          : { type: 'NO_CHANGE', data: { decision: p.decision, reasons: codes, origin } });
        if (prevId && previousState) evs.push({ type: previousState === 'REVOKED' ? 'RECEIPT_REVOKED' : 'RECEIPT_SUPERSEDED', data: { receiptId: prevId, by: p.receiptId, reason: previousState === 'REVOKED' ? 'ADVERSE_RECHECK' : 'NEWER_REVISION' } });
        for (const e of evs) this.appendEventInTx(wid, e.type, p.revision, e.data, now);
        if (own) this.db.run('UPDATE watches SET last_check_at = ?, checks = checks + 1, next_check_at = ? WHERE id = ?', now, input.nextCheckAt, input.watchId);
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

  /**
   * In-transaction: revoke the subject's current receipt (if not yet revoked) and append RECEIPT_REVOKED to every ACTIVE
   * watch of the subject except `exceptWatchId` (whose caller reports it itself). Returns the revoked receipt id or null.
   */
  revokeSubjectInTx(subjectKey: string, reason: string, now: number, exceptWatchId: string | null, byWatchId: string | null = null): string | null {
    const s = this.db.first<{ revision: number; current_receipt_id: string | null }>('SELECT revision, current_receipt_id FROM subjects WHERE subject_key = ?', subjectKey);
    const id = s?.current_receipt_id ?? null;
    if (!s || !id) return null;
    if (this.db.run('UPDATE receipts SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL', now, reason, id) === 0) return null;
    for (const wid of this.activeWatchIds(subjectKey, now)) {
      if (wid !== exceptWatchId) this.appendEventInTx(wid, 'RECEIPT_REVOKED', s.revision, byWatchId ? { receiptId: id, reason, byWatchId } : { receiptId: id, reason }, now);
    }
    return id;
  }

  /**
   * Kill-switch sweep, in the caller's transaction: revoke EVERY current, unexpired live ALLOW receipt (interactive ones
   * included) and the current receipt of every ACTIVE watch, announcing each on the subject's active watches.
   */
  killSwitchSweepInTx(now: number): number {
    const rows = this.db.all<{ subject_key: string }>(
      `SELECT s.subject_key AS subject_key FROM subjects s JOIN receipts r ON r.id = s.current_receipt_id
       WHERE r.revoked_at IS NULL AND ((r.decision = 'ALLOW' AND r.expires_at > ?) OR s.subject_key IN (SELECT subject_key FROM watches WHERE lifecycle = 'ACTIVE'))`, now);
    let n = 0;
    for (const r of rows) if (this.revokeSubjectInTx(r.subject_key, 'KILL_SWITCH', now, null)) n++;
    return n;
  }

  /**
   * Principal revocation sweep, in the caller's transaction: stops every ACTIVE watch owned by `principal` (cleaning up
   * `watch_owners` and announcing WATCH_STOPPED / RECEIPT_REVOKED) and revokes every current unexpired ALLOW receipt (plus
   * active watch receipts) owned by `principal`. Idempotent.
   */
  revokePrincipalInTx(principal: string, reason: string, now: number): { watchesStopped: number; receiptsRevoked: number } {
    let watchesStopped = 0;
    let receiptsRevoked = 0;
    const active = this.db.all<{ id: string; subject_key: string }>(
      "SELECT id, subject_key FROM watches WHERE principal = ? AND lifecycle = 'ACTIVE'", principal);
    for (const w of active) {
      const n = this.db.run("UPDATE watches SET lifecycle = 'STOPPED', stopped_at = ?, next_check_at = NULL WHERE id = ? AND lifecycle = 'ACTIVE'", now, w.id);
      this.db.run('DELETE FROM watch_owners WHERE watch_id = ?', w.id);
      if (n === 0) continue;
      watchesStopped++;
      const rev = this.subjectRevision(w.subject_key);
      const rid = this.revokeSubjectInTx(w.subject_key, reason, now, w.id);
      if (rid) {
        receiptsRevoked++;
        this.appendEventInTx(w.id, 'RECEIPT_REVOKED', rev, { receiptId: rid, reason }, now);
      }
      this.appendEventInTx(w.id, 'WATCH_STOPPED', rev, { at: new Date(now).toISOString(), reason }, now);
    }
    const subjects = this.db.all<{ subject_key: string }>(
      `SELECT s.subject_key AS subject_key FROM subjects s JOIN receipts r ON r.id = s.current_receipt_id
       WHERE s.principal = ? AND r.revoked_at IS NULL AND r.decision = 'ALLOW' AND r.expires_at > ?`,
      principal, now);
    for (const s of subjects) {
      if (this.revokeSubjectInTx(s.subject_key, reason, now, null)) receiptsRevoked++;
    }
    return { watchesStopped, receiptsRevoked };
  }

  receiptStatus(receiptId: string, now: number, currentPolicyHash: string): ReceiptStatus | null {
    const r = this.db.first<{ subject_key: string; revision: number; decision: Decision; issued_at: number; expires_at: number; policy_hash: string; revoked_at: number | null; revoked_reason: string | null; superseded_by: string | null }>(
      'SELECT subject_key, revision, decision, issued_at, expires_at, policy_hash, revoked_at, revoked_reason, superseded_by FROM receipts WHERE id = ?', receiptId);
    if (!r) return null;
    const currentRevision = this.subjectRevision(r.subject_key);
    const state = receiptStateAt(r, currentRevision, now);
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
    if (!r) return null;
    const a = JSON.parse(r.body) as Assessment | { compact: string };
    return 'compact' in a ? null : a; // a compact Challenge Lab re-check record has no assessment body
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

/**
 * Watch state at read time. A watch reports its subject's latest receipt: `currentReceiptId` names it whatever its state,
 * `currentReceiptState` is its read-time status (same rule as the receipt status route), and `currentDecision` is set only
 * while the watch is ACTIVE and that receipt is CURRENT. A revoked (kill switch, stop), superseded or expired receipt is
 * never presented as the current decision (release review CORRECTNESS-6).
 */
export function toWatchState(w: WatchRow, environment: Environment, store: Store, db: Db, stream: StreamStatus, now: number): WatchState {
  const subj = db.first<{ revision: number; current_receipt_id: string | null }>('SELECT revision, current_receipt_id FROM subjects WHERE subject_key = ?', w.subject_key);
  const rid = subj?.current_receipt_id ?? null;
  const rec = rid
    ? db.first<{ decision: Decision; revision: number; expires_at: number; revoked_at: number | null; superseded_by: string | null }>('SELECT decision, revision, expires_at, revoked_at, superseded_by FROM receipts WHERE id = ?', rid)
    : null;
  const last = db.first<{ s: number | null }>('SELECT MAX(seq) AS s FROM events WHERE watch_id = ?', w.id);
  const lifecycle = w.lifecycle === 'ACTIVE' && now >= w.expires_at ? 'EXPIRED' : w.lifecycle;
  const recState = rec ? receiptStateAt(rec, subj?.revision ?? 0, now) : null;
  const current = rec !== null && lifecycle === 'ACTIVE' && recState === 'CURRENT';
  return {
    watchId: w.id, environment, intent: JSON.parse(w.intent) as NormalizedIntent, intentHash: w.intent_hash, lifecycle,
    degraded: w.degraded === 1, degradedReasons: JSON.parse(w.degraded_reasons) as string[],
    createdAt: new Date(w.created_at).toISOString(), expiresAt: new Date(w.expires_at).toISOString(),
    revision: subj?.revision ?? 0, currentReceiptId: rid, currentDecision: current ? rec.decision : null,
    currentReceiptState: recState,
    currentReceiptExpiresAt: rec ? new Date(rec.expires_at).toISOString() : null,
    lastCheckAt: w.last_check_at ? new Date(w.last_check_at).toISOString() : null,
    nextCheckAt: lifecycle === 'ACTIVE' && w.next_check_at ? new Date(w.next_check_at).toISOString() : null,
    checks: w.checks, stream: environment === 'replay' ? 'DISABLED' : stream, lastEventSeq: last?.s ?? 0,
  };
  void store;
}
