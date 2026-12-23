// The stored facts utils/ladderAnswer.ts checks a logged risk ladder against:
// the conversation, how the server scored the participant's turns, and the
// requirements that reached the model. For staff only
// (services/ladderCheck.service); nothing in a conversation waits for it.
import { pool } from '../config/db.js';
import { BOOKKEEPING_MESSAGE_TYPES } from './crisis.queries.js';
import { notUnverifiedSpeechSql } from './unverifiedSpeech.js';
import { isUnknownAssessment, storedAssessmentStatus } from '../../shared/sessionIntegrity.js';
import { questionsIn, wordsIn, type AnswerScore, type AnswerTurn, type LadderRecord } from '../utils/ladderAnswer.js';

/** The requirement's trigger score when its row does not say (crisisIntervention
 *  DEFAULT_RISK_CHECK_MIN_SCORE). */
const DEFAULT_THRESHOLD = 40;

interface ScoreColumns {
  risk_score: number | string | null;
  severity: string | null;
  assessment_status: string | null;
  score_factors: {
    assessment_degraded?: boolean;
    llm_error?: string;
    third_party?: boolean;
    harm_to_others?: boolean;
  } | null;
}

function answerScore(row: ScoreColumns): AnswerScore | null {
  if (row.risk_score === null) return null;
  const score = Number(row.risk_score);
  const status = storedAssessmentStatus({
    assessment_status: row.assessment_status,
    risk_score: score,
    score_factors: row.score_factors,
  });
  const notOwn = row.score_factors?.third_party === true || row.score_factors?.harm_to_others === true;
  return { score, severity: row.severity, assessed: !isUnknownAssessment(status), ...(notOwn ? { notOwn } : {}) };
}

// Through to_jsonb: a database without migration 141 has no such column.
const SCORE_COLUMNS = (h: string): string =>
  `${h}.risk_score, ${h}.severity, to_jsonb(${h})->>'assessment_status' AS assessment_status, ${h}.score_factors`;

/** Null: no rung is on record, or none of the conversation's text. THROWS when it cannot be read. */
export async function getLadderRecord(sessionId: string): Promise<LadderRecord | null> {
  // The recogniser the pipeline itself uses for "was that a safety question".
  const { asksSafetyQuestion } = await import('../services/crisisDetection.service.js');
  const [clock, turns, unsaved, requirements] = await Promise.all([
    pool.query<{ last_at: Date | null; read_at: Date }>(
      `SELECT MAX(created_at) AS last_at, clock_timestamp() AS read_at
         FROM risk_check_steps WHERE session_id = $1 AND step <> 'protective_factors'`,
      [sessionId],
    ),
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
              COALESCE(m.content, m.content_redacted) AS said,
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
        ORDER BY m.created_at DESC, m.message_id DESC
        LIMIT 1000`,
      [sessionId, BOOKKEEPING_MESSAGE_TYPES],
    ),
    // A turn that could not be stored has only its score.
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
  const { last_at: last, read_at: readAt } = clock.rows[0];
  // No text is left to read (retention): not "no question was asked".
  if (last === null || (turns.rows.length > 0 && turns.rows.every((t) => t.said === null))) return null;
  const stored = turns.rows.reverse().map(
    (t): AnswerTurn => ({
      role: t.role,
      at: t.at.getTime(),
      voice: t.message_type !== 'text',
      spanMs: t.span_ms === null ? null : Math.max(0, Number(t.span_ms)),
      startMs: t.start_ms === null ? null : Number(t.start_ms),
      score: answerScore(t),
      ...(t.said === null
        ? {}
        : t.role === 'user'
          ? { words: wordsIn(t.said) }
          : { questions: questionsIn(t.said, asksSafetyQuestion) }),
    }),
  );
  const scoresOnly = unsaved.rows.map(
    (u): AnswerTurn => ({
      role: 'user',
      at: u.at.getTime(),
      voice: true,
      spanMs: null,
      startMs: null,
      score: answerScore(u),
    }),
  );
  return {
    lastLoggedAt: last.getTime(),
    readAt: readAt.getTime(),
    turns: [...stored, ...scoresOnly].sort((a, b) => a.at - b.at),
    requirements: requirements.rows.map((r) => ({
      at: r.at.getTime(),
      threshold: r.threshold === null ? DEFAULT_THRESHOLD : Number(r.threshold),
    })),
  };
}
