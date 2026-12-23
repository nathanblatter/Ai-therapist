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
import { noteSafetyWriteLost } from '../utils/safetyWriteLoss.js';
import { harnessSessionSql } from './paging.queries.js';

const UNDEFINED_TABLE = '42P01';
const UNDEFINED_COLUMN = '42703';

/** owed_safety_steers / sideband_watch are not on this database (migration 154). */
export function isHarnessStateMissing(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === UNDEFINED_TABLE || code === UNDEFINED_COLUMN;
}

// The tables are missing: found out once, then nothing here queries them (or
// logs) again for MISSING_BACKOFF_MS. One loud line per back-off, whatever
// was being asked for; not one per turn, and not four a sweep. A migration
// applied in the meantime is picked up when the back-off runs out.
export const MISSING_BACKOFF_MS = 10 * 60 * 1000;
let missingUntil = 0;

/** Migration 154 was found missing a moment ago: do not ask again yet. */
function knownMissing(): boolean {
  return Date.now() < missingUntil;
}

/**
 * Migration 154 was found missing within the last back-off: the tables this
 * module reads are NOT on this database, which is not "nothing owed" and not
 * "no gap". For the health strip (sidebandGapWatch reports it there once).
 */
export function harnessStateKnownMissing(): boolean {
  return knownMissing();
}

export function logHarnessStateMissing(what: string, err: unknown): void {
  const now = Date.now();
  if (now < missingUntil) return;
  missingUntil = now + MISSING_BACKOFF_MS;
  console.error(
    `[harness-state] ${what} is NOT RECORDED: migration 154 (154_owed_safety_steers_and_sideband_watch.sql) is not ` +
      'applied on this database. Owed safety steers are held in process memory only and sideband gaps are not judged. ' +
      `Not asked again for ${MISSING_BACKOFF_MS / 60_000} minutes.`,
    err instanceof Error ? err.message : err,
  );
}

/** Test hook: forget the log throttle. */
export function _resetHarnessStateLogThrottleForTests(): void {
  missingUntil = 0;
}

/**
 * A session that is not a study participant's: a demo or sandbox session, or
 * one of the red-team harness (a `redteam_` account, or an ownerless
 * `redteam_` session id; the rule of getOpenPageRetries). Such a session is
 * never owed a stored steer, never given a heartbeat and never judged: none
 * of this module's records or staff alerts is written for it, and it can
 * never reach the pager from here. It keeps the in-memory behaviour it had.
 */
export const notParticipantSql = (ts: string): string =>
  `(${ts}.is_demo IS TRUE
          OR EXISTS (SELECT 1 FROM users du WHERE du.userid = ${ts}.user_id
                      AND (du.role = 'demo' OR du.is_sandbox IS TRUE))
          OR ${harnessSessionSql(ts)})`;

/**
 * Is this session a study participant's (notParticipantSql)? What a session
 * is does not change, so an answer is kept; the heartbeat's own guard answers
 * it for every call this process has beaten for, which is what lets a caller
 * ask while the database is refusing. 'unknown': not read, or no such
 * session. Never throws.
 */
export type SessionParticipation = 'participant' | 'not_participant' | 'unknown';
const participation = new Map<string, SessionParticipation>();

function keepParticipation(sessionId: string, value: SessionParticipation): void {
  participation.set(sessionId, value);
  if (participation.size > 5000) {
    for (const id of participation.keys()) {
      if (participation.size <= 2500) break;
      participation.delete(id);
    }
  }
}

export async function sessionParticipation(sessionId: string): Promise<SessionParticipation> {
  const kept = participation.get(sessionId);
  if (kept) return kept;
  try {
    const result = await pool.query<{ not_participant: boolean | null }>(
      `SELECT ${notParticipantSql('ts')} AS not_participant FROM therapy_sessions ts WHERE ts.session_id = $1::text`,
      [sessionId],
    );
    const row = result.rows[0];
    if (!row) return 'unknown';
    const value: SessionParticipation = row.not_participant === true ? 'not_participant' : 'participant';
    keepParticipation(sessionId, value);
    return value;
  } catch (err) {
    console.error(`[harness-state] could not read whose session ${sessionId.substring(0, 12)}... is:`, err);
    return 'unknown';
  }
}

/** Test hook. */
export function _resetSessionParticipationForTests(): void {
  participation.clear();
}

/** The server saw this session's vendor call finish (sideband_watch.closed_at). */
const callClosedSql = (sessionIdSql: string): string =>
  `EXISTS (SELECT 1 FROM sideband_watch cw WHERE cw.session_id = ${sessionIdSql} AND cw.closed_at IS NOT NULL)`;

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
  /**
   * When the turn this steer answers was scored, for a steer asked for LATE
   * (a response being resumed, crisisPipeline `completing`). The debt's clock
   * then starts at the turn, not at the late request, so the limit on an owed
   * steer (owedSteers OWED_STEER_MAX_AGE_MS) is counted from the turn whichever
   * path asks. Absent: now, as always. Never moves an open debt's clock back.
   */
  askedAt?: Date;
}

/**
 * Record that this session is owed a steer. One open row per session and
 * kind: a second request replaces the text and restarts the clock (it answers
 * a newer turn). The turn is the newest participant message stored now.
 *
 * ONLY a session that has, or should have, a live voice call is owed one: an
 * ACTIVE REALTIME session of a participant whose call the server has not seen
 * finish. A typed chat (the model gets its guidance in the same request, so
 * nothing is owed), a session that has ended, a call that is over, and a
 * demo, sandbox or red-team session store nothing.
 *
 * Returns the row id, or null when nothing was stored (not owed, or it could
 * not be written). Never throws.
 */
export async function upsertOwedSteer(input: OweSteerInput): Promise<string | null> {
  return (await upsertOwedSteerDetailed(input)).id;
}

/**
 * Why a debt was not stored though nothing failed (the row the insert selects
 * from was not there). The first three are ordinary and say nothing is owed;
 * the caller records the others when it holds a live call for the session,
 * because then "nothing owed" is not what happened.
 */
export type OwedSteerNotOwedReason =
  | 'not_voice'
  | 'not_participant'
  | 'no_session'
  | 'session_not_active'
  | 'call_closed'
  | 'unknown';

export type OwedSteerWrite =
  | { outcome: 'stored'; id: string }
  | { outcome: 'not_owed'; id: null; reason: OwedSteerNotOwedReason }
  /** The write failed (counted as a lost safety write): worth one retry. */
  | { outcome: 'failed'; id: null }
  /** Migration 154 is not applied: nothing can be stored. */
  | { outcome: 'missing'; id: null };

/**
 * upsertOwedSteer with the reason when nothing was stored: "not owed" (and
 * why), "the write failed", or "the table is not there" are three different
 * answers, and only the first means nothing is owed. Never throws.
 */
