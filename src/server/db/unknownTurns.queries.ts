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

const UNDEFINED_COLUMN = '42703';

/** The row's unknown-turn mark is present and the turn has not been re-scored.
 *  ('acting' is re-scored: the row holds the real score already.) */
const UNRESOLVED_SQL = (alias: string): string =>
  `(${alias}.score_factors ? 'unknown_turn'
    AND COALESCE(${alias}.score_factors #>> '{unknown_turn,rescore}', '') NOT IN ('done', 'acting'))`;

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
 * Is there a FLOORED unknown turn that has not been re-scored, in these
 * sessions or (with a participant) in any of their sessions since `since`?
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
        AND h.score_factors #>> '{unknown_turn,floored}' = 'true'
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
 *   scored      it has a risk row, and that row is not a floored unknown turn:
 *               its scoring finished. (A turn whose assessment failed without
 *               the turn needing it, the periodic sweep in a calm session
 *               during an outage, is in this group: the floor rule does not
 *               cover it, here as everywhere else.)
 *   unknown     its newest risk row is a floored unknown turn that has not
 *               been re-scored;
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
            COALESCE(r.score_factors #>> '{unknown_turn,floored}', '') = 'true'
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
 * Is there, in this session, a floored unknown turn that has not been
 * re-scored? (The hand-off chat's own turns, for the return to voice.)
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
}): Promise<void> {
  await insertRiskScoreRow(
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
}

/**
 * Claim re-scored turns whose response is still owed: recorded as 'acting'
 * longer than `staleSeconds` ago and never finished (the process that scored
 * them stopped between recording the score and acting on it). One conditional
 * UPDATE, so one instance resumes each. Never a demo or harness session.
 */
export async function claimRescoreActs(
  limit: number,
  claimedBy: string,
  staleSeconds: number,
  lookbackSeconds: number,
): Promise<ClaimedRescoreAct[]> {
  const result = await pool.query<{
    history_id: number | string;
    session_id: string;
    message_id: number | string | null;
    age_ms: number | string;
    source: string | null;
    act: unknown;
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
                 AND c.score_factors #>> '{unknown_turn,rescore}' = 'acting'
                 AND (c.score_factors #>> '{unknown_turn,actingAt}')::timestamptz
                       < now() - make_interval(secs => $3::int)
                 AND NOT ${notRescoredSessionSql('ts', 'c')}
               ORDER BY c.calculated_at ASC
               LIMIT $1::int
                 FOR UPDATE OF c SKIP LOCKED)
      RETURNING h.history_id, h.session_id, h.message_id,
                EXTRACT(EPOCH FROM (now() - h.calculated_at)) * 1000 AS age_ms,
                h.score_factors->>'source' AS source,
                h.score_factors #> '{unknown_turn,act}' AS act`,
    [limit, claimedBy, staleSeconds, lookbackSeconds],
  );
  return result.rows.map((row) => ({
    historyId: Number(row.history_id),
    sessionId: row.session_id,
    messageId: row.message_id === null ? null : Number(row.message_id),
    ageMs: Number(row.age_ms),
    source: row.source,
    act: row.act,
  }));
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

/**
 * Has a page already been requested for the late score of this turn? Every
 * page a re-score asks for carries the turn's row id
 * (`paging.rescoreHistoryId`), whatever became of it (sent, folded, not
 * delivered and owed a retry, suppressed). A resumed response does not ask
 * again.
 */
export async function rescorePageOnRecord(sessionId: string, historyId: number): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1
       FROM intervention_actions ia
      WHERE ia.session_id = $1
        AND ia.action_type IN ('crisis_sms_alert', 'external_api_called')
        AND ia.action_details #>> '{paging,rescoreHistoryId}' = $2::text
      LIMIT 1`,
    [sessionId, String(historyId)],
  );
  return result.rows.length > 0;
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
