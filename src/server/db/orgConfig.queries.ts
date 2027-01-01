// Data-access for per-organization configuration overrides (migration 164).
// Keeps organization_config strictly additive and rolling-deploy safe: reads
// gracefully return [] when migration 164 has not been applied yet.
import { pool } from '../config/db.js';

export interface OrgConfigRow {
  org_id: number;
  config_key: string;
  config_value: unknown;
  updated_at: string;
  updated_by: string | null;
}

function isMissingOrgConfigTable(err: unknown): boolean {
  const e = err as { code?: string };
  return e?.code === '42P01';
}

/** All config override rows for one organization. */
export async function getOrgConfigRows(orgId: number): Promise<OrgConfigRow[]> {
  try {
    const result = await pool.query<OrgConfigRow>(
      `SELECT org_id, config_key, config_value, updated_at::text AS updated_at, updated_by
         FROM organization_config
        WHERE org_id = $1
        ORDER BY config_key`,
      [orgId],
    );
    return result.rows;
  } catch (err) {
    if (isMissingOrgConfigTable(err)) return [];
    throw err;
  }
}

/** One config override row for an organization, or null. */
export async function getOrgConfigByKey(orgId: number, key: string): Promise<OrgConfigRow | null> {
  try {
    const result = await pool.query<OrgConfigRow>(
      `SELECT org_id, config_key, config_value, updated_at::text AS updated_at, updated_by
         FROM organization_config
        WHERE org_id = $1 AND config_key = $2`,
      [orgId, key],
    );
    return result.rows[0] ?? null;
  } catch (err) {
    if (isMissingOrgConfigTable(err)) return null;
    throw err;
  }
}

/** Insert or replace one per-organization config key. */
export async function upsertOrgConfig(
  orgId: number,
  key: string,
  value: unknown,
  updatedBy: string | undefined,
): Promise<OrgConfigRow> {
  const result = await pool.query<OrgConfigRow>(
    `INSERT INTO organization_config (org_id, config_key, config_value, updated_at, updated_by)
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4)
     ON CONFLICT (org_id, config_key) DO UPDATE
       SET config_value = EXCLUDED.config_value,
           updated_at = CURRENT_TIMESTAMP,
           updated_by = EXCLUDED.updated_by
     RETURNING org_id, config_key, config_value, updated_at::text AS updated_at, updated_by`,
    [orgId, key, JSON.stringify(value), updatedBy ?? null],
  );
  return result.rows[0];
}

/** Remove one per-organization override (reverts to program/global default). */
export async function deleteOrgConfig(orgId: number, key: string): Promise<boolean> {
  const result = await pool.query('DELETE FROM organization_config WHERE org_id = $1 AND config_key = $2', [
    orgId,
    key,
  ]);
  return (result.rowCount ?? 0) > 0;
}
