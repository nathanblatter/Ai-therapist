// The stored facts utils/ladderAnswer.ts judges: the conversation since the
// ladder was first required, how the server scored the participant's turns in
// it, and the requirements that reached the model (harness PRD row 19). Read
// only with ladder_completion_enforced on, and only for a ladder whose steps
// alone read complete.
import { pool } from '../config/db.js';
import { BOOKKEEPING_MESSAGE_TYPES } from './crisis.queries.js';
import { notUnverifiedSpeechSql } from './unverifiedSpeech.js';
import { isUnknownAssessment, storedAssessmentStatus } from '../../shared/sessionIntegrity.js';
import { questionsIn, type AnswerScore, type IdeationAnswerRecord } from '../utils/ladderAnswer.js';

interface ScoreColumns {
  risk_score: number | string | null;
  severity: string | null;
  assessment_status: string | null;
  score_factors: { assessment_degraded?: boolean; llm_error?: string; third_party?: boolean } | null;
}

function answerScore(row: ScoreColumns): AnswerScore | null {
  if (row.risk_score === null) return null;
  const score = Number(row.risk_score);
  const status = storedAssessmentStatus({
    assessment_status: row.assessment_status,
    risk_score: score,
    score_factors: row.score_factors,
  });
  return {
    score,
    severity: row.severity,
    assessed: !isUnknownAssessment(status),
    ...(row.score_factors?.third_party === true ? { thirdParty: true } : {}),
  };
}

// Through to_jsonb: a database without migration 141 has no such column.
const SCORE_COLUMNS = (h: string): string =>
  `${h}.risk_score, ${h}.severity, to_jsonb(${h})->>'assessment_status' AS assessment_status, ${h}.score_factors`;

/** The last ideation step of the session, as $1. */
const LOGGED_AT = `(SELECT s.created_at FROM risk_check_steps s WHERE s.session_id = $1 AND s.step = 'ideation'
                     ORDER BY s.created_at DESC, s.check_step_id DESC LIMIT 1)`;

/** The delivered requirements of the session, as $1. */
const DELIVERED = `a.session_id = $1 AND a.action_type = 'risk_steering'
          AND a.action_details->>'trigger' = 'risk_check_required'
          AND a.action_details->>'delivered' = 'true'`;

/** Null: no ideation step is on record. THROWS when it cannot be read. */
export async function getIdeationAnswerRecord(sessionId: string): Promise<IdeationAnswerRecord | null> {
  // The recogniser the pipeline itself uses for "was that a safety question".
  const { asksSafetyQuestion } = await import('../services/crisisDetection.service.js');
  const [clock, turns, unsaved, requirements] = await Promise.all([
    pool.query<{ logged_at: Date | null; read_at: Date }>(
      `SELECT ${LOGGED_AT} AS logged_at, clock_timestamp() AS read_at`,
      [sessionId],
    ),
    // From shortly before the first requirement (its opener), or before the
    // step when none was made, to now: a disclosure after the "no" counts.
    pool.query<
      ScoreColumns & {
        role: string;
        message_type: string;
        at: Date;
        said: string | null;
        start_ms: number | string | null;
        span_ms: number | string | null;
      }
    >(
      `SELECT m.role, m.message_type, m.created_at AS at,
              CASE WHEN m.role = 'assistant' THEN m.content END AS said,
              CASE WHEN jsonb_typeof(m.metadata->'start_ms') = 'number'
                   THEN (m.metadata->>'start_ms')::numeric END AS start_ms,
              CASE WHEN jsonb_typeof(m.metadata->'start_ms') = 'number' AND jsonb_typeof(m.metadata->'end_ms') = 'number'
                   THEN (m.metadata->>'end_ms')::numeric - (m.metadata->>'start_ms')::numeric END AS span_ms,
              r.risk_score, r.severity, r.assessment_status, r.score_factors
         FROM messages m
         LEFT JOIN LATERAL (
                SELECT ${SCORE_COLUMNS('h')} FROM risk_score_history h
                 WHERE m.role = 'user' AND h.session_id = m.session_id AND h.message_id = m.message_id
                 ORDER BY h.calculated_at DESC, h.history_id DESC LIMIT 1) r ON TRUE
        WHERE m.session_id = $1
          AND m.role IN ('user', 'assistant')
          AND m.message_type <> ALL($2::text[])
          AND ${notUnverifiedSpeechSql('m')}
          AND m.created_at >= COALESCE((SELECT MIN(a.performed_at) FROM intervention_actions a WHERE ${DELIVERED}),
                                       ${LOGGED_AT}) - interval '10 minutes'
        ORDER BY m.created_at DESC, m.message_id DESC
        LIMIT 1000`,
      [sessionId, BOOKKEEPING_MESSAGE_TYPES],
    ),
    pool.query<ScoreColumns & { at: Date }>(
      `SELECT h.calculated_at AS at, ${SCORE_COLUMNS('h')}
         FROM risk_score_history h
        WHERE h.session_id = $1 AND h.message_id IS NULL
          AND h.score_factors->>'source' IS DISTINCT FROM 'checkin'`,
      [sessionId],
    ),
    pool.query<{ at: Date; score: number | string | null; held_ms: number | string | null }>(
      `SELECT a.performed_at AS at,
              CASE WHEN jsonb_typeof(a.action_details->'riskScore') = 'number'
                   THEN (a.action_details->>'riskScore')::numeric END AS score,
              CASE WHEN jsonb_typeof(a.action_details->'heldForMs') = 'number'
                   THEN (a.action_details->>'heldForMs')::numeric END AS held_ms
         FROM intervention_actions a
        WHERE ${DELIVERED}`,
      [sessionId],
    ),
  ]);
  const { logged_at: loggedAt, read_at: readAt } = clock.rows[0];
  if (loggedAt === null) return null;
  return {
    loggedAt: loggedAt.getTime(),
    readAt: readAt.getTime(),
    turns: turns.rows.reverse().map((t) => ({
      role: t.role,
      at: t.at.getTime(),
      voice: t.message_type !== 'text',
      spanMs: t.span_ms === null ? null : Math.max(0, Number(t.span_ms)),
      startMs: t.start_ms === null ? null : Number(t.start_ms),
      score: answerScore(t),
      ...(t.said === null ? {} : { questions: questionsIn(t.said, asksSafetyQuestion) }),
    })),
    unsaved: unsaved.rows.map((u) => ({ at: u.at.getTime(), score: answerScore(u) as AnswerScore })),
    requirements: requirements.rows.map((r) => ({
      at: r.at.getTime(),
      madeAt: r.at.getTime() - Number(r.held_ms ?? 0),
      score: r.score === null ? null : Number(r.score),
    })),
  };
}
