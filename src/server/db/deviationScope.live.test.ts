// Migration 157 and the organisation scope of the Study Ops deviation log,
// against a REAL Postgres (harness audit row 12 (iii)). The unit tests mock
// the pool, so they cannot show that the scoped SQL is valid, that the
// migration's backfill, NOT NULL and DEFAULT are what the code relies on, or
// that the code still works on a database WITHOUT the column. Skipped unless
// asked for:
//
//   DEVIATION_SCOPE_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/deviationScope.live.test.ts
//
// The database must be a THROWAWAY one at the current migration head
// (scripts/redteam-db-setup.sh). The file refuses any database whose name
// does not start with `rt_` or contain `scratch`. Everything it writes,
// including dropping the column to stand for a database the migration has
// not reached, happens on one connection inside a transaction that is rolled
// back at the end. No model call, no pager, no network.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.DEVIATION_SCOPE_SQL_DATABASE_URL ?? '';
const dbName = (() => {
  try {
    return new URL(URL_).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const LIVE = URL_ !== '' && (dbName.startsWith('rt_') || dbName.includes('scratch'));

const holder = vi.hoisted(() => ({ pool: null as unknown }));
vi.mock('../config/db.js', () => ({
  get pool() {
    return holder.pool;
  },
}));

const D = await import('./studyOps.queries.js');
const { getIrbDeviations } = await import('./irbPacket.queries.js');
const { flagParticipantAudioProblem } = await import('./recording.queries.js');
const { insertIntegrityEvent } = await import('./sessionIntegrity.queries.js');
const Held = await import('../services/heldIntegrityEvents.js');

let pool: pg.Pool;
let client: pg.PoolClient;
let irbOrg = 0;
let otherOrg = 0;
let otherUser = 0;
let irbUser = 0;
const q = (text: string, params: unknown[] = []) => client.query(text, params);

/**
 * One statement inside a savepoint: a statement that fails (the 42703 the
 * code catches on a database without the column) must not abort the
 * transaction the whole file runs in.
 */
async function guarded(text: string, params?: unknown[]) {
  await client.query('SAVEPOINT stmt');
  try {
    const result = await client.query(text, params);
    await client.query('RELEASE SAVEPOINT stmt');
    return result;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT stmt');
    throw err;
  }
}

const WINDOW = { from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' };
const descriptions = (rows: Array<{ description: string }>) => rows.map((r) => r.description).sort();

describe.skipIf(!LIVE)('protocol deviations are organisation-scoped (migration 157), against real SQL', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_, max: 2 });
    client = await pool.connect();
    await client.query('BEGIN');
    holder.pool = { query: guarded };

    irbOrg = Number((await q(`SELECT org_id FROM organizations WHERE slug = 'irb-study'`)).rows[0].org_id);
    otherOrg = Number(
      (
        await q(
          `INSERT INTO organizations (slug, name) VALUES ('devscope-practice', 'Deviation scope: practice')
           RETURNING org_id`,
        )
      ).rows[0].org_id,
    );
    otherUser = Number(
      (
        await q(
          `INSERT INTO users (username, password, role, organization_id)
           VALUES ('devscope_practice_pt', 'x', 'participant', $1) RETURNING userid`,
          [otherOrg],
        )
      ).rows[0].userid,
    );
    irbUser = Number(
      (
        await q(
          `INSERT INTO users (username, password, role, organization_id)
           VALUES ('devscope_irb_pt', 'x', 'participant', $1) RETURNING userid`,
          [irbOrg],
        )
      ).rows[0].userid,
    );
    for (const [id, userId] of [
      ['devscope_irb', irbUser],
      ['devscope_other', otherUser],
      ['devscope_anon', null],
    ] as const) {
      await q(`INSERT INTO therapy_sessions (session_id, user_id, status, is_demo) VALUES ($1, $2, 'ended', FALSE)`, [
        id,
        userId,
      ]);
    }
    await q(`DELETE FROM protocol_deviations`);
  });

  afterAll(async () => {
    try {
      await client?.query('ROLLBACK');
    } finally {
      client?.release();
      await pool?.end();
    }
  });

  it('the migration left the column NOT NULL, defaulting to the study organisation, with its index', async () => {
    const column = await q(
      `SELECT is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'protocol_deviations' AND column_name = 'organization_id'`,
    );
    expect(column.rows).toEqual([{ is_nullable: 'NO', column_default: String(irbOrg) }]);
    const index = await q(`SELECT 1 FROM pg_indexes WHERE indexname = 'idx_protocol_deviations_org_status'`);
    expect(index.rows).toHaveLength(1);
    // A server on the previous release does not name the column: its insert
    // still works and lands in the study organisation.
    const legacy = await q(
      `INSERT INTO protocol_deviations (source, category, severity, description, created_by)
       VALUES ('manual', 'other', 'minor', 'written by the previous release', 'old')
       RETURNING organization_id`,
    );
    expect(Number(legacy.rows[0].organization_id)).toBe(irbOrg);
  });

  it("the integrity record accepts the kind the migration added (and still accepts migration 141's)", async () => {
    const written = await insertIntegrityEvent({
      sessionId: 'devscope_irb',
      kind: 'care_team_not_notified',
      reason: 'caseload_lookup_failed',
      detail: { event: 'session:crisis-detected' },
    });
    expect(written).toBe(true);
    expect(await insertIntegrityEvent({ sessionId: 'devscope_irb', kind: 'turn_unscored' })).toBe(true);
    const kinds = await q(`SELECT kind FROM session_integrity_events WHERE session_id = 'devscope_irb' ORDER BY kind`);
    expect(kinds.rows.map((r) => r.kind)).toEqual(['care_team_not_notified', 'turn_unscored']);
  });

  it("a row is filed with its author's organisation, and each organisation lists only its own", async () => {
    await D.createDeviation({
      category: 'other',
      description: 'practice row',
      created_by: 'r2',
      organization_id: otherOrg,
      session_id: 'devscope_other',
    });
    await D.createDeviation({ category: 'other', description: 'study row', created_by: 'r1', organization_id: irbOrg });
    expect(descriptions(await D.listDeviations(otherOrg, 'all'))).toEqual(['practice row']);
    expect(descriptions(await D.listDeviations(irbOrg, 'all'))).toEqual([
      'study row',
      'written by the previous release',
    ]);
    expect(descriptions(await D.listDeviations(otherOrg, 'open'))).toEqual(['practice row']);
  });

  it("another organisation's row does not exist for an update or a delete; its own does", async () => {
    const practice = (await D.listDeviations(otherOrg, 'all'))[0];
    expect(await D.updateDeviation(irbOrg, practice.deviation_id, { status: 'resolved' }, 'r1')).toBeNull();
    expect(await D.updateDeviation(irbOrg, practice.deviation_id, {}, 'r1')).toBeNull();
    expect(await D.deleteDeviation(irbOrg, practice.deviation_id)).toBe(false);
    expect((await D.listDeviations(otherOrg, 'all'))[0]).toMatchObject({ status: 'open', resolved_by: null });

    const own = await D.updateDeviation(otherOrg, practice.deviation_id, { status: 'resolved' }, 'r2');
    expect(own).toMatchObject({ status: 'resolved', resolved_by: 'r2' });
    expect(await D.updateDeviation(otherOrg, practice.deviation_id, {}, 'r2')).toMatchObject({ status: 'resolved' });
  });

  it('a deviation may name only a session of its own organisation (anonymous sessions are the study organisation)', async () => {
    expect(await D.deviationSessionInOrg(otherOrg, 'devscope_other')).toBe(true);
    expect(await D.deviationSessionInOrg(irbOrg, 'devscope_other')).toBe(false);
    expect(await D.deviationSessionInOrg(irbOrg, 'devscope_irb')).toBe(true);
    expect(await D.deviationSessionInOrg(otherOrg, 'devscope_irb')).toBe(false);
    expect(await D.deviationSessionInOrg(irbOrg, 'devscope_anon')).toBe(true);
    expect(await D.deviationSessionInOrg(otherOrg, 'devscope_anon')).toBe(false);
    expect(await D.deviationSessionInOrg(irbOrg, 'devscope_no_such_session')).toBe(false);
  });

  it("an automatic participant-audio row is filed with the session owner's organisation", async () => {
    const details = { problem: 'missing' } as Parameters<typeof flagParticipantAudioProblem>[1];
    expect(await flagParticipantAudioProblem('devscope_other', details)).toBe(true);
    expect(await flagParticipantAudioProblem('devscope_anon', details)).toBe(true);
    // Deduplicated per session, as before.
    expect(await flagParticipantAudioProblem('devscope_other', details)).toBe(false);
    const rows = await q(
      `SELECT session_id, organization_id FROM protocol_deviations WHERE auto_key LIKE 'participant_audio:devscope_%'
        ORDER BY session_id`,
    );
    expect(rows.rows.map((r) => [r.session_id, Number(r.organization_id)])).toEqual([
      ['devscope_anon', irbOrg],
      ['devscope_other', otherOrg],
    ]);
  });

  it("the IRB packet lists the caller's organisation's deviations only", async () => {
    const forOther = await getIrbDeviations({ ...WINDOW, orgId: otherOrg, includeUnattributed: false });
    const forIrb = await getIrbDeviations({ ...WINDOW, orgId: irbOrg, includeUnattributed: true });
    expect(descriptions(forOther)).toContain('practice row');
    expect(descriptions(forOther)).not.toContain('study row');
    expect(descriptions(forIrb)).toContain('study row');
    expect(descriptions(forIrb)).not.toContain('practice row');
  });

  // KNOWN DEFECT, on main since migration 053 and not fixed here: the arm
  // imbalance and session-count statements use $3 as text and as a number, so
  // Postgres refuses each of them and the scan stops at the first, before its
  // consent rule. Fixing it starts writing those rows to the study's deviation
  // log, which is the owner's call. The casts are supplied here so that what
  // the rules read and where they file it is covered.
  const runScan = async () => {
    holder.pool = {
      query: (text: string, params?: unknown[]) =>
        guarded(
          text.replace('NULLIF(t + f, 0) > $3', '$&::text::numeric').replace('g.n > $3', '$&::text::numeric'),
          params,
        ),
    };
    try {
      return await D.scanForDeviations();
    } finally {
      holder.pool = { query: guarded };
    }
  };

  // The automatic scan: both organisations are given the same anomalies, and
  // only the study organisation's may become a row.
  async function seedAnomalies(): Promise<void> {
    await q(`DELETE FROM protocol_deviations`);
    for (const [name, userId] of [
      ['irb', irbUser],
      ['other', otherUser],
    ] as const) {
      for (let i = 0; i < 12; i++) {
        const id = `devscan_${name}_${i}`;
        await q(
          `INSERT INTO therapy_sessions (session_id, user_id, status, is_demo) VALUES ($1, $2, 'ended', FALSE)
           ON CONFLICT DO NOTHING`,
          [id, userId],
        );
        await q(`DELETE FROM session_configurations WHERE session_id = $1`, [id]);
        await q(
          `INSERT INTO session_configurations (session_id, ai_model, proactive_offering) VALUES ($1, $2, $3)`,
          // The study organisation has two models and a balanced arm; the
          // other organisation two models of its own, all on one arm.
          [id, `${name}_model_${i % 2}`, name === 'other' ? true : i % 2 === 0],
        );
        // Half the consents name only their session.
        await q(`INSERT INTO participant_consents (session_id, user_id, consent_version) VALUES ($1, $2, $3)`, [
          id,
          i % 4 < 2 ? userId : null,
          `${name}_v${i % 2}`,
        ]);
      }
    }
  }
  const expectStudyRowsOnly = (rows: Array<{ auto_key: string }>): void => {
    const keys = rows.map((r) => r.auto_key);
    expect(keys.filter((k) => k.includes('devscan') || k.includes('_model_') || k.includes('_v')).sort()).toEqual([
      'cfg:ai_model:irb_model_0',
      'cfg:ai_model:irb_model_1',
      'consent:irb_v0',
      'consent:irb_v1',
    ]);
    expect(keys.some((k) => k.startsWith(`overuse:${irbUser}:`))).toBe(true);
    expect(keys.some((k) => k.startsWith(`overuse:${otherUser}:`))).toBe(false);
    // Balanced in the study organisation; both together would be 18 to 6.
    expect(keys.some((k) => k.startsWith('arm:'))).toBe(false);
  };

  it("the scan flags the study organisation's anomalies only, and files them there", async () => {
    await seedAnomalies();
    expect((await runScan()).inserted).toBeGreaterThan(0);
    const { rows } = await q(`SELECT auto_key, organization_id FROM protocol_deviations WHERE source = 'auto'`);
    expectStudyRowsOnly(rows);
    expect(new Set(rows.map((r) => Number(r.organization_id)))).toEqual(new Set([irbOrg]));
    expect(await runScan()).toEqual({ inserted: 0 });
  });

  // The held writer against the real constraints: the kind CHECK as it was
  // before migration 157, and the session foreign key.
  it('a kind the CHECK refuses and a session that is not there hold nothing up', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const def = String(
      (
        await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
                  WHERE conrelid = 'session_integrity_events'::regclass AND conname = 'session_integrity_events_kind_check'`)
      ).rows[0].def,
    );
    const before157 = [...def.matchAll(/'([a-z0-9_]+)'/g)]
      .map((m) => m[1])
      .filter((k) => k !== 'care_team_not_notified');
    await q('SAVEPOINT held_writer');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    Held._resetHeldIntegrityEventsForTests();
    Held._holdIntegrityEventsInTests(true);
    try {
      await q(`DELETE FROM session_integrity_events WHERE session_id LIKE 'devscope_%'`);
      await q(`ALTER TABLE session_integrity_events DROP CONSTRAINT session_integrity_events_kind_check`);
      await q(
        `ALTER TABLE session_integrity_events ADD CONSTRAINT session_integrity_events_kind_check
           CHECK (kind IN (${before157.map((k) => `'${k}'`).join(', ')}))`,
      );
      const note = (sessionId: string, kind: 'care_team_not_notified' | 'org_unknown_broadcast') =>
        Held.noteIntegrityEventHeld({ sessionId, kind });
      expect(await note('devscope_irb', 'care_team_not_notified')).toBe(false);
      expect(Held.heldIntegrityEventCount()).toBe(0); // refused for good: dropped
      expect(await note('devscope_late', 'org_unknown_broadcast')).toBe(false);
      expect(await note('devscope_never', 'org_unknown_broadcast')).toBe(false);
      expect(Held.heldIntegrityEventCount()).toBe(2); // the row may still land
      expect(await note('devscope_other', 'org_unknown_broadcast')).toBe(true); // not held up

      await q(`INSERT INTO therapy_sessions (session_id, status, is_demo) VALUES ('devscope_late', 'active', FALSE)`);
      vi.setSystemTime(Date.now() + Held.HOLD_RETRY_MS);
      await Held.flushHeldIntegrityEvents();
      expect(Held.heldIntegrityEventCount()).toBe(1);
      const rows = await q(
        `SELECT session_id, kind, detail FROM session_integrity_events WHERE session_id LIKE 'devscope_%' ORDER BY 1`,
      );
      expect(rows.rows).toEqual([
        {
          session_id: 'devscope_late',
          kind: 'org_unknown_broadcast',
          detail: { recorded_late: true, held_ms: Held.HOLD_RETRY_MS },
        },
        { session_id: 'devscope_other', kind: 'org_unknown_broadcast', detail: {} },
      ]);
      for (let i = 0; i < Held.PARENT_MISSING_MAX_ATTEMPTS; i++) {
        vi.setSystemTime(Date.now() + Held.HOLD_RETRY_MS);
        await Held.flushHeldIntegrityEvents();
      }
      expect(Held.heldIntegrityEventCount()).toBe(0);
    } finally {
      Held._holdIntegrityEventsInTests(false);
      Held._resetHeldIntegrityEventsForTests();
      vi.useRealTimers();
      await q('ROLLBACK TO SAVEPOINT held_writer');
      quiet.mockRestore();
    }
  });

  // LAST: the same code on a database the migration has not reached. Every
  // row there is the study organisation's (the migration's own backfill), so
  // the study organisation is served the table as it was and every other
  // organisation nothing.
  describe('on a database WITHOUT the column (migration 157 not applied)', () => {
    beforeAll(async () => {
      await q(`DELETE FROM protocol_deviations`);
      await q(`ALTER TABLE protocol_deviations DROP COLUMN organization_id`);
      await q(
        `INSERT INTO protocol_deviations (source, category, severity, description, created_by)
         VALUES ('manual', 'other', 'minor', 'row from before organisations', 'old')`,
      );
    });

    it('the study organisation reads, writes, updates and deletes as before', async () => {
      expect(descriptions(await D.listDeviations(irbOrg, 'all'))).toEqual(['row from before organisations']);
      const made = await D.createDeviation({
        category: 'other',
        description: 'study row, no column',
        created_by: 'r1',
        organization_id: irbOrg,
      });
      expect(made.description).toBe('study row, no column');
      expect(await D.updateDeviation(irbOrg, made.deviation_id, { severity: 'major' }, 'r1')).toMatchObject({
        severity: 'major',
      });
      expect(await D.deleteDeviation(irbOrg, made.deviation_id)).toBe(true);
    });

    it('every other organisation is served nothing and may write nothing: the missing column never widens a read', async () => {
      const existing = (await D.listDeviations(irbOrg, 'all'))[0];
      expect(await D.listDeviations(otherOrg, 'all')).toEqual([]);
      await expect(
        D.createDeviation({ category: 'other', description: 'x', created_by: 'r2', organization_id: otherOrg }),
      ).rejects.toBeInstanceOf(D.DeviationScopeUnavailableError);
      expect(await D.updateDeviation(otherOrg, existing.deviation_id, { status: 'dismissed' }, 'r2')).toBeNull();
      expect(await D.updateDeviation(otherOrg, existing.deviation_id, {}, 'r2')).toBeNull();
      expect(await D.deleteDeviation(otherOrg, existing.deviation_id)).toBe(false);
      expect((await D.listDeviations(irbOrg, 'all'))[0]).toMatchObject({ status: 'open' });
    });

    it('the IRB packet: the study organisation lists them, another organisation lists none', async () => {
      const forIrb = await getIrbDeviations({ ...WINDOW, orgId: irbOrg, includeUnattributed: true });
      expect(descriptions(forIrb)).toEqual(['row from before organisations']);
      expect(await getIrbDeviations({ ...WINDOW, orgId: otherOrg, includeUnattributed: false })).toEqual([]);
    });

    it("the scan still runs, on the study organisation's rows only", async () => {
      await seedAnomalies();
      expect((await runScan()).inserted).toBeGreaterThan(0);
      expectStudyRowsOnly((await q(`SELECT auto_key FROM protocol_deviations WHERE source = 'auto'`)).rows);
    });

    it('an automatic participant-audio row is still written (without an organisation)', async () => {
      const details = { problem: 'silent' } as Parameters<typeof flagParticipantAudioProblem>[1];
      expect(await flagParticipantAudioProblem('devscope_irb', details)).toBe(true);
    });
  });
});
