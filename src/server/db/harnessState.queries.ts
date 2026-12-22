// Data-access for crisis state that must outlive a process (harness PRD rows
// 18 and 19, migration 154): the owed_safety_steers table, the sideband_watch
// table, and the stored evidence that a risk ladder was required.
//
// MIGRATION 154 MAY NOT BE APPLIED (prod lags the code). Every function here
// answers that case explicitly and never as "nothing owed":
//   - a write returns null / false and logs loudly (throttled);
//   - a read returns null, which callers treat as "not recorded" (the owed
//     steer then lives in process memory only, as before this module).
// `isHarnessStateMissing(err)` tells "the tables are not there" from a real
// failure.
//
// Imported directly by the services, not through db/index.js (the same
// arrangement as db/paging.queries and db/sessionIntegrity.queries): the many
// tests that mock db/index.js with a partial factory keep working.
import { pool } from '../config/db.js';
import { harnessSessionSql } from './paging.queries.js';

const UNDEFINED_TABLE = '42P01';
const UNDEFINED_COLUMN = '42703';

/** owed_safety_steers / sideband_watch are not on this database (migration 154). */
export function isHarnessStateMissing(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === UNDEFINED_TABLE || code === UNDEFINED_COLUMN;
}

// One loud line a minute per missing object, not one per turn.
const lastMissingLog = new Map<string, number>();
const MISSING_LOG_EVERY_MS = 60_000;

export function logHarnessStateMissing(what: string, err: unknown): void {
  const now = Date.now();
  if (now - (lastMissingLog.get(what) ?? 0) < MISSING_LOG_EVERY_MS) return;
  lastMissingLog.set(what, now);
  console.error(
    `[harness-state] ${what} is NOT RECORDED: migration 154 (154_owed_safety_steers_and_sideband_watch.sql) is not ` +
      'applied on this database. Owed safety steers are held in process memory only and sideband gaps are not judged.',
    err instanceof Error ? err.message : err,
  );
}

/** Test hook: forget the log throttle. */
export function _resetHarnessStateLogThrottleForTests(): void {
  lastMissingLog.clear();
}

// ---------------------------------------------------------------------------
// Owed safety steers
// ---------------------------------------------------------------------------

/** What kind of steer is owed. The first two are alternatives (the more
 *  serious one is delivered); the ladder requirement is sent besides. */
export const OWED_STEER_KINDS = ['safety_protocol', 'risk_steering', 'risk_check_required'] as const;
export type OwedSteerKind = (typeof OWED_STEER_KINDS)[number];

export type OwedSteerDropReason = 'call_ended' | 'expired' | 'superseded';

export type OwedSteerDetail = Record<string, string | number | boolean | null>;

export interface OwedSteerRow {
  owed_id: string;
  session_id: string;
  kind: OwedSteerKind;
  steer_text: string;
  detail: OwedSteerDetail;
  attempts: number;
  requested_at: Date;
  /** Age by the database clock. */
  age_ms: number;
}

interface RawOwedRow {
  owed_id: string | number;
  session_id: string;
  kind: OwedSteerKind;
  steer_text: string;
  detail: OwedSteerDetail | null;
  attempts: number | string;
  requested_at: Date;
  age_ms: number | string;
}

const OWED_COLUMNS = `owed_id, session_id, kind, steer_text, detail, attempts, requested_at,
            EXTRACT(EPOCH FROM (now() - requested_at)) * 1000 AS age_ms`;

function owedRow(row: RawOwedRow): OwedSteerRow {
  return {
    owed_id: String(row.owed_id),
    session_id: row.session_id,
    kind: row.kind,
    steer_text: row.steer_text,
    detail: row.detail ?? {},
    attempts: Number(row.attempts),
    requested_at: row.requested_at,
    age_ms: Number(row.age_ms),
  };
}

export interface OweSteerInput {
  sessionId: string;
  kind: OwedSteerKind;
  /** The instruction as composed by the pipeline. Never participant text. */
  steerText: string;
  /** Enums and numbers only. */
  detail?: OwedSteerDetail;
}

/**
 * Record that this session is owed a steer. One open row per session and
 * kind: a second request replaces the text and restarts the clock (it answers
 * a newer turn). The turn is the newest participant message stored now.
 * Returns the row id, or null when nothing could be stored. Never throws.
 */
