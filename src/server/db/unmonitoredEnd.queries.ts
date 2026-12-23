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
import { INSTANCE } from '../utils/instanceId.js';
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

/** A page claimed this long ago with no answer on record was never sent, or
 *  its sender died: another caller may take it. */
export const END_PAGE_CLAIM_MS = 30_000;

export type EndPageClaim =
  /** This caller sends the page. `seenAgoMs`: the age of the last heartbeat
   *  (null: there was none). `incident` names the gap it is for. */
  | { claim: 'taken'; seenAgoMs: number | null; incident: string }
  /** A channel accepted this incident's page. Never sent again. */
  | { claim: 'delivered' }
  /** No channel accepted it, and this caller is a retry: it does not send again. */
  | { claim: 'refused' }
  /** Somebody else took it a moment ago and has not said what became of it. */
  | { claim: 'sending'; incident: string }
  | { claim: 'unavailable' };

/** What makes a page takeable: nobody took it, its taker never answered, or
 *  (a new trigger, `$2`) every channel refused it. */
const pageTakeableSql = `(end_paged_at IS NULL
            OR (end_page_delivered IS NULL AND end_paged_at <= now() - make_interval(secs => ${END_PAGE_CLAIM_MS / 1000}))
            OR (end_page_delivered IS FALSE AND $2::boolean))`;

async function takePage(sessionId: string, resendRefused: boolean, incident: string | null): Promise<EndPageClaim> {
  const taken = await pool.query<{ seen_ago_ms: number | string | null; incident: string }>(
    `UPDATE sideband_watch SET end_paged_at = now(), end_page_delivered = NULL
      WHERE session_id = $1 AND ${pageTakeableSql} AND ($3::text IS NULL OR end_incident_at::text = $3)
      RETURNING end_incident_at::text AS incident,
                CASE WHEN seen_by IS NULL THEN NULL
                     ELSE EXTRACT(EPOCH FROM (now() - seen_at)) * 1000 END AS seen_ago_ms`,
    [sessionId, resendRefused, incident],
  );
  const row = taken.rows[0];
  if (row) {
    return {
      claim: 'taken',
      seenAgoMs: row.seen_ago_ms === null ? null : Number(row.seen_ago_ms),
      incident: row.incident,
    };
  }
  const prior = (
    await pool.query<{ end_page_delivered: boolean | null; incident: string | null }>(
      `SELECT end_page_delivered, end_incident_at::text AS incident FROM sideband_watch WHERE session_id = $1`,
      [sessionId],
    )
  ).rows[0];
  if (!prior || prior.incident === null || (incident !== null && prior.incident !== incident)) {
    return { claim: 'unavailable' };
  }
  if (prior.end_page_delivered === true) return { claim: 'delivered' };
  if (prior.end_page_delivered === false) return { claim: 'refused' };
  return { claim: 'sending', incident: prior.incident };
}

/**
 * Take the first on-call page of this incident. One caller at a time gets
 * 'taken', until a channel has accepted the page; after that nobody does.
 * `resendRefused`: a new trigger sends again a page no channel accepted (as
 * every trigger did before there was a record); a retry of the same ending
 * does not.
 */
export async function claimEndPage(
  sessionId: string,
  opts: { resendRefused: boolean } = { resendRefused: true },
): Promise<EndPageClaim> {
  if (unavailable()) return { claim: 'unavailable' };
  try {
    await openIncident(sessionId);
    return await takePage(sessionId, opts.resendRefused, null);
  } catch (err) {
    noteFailure('the on-call page of an unmonitored session could not be claimed', err);
    return { claim: 'unavailable' };
  }
}

/**
 * The page of `incident` was being sent by somebody else: is it still? Takes
 * it over when its sender never answered or every channel refused it. The
 * incident may be over by now (monitoring back): the page was still owed.
 */
export async function reclaimEndPage(sessionId: string, incident: string): Promise<EndPageClaim> {
  if (unavailable()) return { claim: 'unavailable' };
  try {
    return await takePage(sessionId, true, incident);
  } catch (err) {
    noteFailure('the on-call page another instance was sending could not be read', err);
    return { claim: 'unavailable' };
  }
}

/**
 * The page of this incident was sent and this is what became of it. With the
 * `incident` it was claimed for, or, sent without a claim, `sentMs` ago: then
 * only when no heartbeat came since, so that the page of one gap is never put
 * on the next.
 */
