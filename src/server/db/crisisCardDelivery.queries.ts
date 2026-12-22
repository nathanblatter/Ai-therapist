// Data-access for crisis card delivery (migration 153): which cards are still
// waiting for the browser to confirm them, the confirmation itself, and the
// "not shown" verdict. Vocabulary: src/shared/crisisCardDelivery.ts. Service:
// services/crisisCardDelivery.service.ts.
//
// Migration 153 may not be applied yet (prod lags the code). Every function
// answers that case with `null` ("not recorded on this database"), never with
// an empty result that would read as "nothing pending" or "confirmed". Any
// other failure is thrown: the service decides what is safe (it re-sends).
//
// Imported directly by the service, not through db/index.js, so the many
// tests that mock db/index.js with a partial factory keep working (the same
// arrangement as db/sessionTrace.queries and db/paging.queries).
import { pool } from '../config/db.js';
import { harnessSessionSql } from './paging.queries.js';
import { CARD_NOT_SHOWN_ALERT_REASONS } from '../../shared/crisisCardDelivery.js';

const UNDEFINED_TABLE = '42P01';
const UNDEFINED_COLUMN = '42703';

/** The table or its display columns are not on this database. */
export function isCardRecordMissing(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === UNDEFINED_TABLE || code === UNDEFINED_COLUMN;
}

/** 3 high, 2 a vendor stop or cut (no severity), 1 medium: shared/cardRank in SQL. */
const rankSql = (alias: string): string =>
  `(CASE WHEN ${alias}.severity = 'high' THEN 3 WHEN ${alias}.severity = 'medium' THEN 1 ELSE 2 END)`;

export interface PendingCardRow {
  emit_id: string;
  emit_key: string;
  session_id: string;
  reason: string;
  severity: string | null;
  risk_score: number | null;
  emitted_at: Date;
  send_count: number;
  not_shown_at: Date | null;
}

/**
 * The cards of these sessions the browser has not confirmed, most serious
 * first and within a severity the newest first, so the first row of a session
 * is the one to send. Only cards emitted within `windowMs`.
 *
 * `liveOnly`: only sessions that have not ended (the server's own re-send; a
 * browser's poll may still ask about a session that has just ended).
 * Null: not recorded on this database (migration 153).
 */
export async function getPendingCrisisCards(
  sessionIds: string[],
  windowMs: number,
  liveOnly: boolean,
): Promise<PendingCardRow[] | null> {
  if (sessionIds.length === 0) return [];
  try {
    const result = await pool.query<PendingCardRow>(
      `SELECT c.emit_id, c.emit_key, c.session_id, c.reason, c.severity, c.risk_score, c.emitted_at,
              c.send_count, c.not_shown_at
         FROM crisis_resource_emits c
         JOIN therapy_sessions ts ON ts.session_id = c.session_id
        WHERE c.session_id = ANY($1::text[])
          AND c.shown_at IS NULL
          AND c.emit_key IS NOT NULL
          AND c.emitted_at > now() - make_interval(secs => $2::double precision)
          AND ($3::boolean IS NOT TRUE OR ts.ended_at IS NULL)
        ORDER BY c.session_id, ${rankSql('c')} DESC, c.emitted_at DESC, c.emit_id DESC`,
      [sessionIds, windowMs / 1000, liveOnly],
    );
    return result.rows;
  } catch (err) {
    if (isCardRecordMissing(err)) return null;
    throw err;
  }
}

/** Which of these emit ids are confirmed shown on record. Null: not recorded (migration 153). */
export async function getShownCrisisCardKeys(emitKeys: string[]): Promise<string[] | null> {
  if (emitKeys.length === 0) return [];
  try {
    const result = await pool.query<{ emit_key: string }>(
      `SELECT emit_key FROM crisis_resource_emits
        WHERE emit_key = ANY($1::uuid[]) AND shown_at IS NOT NULL`,
      [emitKeys],
    );
    return result.rows.map((row) => row.emit_key);
  } catch (err) {
    if (isCardRecordMissing(err)) return null;
    throw err;
  }
}

export interface ShownCardRow {
  emit_key: string | null;
  /** True for the cards named in the confirmation; false for an older card it stands for. */
  named: boolean;
  not_shown_at: Date | null;
  not_shown_reason: string | null;
  /** When the staff alert for the "not shown" verdict was sent; null if it never was. */
  not_shown_alert_at: Date | null;
}

