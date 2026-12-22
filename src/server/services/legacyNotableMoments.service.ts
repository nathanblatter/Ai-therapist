// Legacy notable-moment text in the redacted column (harness PRD R3 gap 4,
// ai-therapist-497 / 491).
//
// flag_notable_moment used to write the model's own sentence about the
// participant ("[disclosure] she told me about ...") into BOTH content and
// content_redacted, so every redacted research view served unredacted model
// text. New rows no longer do that (ai-therapist-497). The rows already stored
// still hold it. This module does not change them on its own: the researcher
// redaction gate treats them as 'legacy_unverified' and withholds them
// (db/redactionVerifiedSql.ts), and the functions here let an operator list
// them and, behind an explicit flag, send them through the redaction pipeline
// and the leak check so they can be served again.
//
// Listing reads ids, dates and lengths only; it never reads or prints text.
// Re-queuing reads the stored sentence (content when it is still there,
// otherwise the copy in content_redacted), redacts it with the production
// redactor, stores the result in content_redacted with redacted_at, and runs
// the leak check on it. A row whose redaction is rejected or deferred is left
// exactly as it was (still withheld under the gate) and counted.
import { pool } from '../config/db.js';
import { redactionHoldReasonSql } from '../db/redactionVerifiedSql.js';
import { redactPHIBatch, type RedactionOptions, type RedactionUsage } from './redaction.service.js';
import { verifyRedactedMessages, type VerifySummary } from './redactionVerifier.service.js';

export const NOTABLE_MOMENT_MESSAGE_TYPE = 'notable_moment';

export interface LegacyNotableMomentRow {
  message_id: number;
  session_id: string;
  created_at: string;
  /** Length of the stored sentence, for the cost estimate. */
  chars: number;
}

export interface ListOptions {
  sessionId?: string | null;
  limit?: number | null;
}

/** Notable-moment rows whose redacted column holds text the gate withholds. */
export async function listLegacyNotableMoments(opts: ListOptions = {}): Promise<LegacyNotableMomentRow[]> {
  const { rows } = await pool.query<{ message_id: string; session_id: string; created_at: string; chars: number }>(
    `SELECT m.message_id::text AS message_id, m.session_id, m.created_at::text AS created_at,
            char_length(m.content_redacted) AS chars
       FROM messages m
      WHERE m.role = 'system' AND m.message_type = '${NOTABLE_MOMENT_MESSAGE_TYPE}'
        AND m.content_redacted IS NOT NULL AND btrim(m.content_redacted) <> ''
        AND ${redactionHoldReasonSql('m')} IS NOT NULL
        AND ($1::text IS NULL OR m.session_id = $1::text)
      ORDER BY m.created_at, m.message_id
      LIMIT $2`,
    [opts.sessionId ?? null, opts.limit ?? null],
  );
  return rows.map((r) => ({ ...r, message_id: Number(r.message_id), chars: Number(r.chars) }));
}

export interface RequeueSummary {
  sessions: number;
  /** Rows whose redacted text was replaced by the redactor's output. */
  redacted: number;
  /** Rows the redactor's output was rejected for, or that it never judged:
   *  left as they were. */
  notRedacted: number;
  /** Sessions whose redaction call failed outright: their rows are untouched. */
  failedSessions: number;
  /** Leak-check results over the re-redacted rows. */
  checked: number;
  flagged: number;
  errored: number;
}

type Redact = (
  items: Array<{ id: number; content: string | null }>,
  opts: RedactionOptions,
) => Promise<Map<number, string>>;
type Verify = (sessionId: string, items: Array<{ id: number; text: string }>) => Promise<VerifySummary>;

/**
 * Re-redact and leak-check the given rows, one session at a time. Paid model
 * calls: the caller asks for this explicitly. Never throws for one session's
 * failure; it is counted and the next session is tried.
 */
export async function requeueLegacyNotableMoments(
  rows: LegacyNotableMomentRow[],
  redact: Redact = redactPHIBatch,
  verify: Verify = verifyRedactedMessages,
): Promise<RequeueSummary> {
  const total: RequeueSummary = {
    sessions: 0,
    redacted: 0,
    notRedacted: 0,
    failedSessions: 0,
    checked: 0,
    flagged: 0,
    errored: 0,
  };
  const bySession = new Map<string, number[]>();
  for (const r of rows) {
    const ids = bySession.get(r.session_id) ?? [];
    ids.push(r.message_id);
    bySession.set(r.session_id, ids);
  }
  for (const [sessionId, ids] of bySession) {
    total.sessions++;
    const { rows: texts } = await pool.query<{ message_id: string; text: string | null }>(
      `SELECT message_id::text AS message_id, COALESCE(content, content_redacted) AS text
         FROM messages
        WHERE message_id = ANY($1::bigint[]) AND role = 'system' AND message_type = '${NOTABLE_MOMENT_MESSAGE_TYPE}'`,
      [ids],
    );
    const items = texts
      .filter((t) => (t.text ?? '').trim().length > 0)
      .map((t) => ({ id: Number(t.message_id), content: t.text }));
    if (items.length === 0) continue;

    const usage: RedactionUsage[] = [];
    const rejected = new Map<number, string>();
    const deferred = new Map<number, string>();
    let redacted: Map<number, string>;
    try {
      redacted = await redact(items, { usage, rejected, deferred });
    } catch (err) {
      console.error(
        `[NotableMoments] redaction failed for session ${sessionId.substring(0, 12)}...:`,
        err instanceof Error ? err.message : err,
      );
      total.failedSessions++;
      continue;
    } finally {
      if (usage.length > 0) {
        try {
          const { recordLlmUsage } = await import('../db/index.js');
          await Promise.all(usage.map((u) => recordLlmUsage(sessionId, 'redaction', u.model, u.tokensIn, u.tokensOut)));
        } catch (err) {
          console.error('[NotableMoments] could not record redaction usage (non-fatal):', err);
        }
      }
    }
    total.notRedacted += items.length - redacted.size;

    const redactedAt = new Date().toISOString();
    const stored: Array<{ id: number; text: string }> = [];
    for (const [messageId, text] of redacted) {
      // The old check (if any) answered for the old text: it goes, and the
      // verifier below writes the one for this text.
      await pool.query(
        `UPDATE messages
            SET content_redacted = $1,
                embedding = NULL,
                metadata = (COALESCE(metadata, '{}'::jsonb) - 'redaction_check')
                           || jsonb_build_object('redacted_at', $2::text)
          WHERE message_id = $3`,
        [text, redactedAt, messageId],
      );
      stored.push({ id: messageId, text });
      total.redacted++;
    }
    if (stored.length === 0) continue;
    const summary = await verify(sessionId, stored);
    total.checked += summary.checked;
    total.flagged += summary.flagged;
    total.errored += summary.errored;
  }
  return total;
}
