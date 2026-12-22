// Data-access for the per-session version record (PRD R1, migration 140):
// session_config_records and the content-addressed prompt_versions.
//
// The only writer of both tables. Write-once: every insert is ON CONFLICT DO
// NOTHING, and the single later write (voice_model_reported) only fills a
// NULL. Migrations are applied by hand in every environment, so every READ
// here treats a missing table or column (42P01 / 42703) as "not recorded"
// and says so in its return value; it never invents a row.
//
// Imported directly by its callers, not re-exported from db/index.js, so the
// many tests that mock db/index.js with a partial factory keep working (same
// arrangement as db/textHandoff.queries and db/paging.queries).
import { pool } from '../config/db.js';
import { ownerOrgScopeSql } from './organizations.queries.js';
import { harnessSessionSql } from './paging.queries.js';
import type { PromptVersion, SessionConfigSnapshot } from '../utils/sessionConfigRecord.js';

/** undefined_table / undefined_column: migration 140 is not applied here. */
export const isMigrationMissing = (err: unknown): boolean => {
  const code = (err as { code?: string } | null)?.code;
  return code === '42P01' || code === '42703';
};

export interface SessionConfigRecordRow {
  session_id: string;
  status: 'recorded' | 'failed';
  record_version: number;
  config_hash: string | null;
  channel: string | null;
  variant: string | null;
  voice_vendor: string | null;
  chat_model: string | null;
  voice_model: string | null;
  voice_model_reported: string | null;
  voice_backend_model: string | null;
  assessor_model: string | null;
  redaction_model: string | null;
  base_prompt_hash: string | null;
  base_prompt_label: string | null;
  session_prompt_hash: string | null;
  evaluated_config_fingerprint: string | null;
  app_commit: string | null;
  snapshot: SessionConfigSnapshot | null;
  error: string | null;
  recorded_at: Date;
}

/** Store prompt wording not seen before. Existing hashes are left alone. */
export async function insertPromptVersions(prompts: readonly PromptVersion[], appCommit: string | null): Promise<void> {
  for (const p of prompts) {
    await pool.query(
      `INSERT INTO prompt_versions (prompt_hash, kind, label, content, char_count, first_seen_commit)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (prompt_hash) DO NOTHING`,
      [p.hash, p.kind, p.label, p.text, p.text.length, appCommit],
    );
  }
}

/**
 * Write a session's record. Returns false when the session already had one
 * (the first record stands; nothing is overwritten).
 */
export async function insertSessionConfigRecord(
  sessionId: string,
  configHash: string,
  snapshot: SessionConfigSnapshot,
  voiceModelReported: string | null = null,
): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO session_config_records
       (session_id, status, record_version, config_hash, channel, variant, voice_vendor,
        chat_model, voice_model, voice_model_reported, voice_backend_model, assessor_model, redaction_model,
        base_prompt_hash, base_prompt_label, session_prompt_hash, evaluated_config_fingerprint, app_commit, snapshot)
     VALUES ($1, 'recorded', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb)
     ON CONFLICT (session_id) DO NOTHING`,
    [
      sessionId,
      snapshot.version,
      configHash,
      snapshot.session.channel,
      snapshot.session.variant,
      snapshot.session.voice_vendor,
      snapshot.models.chat,
      snapshot.models.voice,
      voiceModelReported,
      snapshot.models.voice_backend,
      snapshot.models.assessor,
      snapshot.models.redaction,
      snapshot.prompts.base.hash,
      snapshot.prompts.base.label,
      snapshot.prompts.session.hash,
      snapshot.evaluated_config_fingerprint,
      snapshot.app_commit,
      JSON.stringify(snapshot),
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

const MAX_ERROR_CHARS = 500;

/** Mark a session's record as failed, so the gap is a row and not a silence. */
export async function insertFailedSessionConfigRecord(
  sessionId: string,
  recordVersion: number,
  error: string,
): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO session_config_records (session_id, status, record_version, error)
     VALUES ($1, 'failed', $2, $3)
     ON CONFLICT (session_id) DO NOTHING`,
    [sessionId, recordVersion, error.slice(0, MAX_ERROR_CHARS) || 'unknown error'],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * The model id the vendor reported for the session. Fills the column once;
 * a second report, or a session with no record, changes nothing.
 */