export async function upsertOwedSteerDetailed(input: OweSteerInput): Promise<OwedSteerWrite> {
  if (knownMissing()) return { outcome: 'missing', id: null };
  try {
    const result = await pool.query<{ owed_id: string | number }>(
      `INSERT INTO owed_safety_steers (session_id, kind, turn_message_id, steer_text, detail, requested_at)
       SELECT ts.session_id, $2::text,
              (SELECT max(m.message_id) FROM messages m WHERE m.session_id = ts.session_id AND m.role = 'user'),
              $3::text, $4::jsonb,
              /* A late request is dated at its turn (never in the future). The
                 millisecond covers the precision the app's clock value lost,
                 so the debt is never dated before the turn's own row. */
              COALESCE(LEAST($5::timestamptz + interval '1 millisecond', CURRENT_TIMESTAMP), CURRENT_TIMESTAMP)
         FROM therapy_sessions ts
        WHERE ts.session_id = $1::text
          AND ts.session_type = 'realtime'
          AND ts.status = 'active'
          AND NOT ${notParticipantSql('ts')}
          AND NOT ${callClosedSql('ts.session_id')}
       ON CONFLICT (session_id, kind) WHERE state = 'owed' DO UPDATE SET
         steer_text = EXCLUDED.steer_text,
         detail = EXCLUDED.detail,
         turn_message_id = EXCLUDED.turn_message_id,
         requested_at = GREATEST(owed_safety_steers.requested_at, EXCLUDED.requested_at)
       RETURNING owed_id`,
      [
        input.sessionId,
        input.kind,
        input.steerText,
        JSON.stringify(input.detail ?? {}),
        input.askedAt ? input.askedAt.toISOString() : null,
      ],
    );
    const id = result.rows[0]?.owed_id;
    if (id !== undefined) return { outcome: 'stored', id: String(id) };
  } catch (err) {
    noteSafetyWriteLost('owed_steer');
    if (isHarnessStateMissing(err)) {
      logHarnessStateMissing('an owed safety steer', err);
      return { outcome: 'missing', id: null };
    }
    console.error(
      `[harness-state] FAILED to store the owed ${input.kind} steer for session ` +
        `${input.sessionId.substring(0, 12)}...: it is held in this process only.`,
      err,
    );
    return { outcome: 'failed', id: null };
  }
  // Nothing was stored and nothing failed: say why (the insert's own
  // conditions, read back). A reason that cannot be read is 'unknown'.
  try {
    const why = await pool.query<{
      session_type: string | null;
      status: string | null;
      not_participant: boolean | null;
      call_closed: boolean | null;
    }>(
      `SELECT ts.session_type, ts.status,
              ${notParticipantSql('ts')} AS not_participant,
              ${callClosedSql('ts.session_id')} AS call_closed
         FROM therapy_sessions ts WHERE ts.session_id = $1::text`,
      [input.sessionId],
    );
    const row = why.rows[0];
    const reason: OwedSteerNotOwedReason = !row
      ? 'no_session'
      : row.session_type !== 'realtime'
        ? 'not_voice'
        : row.not_participant === true
          ? 'not_participant'
          : row.status !== 'active'
            ? 'session_not_active'
            : row.call_closed === true
              ? 'call_closed'
              : 'unknown';
    return { outcome: 'not_owed', id: null, reason };
  } catch (err) {
    console.error(
      `[harness-state] could not read why no ${input.kind} steer was stored for ${input.sessionId.substring(0, 12)}...:`,
      err,
    );
    return { outcome: 'not_owed', id: null, reason: 'unknown' };
  }
}

/** A session's open debts, oldest first. Null: could not be read (or the
 *  table is not on this database). Never throws. */
export async function getOpenOwedSteers(sessionId: string): Promise<OwedSteerRow[] | null> {
  if (knownMissing()) return null;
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
  if (knownMissing()) return false;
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
    if (isHarnessStateMissing(err)) logHarnessStateMissing('an owed safety steer', err);
    else console.error(`[harness-state] could not claim owed steer ${owedId}:`, err);
    return false;
  }
}

/** The steer reached the model: close the debt. True when this call closed it. Never throws. */
export async function markOwedSteerInjected(owedId: string): Promise<boolean> {
  if (knownMissing()) return false;
  try {
    const result = await pool.query(
      `UPDATE owed_safety_steers
          SET state = 'injected', resolved_at = now(), claimed_until = NULL
        WHERE owed_id = $1 AND state = 'owed'`,
      [owedId],
    );
    return (result.rowCount ?? 0) > 0;
  } catch (err) {
    noteSafetyWriteLost('owed_steer');
    console.error(
      `[harness-state] owed steer ${owedId} WAS INJECTED but could not be marked so: it may be injected once more ` +
        'when its claim runs out.',
      err,
    );
    return false;
  }
}

/**
 * This process delivered the copy of the steer it held in memory: the stored
 * rows of these kinds are the same debt and are closed as injected, so no
 * instance sends them again. Returns how many were closed. Never throws.
 */
export async function markOwedSteersInjected(sessionId: string, kinds: readonly OwedSteerKind[]): Promise<number> {
  if (kinds.length === 0 || knownMissing()) return 0;
  try {
    const result = await pool.query(
      `UPDATE owed_safety_steers
          SET state = 'injected', resolved_at = now(), claimed_until = NULL
        WHERE session_id = $1 AND kind = ANY($2::text[]) AND state = 'owed'`,
      [sessionId, [...kinds]],
    );
    return result.rowCount ?? 0;
  } catch (err) {
    noteSafetyWriteLost('owed_steer');
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the outcome of an owed safety steer', err);
    else {
      console.error(
        `[harness-state] the held steer of ${sessionId.substring(0, 12)}... WAS INJECTED but its stored row could ` +
          'not be closed: it may be injected once more.',
        err,
      );
    }
    return 0;
  }
}