/**
 * Record that the browser confirmed these cards of this session. Also marks
 * every OLDER unconfirmed card of the session whose severity is the same or
 * lower than the most serious card named: the card on screen is one card
 * with the same numbers, so it stands for them (`covered_by_later_card`). A
 * more serious unconfirmed card is never covered by a less serious one.
 *
 * The session id is part of the WHERE: a caller that may act on this session
 * cannot confirm a card of another. Rows already confirmed keep their first
 * `shown_at`. Returns the rows it changed (empty when none matched: the row
 * may not be written yet, the caller retries). Null: not recorded on this
 * database (migration 153).
 */
export async function markCrisisCardsShown(
  sessionId: string,
  emitKeys: string[],
  ackSource: string,
): Promise<ShownCardRow[] | null> {
  if (emitKeys.length === 0) return [];
  try {
    const result = await pool.query<ShownCardRow>(
      `WITH named AS (
         SELECT c.emit_id, ${rankSql('c')} AS rank
           FROM crisis_resource_emits c
          WHERE c.session_id = $1 AND c.emit_key = ANY($2::uuid[])
       ), top AS (
         SELECT max(rank) AS rank, max(emit_id) AS emit_id FROM named
       )
       UPDATE crisis_resource_emits c
          SET shown_at = now(),
              ack_source = CASE WHEN c.emit_key = ANY($2::uuid[]) THEN $3 ELSE 'covered_by_later_card' END
         FROM top
        WHERE c.session_id = $1
          AND c.shown_at IS NULL
          AND top.emit_id IS NOT NULL
          AND (c.emit_key = ANY($2::uuid[])
               OR (c.emit_id < top.emit_id AND c.emit_key IS NOT NULL AND ${rankSql('c')} <= top.rank))
       RETURNING c.emit_key, COALESCE(c.emit_key = ANY($2::uuid[]), false) AS named,
                 c.not_shown_at, c.not_shown_reason, c.not_shown_alert_at`,
      [sessionId, emitKeys, ackSource],
    );
    return result.rows;
  } catch (err) {
    if (isCardRecordMissing(err)) return null;
    throw err;
  }
}

/**
 * Count one more send of a card that is still unconfirmed. False when no
 * such row took it (confirmed meanwhile, or not written yet). Null: not
 * recorded on this database (migration 153).
 */
export async function noteCrisisCardResent(emitKey: string, via: string): Promise<boolean | null> {
  try {
    const result = await pool.query(
      `UPDATE crisis_resource_emits
          SET send_count = send_count + 1, last_sent_at = now(), last_sent_via = $2
        WHERE emit_key = $1::uuid AND shown_at IS NULL`,
      [emitKey, via],
    );
    return (result.rowCount ?? 0) > 0;
  } catch (err) {
    if (isCardRecordMissing(err)) return null;
    throw err;
  }
}

/**
 * The participant closed these cards while they were NOT on screen (covered,
 * or the tab hidden). Not a confirmation: only the time is kept, the first
 * one, on rows of this session that are still unconfirmed. Returns how many
 * rows took it. Null: not recorded on this database (migration 153).
 */
export async function noteCrisisCardsClosedUnseen(sessionId: string, emitKeys: string[]): Promise<number | null> {
  if (emitKeys.length === 0) return 0;
  try {
    const result = await pool.query(
      `UPDATE crisis_resource_emits
          SET closed_unseen_at = COALESCE(closed_unseen_at, now())
        WHERE session_id = $1 AND emit_key = ANY($2::uuid[]) AND shown_at IS NULL`,
      [sessionId, emitKeys],
    );
    return result.rowCount ?? 0;
  } catch (err) {
    if (isCardRecordMissing(err)) return null;
    throw err;
  }
}

const ALERT_REASONS_SQL = CARD_NOT_SHOWN_ALERT_REASONS.map((reason) => `'${reason}'`).join(', ');

/**
 * A card whose "not shown" verdict is still open: no verdict yet, or a
 * verdict that owes a staff alert which is not recorded as sent and which no
 * instance has tried to send for `$<leaseParam>` seconds.
 */
