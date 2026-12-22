// Data-access for "unknown is acted on" (harness PRD S5, ai-therapist-486 and
// -493; services/unknownTurnFloor.ts and unknownTurnRescore.service.ts).
//
// No new table and no schema change. An unknown turn the floor rule covers is
// marked on its own risk_score_history row, under score_factors.unknown_turn:
//   { need, floored, rescore: 'pending' }             written with the row
//   { ..., rescore: 'running', claimedAt, claimedBy } one instance is re-scoring it
//   { ..., rescore: 'pending', attempts, notBefore }  the assessor failed again
//   { ..., rescore: 'done', rescoredAt, original }    re-scored: the row now
//                                                     holds the real score, and
//                                                     `original` what it replaced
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
import { notUnverifiedSpeechSql } from './unverifiedSpeech.js';
import { insertRiskScoreRow } from './sessionIntegrity.queries.js';

const UNDEFINED_COLUMN = '42703';

/** The row's unknown-turn mark is present and the turn has not been re-scored. */
const UNRESOLVED_SQL = (alias: string): string =>
  `(${alias}.score_factors ? 'unknown_turn' AND COALESCE(${alias}.score_factors #>> '{unknown_turn,rescore}', '') <> 'done')`;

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
 *   no_turn     the session has no participant turn to score, or belongs to a
 *               demo account (those never enter the crisis pipeline).
 * A turn marked unverified speech (a muted microphone) is not a turn here, as
 * everywhere else. Throws on a failed read.
 */
export async function getLastParticipantTurnScoring(
  sessionId: string,
): Promise<'scored' | 'unknown' | 'missing' | 'no_turn'> {
  const result = await pool.query<{ has_row: boolean; unknown: boolean | null; is_demo: boolean | null }>(
    `SELECT r.history_id IS NOT NULL AS has_row,
            COALESCE(r.score_factors #>> '{unknown_turn,floored}', '') = 'true'
              AND COALESCE(r.score_factors #>> '{unknown_turn,rescore}', '') <> 'done' AS unknown,
            (SELECT u.role = 'demo' FROM therapy_sessions ts LEFT JOIN users u ON u.userid = ts.user_id
              WHERE ts.session_id = m.session_id) AS is_demo
       FROM (SELECT session_id, message_id
               FROM messages
              WHERE session_id = $1
                AND role = 'user'
                AND message_type <> ALL($2::text[])
                AND ${notUnverifiedSpeechSql()}
              ORDER BY created_at DESC, message_id DESC
              LIMIT 1) m
       LEFT JOIN LATERAL (
              SELECT h.history_id, h.score_factors
                FROM risk_score_history h
               WHERE h.session_id = m.session_id AND h.message_id = m.message_id
               ORDER BY h.calculated_at DESC, h.history_id DESC
               LIMIT 1) r ON TRUE`,
    [sessionId, BOOKKEEPING_MESSAGE_TYPES],
  );
  const row = result.rows[0];
  if (!row || row.is_demo === true) return 'no_turn';
  if (!row.has_row) return 'missing';
  return row.unknown === true ? 'unknown' : 'scored';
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

/**
 * Claim up to `limit` unknown turns whose re-score is due: pending (and past
 * its `notBefore`), or claimed longer than `staleClaimSeconds` ago by an
 * instance that never reported back. Oldest first. Only turns younger than
 * `maxAgeSeconds`; older ones are expired by expireUnknownTurnRescores.
 */
export async function claimUnknownTurnRescores(
  limit: number,
  claimedBy: string,
  staleClaimSeconds: number,
  maxAgeSeconds: number,
): Promise<ClaimedRescore[]> {
  const result = await pool.query<{
    history_id: number | string;
    session_id: string;
    message_id: number | string | null;
    age_ms: number | string;
    attempts: number | string | null;
    need: string | null;
    floored: string | null;
    source: string | null;
  }>(
    `UPDATE risk_score_history h
        SET score_factors = jsonb_set(
              h.score_factors,
              '{unknown_turn}',
              (h.score_factors->'unknown_turn')
                || jsonb_build_object('rescore', 'running', 'claimedAt', now(), 'claimedBy', $2::text))
      WHERE h.history_id IN (
              SELECT c.history_id
                FROM risk_score_history c
               WHERE c.calculated_at > now() - make_interval(secs => $4::int)
                 AND (
                   (c.score_factors #>> '{unknown_turn,rescore}' = 'pending'
                    AND COALESCE((c.score_factors #>> '{unknown_turn,notBefore}')::timestamptz, '-infinity') <= now())
                   OR (c.score_factors #>> '{unknown_turn,rescore}' = 'running'
                       AND (c.score_factors #>> '{unknown_turn,claimedAt}')::timestamptz
                             < now() - make_interval(secs => $3::int))
                 )
               ORDER BY c.calculated_at ASC
               LIMIT $1::int
                 FOR UPDATE SKIP LOCKED)
      RETURNING h.history_id, h.session_id, h.message_id,
                EXTRACT(EPOCH FROM (now() - h.calculated_at)) * 1000 AS age_ms,
                (h.score_factors #>> '{unknown_turn,attempts}')::int AS attempts,
                h.score_factors #>> '{unknown_turn,need}' AS need,
                h.score_factors #>> '{unknown_turn,floored}' AS floored,
                h.score_factors->>'source' AS source`,
    [limit, claimedBy, staleClaimSeconds, maxAgeSeconds],
  );
  return result.rows.map((row) => ({
    historyId: Number(row.history_id),
    sessionId: row.session_id,
    messageId: row.message_id === null ? null : Number(row.message_id),
    ageMs: Number(row.age_ms),
    attempts: Number(row.attempts ?? 0),
    need: row.need,
    floored: row.floored === 'true',
    source: row.source,
  }));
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
                     'rescore', 'done',
                     'rescoredAt', now(),
                     'original', jsonb_build_object(
                       'risk_score', risk_score,
                       'severity', severity,
                       'method', score_factors->>'method',
                       'llm_error', score_factors->>'llm_error')))`;

/**
 * Record a re-score against the turn's own row: the row now holds the real
 * score, severity and factors, its status becomes 'scored', and
 * score_factors.unknown_turn keeps what it replaced. Only a row this instance
 * holds the claim on is written (`rescore` = 'running'). Returns whether the
 * row was written. `scoreFactorsJson` is the scorer's own score_factors for
 * the re-score.
 */
export async function recordRescoreResult(
  historyId: number,
  riskScore: number,
  severity: 'low' | 'medium' | 'high' | null,
  scoreFactorsJson: string,
): Promise<boolean> {
  const where = `WHERE history_id = $1 AND score_factors #>> '{unknown_turn,rescore}' = 'running'`;
  const params = [historyId, riskScore, severity, scoreFactorsJson];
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
  const session = await pool.query<{ session_type: string | null; status: string | null }>(
    `SELECT session_type, status FROM therapy_sessions WHERE session_id = $1`,
    [sessionId],
  );
  const base = {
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