export async function upsertOwedSteer(input: OweSteerInput): Promise<string | null> {
  try {
    const result = await pool.query<{ owed_id: string | number }>(
      `INSERT INTO owed_safety_steers (session_id, kind, turn_message_id, steer_text, detail)
       VALUES ($1, $2,
               (SELECT max(m.message_id) FROM messages m WHERE m.session_id = $1 AND m.role = 'user'),
               $3, $4::jsonb)
       ON CONFLICT (session_id, kind) WHERE state = 'owed' DO UPDATE SET
         steer_text = EXCLUDED.steer_text,
         detail = EXCLUDED.detail,
         turn_message_id = EXCLUDED.turn_message_id,
         requested_at = CURRENT_TIMESTAMP
       RETURNING owed_id`,
      [input.sessionId, input.kind, input.steerText, JSON.stringify(input.detail ?? {})],
    );
    const id = result.rows[0]?.owed_id;
    return id === undefined ? null : String(id);
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('an owed safety steer', err);
    else {
      console.error(
        `[harness-state] FAILED to store the owed ${input.kind} steer for session ` +
          `${input.sessionId.substring(0, 12)}...: it is held in this process only.`,
        err,
      );
    }
    return null;
  }
}

/** A session's open debts, oldest first. Null: could not be read (or the
 *  table is not on this database). Never throws. */
export async function getOpenOwedSteers(sessionId: string): Promise<OwedSteerRow[] | null> {
  try {
    const result = await pool.query<RawOwedRow>(
      `SELECT ${OWED_COLUMNS}
         FROM owed_safety_steers
        WHERE session_id = $1 AND state = 'owed'
        ORDER BY requested_at ASC, owed_id ASC`,
      [sessionId],
    );
    return result.rows.map(owedRow);
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the owed safety steers of a session', err);
    else console.error(`[harness-state] could not read the owed steers of ${sessionId.substring(0, 12)}...:`, err);
    return null;
  }
}

/**
 * Take one open debt for delivery. True for exactly one caller at a time
 * across every app instance: the row must be open and not claimed (or its
 * claim must have run out, which is what a process that died mid-delivery
 * leaves behind). Counts the attempt. Never throws; false when it could not
 * be claimed for any reason.
 */
export async function claimOwedSteer(owedId: string, claimedBy: string, claimSeconds: number): Promise<boolean> {
  try {
    const result = await pool.query(
      `UPDATE owed_safety_steers
          SET claimed_until = now() + make_interval(secs => $3::double precision),
              claimed_by = $2,
              attempts = attempts + 1,
              last_attempt_at = now()
        WHERE owed_id = $1
          AND state = 'owed'
          AND (claimed_until IS NULL OR claimed_until < now())`,
      [owedId, claimedBy.slice(0, 80), claimSeconds],
    );
    return (result.rowCount ?? 0) > 0;
  } catch (err) {
    console.error(`[harness-state] could not claim owed steer ${owedId}:`, err);
    return false;
  }
}

/** The steer reached the model: close the debt. True when this call closed it. Never throws. */
export async function markOwedSteerInjected(owedId: string): Promise<boolean> {
  try {
    const result = await pool.query(
      `UPDATE owed_safety_steers
          SET state = 'injected', resolved_at = now(), claimed_until = NULL
        WHERE owed_id = $1 AND state = 'owed'`,
      [owedId],
    );
    return (result.rowCount ?? 0) > 0;
  } catch (err) {
    console.error(
      `[harness-state] owed steer ${owedId} WAS INJECTED but could not be marked so: it may be injected once more ` +
        'when its claim runs out.',
      err,
    );
    return false;
  }
}

/** The delivery did not happen: give the claim back so the next attempt can take it. Never throws. */
export async function releaseOwedSteer(owedId: string): Promise<void> {
  try {
    await pool.query(`UPDATE owed_safety_steers SET claimed_until = NULL WHERE owed_id = $1 AND state = 'owed'`, [
      owedId,
    ]);
  } catch (err) {
    console.error(`[harness-state] could not release owed steer ${owedId}:`, err);
  }
}

export interface DroppedOwedSteer {
  owed_id: string;
  session_id: string;
  kind: OwedSteerKind;
  detail: OwedSteerDetail;
  age_ms: number;
  attempts: number;
}

