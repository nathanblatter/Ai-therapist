// The stored facts utils/ladderAnswer.ts judges: the conversation around the
// latest ideation step, how the server scored the participant's turns in it,
// and the ladder requirements that reached the model (harness PRD row 19).
// Read only with ladder_completion_enforced on, and only for a ladder that
// rests on an ideation answer logged as a no.
import { pool } from '../config/db.js';
import { BOOKKEEPING_MESSAGE_TYPES } from './crisis.queries.js';
import { notUnverifiedSpeechSql } from './unverifiedSpeech.js';
import { isUnknownAssessment, storedAssessmentStatus } from '../../shared/sessionIntegrity.js';
import type { AnswerScore, IdeationAnswerRecord } from '../utils/ladderAnswer.js';

/** The requirement's trigger score when its row does not say (crisisIntervention
 *  DEFAULT_RISK_CHECK_MIN_SCORE; every row written since ai-therapist-198 does). */
const DEFAULT_THRESHOLD = 40;

interface ScoreColumns {
  risk_score: number | string | null;
  severity: string | null;
  assessment_status: string | null;
  score_factors: { assessment_degraded?: boolean; llm_error?: string } | null;
}

function answerScore(row: ScoreColumns): AnswerScore | null {
  if (row.risk_score === null) return null;
  const score = Number(row.risk_score);
  const status = storedAssessmentStatus({
    assessment_status: row.assessment_status,
    risk_score: score,
    score_factors: row.score_factors,
  });
  return { score, severity: row.severity, assessed: !isUnknownAssessment(status) };
}

// Through to_jsonb: a database without migration 141 has no such column.
const SCORE_COLUMNS = (h: string): string =>
  `${h}.risk_score, ${h}.severity, to_jsonb(${h})->>'assessment_status' AS assessment_status, ${h}.score_factors`;

/** The last ideation step of the session, as $1. */
const LOGGED_AT = `(SELECT s.created_at FROM risk_check_steps s WHERE s.session_id = $1 AND s.step = 'ideation'
                     ORDER BY s.created_at DESC, s.check_step_id DESC LIMIT 1)`;

/** Null: no ideation step is on record. THROWS when it cannot be read. */
export async function getIdeationAnswerRecord(sessionId: string): Promise<IdeationAnswerRecord | null> {
  const [clock, turns, unsaved, requirements] = await Promise.all([
    pool.query<{ logged_at: Date | null; read_at: Date }>(
      `SELECT ${LOGGED_AT} AS logged_at, clock_timestamp() AS read_at`,
      [sessionId],
    ),
    // The turn that was being spoken when the step was logged is stored after
    // it, so the window runs a little past the step.
    pool.query<ScoreColumns & { role: string; message_type: string; at: Date; span_ms: number | string | null }>(
      `SELECT m.role, m.message_type, m.created_at AS at,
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
          AND m.created_at <= ${LOGGED_AT} + interval '5 minutes'
        ORDER BY m.created_at DESC, m.message_id DESC
        LIMIT 100`,
      [sessionId, BOOKKEEPING_MESSAGE_TYPES],
    ),
    pool.query<ScoreColumns & { at: Date }>(
      `SELECT h.calculated_at AS at, ${SCORE_COLUMNS('h')}
         FROM risk_score_history h
        WHERE h.session_id = $1 AND h.message_id IS NULL
          AND h.score_factors->>'source' IS DISTINCT FROM 'checkin'`,
      [sessionId],
    ),
    pool.query<{ at: Date; threshold: string | null }>(
      `SELECT a.performed_at AS at, a.action_details->>'threshold' AS threshold
         FROM intervention_actions a
        WHERE a.session_id = $1 AND a.action_type = 'risk_steering'
          AND a.action_details->>'trigger' = 'risk_check_required'
          AND a.action_details->>'delivered' = 'true'`,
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
      score: answerScore(t),
    })),
    unsaved: unsaved.rows.map((u) => ({ at: u.at.getTime(), score: answerScore(u) as AnswerScore })),
    requirements: requirements.rows.map((r) => ({
      at: r.at.getTime(),
      threshold: r.threshold === null ? DEFAULT_THRESHOLD : Number(r.threshold),
    })),
  };
}