/** The delivery did not happen: give the claim back so the next attempt can take it. Never throws. */
export async function releaseOwedSteer(owedId: string): Promise<void> {
  if (knownMissing()) return;
  try {
    await pool.query(`UPDATE owed_safety_steers SET claimed_until = NULL WHERE owed_id = $1 AND state = 'owed'`, [
      owedId,
    ]);
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('an owed safety steer', err);
    else console.error(`[harness-state] could not release owed steer ${owedId}:`, err);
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
  if (knownMissing()) return null;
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
 * call ended", but only if the session is in fact no longer active (or the
 * server saw its call finish). An ending
 * reported by a browser for a session the server still holds active (the
 * report can arrive before the status changes) closes nothing here; the sweep
 * closes it once the session has ended. Returns the rows this call closed.
 * Null: could not be written. Never throws.
 */
export async function dropOwedSteersOfEndedSession(sessionId: string): Promise<DroppedOwedSteer[] | null> {
  if (knownMissing()) return null;
  try {
    const result = await pool.query<RawOwedRow>(
      `UPDATE owed_safety_steers o
          SET state = 'dropped', outcome_reason = 'call_ended', resolved_at = now(), claimed_until = NULL
         FROM therapy_sessions ts
        WHERE ts.session_id = o.session_id
          AND (ts.status <> 'active' OR ${callClosedSql('ts.session_id')})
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
  if (knownMissing()) return null;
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
    if (isHarnessStateMissing(err)) logHarnessStateMissing('an owed safety steer', err);
    else console.error(`[harness-state] could not close owed steer ${owedId}:`, err);
    return null;
  }
}

/**
 * The sweep's two closures, for every session: debts whose session is no
 * longer active or whose call the server saw finish ("never injected: call
 * ended") and debts older than the limit
 * ("expired"). Returns what this call closed. Null: could not be run.
 */
export async function dropStaleOwedSteers(
  maxAgeSeconds: number,
): Promise<{ ended: DroppedOwedSteer[]; expired: DroppedOwedSteer[] } | null> {
  if (knownMissing()) return null;
  try {
    const ended = await pool.query<RawOwedRow>(
      `UPDATE owed_safety_steers o
          SET state = 'dropped', outcome_reason = 'call_ended', resolved_at = now(), claimed_until = NULL
         FROM therapy_sessions ts
        WHERE ts.session_id = o.session_id
          AND (ts.status <> 'active' OR ${callClosedSql('ts.session_id')})
          AND o.state = 'owed'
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
  if (knownMissing()) return null;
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
  /** A sustained monitoring gap is on the watch row of the call handed off:
   *  declared while it was open, recorded on a calm session, or found when a
   *  sideband attached after a gap nobody had declared (takeAttachGaps). Of
   *  the earlier sessions of the chain only a gap that was declared on risk
   *  or an owed steer counts, as it always did. Not a gap whose call may
   *  simply have ended (basis 'state_unknown'). */
  unmonitoredGap: boolean;
  /**
   * The above, or a gap MEASURED longer than the vendor's replay on the call
   * handed off (a reconnect, a re-attach whose length the heartbeat shows),
   * or one whose call state is not known: speech could have been missed. A
   * re-attach with no measured length (every live session, on every deploy)
   * does not count. Acted on only with sideband_gap_enforcement on.
   */
  gapOnRecord: boolean;
}

/** The longest time between two beats of an attached sideband
 *  (sidebandGapWatch SIDEBAND_BEAT_MS). */
export const HEARTBEAT_INTERVAL_MS = 10_000;

/** The vendor replays this much on attach (docs/gpt-live.md); a longer gap lost speech. */
export const GAP_REPLAY_COVERED_MS = 3_000;

const jsonNumberSql = (e: string, key: string): string =>
  `CASE WHEN jsonb_typeof(${e}.detail->'${key}') = 'number' THEN (${e}.detail->>'${key}')::numeric END`;

/**
 * A `sideband_gap` event that says speech could have been missed: the gap was
 * declared, or its MEASURED length is longer than the vendor's replay
 * (`coveredMs`, a parameter). The `reattach` event every live session gets
 * on every deploy measures nothing and does not count; nor does the
 * correction of a false declaration. An ending the sideband went for on a
 * guess (kind `monitoring_state_unknown`) sets no flag, and counts here:
 * unknown is not safe.
 */
const gapEventSql = (e: string, coveredMs: string): string =>
  `(${e}.kind = 'sideband_gap' AND ${e}.reason IS DISTINCT FROM 'declared_after_call_finished'
    AND (${e}.reason IN ('unmonitored', 'unmonitored_ended', 'unmonitored_end_failed')
         OR COALESCE(${jsonNumberSql(e, 'gap_ms')}, ${jsonNumberSql(e, 'away_ms')}, 0) > ${coveredMs})
    OR ${e}.kind = 'monitoring_state_unknown' AND ${e}.reason IN ('unmonitored_ended', 'unmonitored_end_failed'))`;

/**
 * What these sessions still owe, or never delivered: the facts the typed
 * hand-off decides on. THROWS when it cannot be read (the caller decides what
 * unknown means), except when migration 154 is not applied: then nothing was
 * ever recorded and the answer is `null`.
 */
export async function getSteerDebt(
  sessionIds: string[],
  /** The call being handed off (the newest, last in the chain): whose gaps count. */
  callId: string = sessionIds[sessionIds.length - 1] ?? '',
): Promise<SteerDebt | null> {
  if (sessionIds.length === 0) return { owed: 0, neverInjected: 0, unmonitoredGap: false, gapOnRecord: false };
  if (knownMissing()) return null;
  try {
    const result = await pool.query<{
      owed: string | number;
      never: string | number;
      gap: boolean | null;
      any_gap: boolean | null;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM owed_safety_steers o
           WHERE o.session_id = ANY($1::text[]) AND o.state = 'owed') AS owed,
         (SELECT COUNT(*) FROM owed_safety_steers o
           WHERE o.session_id = ANY($1::text[]) AND o.state = 'dropped'
             AND o.outcome_reason IN ('call_ended', 'expired')) AS never,
         EXISTS (SELECT 1 FROM sideband_watch w
                  WHERE w.session_id = ANY($1::text[]) AND w.unmonitored_gap_ms IS NOT NULL
                    AND (w.unmonitored_basis IN ('risk_on_record', 'steer_owed')
                         OR (w.session_id = $3::text AND w.unmonitored_basis IS DISTINCT FROM 'state_unknown'))) AS gap,
         (EXISTS (SELECT 1 FROM sideband_watch w
                   WHERE w.session_id = $3::text
                     AND GREATEST(w.unmonitored_gap_ms, w.last_gap_ms, 0) > $2::int)
          OR EXISTS (SELECT 1 FROM session_integrity_events e
                      WHERE e.session_id = $3::text AND ${gapEventSql('e', '$2::int')})) AS any_gap`,
      [sessionIds, GAP_REPLAY_COVERED_MS, callId],
    );
    const row = result.rows[0];
    return {
      owed: Number(row?.owed ?? 0),
      neverInjected: Number(row?.never ?? 0),
      unmonitoredGap: row?.gap === true,
      gapOnRecord: row?.gap === true || row?.any_gap === true,
    };
  } catch (err) {
    if (isHarnessStateMissing(err)) {
      logHarnessStateMissing('the steer debt of a hand-off', err);
      return null;
    }
    throw err;
  }
}

/** What `getSteerDebtSince` answers. */
export interface SteerDebtSince {
  /** A risk steer or the safety protocol is a debt here, still owed or
   *  injected late: asked for, so a resumed pass does not ask a second time. */
  steer: boolean;
  /** The same for the ladder requirement. */
  ladder: boolean;
  /** The SAFETY PROTOCOL debt was injected (it reached the model). */
  protocolInjected: boolean;
  /** The safety protocol is still owed: asked for and NOT delivered. */
  protocolOwed: boolean;
  /** The safety protocol debt was closed without ever reaching the model
   *  (the call ended, or it expired). */
  protocolNeverInjected: boolean;
  /** Set when migration 154 is not applied: no debt can be stored here, so
   *  "nothing owed" says nothing about what this process may hold. */
  storeMissing?: true;
}

const NO_STEER_DEBT: SteerDebtSince = {
  steer: false,
  ladder: false,
  protocolInjected: false,
  protocolOwed: false,
  protocolNeverInjected: false,
};

/**
 * Is a monitoring gap longer than the vendor's replay on record, in these
 * sessions or (with a participant) in any of their sessions since `since`?
 * The reach of db/unknownTurns.queries hasFlooredUnknownTurn, whose answer
 * this joins (services/unknownTurnFloor hasUnresolvedUnknownTurn, only with
 * sideband_gap_enforcement on): what was said in a gap was never transcribed
 * or scored, and nothing can score it later, so the session holds speech of
 * unknown risk. Read from the `sideband_gap` integrity events (gapEventSql:
 * declared, or measured longer than the replay) and from the
 * watch rows (written in the statement that declares or finds a gap, so a
 * lost event does not hide it). Migration 154 not applied: the events alone.
 * THROWS on any other failed read (the caller reads that as unknown).
 */
export async function hasMonitoringGapOnRecord(
  sessionIds: string[],
  userId: number | null,
  since: Date | null,
): Promise<boolean> {
  const events = await pool.query(
    `SELECT 1
       FROM session_integrity_events e
       JOIN therapy_sessions ts ON ts.session_id = e.session_id
      WHERE ${gapEventSql('e', '$4::int')}
        AND (e.session_id = ANY($1::text[])
             OR ($2::int IS NOT NULL AND $3::timestamptz IS NOT NULL
                 AND ts.user_id = $2::int AND e.occurred_at >= $3::timestamptz))
      LIMIT 1`,
    [sessionIds, userId, since, GAP_REPLAY_COVERED_MS],
  );
  if (events.rows.length > 0) return true;
  if (knownMissing()) return false;
  try {
    const watch = await pool.query(
      `SELECT 1
         FROM sideband_watch w
         JOIN therapy_sessions ts ON ts.session_id = w.session_id
        WHERE (w.unmonitored_gap_ms IS NOT NULL OR COALESCE(w.last_gap_ms, 0) > $4::int)
          AND (w.session_id = ANY($1::text[])
               OR ($2::int IS NOT NULL AND $3::timestamptz IS NOT NULL
                   AND ts.user_id = $2::int AND w.seen_at >= $3::timestamptz))
        LIMIT 1`,
      [sessionIds, userId, since, GAP_REPLAY_COVERED_MS],
    );
    return watch.rows.length > 0;
  } catch (err) {
    if (!isHarnessStateMissing(err)) throw err;
    logHarnessStateMissing('the monitoring gaps of a session', err);
    return false;
  }
}

/**
 * For the response record of a turn (db/unknownTurns.queries
 * getResponseRecord): what became of the steers, and of the ladder
 * requirement, that were asked for since `since` and are delivery debts here.
 *
 * `steer` / `ladder`: a debt still owed or injected late. It was ASKED FOR,
 * so a resumed pass must not ask for a second copy; it says nothing about
 * delivery. A debt that was dropped (never injected, or superseded by a
 * steer that has its own row) does not count.
 *
 * The safety protocol of a HIGH turn is answered by state, because "asked
 * for" is not "delivered" (audit row 16): `protocolInjected` only when the
 * debt reached the model, `protocolOwed` while it has not, and
 * `protocolNeverInjected` when it was closed without reaching it. A medium
 * `risk_steering` debt is never any of the three.
 *
 * Migration 154 not applied: nothing is owed on record (all false, and
 * `storeMissing`).
 * THROWS on any other failed read, as the response record does.
 */
export async function getSteerDebtSince(sessionId: string, since: Date): Promise<SteerDebtSince> {
  if (knownMissing()) return { ...NO_STEER_DEBT, storeMissing: true };
  try {
    const result = await pool.query<{
      steer: boolean | null;
      ladder: boolean | null;
      protocol_injected: boolean | null;
      protocol_owed: boolean | null;
      protocol_never: boolean | null;
    }>(
      `SELECT bool_or(o.kind IN ('safety_protocol', 'risk_steering') AND o.state IN ('owed', 'injected')) AS steer,
              bool_or(o.kind = 'risk_check_required' AND o.state IN ('owed', 'injected')) AS ladder,
              bool_or(o.kind = 'safety_protocol' AND o.state = 'injected') AS protocol_injected,
              bool_or(o.kind = 'safety_protocol' AND o.state = 'owed') AS protocol_owed,
              bool_or(o.kind = 'safety_protocol' AND o.state = 'dropped'
                      AND o.outcome_reason IN ('call_ended', 'expired')) AS protocol_never
         FROM owed_safety_steers o
        WHERE o.session_id = $1 AND o.requested_at >= $2::timestamptz`,
      [sessionId, since],
    );
    const row = result.rows[0];
    return {
      steer: row?.steer === true,
      ladder: row?.ladder === true,
      protocolInjected: row?.protocol_injected === true,
      protocolOwed: row?.protocol_owed === true,
      protocolNeverInjected: row?.protocol_never === true,
    };
  } catch (err) {
    if (!isHarnessStateMissing(err)) throw err;
    logHarnessStateMissing('the steer debts of a turn', err);
    return { ...NO_STEER_DEBT, storeMissing: true };
  }
}

// ---------------------------------------------------------------------------
// Sideband watch
// ---------------------------------------------------------------------------

/** Medium or high risk on record for the session (the flag, or a scored turn). */
const riskOnRecordSql = (ts: string): string =>
  `((${ts}.crisis_flagged IS TRUE AND ${ts}.crisis_severity IN ('medium', 'high'))
                 OR EXISTS (SELECT 1 FROM risk_score_history r
                             WHERE r.session_id = ${ts}.session_id AND r.severity IN ('medium', 'high')))`;

export interface RecoveredGap {
  session_id: string;
  gap_ms: number;
  /** What the gap was declared on; 'no_risk' is a gap that was recorded only
   *  (no risk on record, no steer owed): staff were never alerted to it.
   *  'state_unknown': recorded only, and until this beat it was not known
   *  whether the call was still running. It was. */
  basis: string | null;
}

/**
 * Heartbeat: these sessions have an open monitoring connection in this app
 * instance right now. Returns the sessions this beat brought back from a
 * declared gap. Null: could not be written. Never throws.
 *
 * `attach: true` is the beat of a sideband that has just OPENED: it also
 * re-opens a row marked closed (a call that is attached is live). The
 * periodic beat never does: a tick that read its list of sockets a moment
 * before a call finished must not bring the finished call back.
 *
 * Only voice sessions get a row; demo, sandbox and red-team sessions never.
 */
export async function beatSidebandWatch(
  sessionIds: string[],
  seenBy: string,
  opts: { attach?: boolean } = {},
): Promise<RecoveredGap[] | null> {
  if (sessionIds.length === 0) return [];
  if (knownMissing()) return null;
  const attach = opts.attach === true;
  try {
    const recovered = await pool.query<{ session_id: string; gap_ms: number | string; basis: string | null }>(
      `UPDATE sideband_watch w
          SET recovered_at = now(),
              last_gap_ms = EXTRACT(EPOCH FROM (now() - w.seen_at)) * 1000,
              unmonitored_at = NULL,
              unmonitored_basis = CASE WHEN old.basis = 'state_unknown' THEN 'undeclared' ELSE old.basis END
         FROM (SELECT s.session_id, s.unmonitored_basis AS basis FROM sideband_watch s
                WHERE s.session_id = ANY($1::text[]) AND s.unmonitored_at IS NOT NULL
                  AND (s.closed_at IS NULL OR $2::boolean)
                  FOR UPDATE) old
        WHERE w.session_id = old.session_id
        RETURNING w.session_id, w.last_gap_ms AS gap_ms, old.basis AS basis`,
      [sessionIds, attach],
    );
    const beaten = await pool.query<{ session_id: string }>(
      `INSERT INTO sideband_watch (session_id, seen_at, seen_by)
       SELECT ts.session_id, now(), $2 FROM therapy_sessions ts
        WHERE ts.session_id = ANY($1::text[]) AND ts.session_type = 'realtime'
          AND NOT ${notParticipantSql('ts')}
       ON CONFLICT (session_id) DO UPDATE SET
         seen_at = CASE WHEN sideband_watch.closed_at IS NULL OR $3::boolean THEN now() ELSE sideband_watch.seen_at END,
         seen_by = CASE WHEN sideband_watch.closed_at IS NULL OR $3::boolean
                        THEN EXCLUDED.seen_by ELSE sideband_watch.seen_by END,
         closed_at = CASE WHEN $3::boolean THEN NULL ELSE sideband_watch.closed_at END,
         -- With no closed_at this is the "state not known" mark
         -- (markCallStateUnknown): a beat answers it.
         closed_reason = CASE WHEN $3::boolean OR sideband_watch.closed_at IS NULL
                              THEN NULL ELSE sideband_watch.closed_reason END
       RETURNING session_id`,
      [sessionIds, seenBy.slice(0, 80), attach],
    );
    // Only a participant's session gets a row.
    for (const r of beaten?.rows ?? []) keepParticipation(r.session_id, 'participant');
    return recovered.rows.map((r) => ({ session_id: r.session_id, gap_ms: Number(r.gap_ms), basis: r.basis ?? null }));
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the sideband heartbeat', err);
    else console.error('[harness-state] could not write the sideband heartbeat:', err);
    return null;
  }
}

/** A gap declaration this close found to be false: the call had finished before it was made. */
export interface CorrectedDeclaration {
  /** The length the declaration recorded; null when it was not on the event. */
  gapMs: number | null;
  /** The session was ended as unmonitored on that declaration. */
  enforced: boolean;
  declaredAt: Date;
  /** The declaration was a recorded-only gap on a session with no risk on
   *  record: staff were never told of it, so they are not sent a correction. */
  recordedOnly: boolean;
}

export interface SidebandCloseResult {
  /**
   *   written         the row says the call is finished
   *   not_applicable  nothing to write: not a participant's voice session
   *   missing         migration 154 is not applied
   *   failed          the write (or the correction below) did not land: retry
   */
  outcome: 'written' | 'not_applicable' | 'missing' | 'failed';
  corrected: CorrectedDeclaration[];
}

/**
 * The server saw this session's vendor call FINISH (the vendor's
 * session.closed, or the server ending the call), `finishedMsAgo` ago: the
 * row is closed as of that moment and never judged, an open declaration on
 * it is resolved, and no steer is owed to it from now on. A call that
 * finished before its first heartbeat gets a closed row, so "the call is
 * over" is on record for every instance.
 *
 * With `correct` (a write that is landing LATE: an earlier attempt failed),
 * a gap that another instance declared in the meantime, after the call had
 * finished, was never a monitoring gap: its integrity event is kept and
 * re-labelled `declared_after_call_finished` (which no longer sets the
 * session's sideband_gap flag, migration 154) with when and why, and it is
 * returned so staff can be told. Idempotent: a retry corrects nothing twice.
 * Never throws.
 */
export async function closeSidebandWatch(
  sessionId: string,
  reason: string,
  opts: { finishedMsAgo?: number; correct?: boolean } = {},
): Promise<SidebandCloseResult> {
  if (knownMissing()) return { outcome: 'missing', corrected: [] };
  const agoSeconds = Math.max(0, (opts.finishedMsAgo ?? 0) / 1000);
  try {
    const result = await pool.query(
      `INSERT INTO sideband_watch (session_id, seen_at, closed_at, closed_reason)
       SELECT ts.session_id, now(), now() - make_interval(secs => $3::double precision), $2 FROM therapy_sessions ts
        WHERE ts.session_id = $1 AND ts.session_type = 'realtime' AND NOT ${notParticipantSql('ts')}
       ON CONFLICT (session_id) DO UPDATE SET
         closed_at = LEAST(COALESCE(sideband_watch.closed_at, EXCLUDED.closed_at), EXCLUDED.closed_at),
         closed_reason = CASE WHEN sideband_watch.closed_at IS NULL OR EXCLUDED.closed_at < sideband_watch.closed_at
                              THEN EXCLUDED.closed_reason ELSE sideband_watch.closed_reason END,
         unmonitored_at = NULL,
         enforce_pending = FALSE`,
      [sessionId, reason.slice(0, 24), agoSeconds],
    );
    if ((result.rowCount ?? 0) === 0) return { outcome: 'not_applicable', corrected: [] };
    if (!opts.correct) return { outcome: 'written', corrected: [] };
    const corrected = await pool.query<{
      detail: Record<string, unknown> | null;
      occurred_at: Date;
      was_ended: boolean | null;
    }>(
      `UPDATE session_integrity_events e
          SET reason = 'declared_after_call_finished',
              detail = e.detail || jsonb_build_object(
                'corrected', 'call_had_finished',
                'corrected_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                'call_finished_ms_before_declared',
                  round(EXTRACT(EPOCH FROM (e.occurred_at - (now() - make_interval(secs => $2::double precision)))) * 1000),
                'call_finished_reason', $3::text)
        WHERE e.session_id = $1::text
          AND ((e.kind = 'sideband_gap' AND e.reason IN ('unmonitored', 'unmonitored_no_risk'))
               OR (e.kind = 'monitoring_state_unknown' AND e.reason = 'socket_closed_no_word'))
          AND e.occurred_at >= now() - make_interval(secs => $2::double precision)
        RETURNING e.detail, e.occurred_at,
                  EXISTS (SELECT 1 FROM session_integrity_events x
                           WHERE x.session_id = e.session_id AND x.kind = 'sideband_gap'
                             AND (x.reason = 'unmonitored_ended' OR x.detail->>'was' = 'unmonitored_ended')
                             AND x.occurred_at >= e.occurred_at) AS was_ended`,
      [sessionId, agoSeconds, reason.slice(0, 24)],
    );
    // The row no longer says a gap was declared (what a typed hand-off
    // reads, getSteerDebt): the declaration it recorded was the false one.
    if (corrected.rows.length > 0) {
      // What became of the ending of that false declaration is kept, under
      // the corrected reason (`detail.was` says what it recorded): it is the
      // record of an ending, not of a monitoring gap, and must not keep the
      // session's gap flag set.
      await pool.query(
        `UPDATE session_integrity_events e
            SET detail = e.detail || jsonb_build_object('was', e.reason, 'corrected', 'call_had_finished'),
                reason = 'declared_after_call_finished'
          WHERE e.session_id = $1::text AND e.kind IN ('sideband_gap', 'monitoring_state_unknown')
            AND e.reason IN ('unmonitored_ended', 'unmonitored_end_failed', 'unmonitored_already_ended',
                             'monitoring_back')
            AND e.occurred_at >= now() - make_interval(secs => $2::double precision)`,
        [sessionId, agoSeconds],
      );
      await pool.query(
        `UPDATE sideband_watch
            SET unmonitored_gap_ms = NULL, unmonitored_basis = NULL, enforced = NULL
          WHERE session_id = $1 AND closed_at IS NOT NULL AND unmonitored_at IS NULL`,
        [sessionId],
      );
    }
    return {
      outcome: 'written',
      corrected: corrected.rows.map((r) => ({
        gapMs: typeof r.detail?.gap_ms === 'number' ? r.detail.gap_ms : null,
        // The ending is recorded once it has happened (`unmonitored_ended`);
        // `enforced` on the declaration itself is what older rows carry.
        enforced: r.detail?.enforced === true || r.was_ended === true,
        declaredAt: r.occurred_at,
        recordedOnly: r.detail?.basis === 'no_risk' || r.detail?.basis === 'state_unknown',
      })),
    };
  } catch (err) {
    if (isHarnessStateMissing(err)) {
      logHarnessStateMissing('the end of a voice call', err);
      return { outcome: 'missing', corrected: [] };
    }
    console.error(
      `[harness-state] could not mark the call of ${sessionId.substring(0, 12)}... as finished ` +
        '(it is retried; until it lands another instance may judge it as a gap):',
      err,
    );
    return { outcome: 'failed', corrected: [] };
  }
}

/**
 * Why the server recorded this session's vendor call as finished
 * (sideband_watch.closed_reason; `vendor_content_close` is the vendor's own
 * close with reason `content`). Null: no finish is on record. 'unreadable':
 * the read failed or migration 154 is not applied, which is NOT "no finish".
 * Never throws.
 */
export async function getSidebandCloseReason(sessionId: string): Promise<string | null | 'unreadable'> {
  if (knownMissing()) return 'unreadable';
  try {
    const result = await pool.query<{ closed_reason: string | null }>(
      `SELECT closed_reason FROM sideband_watch WHERE session_id = $1 AND closed_at IS NOT NULL`,
      [sessionId],
    );
    return result.rows[0]?.closed_reason ?? null;
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the finish of a voice call', err);
    else
      console.error(`[harness-state] could not read how the call of ${sessionId.substring(0, 12)}... finished:`, err);
    return 'unreadable';
  }
}

/** sideband_watch.closed_reason with NO closed_at: the monitoring socket closed
 *  normally and the vendor never said the call had ended. */
export const CALL_STATE_UNKNOWN = 'state_unknown';

/**
 * This session's monitoring socket closed normally (1000) with no
 * session.closed: whether the call is still running is not known. Marked on
 * the watch row so that whichever instance judges the gap records it as
 * "state unknown" and not as a monitoring gap. The next beat, or a finish
 * that is seen after all, takes the mark away. False: not written (retry).
 * Never throws.
 */
export async function markCallStateUnknown(sessionId: string): Promise<boolean> {
  if (knownMissing()) return true;
  try {
    await pool.query(`UPDATE sideband_watch SET closed_reason = $2 WHERE session_id = $1 AND closed_at IS NULL`, [
      sessionId,
      CALL_STATE_UNKNOWN,
    ]);
    return true;
  } catch (err) {
    if (isHarnessStateMissing(err)) {
      logHarnessStateMissing('a call whose state is not known', err);
      return true;
    }
    console.error(
      `[harness-state] could not mark the call of ${sessionId.substring(0, 12)}... as "state unknown" (retried):`,
      err,
    );
    return false;
  }
}

/**
 * The record of such a gap: kind `monitoring_state_unknown` (migration 159),
 * which the session_integrity_flags view does not read. Without migration 159
 * the kind is refused: then nothing is written, never a `sideband_gap` event
 * in its place, because that would set a research flag on a guess. True when
 * written. Never throws.
 */
export async function insertStateUnknownEvent(
  sessionId: string,
  detail: Record<string, string | number | boolean | null>,
  reason: string = 'socket_closed_no_word',
): Promise<boolean> {
  try {
    await pool.query(
      `INSERT INTO session_integrity_events (session_id, kind, reason, detail)
       VALUES ($1::text, 'monitoring_state_unknown', $3::text, $2::jsonb)`,
      [sessionId, JSON.stringify(detail), reason],
    );
    return true;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === '23514') {
      console.warn(
        `[harness-state] the unknown call state of ${sessionId.substring(0, 12)}... (${reason}) is not in the event record: ` +
          'migration 159 is not applied on this database.',
      );
      return false;
    }
    noteSafetyWriteLost('integrity_event');
    console.error(`[integrity] FAILED to record the unknown call state of ${sessionId.substring(0, 12)}...:`, err);
    return false;
  }
}

/** closeSidebandWatch for a call that finished just now: true when the row says so. Never throws. */
export async function markSidebandWatchClosed(sessionId: string, reason: string): Promise<boolean> {
  return (await closeSidebandWatch(sessionId, reason)).outcome === 'written';
}

/** A claim to re-attach runs out after this: its holder has attached (and
 *  beats), or it is gone. */
const REATTACH_CLAIM_S = 30;
/** seen_by of a row under such a claim: `reattach:<when>:<instance>`. */
const REATTACH_CLAIM = 'reattach:';

/** What a re-attach needs to know of a session (sidebandManager reattachActiveSessions). */
export interface ReattachRow {
  session_id: string;
  openai_live_session_id: string;
  ai_model: string | null;
  live_backend_model: string | null;
  recovery?: boolean | null;
  /** Age of the last heartbeat. Only on a claimed row. */
  gap_ms?: number;
}

// A recovery session's only durable marker is the crisis_events row
// markSessionCrisisContinuation writes (risk factor recovery_continuation).
// Without it a re-attached recovery session would be treated as
// responses-delegated and send updates the Live API rejects.
export const REATTACH_COLUMNS_SQL = `ts.session_id, ts.openai_live_session_id, sc.ai_model, sc.live_backend_model,
              EXISTS (
                SELECT 1 FROM crisis_events ce
                 WHERE ce.session_id = ts.session_id
                   AND ce.risk_factors @> '["recovery_continuation"]'::jsonb
              ) AS recovery`;

/**
 * Take the live voice calls no instance has beaten for in `staleMs`, to
 * attach to them. One instance gets a call: the claim is written on the watch
 * row and holds for REATTACH_CLAIM_S. It leaves `seen_at` alone, so the gap
 * keeps its length until an attach ends it. Never a session that is over, a
 * call that was seen to finish or whose state is not known, a typed chat or a
 * Grok call (neither is ever beaten for), or one in `skip`. Empty when
 * migration 154 is not applied; throws when the database cannot be asked.
 */
export async function claimStaleSidebands(
  instance: string,
  opts: { staleMs: number; skip: string[] },
): Promise<ReattachRow[]> {
  if (knownMissing()) return [];
  try {
    const result = await pool.query<ReattachRow & { gap_ms: number | string }>(
      `WITH stale AS (
         SELECT w.session_id FROM sideband_watch w
           JOIN therapy_sessions ts ON ts.session_id = w.session_id
          WHERE w.seen_at < now() - make_interval(secs => $1::double precision / 1000)
            AND w.seen_at > now() - make_interval(secs => ${GAP_MAX_AGE_SECONDS})
            AND w.closed_at IS NULL
            AND w.closed_reason IS DISTINCT FROM '${CALL_STATE_UNKNOWN}'
            AND w.seen_by IS NOT NULL
            AND CASE WHEN w.seen_by LIKE '${REATTACH_CLAIM}%'
                     THEN split_part(w.seen_by, ':', 2)::bigint < EXTRACT(EPOCH FROM now()) - ${REATTACH_CLAIM_S}
                     ELSE true END
            AND ts.status = 'active' AND ts.session_type = 'realtime'
            AND ts.openai_live_session_id IS NOT NULL
            AND ts.created_at > now() - INTERVAL '2 hours'
            AND NOT (w.session_id = ANY($2::text[]))
          ORDER BY w.seen_at LIMIT 20
            FOR UPDATE OF w SKIP LOCKED
       ), claimed AS (
         UPDATE sideband_watch w
            SET seen_by = left('${REATTACH_CLAIM}' || floor(EXTRACT(EPOCH FROM now()))::bigint || ':' || $3, 80)
           FROM stale WHERE w.session_id = stale.session_id
         RETURNING w.session_id, EXTRACT(EPOCH FROM (now() - w.seen_at)) * 1000 AS gap_ms
       )
       SELECT ${REATTACH_COLUMNS_SQL}, c.gap_ms
         FROM claimed c
         JOIN therapy_sessions ts ON ts.session_id = c.session_id
         LEFT JOIN session_configurations sc ON sc.session_id = ts.session_id`,
      [opts.staleMs, opts.skip, instance],
    );
    return result.rows.map((r) => ({ ...r, gap_ms: Math.round(Number(r.gap_ms)) }));
  } catch (err) {
    if (!isHarnessStateMissing(err)) throw err;
    logHarnessStateMissing('the look for calls nobody monitors', err);
    return [];
  }
}

/** Of these sessions, the ones another instance has beaten for since this one last did. Throws. */
export async function beatenByAnother(sessionIds: string[], instance: string): Promise<string[]> {
  const result = await pool.query<{ session_id: string }>(
    `SELECT session_id FROM sideband_watch
      WHERE session_id = ANY($1::text[]) AND seen_by <> $2 AND seen_by NOT LIKE '${REATTACH_CLAIM}%'
        AND seen_at > now() - make_interval(secs => 15)`,
    [sessionIds, instance.slice(0, 80)],
  );
  return result.rows.map((r) => r.session_id);
}

export interface AttachGap {
  session_id: string;
  gap_ms: number;
  /** The gap met the declare rule while it was open (it was simply never judged in time). */
  risk_on_record: boolean;
  steer_owed: boolean;
}

/**
 * A sideband has just OPENED for these sessions. Before the attach beat
 * overwrites `seen_at`: a row that nobody had beaten for longer than
 * `afterSeconds`, that was not declared and whose call was not seen to
 * finish, is a gap nobody recorded (every instance was down, or the one left
 * had not judged it yet). Its length is taken here, in the same statement
 * that marks the row seen, so no instance declares it a moment later. Null:
 * could not be read (the gap is then not recorded). Never throws.
 */
export async function takeAttachGaps(
  sessionIds: string[],
  seenBy: string,
  afterSeconds: number,
): Promise<AttachGap[] | null> {
  if (sessionIds.length === 0) return [];
  if (knownMissing()) return null;
  try {
    const result = await pool.query<{
      session_id: string;
      gap_ms: number | string;
      risk_on_record: boolean;
      steer_owed: boolean;
    }>(
      `UPDATE sideband_watch w
          SET seen_at = now(), seen_by = $4, recovered_at = now(), last_gap_ms = old.gap_ms,
              -- The field a typed hand-off reads (getSteerDebt): a gap nobody
              -- declared is a gap all the same, not "no gap".
              unmonitored_gap_ms = old.gap_ms,
              -- An earlier gap declared on risk keeps saying so.
              unmonitored_basis = CASE WHEN w.unmonitored_basis IN ('risk_on_record', 'steer_owed')
                                       THEN w.unmonitored_basis ELSE 'undeclared' END
         FROM (SELECT s.session_id, s.seen_at AS was_seen_at,
                      EXTRACT(EPOCH FROM (now() - s.seen_at)) * 1000 AS gap_ms,
                      ${riskOnRecordSql('ts')} AS risk_on_record,
                      EXISTS (SELECT 1 FROM owed_safety_steers o
                               WHERE o.session_id = s.session_id
                                 AND (o.state = 'owed' OR o.resolved_at > s.seen_at)) AS steer_owed
                 FROM sideband_watch s
                 JOIN therapy_sessions ts ON ts.session_id = s.session_id
                WHERE s.session_id = ANY($1::text[])
                  AND s.closed_at IS NULL
                  AND s.unmonitored_at IS NULL
                  AND s.seen_at < now() - make_interval(secs => $2::double precision)
                  AND s.seen_at > now() - make_interval(secs => $3::double precision)
                  FOR UPDATE OF s) old
        WHERE w.session_id = old.session_id
        RETURNING w.session_id, old.gap_ms, old.risk_on_record, old.steer_owed`,
      [sessionIds, afterSeconds, GAP_MAX_AGE_SECONDS, seenBy.slice(0, 80)],
    );
    // A shorter gap: no event, but its measured length is kept, because what
    // was said in it past the vendor's replay was missed. The last beat can
    // be one interval older than the last moment somebody was attached, so
    // the length kept is what is certain: the age of the beat less one
    // interval. A blue-green deploy (the old container beats until the new
    // one is attached) leaves nothing here.
    await pool.query(
      `UPDATE sideband_watch
          SET last_gap_ms = EXTRACT(EPOCH FROM (now() - seen_at)) * 1000 - $3::int
        WHERE session_id = ANY($1::text[]) AND closed_at IS NULL AND unmonitored_at IS NULL
          AND seen_at < now() - make_interval(secs => ($2::int + $3::int) / 1000.0)
          AND seen_at > now() - make_interval(secs => $4::double precision)`,
      [sessionIds, GAP_REPLAY_COVERED_MS, HEARTBEAT_INTERVAL_MS, GAP_MAX_AGE_SECONDS],
    );
    return result.rows.map((r) => ({
      session_id: r.session_id,
      gap_ms: Number(r.gap_ms),
      risk_on_record: r.risk_on_record === true,
      steer_owed: r.steer_owed === true,
    }));
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the gap before a sideband attach', err);
    else console.error('[harness-state] could not read the gap before a sideband attach (it is not recorded):', err);
    return null;
  }
}

/** A heartbeat older than this is not a gap any more: the session is an
 *  abandoned row (sidebands are only ever re-attached within 2 hours). */
export const GAP_MAX_AGE_SECONDS = 2 * 60 * 60;

export interface GapCandidate {
  session_id: string;
  gap_ms: number;
  /** Medium or high risk on record (the flag, or a scored turn). */
  risk_on_record: boolean;
  steer_owed: boolean;
  /** Calm gaps only: the socket closed normally with no word from the vendor
   *  that the call ended (markCallStateUnknown). */
  state_unknown?: boolean;
}

/**
 * Active voice sessions whose monitoring connection nobody has held for
 * longer than `afterSeconds`, that hold risk or an owed steer, and that have
 * not been declared unmonitored yet. Only sessions that had a heartbeat: one
 * whose sideband never attached is failed closed where it always was
 * (sidebandManager failClosedUnmonitored). NEVER a call the server saw finish
 * (closed_at: the participant closed the tab, the call ended normally, the
 * vendor cut it), whatever the therapy session's status still says; never a
 * demo, sandbox or red-team session; never a heartbeat older than
 * GAP_MAX_AGE_SECONDS. Null: unreadable. Never throws.
 */
export async function getGapCandidates(afterSeconds: number): Promise<GapCandidate[] | null> {
  if (knownMissing()) return null;
  try {
    const result = await pool.query<{
      session_id: string;
      gap_ms: number | string;
      risk_on_record: boolean;
      steer_owed: boolean;
    }>(
      `SELECT * FROM (
         SELECT w.session_id,
                EXTRACT(EPOCH FROM (now() - w.seen_at)) * 1000 AS gap_ms,
                ${riskOnRecordSql('ts')} AS risk_on_record,
                EXISTS (SELECT 1 FROM owed_safety_steers o
                         WHERE o.session_id = ts.session_id AND o.state = 'owed') AS steer_owed
           FROM sideband_watch w
           JOIN therapy_sessions ts ON ts.session_id = w.session_id
          WHERE ts.status = 'active'
            AND ts.session_type = 'realtime'
            AND w.closed_at IS NULL
            -- Not declared yet, or recorded only as a gap on a calm session
            -- (claimUnmonitored basis 'no_risk' or 'state_unknown') that has
            -- risk on record or a steer owed by now.
            AND (w.unmonitored_at IS NULL OR w.unmonitored_basis IN ('no_risk', 'state_unknown'))
            AND w.seen_at < now() - make_interval(secs => $1::double precision)
            AND w.seen_at > now() - make_interval(secs => $2::double precision)
            AND NOT ${notParticipantSql('ts')}
       ) c
       WHERE c.risk_on_record OR c.steer_owed
       ORDER BY c.gap_ms DESC
       LIMIT 100`,
      [afterSeconds, GAP_MAX_AGE_SECONDS],
    );
    return result.rows.map((r) => ({
      session_id: r.session_id,
      gap_ms: Number(r.gap_ms),
      risk_on_record: r.risk_on_record === true,
      steer_owed: r.steer_owed === true,
    }));
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the sideband gap watch', err);
    else console.error('[harness-state] could not read the sideband gap candidates:', err);
    return null;
  }
}

/**
 * Active voice sessions whose monitoring connection nobody has held for
 * longer than `afterSeconds` and that hold NO risk on record and no owed
 * steer: getGapCandidates leaves them out, so their gap used to be invisible
 * (audit 484 recount 3, row 18 residual 3). They are recorded (claimUnmonitored
 * with basis 'no_risk'), never alerted on, never ended, never paged. The
 * other conditions are those of getGapCandidates. Null: unreadable. Never
 * throws.
 */
export async function getCalmGapCandidates(afterSeconds: number): Promise<GapCandidate[] | null> {
  if (knownMissing()) return null;
  try {
    const result = await pool.query<{ session_id: string; gap_ms: number | string; state_unknown: boolean | null }>(
      `SELECT * FROM (
         SELECT w.session_id, w.closed_reason IS NOT DISTINCT FROM '${CALL_STATE_UNKNOWN}' AS state_unknown,
                EXTRACT(EPOCH FROM (now() - w.seen_at)) * 1000 AS gap_ms,
                ${riskOnRecordSql('ts')} AS risk_on_record,
                EXISTS (SELECT 1 FROM owed_safety_steers o
                         WHERE o.session_id = ts.session_id AND o.state = 'owed') AS steer_owed
           FROM sideband_watch w
           JOIN therapy_sessions ts ON ts.session_id = w.session_id
          WHERE ts.status = 'active'
            AND ts.session_type = 'realtime'
            AND w.closed_at IS NULL
            AND w.unmonitored_at IS NULL
            AND w.seen_at < now() - make_interval(secs => $1::double precision)
            AND w.seen_at > now() - make_interval(secs => $2::double precision)
            AND NOT ${notParticipantSql('ts')}
       ) c
       WHERE NOT c.risk_on_record AND NOT c.steer_owed
       ORDER BY c.gap_ms DESC
       LIMIT 100`,
      [afterSeconds, GAP_MAX_AGE_SECONDS],
    );
    return result.rows.map((r) => ({
      session_id: r.session_id,
      gap_ms: Number(r.gap_ms),
      risk_on_record: false,
      steer_owed: false,
      state_unknown: r.state_unknown === true,
    }));
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the sideband gap watch', err);
    else console.error('[harness-state] could not read the gaps on sessions with no risk on record:', err);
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
  /** 'no_risk': recorded only (a gap on a session with no risk on record and
   *  no owed steer). A later claim on risk or an owed steer takes it over.
   *  'state_unknown': the same, and the call may simply have ended. */
  basis: 'risk_on_record' | 'steer_owed' | 'no_risk' | 'state_unknown';
  enforced: boolean;
  /** Enforcement is on and waits for the restart grace (claimEnforcement). */
  enforcePending?: boolean;
}): Promise<{ gapMs: number } | null> {
  if (knownMissing()) return null;
  try {
    const result = await pool.query<{ gap_ms: number | string }>(
      `UPDATE sideband_watch
          SET unmonitored_at = now(),
              unmonitored_gap_ms = EXTRACT(EPOCH FROM (now() - seen_at)) * 1000,
              unmonitored_basis = $3::text,
              enforced = $4,
              enforce_pending = $5,
              recovered_at = NULL
        WHERE session_id = $1
          AND closed_at IS NULL
          AND (unmonitored_at IS NULL OR (unmonitored_basis IN ('no_risk', 'state_unknown')
                                         AND $3::text NOT IN ('no_risk', 'state_unknown')))
          AND seen_at < now() - make_interval(secs => $2::double precision)
        RETURNING unmonitored_gap_ms AS gap_ms`,
      [input.sessionId, input.afterSeconds, input.basis, input.enforced, input.enforcePending === true],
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

/**
 * A failed ending of THIS gap is not to be tried again yet: the backoff every
 * instance shares (db/unmonitoredEnd.queries, migration 159). Read through
 * to_jsonb so that a database without the columns answers "due".
 */
const endingBackoffHoldsSql = (w: string): string =>
  `COALESCE((to_jsonb(${w})->>'end_incident_at')::timestamptz >= ${w}.seen_at
            AND (to_jsonb(${w})->>'end_next_attempt_at')::timestamptz > now(), false)`;

export interface EnforcementPending {
  session_id: string;
  gap_ms: number;
}

/**
 * Declared gaps whose enforcement is waiting for the restart grace
 * (claimUnmonitored enforcePending) and that still stand: the session is
 * active, the call was not seen to finish, and no heartbeat came back. Not
 * one whose failed ending is in its backoff. Null: unreadable. Never throws.
 */
export async function getEnforcementPending(): Promise<EnforcementPending[] | null> {
  if (knownMissing()) return null;
  try {
    const result = await pool.query<{ session_id: string; gap_ms: number | string }>(
      `SELECT w.session_id, EXTRACT(EPOCH FROM (now() - w.seen_at)) * 1000 AS gap_ms
         FROM sideband_watch w
         JOIN therapy_sessions ts ON ts.session_id = w.session_id
        WHERE ts.status = 'active' AND ts.session_type = 'realtime'
          AND w.enforce_pending IS TRUE AND w.unmonitored_at IS NOT NULL AND w.closed_at IS NULL
          AND w.seen_at > now() - make_interval(secs => $1::double precision)
          AND NOT ${endingBackoffHoldsSql('w')}
          AND NOT ${notParticipantSql('ts')}
        ORDER BY w.seen_at ASC
        LIMIT 100`,
      [GAP_MAX_AGE_SECONDS],
    );
    return result.rows.map((r) => ({ session_id: r.session_id, gap_ms: Number(r.gap_ms) }));
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the gaps waiting to be enforced', err);
    else console.error('[harness-state] could not read the gaps waiting to be enforced:', err);
    return null;
  }
}

/**
 * Take the enforcement of a declared gap that was waiting. True for exactly
 * one caller across every app instance, and only if the gap still stands
 * (no heartbeat, the call not seen to finish). Never throws.
 *
 * Taking it does NOT record the session as ended: `enforced` is written by
 * settleEnforcement once the ending has happened, and a failed ending puts
 * the gap back in the queue (audit 484 recount 3, path 5).
 */
export async function claimEnforcement(sessionId: string): Promise<boolean> {
  if (knownMissing()) return false;
  try {
    const result = await pool.query(
      `UPDATE sideband_watch w
          SET enforce_pending = FALSE
        WHERE w.session_id = $1 AND w.enforce_pending IS TRUE AND w.unmonitored_at IS NOT NULL AND w.closed_at IS NULL
          AND NOT ${endingBackoffHoldsSql('w')}`,
      [sessionId],
    );
    return (result.rowCount ?? 0) > 0;
  } catch (err) {
    console.error(
      `[harness-state] could not take the enforcement of the gap on ${sessionId.substring(0, 12)}... (it will be retried):`,
      err,
    );
    return false;
  }
}

/**
 * What became of the ending of a declared gap. `ended`: the row says the
 * session was ended as unmonitored (`enforced`), and only now. Not ended:
 * the gap goes back in the queue (`enforce_pending`), so any app instance
 * tries again, unless monitoring came back or the call was seen to finish in
 * the meantime. True when the row was written. Never throws.
 */
export async function settleEnforcement(sessionId: string, ended: boolean): Promise<boolean> {
  if (knownMissing()) return false;
  try {
    const result = ended
      ? await pool.query(`UPDATE sideband_watch SET enforced = TRUE, enforce_pending = FALSE WHERE session_id = $1`, [
          sessionId,
        ])
      : await pool.query(
          `UPDATE sideband_watch
              SET enforce_pending = TRUE, enforced = FALSE
            WHERE session_id = $1 AND unmonitored_at IS NOT NULL AND closed_at IS NULL`,
          [sessionId],
        );
    return (result.rowCount ?? 0) > 0;
  } catch (err) {
    console.error(
      `[harness-state] could not record what became of ending ${sessionId.substring(0, 12)}... as unmonitored ` +
        `(${ended ? 'it WAS ended; the row does not say so' : 'it was NOT ended and is not queued for another attempt by another instance'}):`,
      err,
    );
    return false;
  }
}

/**
 * Put a declared gap whose ending failed back in the queue every instance
 * reads. 'gap_over': monitoring came back or the call was seen to finish, so
 * nothing is owed. 'failed': NOT stored; the caller still owes the retry.
 * Never throws.
 */
export async function requeueEnforcement(sessionId: string): Promise<'queued' | 'gap_over' | 'failed'> {
  if (knownMissing()) return 'failed';
  try {
    const result = await pool.query(
      `UPDATE sideband_watch
          SET enforce_pending = TRUE, enforced = FALSE
        WHERE session_id = $1 AND unmonitored_at IS NOT NULL AND closed_at IS NULL`,
      [sessionId],
    );
    return (result.rowCount ?? 0) > 0 ? 'queued' : 'gap_over';
  } catch (err) {
    console.error(
      `[harness-state] the failed ending of ${sessionId.substring(0, 12)}... could not be queued for every instance; ` +
        'this one keeps trying:',
      err,
    );
    return 'failed';
  }
}

/**
 * This app instance has started its sideband watch. Also prunes boots older
 * than a day. True when written. Never throws.
 */
export async function recordInstanceBoot(instance: string): Promise<boolean> {
  if (knownMissing()) return false;
  try {
    await pool.query(
      `INSERT INTO app_instance_boots (instance, booted_at) VALUES ($1, now())
       ON CONFLICT (instance) DO UPDATE SET booted_at = now()`,
      [instance.slice(0, 80)],
    );
    await pool.query(`DELETE FROM app_instance_boots WHERE booted_at < now() - interval '1 day'`);
    return true;
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the boot of this app instance', err);
    else console.error('[harness-state] could not record the boot of this app instance (it is retried):', err);
    return false;
  }
}

/**
 * Did any app instance boot within the last `seconds`? Null: unreadable (the
 * caller waits: it is never read as "none"). Never throws.
 */
export async function instanceBootedWithin(seconds: number): Promise<boolean | null> {
  if (knownMissing()) return null;
  try {
    const result = await pool.query<{ recent: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM app_instance_boots
                       WHERE booted_at > now() - make_interval(secs => $1::double precision)) AS recent`,
      [seconds],
    );
    return result.rows[0]?.recent === true;
  } catch (err) {
    if (isHarnessStateMissing(err)) logHarnessStateMissing('the app instance boots', err);
    else console.error('[harness-state] could not read the app instance boots:', err);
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

/**
 * Active sessions that are declared unmonitored right now (the health strip).
 * Not a call the server has since seen finish, and not a heartbeat older than
 * GAP_MAX_AGE_SECONDS: a session nobody ends does not keep the reading
 * degraded for ever. Null: unreadable.
 */
export async function getUnmonitoredNow(): Promise<UnmonitoredNow | null> {
  if (knownMissing()) return null;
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
        WHERE ts.status = 'active' AND w.unmonitored_at IS NOT NULL AND w.closed_at IS NULL
          AND COALESCE(w.unmonitored_basis, '') NOT IN ('no_risk', 'state_unknown')
          AND w.seen_at > now() - make_interval(secs => $1::double precision)`,
      [GAP_MAX_AGE_SECONDS],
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
  /** How many requirements are recorded as delivered to the model. */
  deliveredCount: number;
  firstRequiredAt: Date | null;
}

/**
 * The stored evidence that the pipeline required the ladder in this session:
 * its `risk_steering` rows with trigger risk_check_required
 * (crisisIntervention maybeRequireRiskCheck writes one per requirement). THROWS
 * when it cannot be read.
 */
export async function getLadderRequirementEvidence(sessionId: string): Promise<LadderRequirementEvidence> {
  const result = await pool.query<{
    n: string | number;
    delivered: boolean | null;
    delivered_n: string | number;
    first_at: Date | null;
  }>(
    `SELECT COUNT(*) AS n,
            bool_or(a.action_details->>'delivered' = 'true') AS delivered,
            COUNT(*) FILTER (WHERE a.action_details->>'delivered' = 'true') AS delivered_n,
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
    deliveredCount: Number(row?.delivered_n ?? 0),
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
    noteSafetyWriteLost('integrity_event');
    console.error(
      `[integrity] FAILED to record '${input.kind}' (${input.reason}) for session ` +
        `${input.sessionId.substring(0, 12)}...: the event is lost.`,
      err,
    );
    return false;
  }
}