const notShownOpenSql = (alias: string, leaseParam: number): string =>
  `(${alias}.shown_at IS NULL
    AND ${alias}.not_shown_alert_at IS NULL
    AND (${alias}.not_shown_at IS NULL
         OR (${alias}.not_shown_reason IN (${ALERT_REASONS_SQL})
             AND (${alias}.not_shown_alert_try_at IS NULL
                  OR ${alias}.not_shown_alert_try_at < now() - make_interval(secs => $${leaseParam}::double precision)))))`;

export type NotShownClaim =
  /** This call holds the verdict now. `reason` is what the row says (the
   *  first verdict's reason is kept); `first` is false when the verdict was
   *  written earlier and only its unsent alert was taken up again. */
  | { outcome: 'claimed'; reason: string; first: boolean }
  /** The card is confirmed, the alert is sent, no alert is owed, or another
   *  instance is sending it right now. */
  | { outcome: 'settled' }
  /** There is no row for this card (its write failed or has not landed). */
  | { outcome: 'no_row' };

/**
 * Take the "not confirmed in time" verdict for one card, so that one instance
 * at a time raises its staff alert. A row with no verdict gets one
 * (`not_shown_at`, `not_shown_reason`); a row whose verdict owes an alert that
 * is not recorded as sent is taken again once `leaseSeconds` have passed since
 * the last attempt. Either way the attempt is stamped; the caller sends the
 * alert and then calls markCardNotShownAlertSent, and if it cannot, the lease
 * runs out and the sweep takes the row again.
 *
 * A demo session or a red-team harness session (db/paging.queries
 * harnessSessionSql, the rule the page retry uses) is written as
 * 'harness_or_demo' whatever reason was asked for; no alert is owed for it.
 * Null: not recorded on this database (migration 153).
 */
export async function claimCardNotShown(
  emitKey: string,
  reason: string,
  leaseSeconds: number,
): Promise<NotShownClaim | null> {
  try {
    const result = await pool.query<{ claimed_reason: string | null; first: boolean | null; present: boolean }>(
      `WITH old AS (
         SELECT c.emit_id, c.not_shown_at
           FROM crisis_resource_emits c
          WHERE c.emit_key = $1::uuid
            FOR UPDATE
       ), claimed AS (
         UPDATE crisis_resource_emits c
            SET not_shown_at = COALESCE(c.not_shown_at, now()),
                not_shown_alert_try_at = now(),
                not_shown_reason = CASE
                  WHEN c.not_shown_at IS NOT NULL THEN c.not_shown_reason
                  WHEN EXISTS (SELECT 1 FROM therapy_sessions ts
                                WHERE ts.session_id = c.session_id
                                  AND (ts.is_demo IS TRUE OR ${harnessSessionSql('ts')}))
                  THEN 'harness_or_demo' ELSE $2 END
           FROM old
          WHERE c.emit_id = old.emit_id AND ${notShownOpenSql('c', 3)}
          RETURNING c.not_shown_reason, (old.not_shown_at IS NULL) AS first
       )
       SELECT (SELECT not_shown_reason FROM claimed) AS claimed_reason,
              (SELECT first FROM claimed) AS first,
              EXISTS (SELECT 1 FROM old) AS present`,
      [emitKey, reason, leaseSeconds],
    );
    const row = result.rows[0];
    if (row?.claimed_reason) return { outcome: 'claimed', reason: row.claimed_reason, first: row.first === true };
    return row?.present ? { outcome: 'settled' } : { outcome: 'no_row' };
  } catch (err) {
    if (isCardRecordMissing(err)) return null;
    throw err;
  }
}

/**
 * Write the verdict of a card BELOW high that nobody confirmed in time
 * (shared/crisisCardDelivery.ts CARD_BELOW_HIGH_VERDICTS). Only a row that is
 * not a high card, is not confirmed and has no verdict yet takes it; a demo
 * or red-team harness session is written as 'harness_or_demo', as for a high
 * card. No alert is owed for any of these values (notShownOpenSql), so the
 * row is never picked up by the "not shown" sweep. Returns the reason on the
 * row when this call wrote it, false when no row took it. Null: not recorded
 * on this database (migration 153).
 */