const DROPPED_RETURNING = `RETURNING o.owed_id, o.session_id, o.kind, o.detail, o.attempts,
                 EXTRACT(EPOCH FROM (now() - o.requested_at)) * 1000 AS age_ms`;

function droppedRow(row: RawOwedRow): DroppedOwedSteer {
  return {
    owed_id: String(row.owed_id),
    session_id: row.session_id,
    kind: row.kind,
    detail: row.detail ?? {},
    age_ms: Number(row.age_ms),
    attempts: Number(row.attempts),
  };
}

/**
 * Close a session's open debts of these kinds without injecting them, with
 * the reason. Returns the rows this call closed (none when another caller
 * closed them first). Null: could not be written. Never throws.
 */
export async function dropOwedSteers(
  sessionId: string,
  kinds: readonly OwedSteerKind[],
  reason: OwedSteerDropReason,
): Promise<DroppedOwedSteer[] | null> {
  if (kinds.length === 0) return [];
  try {
    const result = await pool.query<RawOwedRow>(
      `UPDATE owed_safety_steers o
          SET state = 'dropped', outcome_reason = $3, resolved_at = now(), claimed_until = NULL
        WHERE o.session_id = $1 AND o.kind = ANY($2::text[]) AND o.state = 'owed'
        ${DROPPED_RETURNING}`,
      [sessionId, [...kinds], reason],
    );
    return result.rows.map(droppedRow);
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the outcome of an owed safety steer', err);
    else console.error(`[harness-state] could not close the owed steers of ${sessionId.substring(0, 12)}...:`, err);
    return null;
  }
}

/**
 * A session's ending was reported: close its open debts as "never injected:
 * call ended", but only if the session is in fact no longer active. An ending
 * reported by a browser for a session the server still holds active (the
 * report can arrive before the status changes) closes nothing here; the sweep
 * closes it once the session has ended. Returns the rows this call closed.
 * Null: could not be written. Never throws.
 */
export async function dropOwedSteersOfEndedSession(sessionId: string): Promise<DroppedOwedSteer[] | null> {
  try {
    const result = await pool.query<RawOwedRow>(
      `UPDATE owed_safety_steers o
          SET state = 'dropped', outcome_reason = 'call_ended', resolved_at = now(), claimed_until = NULL
         FROM therapy_sessions ts
        WHERE ts.session_id = o.session_id AND ts.status <> 'active'
          AND o.session_id = $1 AND o.state = 'owed'
        ${DROPPED_RETURNING}`,
      [sessionId],
    );
    return result.rows.map(droppedRow);
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the outcome of an owed safety steer', err);
    else console.error(`[harness-state] could not close the owed steers of ${sessionId.substring(0, 12)}...:`, err);
    return null;
  }
}

/** One open debt, by id, closed without injecting it. Null when this call did not close it. */
export async function dropOwedSteerById(owedId: string, reason: OwedSteerDropReason): Promise<DroppedOwedSteer | null> {
  try {
    const result = await pool.query<RawOwedRow>(
      `UPDATE owed_safety_steers o
          SET state = 'dropped', outcome_reason = $2, resolved_at = now(), claimed_until = NULL
        WHERE o.owed_id = $1 AND o.state = 'owed'
        ${DROPPED_RETURNING}`,
      [owedId, reason],
    );
    return result.rows[0] ? droppedRow(result.rows[0]) : null;
  } catch (err) {
    console.error(`[harness-state] could not close owed steer ${owedId}:`, err);
    return null;
  }
}

/**
 * The sweep's two closures, for every session: debts whose session is no
 * longer active ("never injected: call ended") and debts older than the limit
 * ("expired"). Returns what this call closed. Null: could not be run.
 */
export async function dropStaleOwedSteers(
  maxAgeSeconds: number,
): Promise<{ ended: DroppedOwedSteer[]; expired: DroppedOwedSteer[] } | null> {
  try {
    const ended = await pool.query<RawOwedRow>(
      `UPDATE owed_safety_steers o
          SET state = 'dropped', outcome_reason = 'call_ended', resolved_at = now(), claimed_until = NULL
         FROM therapy_sessions ts
        WHERE ts.session_id = o.session_id AND ts.status <> 'active' AND o.state = 'owed'
        ${DROPPED_RETURNING}`,
    );
    const expired = await pool.query<RawOwedRow>(
      `UPDATE owed_safety_steers o
          SET state = 'dropped', outcome_reason = 'expired', resolved_at = now(), claimed_until = NULL
        WHERE o.state = 'owed'
          AND o.requested_at < now() - make_interval(secs => $1::double precision)
        ${DROPPED_RETURNING}`,
      [maxAgeSeconds],
    );
    return { ended: ended.rows.map(droppedRow), expired: expired.rows.map(droppedRow) };
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the sweep of owed safety steers', err);
    else console.error('[harness-state] could not sweep the owed safety steers:', err);
    return null;
  }
}

