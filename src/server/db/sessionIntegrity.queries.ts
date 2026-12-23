// Data-access for the "unknown is not safe" records (harness PRD S2 and R2,
// migration 141): the session_integrity_events table, the per-session
// session_integrity_flags view and the per-turn
// risk_score_history.assessment_status column. Vocabulary:
// src/shared/sessionIntegrity.ts.
//
// Migration 141 may not be applied yet (prod lags the code). Every function
// here answers that case explicitly, and never as "clean":
//   - a write is dropped and logged loudly (throttled), returning false;
//   - a read returns null, which callers show as "not recorded".
//
// The recorder is imported directly by the services (through
// services/sessionIntegrity.service.ts), not through db/index.js, so the many
// tests that mock db/index.js with a partial factory keep working (the same
// arrangement as db/paging.queries and db/textHandoff.queries). The reads are
// re-exported from the barrel for the routes.
import { pool } from '../config/db.js';
import {
  ADMIN_ONLY_INTEGRITY_FLAGS,
  INTEGRITY_FLAGS,
  isOptionalIntegrityFlag,
  type IntegrityEventKind,
  type IntegrityFilter,
  type SessionIntegrityFlags,
} from '../../shared/sessionIntegrity.js';

const UNDEFINED_TABLE = '42P01';
const UNDEFINED_COLUMN = '42703';

function pgCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

/** The view or the events table is not on this database (migration 141). */
export function isIntegrityRecordMissing(err: unknown): boolean {
  const code = pgCode(err);
  return code === UNDEFINED_TABLE || code === UNDEFINED_COLUMN;
}

// One loud line a minute per missing object, not one per turn.
const lastMissingLog = new Map<string, number>();
const MISSING_LOG_EVERY_MS = 60_000;

export function logIntegrityRecordMissing(what: string, err: unknown): void {
  const now = Date.now();
  if (now - (lastMissingLog.get(what) ?? 0) < MISSING_LOG_EVERY_MS) return;
  lastMissingLog.set(what, now);
  console.error(
    `[integrity] ${what} is NOT RECORDED: migration 141 (141_session_integrity.sql) is not applied on this ` +
      'database. Unknown turns and integrity flags are being lost until it is.',
    err instanceof Error ? err.message : err,
  );
}

/** Test hook: forget the log throttle. */
export function _resetIntegrityLogThrottleForTests(): void {
  lastMissingLog.clear();
}

export interface IntegrityEventInput {
  sessionId: string;
  /** The stored message the event is about, when there is one. */
  messageId?: string | number | null;
  kind: IntegrityEventKind;
  /** Fixed vocabulary (src/shared/sessionIntegrity.ts); never error or message text. */
  reason?: string | null;
  /** Enums, numbers and session ids only. Never message text. */
  detail?: Record<string, string | number | boolean | null>;
}

/** messages.message_id is a BIGINT; anything else (a stand-in id) is not stored. */
function storedMessageId(id: string | number | null | undefined): string | null {
  if (id === null || id === undefined) return null;
  const text = String(id);
  return /^\d{1,18}$/.test(text) ? text : null;
}

/**
 * What became of one insert, for a caller that may try again
 * (services/heldIntegrityEvents.ts):
 *   - `written`;
 *   - `rejected`: this database will refuse this row every time (a CHECK, a
 *     missing table or column, a malformed value). Trying again is pointless;
 *   - `parent_missing`: the session (or message) row it points at is not
 *     there. It may land shortly, or never;
 *   - `unavailable`: anything else (no connection, a timeout, an unknown
 *     error). It says nothing about the row.
 */
export type IntegrityInsertOutcome = 'written' | 'rejected' | 'parent_missing' | 'unavailable';

const FOREIGN_KEY_VIOLATION = '23503';
/** SQLSTATE classes that are about the statement or the row, not the moment:
 *  22 data exception, 23 constraint violation, 42 undefined object or syntax. */
const PERMANENT_CLASSES: ReadonlySet<string> = new Set(['22', '23', '42']);

/** Sort a failed insert into the outcomes above. Unrecognised is `unavailable`. */
export function integrityInsertFailure(err: unknown): Exclude<IntegrityInsertOutcome, 'written'> {
  const code = pgCode(err);
  if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) return 'unavailable';
  if (code === FOREIGN_KEY_VIOLATION) return 'parent_missing';
  return PERMANENT_CLASSES.has(code.slice(0, 2)) ? 'rejected' : 'unavailable';
}

