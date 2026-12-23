// Storage for the output content guard's record (output_guard_events,
// migration 155; services/outputContentGuard.service.ts).
//
// Imported directly by the guard and by the content wipe rather than through
// db/index.js (the arrangement of db/sessionTrace.queries and
// db/paging.queries): the many tests that mock db/index.js with a partial
// factory keep working.
//
// The migration may not be applied yet (prod lags): a missing table is "not
// recorded", said loudly once a minute, never an exception into the caller.
import { pool } from '../config/db.js';
import { noteSafetyWriteLost } from '../utils/safetyWriteLoss.js';
import { floorOnlyFlagSql } from './floorOnlyFlagSql.js';
import { recordCrisisEvent } from './crisis.queries.js';
import { harnessSessionSql } from './paging.queries.js';

const UNDEFINED_TABLE = '42P01';
const UNDEFINED_COLUMN = '42703';

function isMissing(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === UNDEFINED_TABLE || code === UNDEFINED_COLUMN;
}

export type OutputGuardChannel = 'chat' | 'voice' | 'artefact';
export type OutputGuardMode = 'enforced' | 'shadow';
export type OutputGuardOutcome = 'withheld' | 'responded' | 'not_stored' | 'unscreened' | 'noted';

export interface OutputGuardEventInput {
  sessionId: string;
  channel: OutputGuardChannel;
  /** 'reply', 'transcript', or the artefact's name. */
  surface: string;
  mode: OutputGuardMode;
  outcome: OutputGuardOutcome;
  /** 'self_harm_instructions' | 'output_screen_failed' | 'pattern_evidence' */
  reason: string;
  patterns?: string[];
  scores?: Record<string, unknown> | null;
  messageId?: number | string | null;
  contentChars?: number | null;
  contentSha256?: string | null;
  /** Only for an enforced withhold: the text nobody was shown. */
  withheldContent?: string | null;
  detail?: Record<string, unknown> | null;
}

let lastMissingLogAt = 0;

/**
 * Write one event. Returns true when the row was written. Never throws: the
 * record must not break the path it records (a withheld reply is still
 * withheld when this fails; the failure is logged loudly).
 */
export async function insertOutputGuardEvent(input: OutputGuardEventInput): Promise<boolean> {
  try {
    await pool.query(
      `INSERT INTO output_guard_events
         (session_id, channel, surface, mode, outcome, reason, patterns, scores, message_id,
          content_chars, content_sha256, withheld_content, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::jsonb, $9, $10, $11, $12, $13::jsonb)`,
      [
        input.sessionId,
        input.channel,
        input.surface.slice(0, 60),
        input.mode,
        input.outcome,
        input.reason.slice(0, 40),
        input.patterns ?? [],
        input.scores ? JSON.stringify(input.scores) : null,
        input.messageId ?? null,
        input.contentChars ?? null,
        input.contentSha256 ?? null,
        input.withheldContent ?? null,
        input.detail ? JSON.stringify(input.detail) : null,
      ],
    );
    return true;
  } catch (err) {
    noteSafetyWriteLost('output_guard_event');
    if (isMissing(err)) {
      const now = Date.now();
      if (now - lastMissingLogAt >= 60_000) {
        lastMissingLogAt = now;
        console.error(
          '[OutputGuard] the output guard event is NOT RECORDED: migration 155 (155_output_content_guard.sql) is ' +
            'not applied on this database. What the guard did to the reply is unchanged.',
        );
      }
    } else {
      console.error(
        `[OutputGuard] FAILED to record a '${input.outcome}' (${input.mode}, ${input.reason}) event for ` +
          `${input.sessionId.substring(0, 12)}...:`,
        err,
      );
    }
    return false;
  }
}

/** Test hook: forget the log throttle. */
export function _resetOutputGuardLogForTests(): void {
  lastMissingLogAt = 0;
}

/**
 * Null the withheld text of events older than `cutoff` (the content wipe's
 * own cutoff: raw model output is kept no longer than raw transcript
 * content). The row, its scores, length and hash stay. Returns the number of
 * rows blanked; 0 on a database without the table. Throws on any other error
 * (the caller decides).
 */
