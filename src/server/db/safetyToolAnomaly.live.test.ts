// The safety tool anomaly record against a REAL Postgres (ai-therapist-497).
// The unit tests replace the INSERT with a mock, which is how the first
// version of this shipped a record that could never be written: the
// intervention_actions.action_type CHECK did not allow the new value, and
// logInterventionAction swallowed the rejected INSERT. Skipped unless asked:
//
//   PAGING_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/safetyToolAnomaly.live.test.ts
//
// The database must be a THROWAWAY one at the current migration head
// (src/database/scripts/migrateFromScratch.ts). The file refuses any database
// whose name does not start with `rt_` or contain `scratch`. It writes one
// session and its action rows and deletes them afterwards. No network.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.PAGING_SQL_DATABASE_URL ?? '';
const dbName = (() => {
  try {
    return new URL(URL_).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const LIVE = URL_ !== '' && (dbName.startsWith('rt_') || dbName.includes('scratch'));

const { holder } = vi.hoisted(() => ({ holder: { pool: null as unknown } }));
vi.mock('../config/db.js', () => ({
  get pool() {
    return holder.pool;
  },
}));

const { insertSafetyToolAnomaly, SAFETY_TOOL_ANOMALY_ACTION } = await import('./crisis.queries.js');

const sessionId = `anomalysql_${Date.now().toString(36)}`;
let pool: pg.Pool;

describe.skipIf(!LIVE)('safety tool anomaly record (live SQL)', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_, max: 2 });
    holder.pool = pool;
    await pool.query('INSERT INTO therapy_sessions (session_id) VALUES ($1)', [sessionId]);
  });

  afterAll(async () => {
    await pool.query('DELETE FROM intervention_actions WHERE session_id = $1', [sessionId]);
    await pool.query('DELETE FROM therapy_sessions WHERE session_id = $1', [sessionId]);
    await pool.end();
  });

  it('the action_type CHECK allows the anomaly row, and the row holds what was recorded', async () => {
    await insertSafetyToolAnomaly(sessionId, {
      tool: 'escalate_to_human',
      kind: 'not_offered',
      problem: 'escalate_to_human was not offered to the model in this chat context',
    });
    const { rows } = await pool.query<{ action_type: string; action_details: Record<string, unknown> }>(
      'SELECT action_type, action_details FROM intervention_actions WHERE session_id = $1',
      [sessionId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].action_type).toBe(SAFETY_TOOL_ANOMALY_ACTION);
    expect(rows[0].action_details).toEqual({
      tool: 'escalate_to_human',
      kind: 'not_offered',
      problem: 'escalate_to_human was not offered to the model in this chat context',
    });
  });

  it('the CHECK is still a check: an action type nobody declared is rejected, and the insert throws', async () => {
    await expect(
      pool.query(
        `INSERT INTO intervention_actions (session_id, action_type, action_details) VALUES ($1, 'no_such_action_type', '{}')`,
        [sessionId],
      ),
    ).rejects.toThrow(/intervention_actions_action_type_check/);
  });

  it.each([
    'model_end_refused',
    'model_end_participant_requested',
    'ai_escalation',
    'manual_flag',
    'auto_flag',
    'safety_tool_call_anomaly',
  ])('every action type this change writes or relies on is allowed: %s', async (actionType) => {
    await expect(
      pool.query(
        `INSERT INTO intervention_actions (session_id, action_type, action_details) VALUES ($1, $2, '{"probe": true}')`,
        [sessionId, actionType],
      ),
    ).resolves.toBeTruthy();
  });
});