export async function recordEndPage(
  sessionId: string,
  delivered: boolean,
  of: { incident: string } | { sentMs: number },
): Promise<boolean> {
  if (unavailable()) return false;
  try {
    const incident = 'incident' in of ? of.incident : null;
    const sentMs = 'incident' in of ? 0 : of.sentMs;
    if (incident === null) {
      const beaten = await pool.query(
        `SELECT 1 FROM sideband_watch
          WHERE session_id = $1 AND seen_by IS NOT NULL
            AND seen_at > now() - make_interval(secs => $2::double precision / 1000)`,
        [sessionId, sentMs],
      );
      if (beaten.rows.length > 0) return false;
      await openIncident(sessionId);
    }
    const result = await pool.query(
      `UPDATE sideband_watch SET end_paged_at = COALESCE(end_paged_at, now()),
              end_page_delivered = COALESCE(end_page_delivered, false) OR $2::boolean
        WHERE session_id = $1 AND ($3::text IS NULL OR end_incident_at::text = $3)`,
      [sessionId, delivered, incident],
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

/** A heartbeat older than this says nothing about who has the call now (three beats). */
const BEAT_RECENT_MS = 30_000;

/**
 * Has ANOTHER instance beaten for this session within the last `withinMs`
 * (BEAT_RECENT_MS at most)? Then it has the call, whether or not an incident
 * was ever written. This instance's own beats do not count: one that landed
 * late would be of the connection it has lost. False when it cannot be read.
 */
export async function beatenElsewhereWithin(sessionId: string, withinMs: number): Promise<boolean> {
  if (harnessStateKnownMissing()) return false;
  try {
    const result = await pool.query(
      `SELECT 1 FROM sideband_watch
        WHERE session_id = $1 AND seen_by IS NOT NULL AND seen_by <> $3
          -- An offer or a claim (sidebandHandover.queries.ts) is not a beat.
          AND seen_by NOT LIKE 'released:%' AND seen_by NOT LIKE 'reattach:%'
          AND seen_at > now() - make_interval(secs => $2::double precision / 1000)`,
      [sessionId, Math.min(withinMs, BEAT_RECENT_MS), INSTANCE.slice(0, 80)],
    );
    return result.rows.length > 0;
  } catch (err) {
    noteFailure('whether another instance has the call could not be read', err);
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

export interface EndedBy {
  /** therapy_sessions.ended_by as stored. */
  endedBy: string | null;
  /** That value is the username of a staff account. */
  staffAccount: boolean;
  /** Why the server ended it, when it recorded that (session_endings). */
  serverReason: string | null;
}

/** Who ended this session, as far as it is on record. Null: not readable. */
export async function readEndedBy(sessionId: string): Promise<EndedBy | null> {
  try {
    const row = (
      await pool.query<{ ended_by: string | null; staff: boolean }>(
        `SELECT ts.ended_by,
                EXISTS (SELECT 1 FROM users u WHERE u.username = ts.ended_by
                          AND u.role IN ('therapist', 'researcher', 'caseworker')) AS staff
           FROM therapy_sessions ts WHERE ts.session_id = $1`,
        [sessionId],
      )
    ).rows[0];
    if (!row) return null;
    // Its own statement: the table is not on every database (migration 144).
    const ending = await pool
      .query<{
        reason: string | null;
      }>(`SELECT detail->>'server_reason' AS reason FROM session_endings WHERE session_id = $1`, [sessionId])
      .catch(() => null);
    return { endedBy: row.ended_by, staffAccount: row.staff === true, serverReason: ending?.rows[0]?.reason ?? null };
  } catch (err) {
    noteFailure('who ended a session could not be read', err);
    return null;
  }
}

export interface EndState {
  /** The page is claimed and its sender has not answered yet. */
  sending?: boolean;
  attempts: number;
  paged: boolean;
  delivered: boolean;
}

/** What is on record for the current incident (all empty when there is none). Null: not available. */
export async function readEndState(sessionId: string): Promise<EndState | null> {
  if (unavailable()) return null;
  try {
    const row = (
      await pool.query<{ attempts: number | null; paged: boolean; delivered: boolean | null; sending: boolean | null }>(
        `SELECT w.end_attempts AS attempts, w.end_paged_at IS NOT NULL AS paged, w.end_page_delivered AS delivered,
                (w.end_page_delivered IS NULL
                 AND w.end_paged_at > now() - make_interval(secs => ${END_PAGE_CLAIM_MS / 1000})) AS sending
           FROM sideband_watch w WHERE w.session_id = $1 AND ${currentSql('w')}`,
        [sessionId],
      )
    ).rows[0];
    return {
      attempts: Number(row?.attempts ?? 0),
      paged: row?.paged === true,
      delivered: row?.delivered === true,
      sending: row?.sending === true,
    };
  } catch (err) {
    noteFailure('what was done about ending an unmonitored session could not be read', err);
    return null;
  }
}