/** Sessions that hold an open debt (any instance may try to deliver). Null: unreadable. */
export async function getSessionsWithOwedSteers(): Promise<string[] | null> {
  try {
    const result = await pool.query<{ session_id: string }>(
      `SELECT DISTINCT session_id FROM owed_safety_steers WHERE state = 'owed' LIMIT 500`,
    );
    return result.rows.map((r) => r.session_id);
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the list of owed safety steers', err);
    else console.error('[harness-state] could not list the sessions with owed steers:', err);
    return null;
  }
}

export interface SteerDebt {
  /** Asked for and still not injected. */
  owed: number;
  /** Closed without ever reaching the model (the call ended, or it expired). */
  neverInjected: number;
  /** A sustained monitoring gap was declared on one of the sessions. */
  unmonitoredGap: boolean;
}

/**
 * What these sessions still owe, or never delivered: the facts the typed
 * hand-off decides on. THROWS when it cannot be read (the caller decides what
 * unknown means), except when migration 154 is not applied: then nothing was
 * ever recorded and the answer is `null`.
 */
export async function getSteerDebt(sessionIds: string[]): Promise<SteerDebt | null> {
  if (sessionIds.length === 0) return { owed: 0, neverInjected: 0, unmonitoredGap: false };
  try {
    const result = await pool.query<{ owed: string | number; never: string | number; gap: boolean | null }>(
      `SELECT
         (SELECT COUNT(*) FROM owed_safety_steers o
           WHERE o.session_id = ANY($1::text[]) AND o.state = 'owed') AS owed,
         (SELECT COUNT(*) FROM owed_safety_steers o
           WHERE o.session_id = ANY($1::text[]) AND o.state = 'dropped'
             AND o.outcome_reason IN ('call_ended', 'expired')) AS never,
         EXISTS (SELECT 1 FROM sideband_watch w
                  WHERE w.session_id = ANY($1::text[]) AND w.unmonitored_gap_ms IS NOT NULL) AS gap`,
      [sessionIds],
    );
    const row = result.rows[0];
    return { owed: Number(row?.owed ?? 0), neverInjected: Number(row?.never ?? 0), unmonitoredGap: row?.gap === true };
  } catch (err) {
    if (isHarnessStateMissing(err)) {
      logHarnessStateMissing('the steer debt of a hand-off', err);
      return null;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Sideband watch
// ---------------------------------------------------------------------------

export interface RecoveredGap {
  session_id: string;
  gap_ms: number;
}

/**
 * Heartbeat: these sessions have an open monitoring connection in this app
 * instance right now. Returns the sessions this beat brought back from a
 * declared gap. Null: could not be written. Never throws.
 */
export async function beatSidebandWatch(sessionIds: string[], seenBy: string): Promise<RecoveredGap[] | null> {
  if (sessionIds.length === 0) return [];
  try {
    const recovered = await pool.query<{ session_id: string; gap_ms: number | string }>(
      `UPDATE sideband_watch w
          SET recovered_at = now(),
              last_gap_ms = EXTRACT(EPOCH FROM (now() - w.seen_at)) * 1000,
              unmonitored_at = NULL
        WHERE w.session_id = ANY($1::text[]) AND w.unmonitored_at IS NOT NULL
        RETURNING w.session_id, w.last_gap_ms AS gap_ms`,
      [sessionIds],
    );
    await pool.query(
      `INSERT INTO sideband_watch (session_id, seen_at, seen_by)
       SELECT ts.session_id, now(), $2 FROM therapy_sessions ts WHERE ts.session_id = ANY($1::text[])
       ON CONFLICT (session_id) DO UPDATE SET seen_at = now(), seen_by = EXCLUDED.seen_by`,
      [sessionIds, seenBy.slice(0, 80)],
    );
    return recovered.rows.map((r) => ({ session_id: r.session_id, gap_ms: Number(r.gap_ms) }));
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the sideband heartbeat', err);
    else console.error('[harness-state] could not write the sideband heartbeat:', err);
    return null;
  }
}

export interface GapCandidate {
  session_id: string;
  gap_ms: number;
  /** Medium or high risk on record (the flag, or a scored turn). */
  risk_on_record: boolean;
  steer_owed: boolean;
  /** A demo, sandbox or red-team harness session: recorded, never ended or paged. */
  not_a_participant: boolean;
}

/**
 * Active voice sessions whose monitoring connection nobody has held for
 * longer than `afterSeconds`, that hold risk or an owed steer, and that have
 * not been declared unmonitored yet. Only sessions that had a heartbeat: one
 * whose sideband never attached is failed closed where it always was
 * (sidebandManager failClosedUnmonitored). Null: unreadable. Never throws.
 */
export async function getGapCandidates(afterSeconds: number): Promise<GapCandidate[] | null> {
  try {
    const result = await pool.query<{
      session_id: string;
      gap_ms: number | string;
      risk_on_record: boolean;
      steer_owed: boolean;
      not_a_participant: boolean;
    }>(
      `SELECT * FROM (
         SELECT w.session_id,
                EXTRACT(EPOCH FROM (now() - w.seen_at)) * 1000 AS gap_ms,
                ((ts.crisis_flagged IS TRUE AND ts.crisis_severity IN ('medium', 'high'))
                 OR EXISTS (SELECT 1 FROM risk_score_history r
                             WHERE r.session_id = ts.session_id AND r.severity IN ('medium', 'high'))) AS risk_on_record,
                EXISTS (SELECT 1 FROM owed_safety_steers o
                         WHERE o.session_id = ts.session_id AND o.state = 'owed') AS steer_owed,
                (ts.is_demo IS TRUE
                 OR EXISTS (SELECT 1 FROM users du WHERE du.userid = ts.user_id
                             AND (du.role = 'demo' OR du.is_sandbox IS TRUE))
                 OR ${harnessSessionSql('ts')}) AS not_a_participant
           FROM sideband_watch w
           JOIN therapy_sessions ts ON ts.session_id = w.session_id
          WHERE ts.status = 'active'
            AND ts.session_type = 'realtime'
            AND w.unmonitored_at IS NULL
            AND w.seen_at < now() - make_interval(secs => $1::double precision)
            AND ts.created_at > now() - INTERVAL '3 hours'
       ) c
       WHERE c.risk_on_record OR c.steer_owed
       ORDER BY c.gap_ms DESC
       LIMIT 100`,
      [afterSeconds],
    );
    return result.rows.map((r) => ({
      session_id: r.session_id,
      gap_ms: Number(r.gap_ms),
      risk_on_record: r.risk_on_record === true,
      steer_owed: r.steer_owed === true,
      not_a_participant: r.not_a_participant === true,
    }));
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the sideband gap watch', err);
    else console.error('[harness-state] could not read the sideband gap candidates:', err);
    return null;
  }
}

/**
 * Declare one session unmonitored. True for exactly one caller across every
 * app instance, and only if the gap still stands at the moment of the write
 * (a heartbeat that landed in between wins). Never throws.
 */
export async function claimUnmonitored(input: {
  sessionId: string;
  afterSeconds: number;
  basis: 'risk_on_record' | 'steer_owed';
  enforced: boolean;
}): Promise<{ gapMs: number } | null> {
  try {
    const result = await pool.query<{ gap_ms: number | string }>(
      `UPDATE sideband_watch
          SET unmonitored_at = now(),
              unmonitored_gap_ms = EXTRACT(EPOCH FROM (now() - seen_at)) * 1000,
              unmonitored_basis = $3,
              enforced = $4,
              recovered_at = NULL
        WHERE session_id = $1
          AND unmonitored_at IS NULL
          AND seen_at < now() - make_interval(secs => $2::double precision)
        RETURNING unmonitored_gap_ms AS gap_ms`,
      [input.sessionId, input.afterSeconds, input.basis, input.enforced],
    );
    return result.rows[0] ? { gapMs: Number(result.rows[0].gap_ms) } : null;
  } catch (err) {
    console.error(
      `[harness-state] could not declare ${input.sessionId.substring(0, 12)}... unmonitored (it will be retried):`,
      err,
    );
    return null;
  }
}

export interface UnmonitoredNow {
  sessions: number;
  /** The longest current gap; 0 when there is none. */
  longestGapMs: number;
  /** When the oldest current declaration was made. */
  since: Date | null;
}

/** Active sessions that are declared unmonitored right now (the health strip). Null: unreadable. */
export async function getUnmonitoredNow(): Promise<UnmonitoredNow | null> {
  try {
    const result = await pool.query<{
      sessions: string | number;
      longest_ms: number | string | null;
      since: Date | null;
    }>(
      `SELECT COUNT(*) AS sessions,
              MAX(EXTRACT(EPOCH FROM (now() - w.seen_at)) * 1000) AS longest_ms,
              MIN(w.unmonitored_at) AS since
         FROM sideband_watch w
         JOIN therapy_sessions ts ON ts.session_id = w.session_id
        WHERE ts.status = 'active' AND w.unmonitored_at IS NOT NULL`,
    );
    const row = result.rows[0];
    return {
      sessions: Number(row?.sessions ?? 0),
      longestGapMs: Number(row?.longest_ms ?? 0),
      since: row?.since ?? null,
    };
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the unmonitored-session count', err);
    else console.error('[harness-state] could not count the unmonitored sessions:', err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// The risk ladder: was one required?
// ---------------------------------------------------------------------------

export interface LadderRequirementEvidence {
  /** The pipeline asked for the ladder in this session (delivered or not). */
  required: boolean;
  /** At least one requirement is recorded as delivered to the model. */
  delivered: boolean;
  firstRequiredAt: Date | null;
}

/**
 * The stored evidence that the pipeline required the ladder in this session:
 * its `risk_steering` rows with trigger risk_check_required
 * (crisisIntervention maybeRequireRiskCheck writes one per requirement). THROWS
 * when it cannot be read.
 */
export async function getLadderRequirementEvidence(sessionId: string): Promise<LadderRequirementEvidence> {
  const result = await pool.query<{ n: string | number; delivered: boolean | null; first_at: Date | null }>(
    `SELECT COUNT(*) AS n,
            bool_or(a.action_details->>'delivered' = 'true') AS delivered,
            MIN(a.performed_at) AS first_at
       FROM intervention_actions a
      WHERE a.session_id = $1
        AND a.action_type = 'risk_steering'
        AND a.action_details->>'trigger' = 'risk_check_required'`,
    [sessionId],
  );
  const row = result.rows[0];
  return {
    required: Number(row?.n ?? 0) > 0,
    delivered: row?.delivered === true,
    firstRequiredAt: row?.first_at ?? null,
  };
}

/** The ladder steps on record, oldest first (the judge's input). THROWS when unreadable. */
export async function getLadderSteps(sessionId: string): Promise<Array<{ step: string; risk_band: string }>> {
  const result = await pool.query<{ step: string; risk_band: string }>(
    `SELECT step, risk_band FROM risk_check_steps WHERE session_id = $1 ORDER BY created_at ASC, check_step_id ASC`,
    [sessionId],
  );
  return result.rows;
}

/**
 * Write one integrity event unless the session already has one of that kind
 * and reason (a session's ending is reported by more than one path). True
 * when this call wrote it. Never throws.
 */
export async function insertIntegrityEventOnce(input: {
  sessionId: string;
  kind: string;
  reason: string;
  detail: Record<string, string | number | boolean | null>;
}): Promise<boolean> {
  try {
    const result = await pool.query(
      `INSERT INTO session_integrity_events (session_id, kind, reason, detail)
       SELECT $1::text, $2::text, $3::text, $4::jsonb
        WHERE NOT EXISTS (SELECT 1 FROM session_integrity_events e
                           WHERE e.session_id = $1::text AND e.kind = $2::text AND e.reason = $3::text)`,
      [input.sessionId, input.kind, input.reason, JSON.stringify(input.detail)],
    );
    return (result.rowCount ?? 0) > 0;
  } catch (err) {
    console.error(
      `[integrity] FAILED to record '${input.kind}' (${input.reason}) for session ` +
        `${input.sessionId.substring(0, 12)}...: the event is lost.`,
      err,
    );
    return false;
  }
}
