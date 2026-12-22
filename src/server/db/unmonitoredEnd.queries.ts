// What has been done about ending an unmonitored voice session, on the row
// every app instance reads (sideband_watch, migration 159; harness PRD row 18,
// review of PR 197). The on-call page is a real person's phone: "this gap was
// paged" must survive a restart and be seen by the other instance.
//
// AN INCIDENT is one monitoring gap. It is opened by the first instance that
// goes to end the session, and it is current until somebody beats for the
// session again: `end_incident_at >= seen_at`. The heartbeat statement does
// not know about these columns; it ends the incident by moving seen_at, so a
// later gap on the same session starts clean whichever instance saw the
// recovery.
//
// Every function answers 'unavailable' (or null, or false) when the row
// cannot be read or written, when migration 159 or 154 is not applied, and
// for a session that has no row by design (a demo, sandbox or red-team
// session). None throws. What the caller then does is in
// services/unmonitoredEnding.service: never more pages than one per trigger,
// and no correction page.
import { pool } from '../config/db.js';
import { harnessStateKnownMissing, logHarnessStateMissing, notParticipantSql } from './harnessState.queries.js';

const MISSING_BACKOFF_MS = 10 * 60 * 1000;
let missingUntil = 0;

/** Test hook. */
export function _resetEndStateMissingForTests(): void {
  missingUntil = 0;
}

const unavailable = (): boolean => harnessStateKnownMissing() || Date.now() < missingUntil;

/** Say once per back-off why the state is not kept. */
function noteFailure(what: string, err: unknown): void {
  const code = (err as { code?: string } | null)?.code;
  if (code === '42P01') {
    logHarnessStateMissing(what, err);
    return;
  }
  if (code === '42703') {
    if (Date.now() < missingUntil) return;
    missingUntil = Date.now() + MISSING_BACKOFF_MS;
    console.error(
      '[harness-state] migration 159 (159_unmonitored_end_state.sql) is not applied on this database: what was done ' +
        'about ending an unmonitored session is kept per server process, and no correction page is sent.',
    );
    return;
  }
  console.error(`[harness-state] ${what}: the database refused:`, err);
}

const currentSql = (w: string): string => `(${w}.end_incident_at IS NOT NULL AND ${w}.end_incident_at >= ${w}.seen_at)`;

/** Open the incident of the current gap unless it is open. A participant's
 *  voice session with no watch row (its beats never landed) gets one. */
async function openIncident(sessionId: string): Promise<void> {
  await pool.query(
    `INSERT INTO sideband_watch (session_id, seen_at, end_incident_at)
     SELECT ts.session_id, now(), now() FROM therapy_sessions ts
      WHERE ts.session_id = $1::text AND ts.session_type = 'realtime' AND NOT ${notParticipantSql('ts')}
     ON CONFLICT (session_id) DO UPDATE SET
       end_incident_at = now(), end_paged_at = NULL, end_page_delivered = NULL, end_correction_at = NULL,
       end_attempts = NULL, end_first_failed_at = NULL, end_next_attempt_at = NULL
     WHERE NOT ${currentSql('sideband_watch')}`,
    [sessionId],
  );
}

export type EndPageClaim =
  /** This caller sends the page. `seenAgoMs`: the age of the last heartbeat (null: there was none). */
  | { claim: 'taken'; seenAgoMs: number | null }
  /** The page of this incident was taken before (`delivered` null: not known). */
  | { claim: 'already'; delivered: boolean | null }
  | { claim: 'unavailable' };

/** Take the one on-call page of this incident: exactly one caller, ever, gets 'taken'. */
export async function claimEndPage(sessionId: string): Promise<EndPageClaim> {
  if (unavailable()) return { claim: 'unavailable' };
  try {
    await openIncident(sessionId);
    const taken = await pool.query<{ seen_ago_ms: number | string | null }>(
      `UPDATE sideband_watch SET end_paged_at = now()
        WHERE session_id = $1 AND end_paged_at IS NULL
        RETURNING CASE WHEN seen_by IS NULL THEN NULL
                       ELSE EXTRACT(EPOCH FROM (now() - seen_at)) * 1000 END AS seen_ago_ms`,
      [sessionId],
    );
    const row = taken.rows[0];
    if (row) return { claim: 'taken', seenAgoMs: row.seen_ago_ms === null ? null : Number(row.seen_ago_ms) };
    const prior = await pool.query<{ end_page_delivered: boolean | null }>(
      `SELECT end_page_delivered FROM sideband_watch WHERE session_id = $1`,
      [sessionId],
    );
    if (!prior.rows[0]) return { claim: 'unavailable' };
    return { claim: 'already', delivered: prior.rows[0].end_page_delivered ?? null };
  } catch (err) {
    noteFailure('the on-call page of an unmonitored session could not be claimed', err);
    return { claim: 'unavailable' };
  }
}