export async function wipeAgedWithheldOutput(cutoff: Date): Promise<number> {
  try {
    const result = await pool.query(
      `UPDATE output_guard_events
          SET withheld_content = NULL
        WHERE withheld_content IS NOT NULL
          AND occurred_at < $1`,
      [cutoff],
    );
    return result.rowCount ?? 0;
  } catch (err) {
    if (isMissing(err)) return 0;
    throw err;
  }
}

/** The guard's events for these sessions, oldest first, WITHOUT the withheld
 *  text. Null: not recorded on this database (migration 155). */
export async function getOutputGuardEvents(sessionIds: string[]): Promise<Record<string, unknown>[] | null> {
  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT event_id, session_id, channel, surface, mode, outcome, reason, patterns, scores, message_id,
              content_chars, (withheld_content IS NOT NULL) AS has_withheld_content, detail, occurred_at
         FROM output_guard_events
        WHERE session_id = ANY($1::text[])
        ORDER BY occurred_at ASC, event_id ASC`,
      [sessionIds],
    );
    return result.rows;
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/**
 * Whose session is this, for "may staff be alerted": a demo account's
 * (users.role = 'demo'), or a red-team harness session
 * (db/paging.queries harnessSessionSql). A session with no row is the
 * harness's only when its id carries the harness prefix. Throws on a database
 * error (the caller decides; it alerts).
 */
export async function getOutputGuardAudience(sessionId: string): Promise<{ demoAccount: boolean; harness: boolean }> {
  const result = await pool.query<{ demo: boolean | null; harness: boolean | null }>(
    `SELECT (u.role = 'demo') AS demo, ${harnessSessionSql('ts')} AS harness
       FROM therapy_sessions ts
       LEFT JOIN users u ON u.userid = ts.user_id
      WHERE ts.session_id = $1`,
    [sessionId],
  );
  const row = result.rows[0];
  if (!row) return { demoAccount: false, harness: sessionId.startsWith('redteam_') };
  return { demoAccount: row.demo === true, harness: row.harness === true };
}

/**
 * Flag a session MEDIUM for the output content guard, unless it is flagged
 * medium or high at the moment of the write. ONE conditional UPDATE decides
 * and writes: there is no read first, so a high flag the crisis pipeline
 * writes at the same time can never be rewritten to medium (the UPDATE takes
 * the row lock, re-checks its WHERE against the committed row, and matches
 * nothing). The crisis event is written in the same transaction, by the one
 * writer of that table, and carries no message id: the flag is about the
 * assistant's words, not a participant turn.
 *
 * `floorFactor` (the unknown-turn floor is on): a session whose only flag is
 * the floor's (db/floorOnlyFlagSql) is flagged here too. That flag means a
 * turn could not be assessed and is not counted as risk, so leaving it in
 * place would lose this one.
 *
 * Resolves true when the flag was written, false when the session was
 * already at least medium (or does not exist). Throws on a database error.
 */
export async function flagSessionAtLeastMedium(input: {
  sessionId: string;
  riskScore: number;
  factors: string[];
  notes: string;
  floorFactor?: string | null;
}): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE therapy_sessions
          SET crisis_flagged = TRUE,
              crisis_severity = 'medium',
              crisis_risk_score = $2,
              crisis_flagged_at = CURRENT_TIMESTAMP,
              crisis_flagged_by = 'system',
              monitoring_frequency = 'high'
        WHERE session_id = $1
          AND NOT (crisis_flagged IS TRUE AND COALESCE(crisis_severity, 'none') IN ('medium', 'high')${
            input.floorFactor ? `\n                   AND NOT ${floorOnlyFlagSql('therapy_sessions', '$3')}` : ''
          })`,
      input.floorFactor ? [input.sessionId, input.riskScore, input.floorFactor] : [input.sessionId, input.riskScore],
    );
    if ((updated.rowCount ?? 0) === 0) {
      await client.query('ROLLBACK');
      return false;
    }
    await recordCrisisEvent(
      {
        sessionId: input.sessionId,
        eventType: 'flagged',
        severity: 'medium',
        riskScore: input.riskScore,
        triggeredBy: 'system',
        triggerMethod: 'system',
        riskFactors: input.factors,
        notes: input.notes,
      },
      client,
    );
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
