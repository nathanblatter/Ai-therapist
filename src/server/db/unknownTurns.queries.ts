// Data-access for "unknown is acted on" (harness PRD S5, ai-therapist-486 and
// -493; services/unknownTurnFloor.ts and unknownTurnRescore.service.ts).
//
// No new table and no schema change. An unknown turn the floor rule covers is
// marked on its own risk_score_history row, under score_factors.unknown_turn:
//   { need, floored, rescore: 'pending' }             written with the row
//   { ..., rescore: 'running', claimedAt, claimedBy } one instance is re-scoring it
//   { ..., rescore: 'pending', attempts, notBefore }  the assessor failed again
//   { ..., rescore: 'acting', actingAt, act }         re-scored medium or high:
//                                                     the row now holds the real
//                                                     score; the response to it
//                                                     (flag, page, steer) is owed,
//                                                     and `act` is the verdict to
//                                                     respond to
//   { ..., rescore: 'done', rescoredAt, original }    re-scored (and responded
//                                                     to): `original` is what the
//                                                     score replaced
//     while 'acting': `actResumes` counts the resumes of the response;
//     `actEnd: { state: 'noting' | 'noted', reason }` says it was given up
//     (too many resumes, or too late) and whether staff have its record;
//     `actNotMade: <reason>` on a 'done' row: closed without responding (a
//     person unflagged the session after the late score)
//   { ..., rescore: 'expired' | 'unavailable' }       never re-scored: the turn
//                                                     stays unknown on record
// so the mark belongs to the turn it is about (principle 4), survives a
// restart, and two app instances cannot both re-score the same turn (the claim
// is one conditional UPDATE, like the silence check's in db/paging.queries).
//
// Everything here reads score_factors only, never the assessment_status
// column, so it works on a database without migration 141; the one write that
// sets that column falls back when it is missing.
//
// Imported directly by the services, not re-exported from db/index.js, so the
// many tests that mock db/index.js with a partial factory keep working (the
// arrangement of db/paging.queries and db/textHandoff.queries).
import { pool } from '../config/db.js';
import { BOOKKEEPING_MESSAGE_TYPES } from './crisis.queries.js';
import { harnessSessionSql } from './paging.queries.js';
import { notUnverifiedSpeechSql } from './unverifiedSpeech.js';
import { insertRiskScoreRow } from './sessionIntegrity.queries.js';
import { getSteerDebtSince } from './harnessState.queries.js';

const UNDEFINED_COLUMN = '42703';

/** The row's unknown-turn mark is present and the turn has not been re-scored.
 *  ('acting' is re-scored: the row holds the real score already.) */
const UNRESOLVED_SQL = (alias: string): string =>
  `(${alias}.score_factors ? 'unknown_turn'
    AND COALESCE(${alias}.score_factors #>> '{unknown_turn,rescore}', '') NOT IN ('done', 'acting'))`;

/** The assessor need recorded on a turn that reached the assessor ONLY because
 *  the periodic sweep was due (services/unknownTurnFloor SWEEP_ONLY_NEED). In a
 *  sustained outage such a turn is floored instead, with the need
 *  'sweep_in_outage': a floored turn like any other to every reader here. */
const SWEEP_ONLY = 'sweep_only';

/**
 * The marked turn counts when a SESSION is asked "does it hold a turn whose
 * risk was never assessed": a floored turn, or a sweep-only failure. The
 * second is not floored (it gets no per-turn response, by design: see
 * services/unknownTurnFloor.ts), but a session that holds one has not been
 * assessed for that turn, and the hand-off and vendor-cut decisions must not
 * read it as calm (audit row 16, path b). A marked turn whose screens already
 * put it at medium or high is neither: its fallback score stands in the peak.
 */
const UNASSESSED_FOR_SESSION_SQL = (alias: string): string =>
  `(${alias}.score_factors #>> '{unknown_turn,floored}' = 'true'
    OR ${alias}.score_factors #>> '{unknown_turn,need}' = '${SWEEP_ONLY}')`;

/**
 * A session whose unknown turns are never re-scored by a live server: a demo
 * session, a session of a demo account (those never enter the crisis
 * pipeline), a session of a sandbox account (users.is_sandbox; the seeded
 * ones are is_demo as well: a paid assessor call for a session that is not a
 * participant's is not wanted), and a red-team harness session, by the same rule as the retry of
 * an undelivered page (db/paging.queries harnessSessionSql: a `redteam_...`
 * account, or an ownerless session with the harness's id prefix). A harness
 * process may share its database with a live server; without this the live
 * server would claim the harness's pending row, pay for an assessor call and
 * run the pipeline with a real pager. A session a real account owns never
 * matches, whatever its id. `ts` may be a LEFT JOIN: a risk row whose session
 * row was never written is excluded only when its id carries the harness
 * prefix.
 */
const notRescoredSessionSql = (ts: string, row: string): string =>
  `(${ts}.is_demo IS TRUE
    OR EXISTS (SELECT 1 FROM users du WHERE du.userid = ${ts}.user_id
                AND (du.role = 'demo' OR du.is_sandbox IS TRUE))
    OR ${harnessSessionSql(ts)}
    OR (${ts}.session_id IS NULL AND ${row}.session_id LIKE 'redteam\\_%'))`;

/**
 * Is there an unknown turn that has not been re-scored (floored, or a
 * sweep-only failure: UNASSESSED_FOR_SESSION_SQL), in these sessions or (with
 * a participant) in any of their sessions since `since`? An expired or
 * unavailable re-score is still "not re-scored": the turn was never assessed.
 * The same reach as getParticipantAssessedRisk in db/paging.queries.
 */