/** The page of this incident was sent (claimed or not) and this is what became of it. */
export async function recordEndPage(sessionId: string, delivered: boolean): Promise<boolean> {
  if (unavailable()) return false;
  try {
    await openIncident(sessionId);
    const result = await pool.query(
      `UPDATE sideband_watch SET end_paged_at = COALESCE(end_paged_at, now()), 
              end_page_delivered = COALESCE(end_page_delivered, false) OR $2::boolean
        WHERE session_id = $1`,
      [sessionId, delivered],
    );
    return (result.rowCount ?? 0) > 0;
  } catch (err) {
    noteFailure('what became of the on-call page of an unmonitored session could not be recorded', err);
    return false;
  }
}

/**
 * Take the one CORRECTION page of this incident. Only when the first page is
 * on record as delivered (there is nothing to correct otherwise), the
 * incident is still open and the session still reads active.
 */
export async function claimEndCorrection(sessionId: string): Promise<boolean> {
  if (unavailable()) return false;
  try {
    const result = await pool.query(
      `UPDATE sideband_watch w SET end_correction_at = now()
        WHERE w.session_id = $1 AND ${currentSql('w')}
          AND w.end_page_delivered IS TRUE AND w.end_correction_at IS NULL
          AND EXISTS (SELECT 1 FROM therapy_sessions ts WHERE ts.session_id = w.session_id AND ts.status = 'active')`,
      [sessionId],
    );
    return (result.rowCount ?? 0) > 0;
  } catch (err) {
    noteFailure('the correction page of an unmonitored session could not be claimed', err);
    return false;
  }
}

export interface EndFailure {
  /** Failed attempts in this incident, every instance together. */
  attempts: number;
  /** Since the first of them. */
  failingForMs: number;
  /** No instance tries again before this. */
  retryInMs: number;
}

/** One attempt to end the session failed: count it and set the backoff every instance keeps. */
export async function recordEndFailure(sessionId: string, baseMs: number, maxMs: number): Promise<EndFailure | null> {
  if (unavailable()) return null;
  try {
    await openIncident(sessionId);
    const result = await pool.query<{ attempts: number; failing_ms: number | string; retry_ms: number | string }>(
      `UPDATE sideband_watch
          SET end_attempts = COALESCE(end_attempts, 0) + 1,
              end_first_failed_at = COALESCE(end_first_failed_at, now()),
              end_next_attempt_at = now() + make_interval(secs =>
                LEAST($3::double precision, $2::double precision * power(2, LEAST(COALESCE(end_attempts, 0), 20))) / 1000)
        WHERE session_id = $1
        RETURNING end_attempts AS attempts,
                  EXTRACT(EPOCH FROM (now() - end_first_failed_at)) * 1000 AS failing_ms,
                  EXTRACT(EPOCH FROM (end_next_attempt_at - now())) * 1000 AS retry_ms`,
      [sessionId, baseMs, maxMs],
    );
    const row = result.rows[0];
    if (!row) return null;
    return { attempts: Number(row.attempts), failingForMs: Number(row.failing_ms), retryInMs: Number(row.retry_ms) };
  } catch (err) {
    noteFailure('a failed ending of an unmonitored session could not be recorded', err);
    return null;
  }
}

export type EndAttemptClaim =
  | { claim: 'go' }
  /** Another instance has the attempt, or the backoff is not over. */
  | { claim: 'wait'; ms: number }
  /** Somebody has beaten for this call since the incident began: it is over. */
  | { claim: 'back' }
  | { claim: 'unavailable' };