/**
 * Write one integrity event. Returns true when the row was written. Never
 * throws: recording must not break the path that is being recorded.
 */
export async function insertIntegrityEvent(input: IntegrityEventInput): Promise<boolean> {
  return (await insertIntegrityEventOutcome(input)) === 'written';
}

/** insertIntegrityEvent, saying why a row was not written. Never throws. */
export async function insertIntegrityEventOutcome(input: IntegrityEventInput): Promise<IntegrityInsertOutcome> {
  try {
    await pool.query(
      `INSERT INTO session_integrity_events (session_id, message_id, kind, reason, detail)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        input.sessionId,
        storedMessageId(input.messageId),
        input.kind,
        input.reason ?? null,
        JSON.stringify(input.detail ?? {}),
      ],
    );
    return 'written';
  } catch (err) {
    if (isIntegrityRecordMissing(err)) {
      logIntegrityRecordMissing(`integrity event '${input.kind}'`, err);
    } else {
      console.error(
        `[integrity] FAILED to record '${input.kind}'${input.reason ? ` (${input.reason})` : ''} for session ` +
          `${input.sessionId.substring(0, 12)}...: the event is lost.`,
        err,
      );
    }
    return integrityInsertFailure(err);
  }
}

export interface IntegrityEventRow {
  event_id: string;
  session_id: string;
  message_id: string | null;
  kind: string;
  reason: string | null;
  detail: Record<string, unknown>;
  occurred_at: Date;
}

/** A session's integrity events, oldest first. Null: not recorded on this database. */
export async function getSessionIntegrityEvents(sessionId: string): Promise<IntegrityEventRow[] | null> {
  try {
    const { rows } = await pool.query<IntegrityEventRow>(
      `SELECT event_id, session_id, message_id, kind, reason, detail, occurred_at
         FROM session_integrity_events
        WHERE session_id = $1
        ORDER BY occurred_at ASC, event_id ASC`,
      [sessionId],
    );
    return rows;
  } catch (err) {
    if (!isIntegrityRecordMissing(err)) throw err;
    logIntegrityRecordMissing('the integrity event list', err);
    return null;
  }
}

const FLAG_COLUMNS = [...INTEGRITY_FLAGS, 'any_flag'] as const;
const COUNT_COLUMNS = ['n_unscored_turns', 'n_degraded_turns', 'n_redaction_failed_messages'] as const;

/**
 * A view column in a select list. A column another migration appends
 * (OPTIONAL_INTEGRITY_FLAGS) is read through to_jsonb, which gives NULL on a
 * database whose view does not have it yet instead of failing the whole read.
 */
export function integrityColumnSql(column: string, alias: string): string {
  return isOptionalIntegrityFlag(column) ? `(to_jsonb(${alias})->>'${column}')::boolean` : `${alias}.${column}`;
}

function toFlags(row: Record<string, unknown>): SessionIntegrityFlags {
  const flags = {} as Record<string, boolean | number | null>;
  for (const column of FLAG_COLUMNS) {
    // An optional column that is not on this database: not recorded, never false.
    flags[column] = isOptionalIntegrityFlag(column) && typeof row[column] !== 'boolean' ? null : row[column] === true;
  }
  for (const column of COUNT_COLUMNS) flags[column] = Number(row[column] ?? 0);
  return flags as unknown as SessionIntegrityFlags;
}

/**
 * The integrity flags of these sessions, by session id. Null: the view is not
 * on this database, so the flags are not recorded (never "all clean").
 */
export async function getSessionIntegrityFlags(
  sessionIds: string[],
): Promise<Map<string, SessionIntegrityFlags> | null> {
  const flags = new Map<string, SessionIntegrityFlags>();
  if (sessionIds.length === 0) return flags;
  try {
    const { rows } = await pool.query<Record<string, unknown>>(
      `SELECT sif.session_id, ${[...FLAG_COLUMNS, ...COUNT_COLUMNS]
        .map((column) => `${integrityColumnSql(column, 'sif')} AS ${column}`)
        .join(', ')}
         FROM session_integrity_flags sif
        WHERE sif.session_id = ANY($1::text[])`,
      [sessionIds],
    );
    for (const row of rows) flags.set(String(row.session_id), toFlags(row));
    return flags;
  } catch (err) {
    if (!isIntegrityRecordMissing(err)) throw err;
    logIntegrityRecordMissing('the session integrity flags', err);
    return null;
  }
}

/**
 * A WHERE fragment for the session list: sessions whose flags match `filter`.
 * `sessionIdSql` is the session-id expression of the outer query (for example
 * `ts.session_id`). The column name comes from a closed list, never from the
 * request. A database without the view makes the query fail with 42P01 (and
 * one whose view lacks an optional flag's column, with 42703); the caller
 * reports that the filter is unavailable instead of ignoring it.
 * "Clean" and "any" count the admin-only flags, which the view's any_flag
 * leaves out; one whose column is not there yet is read as not raised, so both
 * filters keep working.
 */
export function integrityFilterSql(filter: IntegrityFilter, sessionIdSql: string): string {
  const any = [
    'sif.any_flag',
    ...ADMIN_ONLY_INTEGRITY_FLAGS.map((flag) => `COALESCE(${integrityColumnSql(flag, 'sif')}, false)`),
  ].join(' OR ');
  const condition = filter === 'clean' ? `NOT (${any})` : filter === 'any' ? `(${any})` : `sif.${filter}`;
  return `EXISTS (SELECT 1 FROM session_integrity_flags sif WHERE sif.session_id = ${sessionIdSql} AND ${condition})`;
}

/** Thrown by the session list when an integrity filter was asked for and the view is missing. */
export class IntegrityFilterUnavailableError extends Error {
  readonly code = 'integrity_not_recorded' as const;
  constructor() {
    super(
      'This integrity flag is not recorded on this database yet (migration 141 is not applied, or the flag comes from a migration that is not).',
    );
  }
}

/**
 * The INSERT for a turn's risk row, with its assessment status. On a database
 * without the column (migration 141 not applied) the row is written the old
 * way, so the score is never lost for the sake of its status, and the miss is
 * logged loudly. `legacyParams` are the six values the row has always had;
 * the status is appended here.
 */
export const RISK_HISTORY_INSERT_SQL = `INSERT INTO risk_score_history
         (session_id, message_id, risk_score, severity, score_factors, calculated_at, assessment_status)
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, $6)
         RETURNING history_id`;
export const RISK_HISTORY_LEGACY_INSERT_SQL = `INSERT INTO risk_score_history
         (session_id, message_id, risk_score, severity, score_factors, calculated_at)
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
         RETURNING history_id`;

// While the column is known to be missing, go straight to the old INSERT
// instead of failing first on every turn; look again after a while, so an
// applied migration is picked up without a restart.
let statusColumnMissingUntil = 0;
const STATUS_COLUMN_RECHECK_MS = 5 * 60_000;

export function _resetAssessmentStatusColumnForTests(): void {
  statusColumnMissingUntil = 0;
}

/** The id of the row an INSERT ... RETURNING history_id wrote, or null. */
function writtenHistoryId(result: unknown): number | null {
  const raw = (result as { rows?: Array<{ history_id?: number | string | null }> } | null | undefined)?.rows?.[0]
    ?.history_id;
  if (raw === null || raw === undefined) return null;
  const id = Number(raw);
  return Number.isInteger(id) ? id : null;
}

/** Returns the new row's `history_id` (null if the database did not say), so
 *  a caller that owes something to this exact row can name it. */
export async function insertRiskScoreRow(legacyParams: unknown[], assessmentStatus: string): Promise<number | null> {
  if (Date.now() >= statusColumnMissingUntil) {
    try {
      return writtenHistoryId(await pool.query(RISK_HISTORY_INSERT_SQL, [...legacyParams, assessmentStatus]));
    } catch (err) {
      if (pgCode(err) !== UNDEFINED_COLUMN) throw err;
      statusColumnMissingUntil = Date.now() + STATUS_COLUMN_RECHECK_MS;
      logIntegrityRecordMissing('risk_score_history.assessment_status', err);
    }
  } else if (assessmentStatus !== 'scored') {
    logIntegrityRecordMissing('risk_score_history.assessment_status', 'column known to be missing');
  }
  return writtenHistoryId(await pool.query(RISK_HISTORY_LEGACY_INSERT_SQL, legacyParams));
}