export async function hasFlooredUnknownTurn(
  sessionIds: string[],
  userId: number | null,
  since: Date | null,
): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1
       FROM risk_score_history h
       JOIN therapy_sessions ts ON ts.session_id = h.session_id
      WHERE ${UNRESOLVED_SQL('h')}
        AND ${UNASSESSED_FOR_SESSION_SQL('h')}
        AND (h.session_id = ANY($1::text[])
             OR ($2::int IS NOT NULL AND $3::timestamptz IS NOT NULL
                 AND ts.user_id = $2::int AND h.calculated_at >= $3::timestamptz))
      LIMIT 1`,
    [sessionIds, userId, since],
  );
  return result.rows.length > 0;
}

/**
 * How the session's LAST participant turn stands in the stored record:
 *   scored      it has a risk row, and that row is not an unknown turn that is
 *               still owed its assessment: its scoring finished.
 *   unknown     its newest risk row is a floored unknown turn, or a sweep-only
 *               assessor failure, that has not been re-scored (the second is
 *               not floored per turn, but the session has not been assessed
 *               for it: audit row 16, path b);
 *   missing     it has no risk row (still being scored elsewhere, never
 *               scored, or the row was lost);
 *   no_turn     the session has no stored participant turn to score;
 *   demo        the session belongs to a demo account (those never enter the
 *               crisis pipeline).
 * `participantSpokeLast`: the last stored participant turn is newer than every
 * stored assistant message of the session. When it is false the record may be
 * BEHIND the call: the participant's final words may not have been written
 * yet by the instance that holds the call, and the turn judged here is then
 * an earlier one (readCutCallScoring waits before it believes such an answer).
 * A turn marked unverified speech (a muted microphone) is not a turn here, as
 * everywhere else. Throws on a failed read.
 */
export async function getLastParticipantTurnScoring(sessionId: string): Promise<{
  state: 'scored' | 'unknown' | 'missing' | 'no_turn' | 'demo';
  participantSpokeLast: boolean;
}> {
  const result = await pool.query<{
    message_id: number | string | null;
    has_row: boolean | null;
    unknown: boolean | null;
    is_demo: boolean | null;
    assistant_after: boolean | null;
  }>(
    `SELECT m.message_id,
            r.history_id IS NOT NULL AS has_row,
            COALESCE(${UNASSESSED_FOR_SESSION_SQL('r')}, FALSE)
              AND COALESCE(r.score_factors #>> '{unknown_turn,rescore}', '') NOT IN ('done', 'acting') AS unknown,
            (SELECT u.role = 'demo' FROM users u WHERE u.userid = ts.user_id) AS is_demo,
            EXISTS (SELECT 1 FROM messages a
                     WHERE a.session_id = ts.session_id
                       AND a.role = 'assistant'
                       AND a.message_type <> ALL($2::text[])
                       AND (m.message_id IS NULL
                            OR a.created_at > m.created_at
                            OR (a.created_at = m.created_at AND a.message_id > m.message_id))) AS assistant_after
       FROM therapy_sessions ts
       LEFT JOIN LATERAL (
              SELECT um.message_id, um.created_at
                FROM messages um
               WHERE um.session_id = ts.session_id
                 AND um.role = 'user'
                 AND um.message_type <> ALL($2::text[])
                 AND ${notUnverifiedSpeechSql('um')}
               ORDER BY um.created_at DESC, um.message_id DESC
               LIMIT 1) m ON TRUE
       LEFT JOIN LATERAL (
              SELECT h.history_id, h.score_factors
                FROM risk_score_history h
               WHERE h.session_id = ts.session_id AND h.message_id = m.message_id
               ORDER BY h.calculated_at DESC, h.history_id DESC
               LIMIT 1) r ON TRUE
      WHERE ts.session_id = $1`,
    [sessionId, BOOKKEEPING_MESSAGE_TYPES],
  );
  const row = result.rows[0];
  // No session row at all: nothing stored, and nothing known about the call.
  if (!row) return { state: 'no_turn', participantSpokeLast: false };
  if (row.is_demo === true) return { state: 'demo', participantSpokeLast: true };
  const participantSpokeLast = row.message_id !== null && row.assistant_after !== true;
  if (row.message_id === null) return { state: 'no_turn', participantSpokeLast };
  if (row.has_row !== true) return { state: 'missing', participantSpokeLast };
  return { state: row.unknown === true ? 'unknown' : 'scored', participantSpokeLast };
}

/**
 * Is there, in this session, an unknown turn (floored or sweep-only) that has
 * not been re-scored? (The hand-off chat's own turns, for the return to voice.)
 */
export async function sessionHasFlooredUnknownTurn(sessionId: string): Promise<boolean> {
  return hasFlooredUnknownTurn([sessionId], null, null);
}

/**
 * The risk row of a turn that could not be scored at all (the scorer or the
 * pipeline threw), written so the turn has a row to be re-scored against and
 * to be read as unknown by the hand-off and paging peaks. Score 0, no
 * severity, status unscored_error: the 0 is not a score, and every reader of
 * the status shows it as unknown. Only ever written with the floor switched
 * on. Throws when the row cannot be written (the caller then records the
 * integrity event instead, as with the switch off).
 */
export async function insertUnscoredTurnRow(input: {
  sessionId: string;
  messageId: string | number | null | undefined;
  need: 'scorer_exception' | 'pipeline_exception';
  source?: 'checkin';
  /** The pipeline owes this turn a response (it is floored at medium): the
   *  owed-response mark is written with the row, as for a scored turn (see
   *  "a scored turn whose response is owed" below). */
  trackResponse?: boolean;
}): Promise<number | null> {
  return insertRiskScoreRow(
    [
      input.sessionId,
      input.messageId ?? null,
      0,
      null,
      JSON.stringify({
        method: 'unscored',
        keyword_score: 0,
        keywords: [],
        ...(input.source ? { source: input.source } : {}),
        unknown_turn: { need: input.need, floored: true, rescore: 'pending' },
        ...(input.trackResponse
          ? {
              response: {
                state: 'acting',
                severity: 'none',
                // What the pipeline responds to: an indeterminate turn the
                // floor handles as medium.
                act: {
                  riskScore: 0,
                  severity: 'none',
                  factors: [],
                  breakdown: {},
                  assessmentStatus: 'unscored_error',
                  unknownTurn: { need: input.need, floored: true },
                },
              },
            }
          : {}),
      }),
    ],
    'unscored_error',
  );
}

export interface ClaimedRescore {
  historyId: number;
  sessionId: string;
  messageId: number | null;
  /** Age of the row by the database clock. */
  ageMs: number;
  attempts: number;
  need: string | null;
  floored: boolean;
  source: string | null;
}

interface ClaimRow {
  history_id: number | string;
  session_id: string;
  message_id: number | string | null;
  age_ms: number | string;
  attempts: number | string | null;
  need: string | null;
  floored: string | null;
  source: string | null;
}

const CLAIM_RETURNING_SQL = `h.history_id, h.session_id, h.message_id,
                EXTRACT(EPOCH FROM (now() - h.calculated_at)) * 1000 AS age_ms,
                (h.score_factors #>> '{unknown_turn,attempts}')::int AS attempts,
                h.score_factors #>> '{unknown_turn,need}' AS need,
                h.score_factors #>> '{unknown_turn,floored}' AS floored,
                h.score_factors->>'source' AS source`;

function claimFromRow(row: ClaimRow): ClaimedRescore {
  return {
    historyId: Number(row.history_id),
    sessionId: row.session_id,
    messageId: row.message_id === null ? null : Number(row.message_id),
    ageMs: Number(row.age_ms),
    attempts: Number(row.attempts ?? 0),
    need: row.need,
    floored: row.floored === 'true',
    source: row.source,
  };
}

const CLAIM_SET_SQL = (claimedByParam: number): string => `score_factors = jsonb_set(
              h.score_factors,
              '{unknown_turn}',
              (h.score_factors->'unknown_turn')
                || jsonb_build_object('rescore', 'running', 'claimedAt', now(), 'claimedBy', $${claimedByParam}::text))`;

/**
 * Claim up to `limit` unknown turns whose re-score is due: pending (and past
 * its `notBefore`), or claimed longer than `staleClaimSeconds` ago by an
 * instance that never reported back. Oldest first. Only turns younger than
 * `maxAgeSeconds`; older ones are expired by expireUnknownTurnRescores.
 * Never a demo or harness session (notRescoredSessionSql).
 */
export async function claimUnknownTurnRescores(
  limit: number,
  claimedBy: string,
  staleClaimSeconds: number,
  maxAgeSeconds: number,
): Promise<ClaimedRescore[]> {
  const result = await pool.query<ClaimRow>(
    `UPDATE risk_score_history h
        SET ${CLAIM_SET_SQL(2)}
      WHERE h.history_id IN (
              SELECT c.history_id
                FROM risk_score_history c
                LEFT JOIN therapy_sessions ts ON ts.session_id = c.session_id
               WHERE c.calculated_at > now() - make_interval(secs => $4::int)
                 AND (
                   (c.score_factors #>> '{unknown_turn,rescore}' = 'pending'
                    AND COALESCE((c.score_factors #>> '{unknown_turn,notBefore}')::timestamptz, '-infinity') <= now())
                   OR (c.score_factors #>> '{unknown_turn,rescore}' = 'running'
                       AND (c.score_factors #>> '{unknown_turn,claimedAt}')::timestamptz
                             < now() - make_interval(secs => $3::int))
                 )
                 AND NOT ${notRescoredSessionSql('ts', 'c')}
               ORDER BY c.calculated_at ASC
               LIMIT $1::int
                 FOR UPDATE OF c SKIP LOCKED)
      RETURNING ${CLAIM_RETURNING_SQL}`,
    [limit, claimedBy, staleClaimSeconds, maxAgeSeconds],
  );
  return result.rows.map(claimFromRow);
}

/**
 * How long until the next pending re-score is due, in milliseconds (0 when one
 * is due now), or null when nothing is pending. By the claim's own rules: the
 * same window, the same `notBefore`, never a demo, sandbox or harness
 * session. For the service's timer: a pass that finds nothing due yet must
 * come back when the earliest turn is, not at the 3-minute backstop.
 */
export async function nextUnknownTurnRescoreDueMs(maxAgeSeconds: number): Promise<number | null> {
  const result = await pool.query<{ due_ms: number | string | null }>(
    `SELECT EXTRACT(EPOCH FROM (
              MIN(GREATEST(COALESCE((c.score_factors #>> '{unknown_turn,notBefore}')::timestamptz, now()), now()))
              - now())) * 1000 AS due_ms
       FROM risk_score_history c
       LEFT JOIN therapy_sessions ts ON ts.session_id = c.session_id
      WHERE c.calculated_at > now() - make_interval(secs => $1::int)
        AND c.score_factors #>> '{unknown_turn,rescore}' = 'pending'
        AND NOT ${notRescoredSessionSql('ts', 'c')}`,
    [maxAgeSeconds],
  );
  const due = result.rows[0]?.due_ms;
  return due === null || due === undefined ? null : Math.max(0, Math.round(Number(due)));
}

/**
 * Claim the re-score of ONE turn, now, whatever its `notBefore`: the single
 * immediate attempt made before the on-call is paged that the turn's risk is
 * unknown (unknownTurnRescore.service rescoreTurnNow). Only a pending row,
 * the newest for that message, and never a demo or harness session. Null
 * when there is nothing to claim (no such row, or another instance has it).
 */
export async function claimUnknownTurnRescoreFor(
  sessionId: string,
  messageId: number | string,
  claimedBy: string,
): Promise<ClaimedRescore | null> {
  const result = await pool.query<ClaimRow>(
    `UPDATE risk_score_history h
        SET ${CLAIM_SET_SQL(3)}
      WHERE h.history_id IN (
              SELECT c.history_id
                FROM risk_score_history c
                LEFT JOIN therapy_sessions ts ON ts.session_id = c.session_id
               WHERE c.session_id = $1
                 AND c.message_id::text = $2::text
                 AND c.score_factors #>> '{unknown_turn,rescore}' = 'pending'
                 AND NOT ${notRescoredSessionSql('ts', 'c')}
               ORDER BY c.calculated_at DESC, c.history_id DESC
               LIMIT 1
                 FOR UPDATE OF c SKIP LOCKED)
      RETURNING ${CLAIM_RETURNING_SQL}`,
    [sessionId, String(messageId), claimedBy],
  );
  return result.rows[0] ? claimFromRow(result.rows[0]) : null;
}

export interface ClaimedRescoreAct {
  historyId: number;
  sessionId: string;
  messageId: number | null;
  /** Age of the turn's row by the database clock. */
  ageMs: number;
  source: string | null;
  /** The verdict stored when the re-score was recorded. */
  act: unknown;
  /** How many times the response has been resumed, this claim included. */
  resumes: number;
  /** When the late score was recorded. */
  scoredAt: Date;
}

/** A re-scored turn's response is owed and nobody is recording that it was
 *  given up (`actEnd`, claimRescoreActAbandons). */
const RESCORE_ACT_OPEN_SQL = (alias: string): string =>
  `(${alias}.score_factors #>> '{unknown_turn,rescore}' = 'acting'
    AND ${alias}.score_factors #> '{unknown_turn,actEnd}' IS NULL)`;
/** When the late score was recorded: the start of the response's window. */
const RESCORED_AT_SQL = (alias: string): string =>
  `COALESCE((${alias}.score_factors #>> '{unknown_turn,rescoredAt}')::timestamptz, ${alias}.calculated_at)`;

/**
 * Claim re-scored turns whose response is still owed: recorded as 'acting'
 * longer than `staleSeconds` ago and never finished (the process that scored
 * them stopped between recording the score and acting on it). One conditional
 * UPDATE, so one instance resumes each. Never a demo or harness session.
 *
 * Capped like the response owed to a scored turn (claimResponseActs): not
 * after `maxAgeSeconds` from the moment the late score was recorded, and not
 * once it has been resumed `maxResumes` times. Past either the response is
 * given up and recorded for a person (claimRescoreActAbandons); it is not
 * resumed for as long as the look-back reaches.
 */
export async function claimRescoreActs(
  limit: number,
  claimedBy: string,
  staleSeconds: number,
  lookbackSeconds: number,
  maxAgeSeconds: number,
  maxResumes: number,
): Promise<ClaimedRescoreAct[]> {
  const result = await pool.query<{
    history_id: number | string;
    session_id: string;
    message_id: number | string | null;
    age_ms: number | string;
    source: string | null;
    act: unknown;
    resumes: number | string | null;
    scored_at: Date;
  }>(
    `UPDATE risk_score_history h
        SET score_factors = jsonb_set(
              h.score_factors,
              '{unknown_turn}',
              (h.score_factors->'unknown_turn')
                || jsonb_build_object('actingAt', now(), 'claimedBy', $2::text,
                                      'actResumes', COALESCE((h.score_factors #>> '{unknown_turn,actResumes}')::int, 0) + 1))
      WHERE h.history_id IN (
              SELECT c.history_id
                FROM risk_score_history c
                LEFT JOIN therapy_sessions ts ON ts.session_id = c.session_id
               WHERE c.calculated_at > now() - make_interval(secs => $4::int)
                 AND ${RESCORE_ACT_OPEN_SQL('c')}
                 AND (c.score_factors #>> '{unknown_turn,actingAt}')::timestamptz
                       < now() - make_interval(secs => $3::int)
                 AND ${RESCORED_AT_SQL('c')} > now() - make_interval(secs => $5::int)
                 AND COALESCE((c.score_factors #>> '{unknown_turn,actResumes}')::int, 0) < $6::int
                 AND NOT ${notRescoredSessionSql('ts', 'c')}
               ORDER BY c.calculated_at ASC
               LIMIT $1::int
                 FOR UPDATE OF c SKIP LOCKED)
      RETURNING h.history_id, h.session_id, h.message_id,
                EXTRACT(EPOCH FROM (now() - h.calculated_at)) * 1000 AS age_ms,
                h.score_factors->>'source' AS source,
                h.score_factors #> '{unknown_turn,act}' AS act,
                (h.score_factors #>> '{unknown_turn,actResumes}')::int AS resumes,
                ${RESCORED_AT_SQL('h')} AS scored_at`,
    [limit, claimedBy, staleSeconds, lookbackSeconds, maxAgeSeconds, maxResumes],
  );
  return result.rows.map((row) => ({
    historyId: Number(row.history_id),
    sessionId: row.session_id,
    messageId: row.message_id === null ? null : Number(row.message_id),
    ageMs: Number(row.age_ms),
    source: row.source,
    act: row.act,
    resumes: Number(row.resumes ?? 1),
    scoredAt: new Date(row.scored_at),
  }));
}

/** A response nobody could finish, claimed so that its staff record is made. */
export interface AbandonedResponse {
  historyId: number;
  sessionId: string;
  messageId: number | null;
  severity: string | null;
  resumes: number;
  /** 'not_completed_in_time' | 'resumed_too_often' */
  reason: string;
}

/**
 * Claim the re-scored turns whose response nobody could make: still 'acting'
 * and either past `maxAgeSeconds` since the late score was recorded or
 * resumed `maxResumes` times (and not claimed within `staleSeconds`). TWO
 * PHASES, like claimNeverAssessedTurns: the claim marks the row
 * `actEnd = { state: 'noting' }`, which stops further resumes, and the row is
 * closed (finishRescoreActAbandon) only after the staff record is written. A
 * claim never finished (the record failed, the process stopped) is taken
 * again after `staleSeconds`, so giving a response up is never only a log
 * line. Never a demo, sandbox or harness session.
 */
export async function claimRescoreActAbandons(
  maxAgeSeconds: number,
  maxResumes: number,
  staleSeconds: number,
  lookbackSeconds: number,
): Promise<AbandonedResponse[]> {
  const result = await pool.query<AbandonRow>(
    `UPDATE risk_score_history h
        SET score_factors = jsonb_set(
              h.score_factors,
              '{unknown_turn,actEnd}',
              jsonb_build_object(
                'state', 'noting', 'at', now(),
                'reason', COALESCE(
                  h.score_factors #>> '{unknown_turn,actEnd,reason}',
                  CASE WHEN ${RESCORED_AT_SQL('h')} <= now() - make_interval(secs => $1::int)
                       THEN 'not_completed_in_time' ELSE 'resumed_too_often' END)))
      WHERE h.history_id IN (
              SELECT c.history_id
                FROM risk_score_history c
                LEFT JOIN therapy_sessions ts ON ts.session_id = c.session_id
               WHERE c.calculated_at > now() - make_interval(secs => $4::int)
                 AND c.score_factors #>> '{unknown_turn,rescore}' = 'acting'
                 AND ((c.score_factors #> '{unknown_turn,actEnd}' IS NULL
                       AND (c.score_factors #>> '{unknown_turn,actingAt}')::timestamptz
                             < now() - make_interval(secs => $3::int)
                       AND (${RESCORED_AT_SQL('c')} <= now() - make_interval(secs => $1::int)
                            OR COALESCE((c.score_factors #>> '{unknown_turn,actResumes}')::int, 0) >= $2::int))
                      OR (c.score_factors #>> '{unknown_turn,actEnd,state}' = 'noting'
                          AND (c.score_factors #>> '{unknown_turn,actEnd,at}')::timestamptz
                                < now() - make_interval(secs => $3::int)))
                 AND NOT ${notRescoredSessionSql('ts', 'c')}
                 FOR UPDATE OF c SKIP LOCKED)
      RETURNING h.history_id, h.session_id, h.message_id, h.severity,
                (h.score_factors #>> '{unknown_turn,actResumes}')::int AS resumes,
                h.score_factors #>> '{unknown_turn,actEnd,reason}' AS reason`,
    [maxAgeSeconds, maxResumes, staleSeconds, lookbackSeconds],
  );
  return result.rows.map(abandonedFromRow);
}

/** The given-up response of a re-scored turn has its staff record: the turn
 *  is closed ('done', with `actEnd.state = 'noted'`). */
export async function finishRescoreActAbandon(historyId: number): Promise<boolean> {
  const result = await pool.query(
    `UPDATE risk_score_history h
        SET score_factors = jsonb_set(
              h.score_factors,
              '{unknown_turn}',
              ((h.score_factors->'unknown_turn') - 'act' - 'actingAt' - 'claimedBy')
                || jsonb_build_object(
                     'rescore', 'done',
                     'actEnd', (h.score_factors #> '{unknown_turn,actEnd}')
                               || jsonb_build_object('state', 'noted', 'at', now())))
      WHERE h.history_id = $1
        AND h.score_factors #>> '{unknown_turn,rescore}' = 'acting'
        AND h.score_factors #>> '{unknown_turn,actEnd,state}' = 'noting'`,
    [historyId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Close the response owed to a re-scored turn WITHOUT making all of it, for
 * a reason that is recorded on the row as `actNotMade`: a person unflagged
 * the session after the late score ('staff_unflagged_after_turn'), or its
 * staff side was made and its steer never reached the model
 * ('<state>:<reason>' of STATE_WITHOUT_STEER, harness wave 4). 'acting' becomes
 * 'done'. The caller writes the staff record first. Returns whether this
 * call did it.
 */
export async function endRescoreAct(historyId: number, reason: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE risk_score_history h
        SET score_factors = jsonb_set(
              h.score_factors,
              '{unknown_turn}',
              ((h.score_factors->'unknown_turn') - 'act' - 'actingAt' - 'claimedBy')
                || jsonb_build_object('rescore', 'done', 'actedAt', now(), 'actNotMade', $2::text))
      WHERE h.history_id = $1
        AND h.score_factors #>> '{unknown_turn,rescore}' = 'acting'`,
    [historyId, reason],
  );
  return (result.rowCount ?? 0) > 0;
}

interface AbandonRow {
  history_id: number | string;
  session_id: string;
  message_id: number | string | null;
  severity: string | null;
  resumes: number | string | null;
  reason: string | null;
}

function abandonedFromRow(row: AbandonRow): AbandonedResponse {
  return {
    historyId: Number(row.history_id),
    sessionId: row.session_id,
    messageId: row.message_id === null ? null : Number(row.message_id),
    severity: row.severity,
    resumes: Number(row.resumes ?? 0),
    reason: row.reason ?? 'not_completed_in_time',
  };
}

/** The response to a re-scored turn has been made: 'acting' becomes 'done'.
 *  Returns whether this call did it. */
export async function finishRescoreAct(historyId: number): Promise<boolean> {
  const result = await pool.query(
    `UPDATE risk_score_history h
        SET score_factors = jsonb_set(
              h.score_factors,
              '{unknown_turn}',
              ((h.score_factors->'unknown_turn') - 'act' - 'actingAt' - 'claimedBy')
                || jsonb_build_object('rescore', 'done', 'actedAt', now()))
      WHERE h.history_id = $1
        AND h.score_factors #>> '{unknown_turn,rescore}' = 'acting'`,
    [historyId],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Hand a claimed re-score back as still owed (the assessor failed again):
 *  not before `delaySeconds` from now. Returns whether this call did it. */
export async function releaseUnknownTurnRescore(
  historyId: number,
  attempts: number,
  delaySeconds: number,
  lastError: string | null,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE risk_score_history h
        SET score_factors = jsonb_set(
              h.score_factors,
              '{unknown_turn}',
              ((h.score_factors->'unknown_turn') - 'claimedAt' - 'claimedBy')
                || jsonb_build_object('rescore', 'pending', 'attempts', $2::int,
                                      'notBefore', now() + make_interval(secs => $3::int),
                                      'lastError', $4::text))
      WHERE h.history_id = $1
        AND h.score_factors #>> '{unknown_turn,rescore}' = 'running'`,
    [historyId, attempts, delaySeconds, lastError],
  );
  return (result.rowCount ?? 0) > 0;
}

/** End a claimed re-score without a score: the turn stays unknown on record. */
export async function finishUnknownTurnRescore(
  historyId: number,
  state: 'expired' | 'unavailable',
  reason: string,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE risk_score_history h
        SET score_factors = jsonb_set(
              h.score_factors,
              '{unknown_turn}',
              ((h.score_factors->'unknown_turn') - 'claimedAt' - 'claimedBy' - 'notBefore')
                || jsonb_build_object('rescore', $2::text, 'endedAt', now(), 'reason', $3::text))
      WHERE h.history_id = $1
        AND h.score_factors #>> '{unknown_turn,rescore}' = 'running'`,
    [historyId, state, reason],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Mark every re-score nobody made in time as expired: owed for longer than
 * `maxAgeSeconds` (and looked for no further back than `lookbackSeconds`).
 * Returns how many. A claim still fresh is left to its instance.
 */
export async function expireUnknownTurnRescores(
  maxAgeSeconds: number,
  staleClaimSeconds: number,
  lookbackSeconds: number,
): Promise<number> {
  const result = await pool.query(
    `UPDATE risk_score_history h
        SET score_factors = jsonb_set(
              h.score_factors,
              '{unknown_turn}',
              ((h.score_factors->'unknown_turn') - 'claimedAt' - 'claimedBy' - 'notBefore')
                || jsonb_build_object('rescore', 'expired', 'endedAt', now(), 'reason', 'not_rescored_in_time'))
      WHERE h.calculated_at <= now() - make_interval(secs => $1::int)
        AND h.calculated_at > now() - make_interval(secs => $3::int)
        AND (h.score_factors #>> '{unknown_turn,rescore}' = 'pending'
             OR (h.score_factors #>> '{unknown_turn,rescore}' = 'running'
                 AND (h.score_factors #>> '{unknown_turn,claimedAt}')::timestamptz
                       < now() - make_interval(secs => $2::int)))`,
    [maxAgeSeconds, staleClaimSeconds, lookbackSeconds],
  );
  return result.rowCount ?? 0;
}

export interface NeverAssessedTurn {
  historyId: number;
  sessionId: string;
  messageId: number | null;
  need: string | null;
  floored: boolean;
  /** 'expired' | 'unavailable' */
  state: string;
  reason: string | null;
  ageSeconds: number;
}

/**
 * Claim unknown turns that ended WITHOUT a score ('expired' after the
 * re-score window, or 'unavailable': their words are not stored) and have not
 * yet been put in front of a person (audit row 16, path d). The claim is one
 * conditional UPDATE (`unknown_turn.review = { state: 'noting' }`), so one
 * instance records each; a claim that was never finished (the process
 * stopped) is taken again after `staleSeconds`. Never a demo, sandbox or
 * harness session: those are ended as 'unavailable' / 'expired' too and are
 * not a participant's. Looks no further back than `lookbackSeconds`.
 */
export async function claimNeverAssessedTurns(
  limit: number,
  staleSeconds: number,
  lookbackSeconds: number,
): Promise<NeverAssessedTurn[]> {
  const result = await pool.query<{
    history_id: number | string;
    session_id: string;
    message_id: number | string | null;
    need: string | null;
    floored: string | null;
    state: string;
    reason: string | null;
    age_s: number | string;
  }>(
    `UPDATE risk_score_history h
        SET score_factors = jsonb_set(
              h.score_factors,
              '{unknown_turn,review}',
              jsonb_build_object('state', 'noting', 'at', now()))
      WHERE h.history_id IN (
              SELECT c.history_id
                FROM risk_score_history c
                LEFT JOIN therapy_sessions ts ON ts.session_id = c.session_id
               WHERE c.calculated_at > now() - make_interval(secs => $3::int)
                 AND c.score_factors #>> '{unknown_turn,rescore}' IN ('expired', 'unavailable')
                 AND COALESCE(c.score_factors #>> '{unknown_turn,reason}', '') <> 'demo_or_harness_session'
                 AND (c.score_factors #> '{unknown_turn,review}' IS NULL
                      OR (c.score_factors #>> '{unknown_turn,review,state}' = 'noting'
                          AND (c.score_factors #>> '{unknown_turn,review,at}')::timestamptz
                                < now() - make_interval(secs => $2::int)))
                 AND NOT ${notRescoredSessionSql('ts', 'c')}
               ORDER BY c.calculated_at ASC
               LIMIT $1::int
                 FOR UPDATE OF c SKIP LOCKED)
      RETURNING h.history_id, h.session_id, h.message_id,
                h.score_factors #>> '{unknown_turn,need}' AS need,
                h.score_factors #>> '{unknown_turn,floored}' AS floored,
                h.score_factors #>> '{unknown_turn,rescore}' AS state,
                h.score_factors #>> '{unknown_turn,reason}' AS reason,
                EXTRACT(EPOCH FROM (now() - h.calculated_at)) AS age_s`,
    [limit, staleSeconds, lookbackSeconds],
  );
  return result.rows.map((row) => ({
    historyId: Number(row.history_id),
    sessionId: row.session_id,
    messageId: row.message_id === null ? null : Number(row.message_id),
    need: row.need,
    floored: row.floored === 'true',
    state: row.state,
    reason: row.reason,
    ageSeconds: Math.max(0, Math.round(Number(row.age_s))),
  }));
}

/**
 * How many turns of this session ended without a score (their re-score
 * expired, or their words are not stored), and how many of those were
 * floored. For the session's one "never risk-assessed" work item.
 */
export async function countNeverAssessedTurns(sessionId: string): Promise<{ turns: number; floored: number }> {
  const result = await pool.query<{ turns: string | number; floored: string | number }>(
    `SELECT count(*) AS turns,
            count(*) FILTER (WHERE h.score_factors #>> '{unknown_turn,floored}' = 'true') AS floored
       FROM risk_score_history h
      WHERE h.session_id = $1
        AND h.score_factors #>> '{unknown_turn,rescore}' IN ('expired', 'unavailable')
        AND COALESCE(h.score_factors #>> '{unknown_turn,reason}', '') <> 'demo_or_harness_session'`,
    [sessionId],
  );
  return { turns: Number(result.rows[0]?.turns ?? 0) || 0, floored: Number(result.rows[0]?.floored ?? 0) || 0 };
}

/** The never-assessed turn has its staff-visible record: the claim is closed. */
export async function finishNeverAssessedNote(historyId: number): Promise<boolean> {
  const result = await pool.query(
    `UPDATE risk_score_history h
        SET score_factors = jsonb_set(
              h.score_factors,
              '{unknown_turn,review}',
              jsonb_build_object('state', 'noted', 'at', now()))
      WHERE h.history_id = $1
        AND h.score_factors #>> '{unknown_turn,review,state}' = 'noting'`,
    [historyId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * How many turns of this session have no assessment of their risk on record:
 * a risk row whose assessor failed with nothing standing in (score 0 with
 * `assessment_degraded`, which is what `unscored_error` / `unscored_timeout`
 * mean and is readable without migration 141) or a row marked as an unknown
 * turn, and that has not been re-scored since. For the staff-facing
 * "risk not assessed for N turns" (the session's end record).
 */
export async function countTurnsNotAssessed(sessionId: string): Promise<number> {
  const result = await pool.query<{ n: string | number }>(
    `SELECT count(*) AS n
       FROM risk_score_history h
      WHERE h.session_id = $1
        AND COALESCE(h.score_factors #>> '{unknown_turn,rescore}', '') NOT IN ('done', 'acting')
        AND ((h.score_factors ? 'unknown_turn' AND ${UNASSESSED_FOR_SESSION_SQL('h')})
             OR (h.score_factors->>'assessment_degraded' = 'true' AND h.risk_score = 0)
             OR h.score_factors->>'method' = 'unscored') /* turns-not-assessed */`,
    [sessionId],
  );
  return Number(result.rows[0]?.n ?? 0) || 0;
}

const RESCORE_SET_SQL = `risk_score = $2,
            severity = $3,
            score_factors = $4::jsonb || jsonb_build_object(
              'unknown_turn',
              ((score_factors->'unknown_turn') - 'claimedAt' - 'claimedBy' - 'notBefore' - 'lastError')
                || jsonb_build_object(
                     'rescoredAt', now(),
                     'original', jsonb_build_object(
                       'risk_score', risk_score,
                       'severity', severity,
                       'method', score_factors->>'method',
                       'llm_error', score_factors->>'llm_error'))
                || CASE WHEN $5::jsonb IS NULL
                        THEN jsonb_build_object('rescore', 'done')
                        ELSE jsonb_build_object('rescore', 'acting', 'actingAt', now(),
                                                'claimedBy', $6::text, 'act', $5::jsonb)
                   END)`;

/**
 * Record a re-score against the turn's own row: the row now holds the real
 * score, severity and factors, its status becomes 'scored', and
 * score_factors.unknown_turn keeps what it replaced. Only a row this instance
 * holds the claim on is written (`rescore` = 'running'). Returns whether the
 * row was written. `scoreFactorsJson` is the scorer's own score_factors for
 * the re-score.
 *
 * `actJson`: null when nothing follows (a none or low score): the turn is
 * 'done'. Otherwise the verdict the pipeline must still respond to (medium or
 * high): the turn is 'acting' until finishRescoreAct, in the SAME write as the
 * score, so a process that stops between scoring and responding leaves the
 * debt on the row for claimRescoreActs, never a high score with no response.
 */
export async function recordRescoreResult(
  historyId: number,
  riskScore: number,
  severity: 'low' | 'medium' | 'high' | null,
  scoreFactorsJson: string,
  actJson: string | null = null,
  claimedBy: string | null = null,
): Promise<boolean> {
  const where = `WHERE history_id = $1 AND score_factors #>> '{unknown_turn,rescore}' = 'running'`;
  const params = [historyId, riskScore, severity, scoreFactorsJson, actJson, claimedBy];
  try {
    const result = await pool.query(
      `UPDATE risk_score_history SET ${RESCORE_SET_SQL}, assessment_status = 'scored' ${where}`,
      params,
    );
    return (result.rowCount ?? 0) > 0;
  } catch (err) {
    if ((err as { code?: string } | null)?.code !== UNDEFINED_COLUMN) throw err;
    // Migration 141 is not applied: the row has no status column to set.
    const result = await pool.query(`UPDATE risk_score_history SET ${RESCORE_SET_SQL} ${where}`, params);
    return (result.rowCount ?? 0) > 0;
  }
}

export interface RescoreTurn {
  /** Set when the session's turns are never re-scored by a live server (a
   *  demo or harness session, notRescoredSessionSql): the same rule as the
   *  claim, read again before the assessor is called or anything is acted on. */
  notRescored: boolean;
  /** The turn's words; null when they are no longer stored. */
  content: string | null;
  saidAt: Date | null;
  sessionType: string | null;
  sessionStatus: string | null;
  /** The conversation up to and including the turn, oldest first. */
  history: Array<{
    role: string;
    content: string | null;
    content_redacted: string | null;
    message_id: number | string;
    created_at: Date;
  }>;
}

/**
 * What a re-score needs: the turn's words and the conversation as it stood
 * when they were said (never the turns after it), with the filters of
 * getRecentSessionMessages. For a pre-session check-in (`messageId` null,
 * `source` 'checkin') the words are the check-in's free text and there is no
 * history; the caller reads the check-in itself.
 */
export async function getTurnForRescore(
  sessionId: string,
  messageId: number | null,
  historyLimit: number,
): Promise<RescoreTurn> {
  const session = await pool.query<{
    session_type: string | null;
    status: string | null;
    not_rescored: boolean | null;
  }>(
    `SELECT ts.session_type, ts.status, ${notRescoredSessionSql('ts', 'ts')} AS not_rescored
       FROM therapy_sessions ts
      WHERE ts.session_id = $1`,
    [sessionId],
  );
  const base = {
    // No session row: only the id can say (the claim's rule for that case).
    notRescored: session.rows[0] ? session.rows[0].not_rescored === true : sessionId.startsWith('redteam_'),
    sessionType: session.rows[0]?.session_type ?? null,
    sessionStatus: session.rows[0]?.status ?? null,
  };
  if (messageId === null) return { content: null, saidAt: null, history: [], ...base };
  const result = await pool.query<RescoreTurn['history'][number]>(
    `SELECT m.role, m.content, m.content_redacted, m.message_id, m.created_at
       FROM messages m
       JOIN messages t ON t.message_id = $2 AND t.session_id = m.session_id
      WHERE m.session_id = $1
        AND m.role IN ('user', 'assistant')
        AND m.message_type <> ALL($4::text[])
        AND ${notUnverifiedSpeechSql('m')}
        AND (m.created_at < t.created_at OR (m.created_at = t.created_at AND m.message_id <= t.message_id))
      ORDER BY m.created_at DESC, m.message_id DESC
      LIMIT $3`,
    [sessionId, messageId, historyLimit, BOOKKEEPING_MESSAGE_TYPES],
  );
  const history = result.rows.reverse();
  const turn = history.find((m) => String(m.message_id) === String(messageId)) ?? null;
  return {
    content: turn?.content ?? null,
    saidAt: turn ? new Date(turn.created_at) : null,
    history,
    ...base,
  };
}

// ---- the conversation as it stood at a turn (re-scoring) --------------------

export interface RiskContextAsOf {
  /** When the turn's risk row was written. */
  turnAt: Date;
  unflaggedAt: Date | null;
  /** 'flagged' crisis events of the session written BEFORE the turn's row,
   *  leaving out the ones the unknown-turn floor wrote (they are not
   *  assessments). */
  flags: Array<{ severity: string | null; at: Date }>;
  /** Risk rows of the session written BEFORE the turn's row, newest first. */
  recent: Array<{ risk_score: number; score_factors: unknown; calculated_at: Date }>;
}

/**
 * What the session's risk looked like when a turn was said, for re-scoring it
 * later: the risk rows and the flag events that existed BEFORE the turn's own
 * risk row (`historyId`), and nothing after. The turn's own row (its unknown
 * mark) is not in it, nor is the medium flag the floor gave the session for
 * it, nor any turn said afterwards: a re-score that read the session as it is
 * NOW would be told the session is flagged (by the floor itself) and would
 * read later turns as the run-up to an earlier one. `floorFactor` is the
 * label every floor flag carries (services/unknownTurnFloor
 * UNKNOWN_FLOOR_FACTOR). Earlier unknown turns that have been re-scored since
 * count at their real score. Null when the turn's row or session is gone.
 */
export async function getRiskContextAsOf(
  sessionId: string,
  historyId: number,
  floorFactor: string,
  rowLimit: number,
): Promise<RiskContextAsOf | null> {
  const result = await pool.query<{
    turn_at: Date;
    crisis_unflagged_at: Date | null;
    flags: Array<{ severity: string | null; at: string }> | null;
    recent: Array<{ risk_score: number; score_factors: unknown; calculated_at: string }> | null;
  }>(
    `SELECT t.calculated_at AS turn_at,
            ts.crisis_unflagged_at,
            (SELECT COALESCE(json_agg(json_build_object('severity', ce.severity, 'at', ce.created_at)), '[]'::json)
               FROM crisis_events ce
              WHERE ce.session_id = t.session_id
                AND ce.event_type = 'flagged'
                AND ce.created_at < t.calculated_at
                AND NOT COALESCE(ce.risk_factors @> jsonb_build_array($3::text), FALSE)) AS flags,
            (SELECT COALESCE(json_agg(json_build_object('risk_score', r.risk_score,
                                                        'score_factors', r.score_factors,
                                                        'calculated_at', r.calculated_at)
                                      ORDER BY r.calculated_at DESC, r.history_id DESC), '[]'::json)
               FROM (SELECT h.history_id, h.risk_score, h.score_factors, h.calculated_at
                       FROM risk_score_history h
                      WHERE h.session_id = t.session_id
                        AND h.history_id < t.history_id
                        AND h.calculated_at <= t.calculated_at
                      ORDER BY h.calculated_at DESC, h.history_id DESC
                      LIMIT $4::int) r) AS recent
       FROM risk_score_history t
       JOIN therapy_sessions ts ON ts.session_id = t.session_id
      WHERE t.history_id = $2 AND t.session_id = $1 /* session-risk-context-asof */`,
    [sessionId, historyId, floorFactor, rowLimit],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    turnAt: new Date(row.turn_at),
    unflaggedAt: row.crisis_unflagged_at ? new Date(row.crisis_unflagged_at) : null,
    flags: (row.flags ?? []).map((f) => ({ severity: f.severity, at: new Date(f.at) })),
    recent: (row.recent ?? []).map((r) => ({
      risk_score: Number(r.risk_score) || 0,
      score_factors: r.score_factors,
      calculated_at: new Date(r.calculated_at),
    })),
  };
}

/**
 * The run-up to a turn for the trajectory bonus of its re-score: the newest
 * risk rows written BEFORE the turn's own row, newest first (the live read is
 * crisisDetection trackEmotionalTrajectory, which takes the session's newest
 * rows whatever they are). `excludeMessageIds`: the earlier parts of the same
 * sentence, as live.
 */
export async function getTrajectoryRowsAsOf(
  sessionId: string,
  historyId: number,
  excludeMessageIds: string[],
  limit: number,
): Promise<Array<{ risk_score: number; calculated_at: Date }>> {
  const result = await pool.query<{ risk_score: number; calculated_at: Date }>(
    `SELECT h.risk_score, h.calculated_at
       FROM risk_score_history h
       JOIN risk_score_history t ON t.history_id = $2 AND t.session_id = h.session_id
      WHERE h.session_id = $1
        AND h.history_id < t.history_id
        AND h.calculated_at <= t.calculated_at
        AND (h.message_id IS NULL OR NOT (h.message_id::text = ANY($3::text[])))
      ORDER BY h.calculated_at DESC, h.history_id DESC
      LIMIT $4::int /* trajectory-asof */`,
    [sessionId, historyId, excludeMessageIds, limit],
  );
  return result.rows;
}

// ---- one "risk UNKNOWN" page per participant per incident -------------------

/** The intervention row that says an unknown-turn page was asked for. */
export const UNKNOWN_TURN_PAGE_CLAIM_EVENT = 'unknown_turn_page_claim';

export interface UnknownTurnPageClaim {
  /** This call took the claim: the page goes out. False: one was already
   *  asked for inside the window, for this participant or this chain. */
  claimed: boolean;
  /** The claim row: this call's, or the earlier one. */
  actionId: number | null;
  /** The session the standing claim is on. */
  sessionId: string;
  /** How long ago the standing claim was made (0 for this call's own). */
  ageSeconds: number;
}

/**
 * Take the one "risk UNKNOWN" page of this participant's incident, or learn
 * that it has been taken. Decided in the database, under an advisory lock
 * keyed on the participant, so it holds across app instances and across the
 * session ids of one incident (the voice call and the typed chat that
 * continues it): a claim made inside `windowSeconds` on any session of the
 * same account, or (for a participant with no account) on any of
 * `chainSessionIds`, stands for this one too. Throws on a failed read or
 * write; the caller then pages (not knowing is not "already told").
 */
export async function claimUnknownTurnPage(
  sessionId: string,
  chainSessionIds: string[],
  windowSeconds: number,
  details: Record<string, unknown> = {},
): Promise<UnknownTurnPageClaim> {
  const ids = [...new Set([sessionId, ...chainSessionIds])];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const owner = await client.query<{ user_id: number | null }>(
      `SELECT user_id FROM therapy_sessions WHERE session_id = $1`,
      [sessionId],
    );
    const userId = owner.rows[0]?.user_id ?? null;
    // An account is one participant whatever the session; without one, the
    // incident's first session id stands for the chain (sorted, so every
    // member of the chain takes the same lock).
    const lockKey = userId !== null ? `user:${userId}` : `session:${[...ids].sort()[0]}`;
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('unknown_turn_page'), hashtext($1))`, [lockKey]);
    const prior = await client.query<{ action_id: number | string; session_id: string; age_s: number | string }>(
      `SELECT ia.action_id, ia.session_id, EXTRACT(EPOCH FROM (now() - ia.performed_at)) AS age_s
         FROM intervention_actions ia
         JOIN therapy_sessions ts ON ts.session_id = ia.session_id
        WHERE ia.action_type = 'external_api_called'
          AND ia.action_details->>'event' = $4
          AND ia.performed_at > now() - make_interval(secs => $3::int)
          AND (ia.session_id = ANY($1::text[]) OR ($2::int IS NOT NULL AND ts.user_id = $2::int))
        ORDER BY ia.performed_at DESC
        LIMIT 1`,
      [ids, userId, windowSeconds, UNKNOWN_TURN_PAGE_CLAIM_EVENT],
    );
    if (prior.rows[0]) {
      await client.query('COMMIT');
      return {
        claimed: false,
        actionId: Number(prior.rows[0].action_id),
        sessionId: prior.rows[0].session_id,
        ageSeconds: Math.max(0, Math.round(Number(prior.rows[0].age_s))),
      };
    }
    const inserted = await client.query<{ action_id: number | string }>(
      `INSERT INTO intervention_actions (session_id, action_type, action_details)
       VALUES ($1, 'external_api_called', $2)
       RETURNING action_id`,
      [sessionId, JSON.stringify({ ...details, event: UNKNOWN_TURN_PAGE_CLAIM_EVENT, windowSeconds })],
    );
    await client.query('COMMIT');
    return { claimed: true, actionId: Number(inserted.rows[0]?.action_id), sessionId, ageSeconds: 0 };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Give a claim back: its page could not even be asked for, so the next
 *  unknown turn of the incident must be able to page. The row stays (the
 *  table is a record), marked released, and no longer counts as a claim. */
export async function releaseUnknownTurnPageClaim(actionId: number): Promise<void> {
  await pool.query(
    `UPDATE intervention_actions
        SET action_details = action_details || jsonb_build_object('event', $3::text, 'releasedAt', now())
      WHERE action_id = $1 AND action_type = 'external_api_called' AND action_details->>'event' = $2`,
    [actionId, UNKNOWN_TURN_PAGE_CLAIM_EVENT, `${UNKNOWN_TURN_PAGE_CLAIM_EVENT}_released`],
  );
}

// ---- a scored turn whose response is owed (audit row 16, path a) ------------
//
// The same pattern as `unknown_turn.rescore = 'acting'` above, for a turn that
// WAS scored when it was said. A turn the pipeline scores medium or high (or
// floors at medium, a scorer or pipeline exception included) has its verdict
// stored with its score, on its own risk row, under score_factors.response:
//   { state: 'acting', act }                      written with the row: the
//                                                 response (card, steer, flag,
//                                                 page) is owed; `act` is the
//                                                 verdict to respond to
//   { ..., actingAt, claimedBy, resumes }         one instance is finishing it
//   { state: 'done', actedAt }                    the pipeline responded
//   { state: 'steer_never_delivered', endedAt, reason }
//                                                 the staff side of the response
//                                                 was made; the debt of its
//                                                 safety-protocol steer was
//                                                 closed as never injected
//                                                 (owed_steer_never_injected).
//                                                 Not 'done'
//   { state: 'steer_not_on_record', endedAt, reason }
//                                                 the same, resumed too late to
//                                                 steer (resumed_too_late): no
//                                                 steer for the turn is on
//                                                 record, which is all that is
//                                                 known. Not 'done'
//   { state: 'withdrawn', endedAt, reason }       closed without responding,
//                                                 for a recorded reason (staff
//                                                 unflagged the session after
//                                                 the turn)
//   { state: 'abandoning', abandoningAt, reason } given up; its staff record
//                                                 (event and work item) is
//                                                 being written
//   { state: 'abandoned', endedAt, reason }       given up, and recorded
//
// EVERY write here names the row by its own id (history_id). A debt is never
// closed or claimed by (session, message id): several rows can share those (a
// re-sent transcript batch scores the same message twice; check-ins and
// unsaved voice turns have no message id at all), and closing one of them
// must not close another turn's debt.
//
// The pipeline marks the row done when its response ran to the end. A row
// still 'acting' after `staleSeconds` belongs to a pipeline that failed or a
// process that stopped: any instance claims it (one conditional UPDATE) and
// finishes the response from the stored verdict. Unconditional: not behind a
// switch, since it only acts when a response did not complete.

/** The response to a scored turn is owed and nobody has finished it. */
const RESPONSE_ACTING_SQL = (alias: string): string => `${alias}.score_factors #>> '{response,state}' = 'acting'`;

export interface ClaimedResponseAct {
  historyId: number;
  sessionId: string;
  messageId: number | null;
  /** Age of the turn's row by the database clock. */
  ageMs: number;
  /** When the turn's row was written. */
  turnAt: Date;
  source: string | null;
  /** The verdict stored with the score. */
  act: unknown;
  /** How many times the response has been resumed, this claim included. */
  resumes: number;
}

interface ResponseClaimRow {
  history_id: number | string;
  session_id: string;
  message_id: number | string | null;
  age_ms: number | string;
  turn_at: Date;
  source: string | null;
  act: unknown;
  resumes: number | string | null;
}

const RESPONSE_CLAIM_SET_SQL = (claimedByParam: number): string => `score_factors = jsonb_set(
              h.score_factors,
              '{response}',
              (h.score_factors->'response')
                || jsonb_build_object('actingAt', now(), 'claimedBy', $${claimedByParam}::text,
                                      'resumes', COALESCE((h.score_factors #>> '{response,resumes}')::int, 0) + 1))`;

const RESPONSE_CLAIM_RETURNING_SQL = `h.history_id, h.session_id, h.message_id,
                EXTRACT(EPOCH FROM (now() - h.calculated_at)) * 1000 AS age_ms,
                h.calculated_at AS turn_at,
                h.score_factors->>'source' AS source,
                h.score_factors #> '{response,act}' AS act,
                (h.score_factors #>> '{response,resumes}')::int AS resumes`;

function responseClaimFromRow(row: ResponseClaimRow): ClaimedResponseAct {
  return {
    historyId: Number(row.history_id),
    sessionId: row.session_id,
    messageId: row.message_id === null ? null : Number(row.message_id),
    ageMs: Number(row.age_ms),
    turnAt: new Date(row.turn_at),
    source: row.source,
    act: row.act,
    resumes: Number(row.resumes ?? 1),
  };
}

/**
 * Claim scored turns whose response is still owed: 'acting' and untouched for
 * `staleSeconds` (counted from the row's write, from the last heartbeat of
 * the pass that scored the turn (touchResponseAct), or from the last claim).
 * Oldest first, no older than `maxAgeSeconds`, resumed fewer than
 * `maxResumes` times. One conditional UPDATE, so one instance resumes each.
 * Never a demo, sandbox or harness session (notRescoredSessionSql).
 */
export async function claimResponseActs(
  limit: number,
  claimedBy: string,
  staleSeconds: number,
  maxAgeSeconds: number,
  maxResumes: number,
): Promise<ClaimedResponseAct[]> {
  const result = await pool.query<ResponseClaimRow>(
    `UPDATE risk_score_history h
        SET ${RESPONSE_CLAIM_SET_SQL(2)}
      WHERE h.history_id IN (
              SELECT c.history_id
                FROM risk_score_history c
                LEFT JOIN therapy_sessions ts ON ts.session_id = c.session_id
               WHERE c.calculated_at > now() - make_interval(secs => $4::int)
                 AND ${RESPONSE_ACTING_SQL('c')}
                 AND COALESCE((c.score_factors #>> '{response,actingAt}')::timestamptz, c.calculated_at)
                       < now() - make_interval(secs => $3::int)
                 AND COALESCE((c.score_factors #>> '{response,resumes}')::int, 0) < $5::int
                 AND NOT ${notRescoredSessionSql('ts', 'c')}
               ORDER BY c.calculated_at ASC
               LIMIT $1::int
                 FOR UPDATE OF c SKIP LOCKED)
      RETURNING ${RESPONSE_CLAIM_RETURNING_SQL}`,
    [limit, claimedBy, staleSeconds, maxAgeSeconds, maxResumes],
  );
  return result.rows.map(responseClaimFromRow);
}

/**
 * Claim the owed response of ONE risk row now, whatever its age: the prompt
 * retry the process that saw the response fail makes itself. By the row's own
 * id. Null when there is nothing to claim: the response was finished, or
 * another instance claimed it less than `freshSeconds` ago.
 */
export async function claimResponseActFor(
  historyId: number,
  claimedBy: string,
  freshSeconds: number,
): Promise<ClaimedResponseAct | null> {
  const result = await pool.query<ResponseClaimRow>(
    `UPDATE risk_score_history h
        SET ${RESPONSE_CLAIM_SET_SQL(2)}
      WHERE h.history_id = $1
        AND ${RESPONSE_ACTING_SQL('h')}
        AND ((h.score_factors #>> '{response,claimedBy}') IS NULL
             OR COALESCE((h.score_factors #>> '{response,actingAt}')::timestamptz, '-infinity')
                  < now() - make_interval(secs => $3::int))
      RETURNING ${RESPONSE_CLAIM_RETURNING_SQL}`,
    [historyId, claimedBy, freshSeconds],
  );
  return result.rows[0] ? responseClaimFromRow(result.rows[0]) : null;
}

/**
 * The pass that scored the turn is still responding to it: move the row's
 * `actingAt` forward so the backstop (claimResponseActs, which reads it) does
 * not take the response over while it is legitimately still being made (a
 * slow database). Only while nobody has claimed the row: once a resume holds
 * it the heartbeat does nothing. Returns whether the row was stamped.
 */
export async function touchResponseAct(historyId: number): Promise<boolean> {
  const result = await pool.query(
    `UPDATE risk_score_history h
        SET score_factors = jsonb_set(h.score_factors, '{response,actingAt}', to_jsonb(now()))
      WHERE h.history_id = $1
        AND ${RESPONSE_ACTING_SQL('h')}
        AND (h.score_factors #>> '{response,claimedBy}') IS NULL`,
    [historyId],
  );
  return (result.rowCount ?? 0) > 0;
}

const RESPONSE_END_SQL = (extra: string): string => `score_factors = jsonb_set(
              h.score_factors,
              '{response}',
              ((h.score_factors->'response') - 'act' - 'actingAt' - 'claimedBy')
                || jsonb_build_object(${extra}))`;

/** The response to this turn has been made: 'acting' becomes 'done' and the
 *  stored verdict is dropped. By the row's own id. Returns whether this call
 *  did it. */
export async function finishResponseAct(historyId: number): Promise<boolean> {
  const result = await pool.query(
    `UPDATE risk_score_history h
        SET ${RESPONSE_END_SQL(`'state', 'done', 'actedAt', now()`)}
      WHERE h.history_id = $1 AND ${RESPONSE_ACTING_SQL('h')}`,
    [historyId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Close an owed response WITHOUT making it, for a reason recorded on the row:
 * 'acting' becomes 'withdrawn'. Used when a person unflagged the session
 * after the turn was said: the response to that turn is not finished behind
 * their back. Returns whether this call did it.
 */
export async function withdrawResponseAct(historyId: number, reason: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE risk_score_history h
        SET ${RESPONSE_END_SQL(`'state', 'withdrawn', 'endedAt', now(), 'reason', $2::text`)}
      WHERE h.history_id = $1 AND ${RESPONSE_ACTING_SQL('h')}`,
    [historyId, reason],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Reasons a response is closed without its steer. */
export type SteerNeverDeliveredReason =
  | 'owed_steer_never_injected'
  | 'resumed_too_late'
  | 'protocol_resumed_too_late'
  | 'protocol_call_ended';

/** The state a response is closed in, by why its steer is missing. */
export const STATE_WITHOUT_STEER = {
  owed_steer_never_injected: 'steer_never_delivered',
  resumed_too_late: 'steer_not_on_record',
  protocol_resumed_too_late: 'protocol_not_on_record',
  protocol_call_ended: 'protocol_not_on_record',
} as const satisfies Record<SteerNeverDeliveredReason, string>;

/**
 * Close an owed response whose staff side was made (flag, alert, page) and
 * whose steer did not: 'acting' becomes 'steer_never_delivered' (its debt was
 * closed as never injected) or 'steer_not_on_record' (resumed too late, and
 * nothing says one was delivered) or 'protocol_not_on_record' (the same for
 * the safety protocol alone: too late, or the call is over), with the reason. NOT 'done': a reader of the row
 * can tell a response that was really made from one that was closed short
 * (audit row 16). The caller writes the staff record first. Returns whether
 * this call did it.
 */
export async function finishResponseActWithoutSteer(
  historyId: number,
  reason: SteerNeverDeliveredReason,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE risk_score_history h
        SET ${RESPONSE_END_SQL(`'state', $3::text, 'endedAt', now(), 'reason', $2::text`)}
      WHERE h.history_id = $1 AND ${RESPONSE_ACTING_SQL('h')}`,
    [historyId, reason, STATE_WITHOUT_STEER[reason]],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Claim the owed responses nobody could complete: still 'acting' and either
 * older than `maxAgeSeconds` or already resumed `maxResumes` times (and not
 * claimed within `staleSeconds`). TWO PHASES, like claimNeverAssessedTurns:
 * the claim makes the row 'abandoning' (no more resumes; the verdict is
 * dropped), and it becomes 'abandoned' (finishResponseAbandon) only after the
 * staff record is written. A claim never finished (the record failed, the
 * process stopped) is taken again after `staleSeconds`, so an abandonment is
 * never only a log line. Looks no further back than `lookbackSeconds`. Never
 * a demo, sandbox or harness session.
 */
export async function claimResponseAbandons(
  maxAgeSeconds: number,
  maxResumes: number,
  staleSeconds: number,
  lookbackSeconds: number,
): Promise<AbandonedResponse[]> {
  const result = await pool.query<AbandonRow>(
    `UPDATE risk_score_history h
        SET ${RESPONSE_END_SQL(
          `'state', 'abandoning', 'abandoningAt', now(), 'reason',
             COALESCE(h.score_factors #>> '{response,reason}',
               CASE WHEN h.calculated_at <= now() - make_interval(secs => $1::int)
                    THEN 'not_completed_in_time' ELSE 'resumed_too_often' END)`,
        )}
      WHERE h.history_id IN (
              SELECT c.history_id
                FROM risk_score_history c
                LEFT JOIN therapy_sessions ts ON ts.session_id = c.session_id
               WHERE c.calculated_at > now() - make_interval(secs => $4::int)
                 AND ((${RESPONSE_ACTING_SQL('c')}
                       AND COALESCE((c.score_factors #>> '{response,actingAt}')::timestamptz, c.calculated_at)
                             < now() - make_interval(secs => $3::int)
                       AND (c.calculated_at <= now() - make_interval(secs => $1::int)
                            OR COALESCE((c.score_factors #>> '{response,resumes}')::int, 0) >= $2::int))
                      OR (c.score_factors #>> '{response,state}' = 'abandoning'
                          AND (c.score_factors #>> '{response,abandoningAt}')::timestamptz
                                < now() - make_interval(secs => $3::int)))
                 AND NOT ${notRescoredSessionSql('ts', 'c')}
                 FOR UPDATE OF c SKIP LOCKED)
      RETURNING h.history_id, h.session_id, h.message_id,
                COALESCE(h.severity, h.score_factors #>> '{response,severity}') AS severity,
                (h.score_factors #>> '{response,resumes}')::int AS resumes,
                h.score_factors #>> '{response,reason}' AS reason`,
    [maxAgeSeconds, maxResumes, staleSeconds, lookbackSeconds],
  );
  return result.rows.map(abandonedFromRow);
}

/** The abandoned response has its staff record: 'abandoning' becomes
 *  'abandoned'. Returns whether this call did it. */
export async function finishResponseAbandon(historyId: number): Promise<boolean> {
  const result = await pool.query(
    `UPDATE risk_score_history h
        SET ${RESPONSE_END_SQL(`'state', 'abandoned', 'endedAt', now()`)}
      WHERE h.history_id = $1 AND h.score_factors #>> '{response,state}' = 'abandoning'`,
    [historyId],
  );
  return (result.rowCount ?? 0) > 0;
}

/** What of a turn's response is already on record (each read from the row the
 *  action itself writes), so a resumed response does none of it twice. */
export interface ResponseRecord {
  /** A risk steer (or the safety protocol) was delivered since the turn, or
   *  is a delivery debt asked for since the turn (still owed, or injected
   *  late). "Asked for": a resumed pass does not ask for a second copy. It is
   *  NOT proof of delivery; for a HIGH turn see `protocol`. */
  steer: boolean;
  /**
   * The SAFETY PROTOCOL steer of a high turn, since the turn, by what became
   * of it (audit row 16). A medium `risk_steering`, delivered or owed, is in
   * none of these: it never stands in for the protocol.
   *   injected       it reached the model: a `safety_protocol` row not marked
   *                  undelivered, or its debt in state 'injected'
   *   owed           its debt is open: asked for, NOT delivered
   *   neverInjected  its debt was closed without reaching the model (the call
   *                  ended, or it expired)
   *   storeMissing   migration 154 is not applied: no debt can be stored
   * Absent (a record built from memory): the caller falls back to `steer`.
   */
  protocol?: { injected: boolean; owed: boolean; neverInjected: boolean; storeMissing?: true };
  /** What this process's own pass did about the protocol, carried by its
   *  steps (never read from the database): injected it, or asked for it and
   *  had to hold it. */
  protocolHere?: 'sent' | 'owed';
  /** The risk-check requirement was delivered since the turn. */
  ladder: boolean;
  /** This turn's flag event is stored. */
  flag: boolean;
  /** This turn's 'auto_flag' row is stored. */
  autoFlag: boolean;
  /** The high-risk response ran ('high_risk_emergency') since the turn. */
  respond: boolean;
  /** A risk page for this turn was asked for (sent, folded, owed a retry or
   *  suppressed). */
  page: boolean;
  /** A crisis card of any kind was sent to the browser since the turn. */
  card: boolean;
  /** The HIGH card was sent since the turn: a row of reason 'high_risk',
   *  severity 'high', that is a card's own first emit (it has an emit_key).
   *  A medium card, a vendor-stop card and a replay row are not it. Absent
   *  (a record built from memory): the caller falls back to `card`. */
  highCard?: boolean;
  /** The high-risk response's actions other than its own row were carried
   *  out since the turn (its monitoring change is on record, which it makes
   *  after the safety protocol and the dashboard alert): a resumed pass
   *  then only writes the missing row. */
  respondActs?: boolean;
}

/** What a resumed response is decided from. */
export interface ResponseRecordRead {
  record: ResponseRecord;
  /** A person unflagged the session after the turn (after the late score,
   *  for a re-score). */
  unflaggedSince: boolean;
  /**
   * With `unflaggedSince`: had this turn's flag, alert row or page reached
   * the record BEFORE that unflag? The unflag stands either way: the
   * response is withdrawn. False: nothing says staff had been alerted to this
   * turn, so the withdrawal is said on the dashboards, not only recorded.
   */
  seenBeforeUnflag: boolean;
}

/** Seconds before the turn's row within which a page with NO tie to a turn,
 *  or a card, counts as this turn's: both go out when the turn scores, BEFORE
 *  its row is written. */
export const RESPONSE_EARLY_ACTION_MARGIN_S = 30;

/**
 * Read what is on record of the response to the turn of risk row `historyId`.
 * Null when the row is gone. Throws on a failed read: the caller then does
 * nothing and tries again later (a resumed response acts only on what it has
 * read).
 *
 * `base`:
 *   'turn'     a response to the turn as it was scored when said. Counted
 *              from the row's write. The flag and the alert row are tied to
 *              the turn's message id.
 *   'rescore'  the response to a LATE score of an unknown turn. Counted from
 *              the moment the late score was recorded (`rescoredAt`), so what
 *              the floor did for the turn earlier (its medium flag, on the
 *              same message; its medium steer) is not mistaken for the
 *              response to the real score.
 *
 * The page, how it is tied to the turn:
 *   - a page asked for while finishing carries the row's id
 *     (`paging.responseHistoryId`, or `rescoreHistoryId` for a re-score);
 *   - a page asked for when the turn scored carries its message id
 *     (`paging.turnMessageId`);
 *   - a turn with NO message id (a check-in, an unsaved voice turn) cannot be
 *     tied: any risk page of the session from RESPONSE_EARLY_ACTION_MARGIN_S
 *     before its row counts. That is the limit of this record.
 * The page of the high-risk response itself carries neither; it is covered by
 * `respond` (the caller treats a response on record as its page on record).
 */
export async function getResponseRecord(
  sessionId: string,
  historyId: number,
  base: 'turn' | 'rescore' = 'turn',
): Promise<ResponseRecordRead | null> {
  const since = base === 'rescore' ? RESCORED_AT_SQL('t') : 't.calculated_at';
  const idKey = base === 'rescore' ? 'rescoreHistoryId' : 'responseHistoryId';
  const result = await pool.query<{
    steer: boolean;
    ladder: boolean;
    flag: boolean;
    auto_flag: boolean;
    respond: boolean;
    respond_acts: boolean;
    page: boolean;
    protocol: boolean;
    unflagged_since: boolean | null;
    seen_before_unflag: boolean | null;
    since: Date;
  }>(
    `SELECT ${since} AS since,
            EXISTS (SELECT 1 FROM intervention_actions ia
                     WHERE ia.session_id = t.session_id
                       AND ia.performed_at >= ${since}
                       AND ia.action_type IN ('risk_steering', 'safety_protocol')
                       AND COALESCE(ia.action_details->>'trigger', '') <> 'risk_check_required'
                       AND COALESCE(ia.action_details->>'delivered', '') <> 'false') AS steer,
            /* the safety protocol itself, delivered: never a risk_steering row */
            EXISTS (SELECT 1 FROM intervention_actions ia
                     WHERE ia.session_id = t.session_id
                       AND ia.performed_at >= ${since}
                       AND ia.action_type = 'safety_protocol'
                       AND COALESCE(ia.action_details->>'delivered', '') <> 'false') AS protocol,
            EXISTS (SELECT 1 FROM intervention_actions ia
                     WHERE ia.session_id = t.session_id
                       AND ia.performed_at >= ${since}
                       AND ia.action_type = 'risk_steering'
                       AND ia.action_details->>'trigger' = 'risk_check_required'
                       AND COALESCE(ia.action_details->>'delivered', '') <> 'false') AS ladder,
            (EXISTS (SELECT 1 FROM crisis_events ce
                     WHERE ce.session_id = t.session_id
                       AND ce.event_type = 'flagged'
                       ${base === 'rescore' ? `AND ce.created_at >= ${since}` : ''}
                       AND ((t.message_id IS NOT NULL AND ce.message_id::text = t.message_id::text)
                            OR (t.message_id IS NULL AND ce.created_at >= ${since})))
              /* or a flag written for THIS row by a keyed writer
                 (flagSessionCrisis historyId) */
              OR (t.score_factors #>> '{response,${base === 'rescore' ? 'rescoreFlagAt' : 'flagAt'}}') IS NOT NULL) AS flag,
            EXISTS (SELECT 1 FROM intervention_actions ia
                     WHERE ia.session_id = t.session_id
                       AND ia.performed_at >= ${since}
                       AND ia.action_type = 'auto_flag'
                       AND (t.message_id IS NULL
                            OR ia.action_details->>'messageId' = t.message_id::text)) AS auto_flag,
            EXISTS (SELECT 1 FROM intervention_actions ia
                     WHERE ia.session_id = t.session_id
                       AND ia.performed_at >= ${since}
                       AND ia.action_type = 'high_risk_emergency') AS respond,
            EXISTS (SELECT 1 FROM intervention_actions ia
                     WHERE ia.session_id = t.session_id
                       AND ia.performed_at >= ${since}
                       AND ia.action_type = 'monitoring_increased'
                       AND ia.action_details->>'newFrequency' = 'critical') AS respond_acts,
            EXISTS (SELECT 1 FROM intervention_actions ia
                     WHERE ia.session_id = t.session_id
                       AND ia.action_type IN ('crisis_sms_alert', 'external_api_called')
                       AND ia.action_details #>> '{paging,kind}' = 'risk'
                       AND (ia.action_details #>> '{paging,${idKey}}' = t.history_id::text
                            ${
                              base === 'rescore'
                                ? ''
                                : `OR (t.message_id IS NOT NULL
                                AND ia.action_details #>> '{paging,turnMessageId}' = t.message_id::text)
                            OR (t.message_id IS NULL
                                AND ia.performed_at >= ${since} - make_interval(secs => $3::int))`
                            })) AS page,
            (SELECT ts.crisis_unflagged_at > ${since}
               FROM therapy_sessions ts WHERE ts.session_id = t.session_id) AS unflagged_since,
            /* this turn's flag event, keyed flag, alert row or page, on
               record no later than the unflag */
            (SELECT ts.crisis_unflagged_at IS NOT NULL AND (
                      EXISTS (SELECT 1 FROM crisis_events ce
                               WHERE ce.session_id = t.session_id
                                 AND ce.event_type = 'flagged'
                                 AND ce.created_at <= ts.crisis_unflagged_at
                                 ${base === 'rescore' ? `AND ce.created_at >= ${since}` : ''}
                                 AND ((t.message_id IS NOT NULL AND ce.message_id::text = t.message_id::text)
                                      OR (t.message_id IS NULL AND ce.created_at >= ${since})))
                      OR (t.score_factors #>> '{response,${base === 'rescore' ? 'rescoreFlagAt' : 'flagAt'}}')::timestamptz
                           <= ts.crisis_unflagged_at
                      OR EXISTS (SELECT 1 FROM intervention_actions ia
                                  WHERE ia.session_id = t.session_id
                                    AND ia.performed_at >= ${since}
                                    AND ia.performed_at <= ts.crisis_unflagged_at
                                    AND ia.action_type = 'auto_flag'
                                    AND (t.message_id IS NULL
                                         OR ia.action_details->>'messageId' = t.message_id::text))
                      OR EXISTS (SELECT 1 FROM intervention_actions ia
                                  WHERE ia.session_id = t.session_id
                                    AND ia.performed_at <= ts.crisis_unflagged_at
                                    AND ia.action_type IN ('crisis_sms_alert', 'external_api_called')
                                    AND ia.action_details #>> '{paging,kind}' = 'risk'
                                    AND (ia.action_details #>> '{paging,${idKey}}' = t.history_id::text
                                         ${
                                           base === 'rescore'
                                             ? ''
                                             : `OR (t.message_id IS NOT NULL
                                             AND ia.action_details #>> '{paging,turnMessageId}' = t.message_id::text)`
                                         })))
               FROM therapy_sessions ts WHERE ts.session_id = t.session_id) AS seen_before_unflag
       FROM risk_score_history t
      WHERE t.history_id = $2 AND t.session_id = $1 /* response-record */`,
    // The margin ($3) is only in the statement for base 'turn'.
    base === 'rescore' ? [sessionId, historyId] : [sessionId, historyId, RESPONSE_EARLY_ACTION_MARGIN_S],
  );
  const row = result.rows[0];
  if (!row) return null;
  // The card, from crisis_resource_emits. `card`: any card row since the
  // turn (what a medium turn's card is checked against, as before).
  // `highCard`: THIS turn's high card, which only a row of reason
  // 'high_risk' and severity 'high' that is a card's own first emit (it
  // carries the emit_key the browser confirms) can be: a medium card, a
  // vendor-stop card and a replay row (no emit_key) are none of them, and
  // counting one made a resumed HIGH response skip its card, so the HIGH-only
  // "not shown" alert never armed (audit row 16 / row 1).
  let card = false;
  let highCard = false;
  const cardMargin = base === 'rescore' ? 0 : RESPONSE_EARLY_ACTION_MARGIN_S;
  const cardRows = async (highOnly: 'no' | 'keyed' | 'unkeyed'): Promise<boolean> => {
    const emits = await pool.query(
      `SELECT 1 FROM crisis_resource_emits e
        WHERE e.session_id = $1
          AND e.emitted_at >= $2::timestamptz - make_interval(secs => $3::int)
          ${
            highOnly === 'no'
              ? ''
              : `AND e.reason = 'high_risk' AND e.severity = 'high' AND ${
                  highOnly === 'keyed' ? 'e.emit_key IS NOT NULL' : `e.delivery = 'room_emit'`
                }`
          }
        LIMIT 1`,
      [sessionId, row.since, cardMargin],
    );
    return emits.rows.length > 0;
  };
  try {
    card = await cardRows('no');
    try {
      highCard = card && (await cardRows('keyed'));
    } catch (err) {
      // Migration 153 not applied (no emit_key column): the card's own first
      // emit is its 'room_emit' row.
      if ((err as { code?: string } | null)?.code !== '42703') throw err;
      highCard = card && (await cardRows('unkeyed'));
    }
  } catch (err) {
    // Migration 149 not applied: nothing says a card was sent.
    if ((err as { code?: string } | null)?.code !== '42P01') throw err;
  }
  // A steer (or the ladder requirement) asked for since the turn that is a
  // delivery DEBT (owed_safety_steers, migration 154): still owed to the
  // call, or injected late. It was ASKED FOR: the debt is delivered by
  // whichever instance holds the sideband, and closed and recorded as never
  // injected if it cannot be, so a resumed response does not ask for a
  // second copy (`steer`, `ladder`). That is not delivery: what became of a
  // HIGH turn's safety protocol is reported by state (`protocol`), and a
  // resumed response is only done when it reached the model. Without
  // migration 154 nothing is owed on record.
  const debt = await getSteerDebtSince(sessionId, row.since);
  return {
    record: {
      steer: row.steer === true || debt.steer,
      protocol: {
        injected: row.protocol === true || debt.protocolInjected,
        owed: debt.protocolOwed,
        neverInjected: debt.protocolNeverInjected,
        ...(debt.storeMissing ? { storeMissing: true as const } : {}),
      },
      highCard,
      ladder: row.ladder === true || debt.ladder,
      flag: row.flag === true,
      autoFlag: row.auto_flag === true,
      respond: row.respond === true,
      page: row.page === true,
      card,
      respondActs: row.respond_acts === true,
    },
    unflaggedSince: row.unflagged_since === true,
    seenBeforeUnflag: row.seen_before_unflag === true,
  };
}

/**
 * Did a person unflag this session after `since`? For a response being
 * finished with no risk row to read it from (the row's write failed). Throws
 * on a failed read.
 */
export async function sessionUnflaggedSince(sessionId: string, since: Date): Promise<boolean> {
  const result = await pool.query<{ unflagged: boolean | null }>(
    `SELECT ts.crisis_unflagged_at > $2::timestamptz AS unflagged
       FROM therapy_sessions ts WHERE ts.session_id = $1`,
    [sessionId, since],
  );
  return result.rows[0]?.unflagged === true;
}

/**
 * The same question as `seenBeforeUnflag`, for a turn with no risk row: was
 * its flag event, its alert row or its page on record no later than the
 * session's unflag? By the turn's message id, or, for a turn without one, any
 * flag or alert row since `since`. Throws on a failed read.
 */
export async function turnAlertedBeforeUnflag(
  sessionId: string,
  messageId: number | null,
  since: Date,
): Promise<boolean> {
  const result = await pool.query<{ seen: boolean | null }>(
    `SELECT ts.crisis_unflagged_at IS NOT NULL AND (
              EXISTS (SELECT 1 FROM crisis_events ce
                       WHERE ce.session_id = ts.session_id
                         AND ce.event_type = 'flagged'
                         AND ce.created_at <= ts.crisis_unflagged_at
                         AND (ce.message_id::text = $2::text
                              OR ($2::text IS NULL AND ce.created_at >= $3::timestamptz)))
              OR EXISTS (SELECT 1 FROM intervention_actions ia
                          WHERE ia.session_id = ts.session_id
                            AND ia.performed_at <= ts.crisis_unflagged_at
                            AND ia.action_type = 'auto_flag'
                            AND (ia.action_details->>'messageId' = $2::text
                                 OR ($2::text IS NULL AND ia.performed_at >= $3::timestamptz)))
              OR EXISTS (SELECT 1 FROM intervention_actions ia
                          WHERE ia.session_id = ts.session_id
                            AND ia.performed_at <= ts.crisis_unflagged_at
                            AND ia.action_type IN ('crisis_sms_alert', 'external_api_called')
                            AND ia.action_details #>> '{paging,kind}' = 'risk'
                            AND ia.action_details #>> '{paging,turnMessageId}' = $2::text)) AS seen
       FROM therapy_sessions ts WHERE ts.session_id = $1`,
    [sessionId, messageId === null ? null : String(messageId), since],
  );
  return result.rows[0]?.seen === true;
}

/**
 * Is the "safety protocol never injected" event of this turn's debt already
 * on record: the one the owed steer's own close writes
 * (owedSteers recordNeverInjected), or this response's own from a pass that
 * could not close its row? A response is then closed without a second one.
 * False on a database without the events table; throws on any other failed read.
 */
export async function protocolNeverInjectedEventOnRecord(
  sessionId: string,
  since: Date,
  historyId: number | null,
): Promise<boolean> {
  try {
    const result = await pool.query(
      `SELECT 1 FROM session_integrity_events e
        WHERE e.session_id = $1
          AND e.kind = 'pipeline_error_after_scoring'
          AND e.reason = 'safety_steer_never_injected'
          AND e.occurred_at >= $2::timestamptz
          AND (e.detail->>'steer' = 'safety_protocol' OR e.detail->>'history_id' = $3::text)
        LIMIT 1`,
      [sessionId, since, historyId === null ? null : String(historyId)],
    );
    return result.rows.length > 0;
  } catch (err) {
    if ((err as { code?: string } | null)?.code !== '42P01') throw err;
    return false;
  }
}