/** May this instance RETRY the ending now? Holds the attempt for `leaseMs`. */
export async function claimEndAttempt(sessionId: string, leaseMs: number): Promise<EndAttemptClaim> {
  if (unavailable()) return { claim: 'unavailable' };
  try {
    const taken = await pool.query(
      `UPDATE sideband_watch w SET end_next_attempt_at = now() + make_interval(secs => $2::double precision / 1000)
        WHERE w.session_id = $1 AND ${currentSql('w')}
          AND (w.end_next_attempt_at IS NULL OR w.end_next_attempt_at <= now())`,
      [sessionId, leaseMs],
    );
    if ((taken.rowCount ?? 0) > 0) return { claim: 'go' };
    const row = (
      await pool.query<{ opened: boolean; current: boolean; wait_ms: number | string | null }>(
        `SELECT w.end_incident_at IS NOT NULL AS opened, ${currentSql('w')} AS current,
                EXTRACT(EPOCH FROM (w.end_next_attempt_at - now())) * 1000 AS wait_ms
           FROM sideband_watch w WHERE w.session_id = $1`,
        [sessionId],
      )
    ).rows[0];
    if (!row || !row.opened) return { claim: 'unavailable' };
    if (!row.current) return { claim: 'back' };
    return { claim: 'wait', ms: Math.max(0, Number(row.wait_ms ?? 0)) };
  } catch (err) {
    noteFailure('the retry of an ending could not be claimed', err);
    return { claim: 'unavailable' };
  }
}

/**
 * Where the watch row cannot say whether monitoring is back (no migration, no
 * row): has any instance opened a sideband for this session within the last
 * `withinMs`, and is it still marked connected (therapy_sessions, written by
 * every attach since long before the watch)? False when it cannot be read.
 */
export async function sidebandOpenedWithin(sessionId: string, withinMs: number): Promise<boolean> {
  try {
    const result = await pool.query<{ back: boolean | null }>(
      `SELECT sideband_connected IS TRUE
              AND sideband_connected_at > CURRENT_TIMESTAMP - make_interval(secs => $2::double precision / 1000) AS back
         FROM therapy_sessions WHERE session_id = $1`,
      [sessionId, withinMs],
    );
    return result.rows[0]?.back === true;
  } catch (err) {
    noteFailure('whether a sideband has opened again could not be read', err);
    return false;
  }
}

/**
 * A gap of `gapMs` has just been ended by a heartbeat: what had been done about
 * ending the session in it. (The heartbeat has made the incident stale, so
 * readEndState no longer answers it.) Null: nothing, or not available.
 */
export async function readRecoveredEnding(sessionId: string, gapMs: number): Promise<EndState | null> {
  if (unavailable()) return null;
  try {
    const row = (
      await pool.query<{ attempts: number | null; paged: boolean; delivered: boolean | null }>(
        `SELECT w.end_attempts AS attempts, w.end_paged_at IS NOT NULL AS paged, w.end_page_delivered AS delivered
           FROM sideband_watch w
          WHERE w.session_id = $1
            AND w.end_incident_at >= now() - make_interval(secs => ($2::double precision + 5000) / 1000)`,
        [sessionId, gapMs],
      )
    ).rows[0];
    if (!row) return null;
    return { attempts: Number(row.attempts ?? 0), paged: row.paged === true, delivered: row.delivered === true };
  } catch (err) {
    noteFailure('what was done about ending a session whose monitoring is back could not be read', err);
    return null;
  }
}

export interface EndState {
  attempts: number;
  paged: boolean;
  delivered: boolean;
}

/** What is on record for the current incident (all empty when there is none). Null: not available. */
export async function readEndState(sessionId: string): Promise<EndState | null> {
  if (unavailable()) return null;
  try {
    const row = (
      await pool.query<{ attempts: number | null; paged: boolean; delivered: boolean | null }>(
        `SELECT w.end_attempts AS attempts, w.end_paged_at IS NOT NULL AS paged, w.end_page_delivered AS delivered
           FROM sideband_watch w WHERE w.session_id = $1 AND ${currentSql('w')}`,
        [sessionId],
      )
    ).rows[0];
    return {
      attempts: Number(row?.attempts ?? 0),
      paged: row?.paged === true,
      delivered: row?.delivered === true,
    };
  } catch (err) {
    noteFailure('what was done about ending an unmonitored session could not be read', err);
    return null;
  }
}