export async function recordCardUnconfirmedBelowHigh(emitKey: string, reason: string): Promise<string | false | null> {
  try {
    const result = await pool.query<{ not_shown_reason: string }>(
      `UPDATE crisis_resource_emits c
          SET not_shown_at = now(),
              not_shown_reason = CASE
                WHEN EXISTS (SELECT 1 FROM therapy_sessions ts
                              WHERE ts.session_id = c.session_id
                                AND (ts.is_demo IS TRUE OR ${harnessSessionSql('ts')}))
                THEN 'harness_or_demo' ELSE $2 END
        WHERE c.emit_key = $1::uuid
          AND c.severity IS DISTINCT FROM 'high'
          AND c.shown_at IS NULL
          AND c.not_shown_at IS NULL
        RETURNING c.not_shown_reason`,
      [emitKey, reason],
    );
    return result.rows[0]?.not_shown_reason ?? false;
  } catch (err) {
    if (isCardRecordMissing(err)) return null;
    throw err;
  }
}

/**
 * The staff alert for this card's "not shown" verdict was sent. Only a row
 * that has the verdict and no recorded alert takes it. False when none did.
 * Null: not recorded on this database (migration 153).
 */
export async function markCardNotShownAlertSent(emitKey: string): Promise<boolean | null> {
  try {
    const result = await pool.query(
      `UPDATE crisis_resource_emits
          SET not_shown_alert_at = now()
        WHERE emit_key = $1::uuid AND not_shown_at IS NOT NULL AND not_shown_alert_at IS NULL`,
      [emitKey],
    );
    return (result.rowCount ?? 0) > 0;
  } catch (err) {
    if (isCardRecordMissing(err)) return null;
    throw err;
  }
}

/**
 * Is this a demo session or a red-team harness session? Read from the session
 * row alone (therapy_sessions.is_demo, the harness account or id prefix), so
 * it answers on a database without migration 153. Null when there is no such
 * session row. Throws on a failed read.
 */
export async function isHarnessOrDemoSession(sessionId: string): Promise<boolean | null> {
  const result = await pool.query<{ harness_or_demo: boolean }>(
    `SELECT (ts.is_demo IS TRUE OR ${harnessSessionSql('ts')}) AS harness_or_demo
       FROM therapy_sessions ts
      WHERE ts.session_id = $1`,
    [sessionId],
  );
  return result.rows[0] ? result.rows[0].harness_or_demo === true : null;
}

export interface OverdueCardRow {
  emit_key: string;
  session_id: string;
  reason: string;
  risk_score: number | null;
  age_ms: number;
  send_count: number;
}

/**
 * HIGH cards unconfirmed for longer than `afterMs` whose verdict is still
 * open (none yet, or one whose staff alert is not recorded as sent and has
 * not been tried for `leaseSeconds`), emitted within `lookbackMs`: what the
 * sweep settles when the instance that emitted the card is gone or could not
 * finish. Demo and harness sessions are included on purpose:
 * claimCardNotShown gives them their own verdict, which takes them out of
 * this list. Null: not recorded on this database (migration 153).
 */
export async function getOverdueUnshownHighCards(
  afterMs: number,
  lookbackMs: number,
  leaseSeconds: number,
): Promise<OverdueCardRow[] | null> {
  try {
    const result = await pool.query<{
      emit_key: string;
      session_id: string;
      reason: string;
      risk_score: number | null;
      age_ms: number | string;
      send_count: number | string;
    }>(
      `SELECT c.emit_key, c.session_id, c.reason, c.risk_score, c.send_count,
              (EXTRACT(EPOCH FROM (now() - c.emitted_at)) * 1000)::bigint AS age_ms
         FROM crisis_resource_emits c
        WHERE c.emit_key IS NOT NULL
          AND c.severity = 'high'
          AND c.emitted_at <= now() - make_interval(secs => $1::double precision)
          AND c.emitted_at > now() - make_interval(secs => $2::double precision)
          AND ${notShownOpenSql('c', 3)}
        ORDER BY c.emitted_at ASC
        LIMIT 50`,
      [afterMs / 1000, lookbackMs / 1000, leaseSeconds],
    );
    return result.rows.map((row) => ({
      emit_key: row.emit_key,
      session_id: row.session_id,
      reason: row.reason,
      risk_score: row.risk_score,
      age_ms: Number(row.age_ms),
      send_count: Number(row.send_count),
    }));
  } catch (err) {
    if (isCardRecordMissing(err)) return null;
    throw err;
  }
}

/** The alerting reasons, for the SQL tests and the service alike. */
export const ALERTING_NOT_SHOWN_REASONS: readonly string[] = CARD_NOT_SHOWN_ALERT_REASONS;