export async function setReportedVoiceModel(sessionId: string, model: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE session_config_records SET voice_model_reported = $2
      WHERE session_id = $1 AND voice_model_reported IS NULL AND status = 'recorded'`,
    [sessionId, model],
  );
  return (result.rowCount ?? 0) > 0;
}

export type SessionConfigRecordRead =
  | { state: 'recorded'; row: SessionConfigRecordRow }
  /** The capture failed at session start: there is a row, with the error. */
  | { state: 'failed'; row: SessionConfigRecordRow }
  /** No row, or no table. `reason` says which. */
  | { state: 'not_recorded'; reason: 'no_record' | 'migration_missing' };

/** A session's record, or why there is none. Throws only on an unexpected database error. */
export async function getSessionConfigRecord(sessionId: string): Promise<SessionConfigRecordRead> {
  try {
    const { rows } = await pool.query<SessionConfigRecordRow>(
      'SELECT * FROM session_config_records WHERE session_id = $1',
      [sessionId],
    );
    const row = rows[0];
    if (!row) return { state: 'not_recorded', reason: 'no_record' };
    return row.status === 'recorded' ? { state: 'recorded', row } : { state: 'failed', row };
  } catch (err) {
    if (isMigrationMissing(err)) return { state: 'not_recorded', reason: 'migration_missing' };
    throw err;
  }
}

export interface SessionConfigKey {
  config_hash: string | null;
  config_record_status: 'recorded' | 'failed' | 'not_recorded';
  app_commit: string | null;
}

/**
 * Group key and status for a page of sessions (the admin session list). A
 * session with no row, and every session when the table is missing, is
 * 'not_recorded' with a null hash.
 */
export async function getSessionConfigKeys(sessionIds: readonly string[]): Promise<Map<string, SessionConfigKey>> {
  const out = new Map<string, SessionConfigKey>();
  for (const id of sessionIds)
    out.set(id, { config_hash: null, config_record_status: 'not_recorded', app_commit: null });
  if (sessionIds.length === 0) return out;
  try {
    const { rows } = await pool.query<{
      session_id: string;
      status: 'recorded' | 'failed';
      config_hash: string | null;
      app_commit: string | null;
    }>(
      'SELECT session_id, status, config_hash, app_commit FROM session_config_records WHERE session_id = ANY($1::text[])',
      [sessionIds],
    );
    for (const r of rows) {
      out.set(r.session_id, { config_hash: r.config_hash, config_record_status: r.status, app_commit: r.app_commit });
    }
  } catch (err) {
    if (!isMigrationMissing(err)) throw err;
  }
  return out;
}

export interface PromptVersionRow {
  prompt_hash: string;
  kind: string;
  label: string | null;
  content: string;
  char_count: number;
  first_seen_at: Date;
  first_seen_commit: string | null;
}

/** The stored wording for a hash, or null (unknown hash, or the table is missing). */
export async function getPromptVersion(hash: string): Promise<PromptVersionRow | null> {
  try {
    const { rows } = await pool.query<PromptVersionRow>('SELECT * FROM prompt_versions WHERE prompt_hash = $1', [hash]);
    return rows[0] ?? null;
  } catch (err) {
    if (isMigrationMissing(err)) return null;
    throw err;
  }
}

/**
 * session_config.csv rows for the dataset export: one per non-demo session
 * with created_at <= asOf, pseudonymised, whether or not it has a record.
 * `available: false` when migration 140 is not applied (every session is then
 * 'not_recorded').
 */
export interface SessionConfigExportRow {
  session_pseudo_id: string;
  started_at: string;
  status: 'recorded' | 'failed' | null;
  record_version: number | null;
  config_hash: string | null;
  channel: string | null;
  variant: string | null;
  voice_vendor: string | null;
  chat_model: string | null;
  voice_model: string | null;
  voice_model_reported: string | null;
  voice_backend_model: string | null;
  assessor_model: string | null;
  redaction_model: string | null;
  base_prompt_hash: string | null;
  base_prompt_label: string | null;
  session_prompt_hash: string | null;
  evaluated_config_fingerprint: string | null;
  app_commit: string | null;
  snapshot: SessionConfigSnapshot | null;
}

const EXPORT_SESSIONS_SQL = `
  FROM therapy_sessions ts
  JOIN research_pseudonyms rp ON rp.entity_type = 'session' AND rp.entity_key = ts.session_id`;
/**
 * The in-scope sessions of an export. With an organisation (`$2`) the shared
 * researcher rule limits them to that organisation's sessions, ownerless ones
 * for irb-study only; without one (the operator CLI) the text is unchanged.
 */
const exportScopeSql = (orgId?: number | null): string =>
  orgId === null || orgId === undefined
    ? `WHERE ${exportStudySessionSql()} AND ts.created_at <= $1`
    : `WHERE ${exportStudySessionSql()} AND ts.created_at <= $1
       AND ${ownerOrgScopeSql('$2', 'ts.user_id')}`;
/** A study session: not demo traffic and not red-team harness output (the
 *  rule of db/datasetExport.queries.ts; a harness session that was given a
 *  pseudonym by an export before that rule existed is left out here too). */
const exportStudySessionSql = (): string => `ts.is_demo IS NOT TRUE AND NOT ${harnessSessionSql('ts')}`;
const exportScopeParams = (asOf: string, orgId?: number | null): unknown[] =>
  orgId === null || orgId === undefined ? [asOf] : [asOf, orgId];
const EXPORT_STARTED_AT_SQL = `to_char(ts.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

export async function getSessionConfigExportRows(
  asOf: string,
  orgId?: number | null,
): Promise<{ available: boolean; rows: SessionConfigExportRow[] }> {
  try {
    const { rows } = await pool.query<SessionConfigExportRow>(
      `SELECT rp.pseudonym AS session_pseudo_id,
              ${EXPORT_STARTED_AT_SQL} AS started_at,
              r.status, r.record_version, r.config_hash, r.channel, r.variant, r.voice_vendor,
              r.chat_model, r.voice_model, r.voice_model_reported, r.voice_backend_model,
              r.assessor_model, r.redaction_model, r.base_prompt_hash, r.base_prompt_label,
              r.session_prompt_hash, r.evaluated_config_fingerprint, r.app_commit, r.snapshot
       ${EXPORT_SESSIONS_SQL}
       LEFT JOIN session_config_records r ON r.session_id = ts.session_id
       ${exportScopeSql(orgId)}
       ORDER BY rp.pseudonym`,
      exportScopeParams(asOf, orgId),
    );
    return { available: true, rows };
  } catch (err) {
    if (!isMigrationMissing(err)) throw err;
  }
  const { rows } = await pool.query<{ session_pseudo_id: string; started_at: string }>(
    `SELECT rp.pseudonym AS session_pseudo_id, ${EXPORT_STARTED_AT_SQL} AS started_at
     ${EXPORT_SESSIONS_SQL}
     ${exportScopeSql(orgId)}
     ORDER BY rp.pseudonym`,
    exportScopeParams(asOf, orgId),
  );
  const empty = {
    status: null,
    record_version: null,
    config_hash: null,
    channel: null,
    variant: null,
    voice_vendor: null,
    chat_model: null,
    voice_model: null,
    voice_model_reported: null,
    voice_backend_model: null,
    assessor_model: null,
    redaction_model: null,
    base_prompt_hash: null,
    base_prompt_label: null,
    session_prompt_hash: null,
    evaluated_config_fingerprint: null,
    app_commit: null,
    snapshot: null,
  };
  return { available: false, rows: rows.map((r) => ({ ...r, ...empty })) };
}

/**
 * prompt_versions.csv rows: the wording behind every prompt hash an in-scope
 * session's record names. Empty when migration 140 is not applied.
 */
export async function getPromptVersionsExportRows(asOf: string, orgId?: number | null): Promise<PromptVersionRow[]> {
  try {
    const { rows } = await pool.query<PromptVersionRow>(
      `WITH used AS (
         SELECT r.base_prompt_hash AS h
           FROM session_config_records r JOIN therapy_sessions ts ON ts.session_id = r.session_id
          ${exportScopeSql(orgId)} AND r.status = 'recorded'
         UNION
         SELECT r.session_prompt_hash
           FROM session_config_records r JOIN therapy_sessions ts ON ts.session_id = r.session_id
          ${exportScopeSql(orgId)} AND r.status = 'recorded'
         UNION
         SELECT s.value
           FROM session_config_records r JOIN therapy_sessions ts ON ts.session_id = r.session_id,
                LATERAL jsonb_each_text(r.snapshot->'prompts'->'safety') AS s
          ${exportScopeSql(orgId)} AND r.status = 'recorded'
       )
       SELECT pv.* FROM prompt_versions pv JOIN used ON used.h = pv.prompt_hash
       ORDER BY pv.kind, pv.first_seen_at, pv.prompt_hash`,
      exportScopeParams(asOf, orgId),
    );
    return rows;
  } catch (err) {
    if (isMigrationMissing(err)) return [];
    throw err;
  }
}
