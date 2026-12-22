// Data-access for opening contract acknowledgements (harness PRD P1;
// migration 144). Append only: one row each time a participant acknowledges
// the "How this works" screen, with the wording version and a hash of the
// exact text shown, so the record says which contract text they saw.
//
// The table may not exist yet (prod lags migrations): callers use
// `isMissingTable` to tell that from a real failure.
import { pool } from '../config/db.js';

export interface OpeningContractAckRow {
  acknowledgement_id: number;
  user_id: number | null;
  contract_version: string;
  body_hash: string;
  acknowledged_at: Date;
}

/** Postgres "undefined_table": migration 144 has not been applied here. */
export function isMissingTable(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '42P01';
}

export async function insertOpeningContractAck(input: {
  userId: number | null;
  contractVersion: string;
  bodyHash: string;
}): Promise<OpeningContractAckRow> {
  const result = await pool.query<OpeningContractAckRow>(
    `INSERT INTO opening_contract_acknowledgements (user_id, contract_version, body_hash)
     VALUES ($1, $2, $3)
     RETURNING *`,
    [input.userId, input.contractVersion, input.bodyHash],
  );
  return result.rows[0];
}

/** The participant's most recent acknowledgement of this wording version, or null. */
export async function getOpeningContractAck(
  userId: number,
  contractVersion: string,
): Promise<OpeningContractAckRow | null> {
  const result = await pool.query<OpeningContractAckRow>(
    `SELECT * FROM opening_contract_acknowledgements
      WHERE user_id = $1 AND contract_version = $2
      ORDER BY acknowledged_at DESC
      LIMIT 1`,
    [userId, contractVersion],
  );
  return result.rows[0] ?? null;
}
