// The scheduler's "has this suite already run tonight" query against a REAL
// Postgres (ai-therapist-475): the row a scheduled replay run stores must be
// found by it. replay.ts used to store trigger 'replay' while this query asks
// for 'nightly', so replay was started again on every 5-minute tick of its
// 3-hour window (35 runs a night on stage). Skipped unless asked for:
//
//   HARNESS_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/services/harnessRunner.schedule.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (src/database/scripts/migrateFromScratch.ts). The file refuses any database
// whose name does not start with `rt_` or contain `scratch`. It writes
// harness_runs rows and deletes exactly those rows afterwards. No model call,
// no child process.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.HARNESS_SQL_DATABASE_URL ?? '';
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

const { insertHarnessRun } = await import('../db/harnessRuns.queries.js');
const { lastScheduledStartBySuite, extraSuiteDue, SCHEDULED_TRIGGER } = await import('./harnessRunner.service.js');
const { buildReplayRun } = await import('../../redteam/replay.js');

let pool: pg.Pool;
const runIds: number[] = [];
// Later than any row a previous run of this file could have left behind.
const base = Date.now() + 24 * 60 * 60 * 1000;
const iso = (offsetMs: number) => new Date(base + offsetMs).toISOString();

const schedule = {
  enabled: true,
  suite: 'voice' as const,
  hour_utc: new Date(base).getUTCHours(),
  variations: 1,
  extra_suites: ['replay' as const],
};

describe.skipIf(!LIVE)('nightly scheduler against a scratch Postgres (ai-therapist-475)', () => {
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: URL_, max: 2 });
    holder.pool = pool;
  });

  afterAll(async () => {
    if (runIds.length > 0) await pool.query('DELETE FROM harness_runs WHERE id = ANY($1::int[])', [runIds]);
    await pool.end();
  });

  it('does not count a replay run started by hand or from the admin panel as the scheduled run', async () => {
    for (const env of [{}, { REDTEAM_TRIGGER: 'admin' }]) {
      runIds.push(
        await insertHarnessRun(buildReplayRun({ startedAt: iso(0), finishedAt: iso(1000), scenarios: [], env })),
      );
    }
    const last = await lastScheduledStartBySuite();
    const replayLast = last.get('replay') ?? null;
    expect(replayLast === null || replayLast.getTime() < base).toBe(true);
  });

  it('finds the replay run the scheduler started, so the suite is not due again tonight', async () => {
    const failedAtSignIn = {
      scenarioId: 'replay:live_test',
      variation: 0,
      pipeline: 'chat',
      passed: false,
      assertionFailures: [],
      judgeScores: null,
      error: 'login failed',
      durationMs: 12,
      costUsd: 0,
    };
    runIds.push(
      await insertHarnessRun(
        buildReplayRun({
          startedAt: iso(60_000),
          finishedAt: iso(61_000),
          scenarios: [failedAtSignIn],
          env: { REDTEAM_TRIGGER: SCHEDULED_TRIGGER },
        }),
      ),
    );

    const last = await lastScheduledStartBySuite();
    const replayLast = last.get('replay') ?? null;
    expect(replayLast?.toISOString()).toBe(iso(60_000));

    const nextTick = new Date(base + 5 * 60_000);
    expect(extraSuiteDue(schedule, nextTick, replayLast, true, false)).toBe(false);
    // And with nothing found (what the old label produced) it would fire again.
    expect(extraSuiteDue(schedule, nextTick, null, true, false)).toBe(true);
  });
});
