// The version-record SQL (PRD R1, migration 140) against a REAL Postgres.
// Skipped unless asked for, because the unit tests replace the pool with a
// mock and so cannot show that the constraints, the write-once inserts, the
// cascade or the export queries behave as the comments say:
//
//   SESSION_CONFIG_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/sessionConfigRecords.queries.live.test.ts
//
// The database must be a THROWAWAY one at the current migration head
// (src/database/scripts/migrateFromScratch.ts). The file refuses any database
// whose name does not start with `rt_` or contain `scratch`, so it cannot be
// pointed at stage by accident. It writes a few rows under its own session
// ids and deletes them afterwards. No vendor, no network.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.SESSION_CONFIG_SQL_DATABASE_URL ?? '';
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

const {
  getPromptVersion,
  getPromptVersionsExportRows,
  getSessionConfigExportRows,
  getSessionConfigKeys,
  getSessionConfigRecord,
  insertFailedSessionConfigRecord,
  insertPromptVersions,
  insertSessionConfigRecord,
  setReportedVoiceModel,
} = await import('./sessionConfigRecords.queries.js');
const { listSessions, countSessions } = await import('./adminSessions.queries.js');
const { ensurePseudonyms, getSessionIntegrityExport } = await import('./datasetExport.queries.js');
const { getSessionIntegrityFlags, IntegrityFilterUnavailableError } = await import('./sessionIntegrity.queries.js');
const { buildSessionConfigRecord } = await import('../services/sessionConfigRecord.service.js');
const { SAFETY_PROMPT_IDS, promptHash } = await import('../utils/sessionConfigRecord.js');

const tag = `cfgsql_${Date.now().toString(36)}`;
let pool: pg.Pool;
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

async function makeSession(suffix: string, isDemo = false): Promise<string> {
  const id = `${tag}_${suffix}`;
  await q(`INSERT INTO therapy_sessions (session_id, user_id, is_demo) VALUES ($1, NULL, $2)`, [id, isDemo]);
  return id;
}

async function build(voiceModel: string) {
  return buildSessionConfigRecord(
    {
      sessionId: 'x',
      channel: 'voice',
      voiceModel,
      voiceBackendModel: 'gpt-5.6-terra',
      sessionPrompt: `${tag} arm prompt`,
    },
    {
      getConfig: async () => ({ readable: true, config: { features: { voice_enabled: true } } }),
      resolveConfiguredPrompt: async () => ({
        text: `${tag} base prompt`,
        source: 'code_default',
        lastModified: null,
        modality: null,
      }),
      loadCodeFacts: async () => ({
        defaultAssessorModel: 'gpt-4o-mini',
        redactionModel: 'gpt-5',
        prompts: SAFETY_PROMPT_IDS.map((id) => ({ id, label: null, text: `${tag} ${id}` })),
      }),
      env: () => ({}),
      appCommit: () => 'abc1234',
      insertPromptVersions,
      insertSessionConfigRecord,
      insertFailedSessionConfigRecord,
    },
  );
}

const FILTERS = {
  search: tag,
  startDate: null,
  endDate: null,
  minMessages: null,
  maxMessages: null,
  limit: 50,
  offset: 0,
  voices: null,
  languages: null,
  durations: null,
  sessionTypes: null,
  statuses: null,
  endedBy: null,
  crisisFlagged: null,
  crisisSeverity: null,
};

describe.skipIf(!LIVE)('session_config_records against Postgres', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_, max: 4 });
    holder.pool = pool;
  });

  afterAll(async () => {
    if (!pool) return;
    await q(`DELETE FROM research_pseudonyms WHERE entity_type = 'session' AND entity_key LIKE $1`, [`${tag}%`]);
    await q(`DELETE FROM therapy_sessions WHERE session_id LIKE $1`, [`${tag}%`]);
    await q(`DELETE FROM prompt_versions WHERE content LIKE $1`, [`${tag}%`]);
    await pool.end();
  });

  it('writes a record once, stores the wording once, and reads both back', async () => {
    const id = await makeSession('a');
    const built = await build('gpt-live-1.1');
    await insertPromptVersions(built.prompts, 'abc1234');
    await insertPromptVersions(built.prompts, 'def5678'); // second sight of the same wording
    await expect(insertSessionConfigRecord(id, built.configHash, built.snapshot)).resolves.toBe(true);

    const read = await getSessionConfigRecord(id);
    expect(read.state).toBe('recorded');
    if (read.state !== 'recorded') return;
    expect(read.row).toMatchObject({
      config_hash: built.configHash,
      channel: 'voice',
      voice_vendor: 'openai',
      voice_model: 'gpt-live-1.1',
      voice_backend_model: 'gpt-5.6-terra',
      chat_model: null,
      assessor_model: 'gpt-4o-mini',
      app_commit: 'abc1234',
      voice_model_reported: null,
    });
    expect(read.row.snapshot).toEqual(built.snapshot);

    const wording = await getPromptVersion(promptHash(`${tag} base prompt`));
    expect(wording).toMatchObject({
      kind: 'base.realtime',
      content: `${tag} base prompt`,
      first_seen_commit: 'abc1234',
    });
  });

  it('never overwrites: a second insert for the session leaves the first', async () => {
    const id = `${tag}_a`;
    const other = await build('gpt-live-1.2');
    await expect(insertSessionConfigRecord(id, other.configHash, other.snapshot)).resolves.toBe(false);
    await expect(insertFailedSessionConfigRecord(id, 1, 'late failure')).resolves.toBe(false);
    const read = await getSessionConfigRecord(id);
    expect(read.state === 'recorded' && read.row.voice_model).toBe('gpt-live-1.1');
  });

  it('the vendor-reported model is written once', async () => {
    const id = `${tag}_a`;
    await expect(setReportedVoiceModel(id, 'gpt-live-1.1-2026-12-01')).resolves.toBe(true);
    await expect(setReportedVoiceModel(id, 'something-else')).resolves.toBe(false);
    const read = await getSessionConfigRecord(id);
    expect(read.state === 'recorded' && read.row.voice_model_reported).toBe('gpt-live-1.1-2026-12-01');
  });

  it('a failed capture is a row with an error and no values; a session with nothing is not recorded', async () => {
    const failed = await makeSession('failed');
    await expect(insertFailedSessionConfigRecord(failed, 1, 'connection terminated')).resolves.toBe(true);
    const read = await getSessionConfigRecord(failed);
    expect(read).toMatchObject({
      state: 'failed',
      row: { config_hash: null, snapshot: null, error: 'connection terminated' },
    });
    // The vendor report does not turn a failed row into a record.
    await expect(setReportedVoiceModel(failed, 'gpt-live-1.2')).resolves.toBe(false);

    const bare = await makeSession('bare');
    await expect(getSessionConfigRecord(bare)).resolves.toEqual({ state: 'not_recorded', reason: 'no_record' });
  });

  it('the table refuses a half-shaped row and a record for a session that does not exist', async () => {
    const id = await makeSession('shape');
    await expect(
      q(`INSERT INTO session_config_records (session_id, status, record_version) VALUES ($1, 'recorded', 1)`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      q(
        `INSERT INTO session_config_records (session_id, status, record_version, error, config_hash)
         VALUES ($1, 'failed', 1, 'x', 'h')`,
        [id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    const built = await build('gpt-live-1.1');
    await expect(insertSessionConfigRecord(`${tag}_nope`, built.configHash, built.snapshot)).rejects.toMatchObject({
      code: '23503',
    });
    await expect(
      q(`INSERT INTO prompt_versions (prompt_hash, kind, content, char_count) VALUES ('short', 'x', 'y', 1)`),
    ).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('a model change is a clean boundary: two hashes, each session in exactly one group', async () => {
    const b = await makeSession('b');
    const c = await makeSession('c');
    const v11 = await build('gpt-live-1.1');
    const v12 = await build('gpt-live-1.2');
    await insertSessionConfigRecord(b, v11.configHash, v11.snapshot);
    await insertSessionConfigRecord(c, v12.configHash, v12.snapshot);
    expect(v12.configHash).not.toBe(v11.configHash);

    const { rows } = await q(
      `SELECT config_hash, voice_model, COUNT(*)::int AS n FROM session_config_records
        WHERE session_id LIKE $1 AND status = 'recorded' GROUP BY 1, 2 ORDER BY voice_model`,
      [`${tag}%`],
    );
    expect(rows).toEqual([
      { config_hash: v11.configHash, voice_model: 'gpt-live-1.1', n: 2 },
      { config_hash: v12.configHash, voice_model: 'gpt-live-1.2', n: 1 },
    ]);
  });

  it('the session list carries the key and filters by it', async () => {
    const v12 = await build('gpt-live-1.2');
    const all = await listSessions(FILTERS);
    expect(all.length).toBeGreaterThanOrEqual(6);
    const keys = await getSessionConfigKeys(all.map((s) => String(s.session_id)));
    expect(keys.get(`${tag}_c`)).toMatchObject({ config_hash: v12.configHash, config_record_status: 'recorded' });
    expect(keys.get(`${tag}_failed`)).toMatchObject({ config_hash: null, config_record_status: 'failed' });
    expect(keys.get(`${tag}_bare`)).toMatchObject({ config_hash: null, config_record_status: 'not_recorded' });

    const only = await listSessions({ ...FILTERS, configHash: v12.configHash });
    expect(only.map((s) => s.session_id)).toEqual([`${tag}_c`]);
    await expect(countSessions({ ...FILTERS, configHash: v12.configHash })).resolves.toBe(1);
    await expect(countSessions({ ...FILTERS, configHash: 'f'.repeat(64) })).resolves.toBe(0);
  });

  it('the export lists every in-scope session, recorded or not, and only the wording they name', async () => {
    await makeSession('demo', true);
    const asOf = new Date(Date.now() + 60_000).toISOString();
    await ensurePseudonyms(asOf);
    const { available, rows } = await getSessionConfigExportRows(asOf);
    expect(available).toBe(true);
    const mine = new Map<string, (typeof rows)[number]>();
    const { rows: pseudo } = await q(
      `SELECT entity_key, pseudonym FROM research_pseudonyms WHERE entity_type = 'session' AND entity_key LIKE $1`,
      [`${tag}%`],
    );
    const byPseudonym = new Map(pseudo.map((p) => [p.pseudonym as string, p.entity_key as string]));
    for (const r of rows) {
      const key = byPseudonym.get(r.session_pseudo_id);
      if (key) mine.set(key, r);
    }
    expect(mine.has(`${tag}_demo`)).toBe(false);
    expect(mine.get(`${tag}_a`)).toMatchObject({ status: 'recorded', voice_model: 'gpt-live-1.1' });
    expect(mine.get(`${tag}_failed`)).toMatchObject({ status: 'failed', config_hash: null });
    expect(mine.get(`${tag}_bare`)).toMatchObject({ status: null, config_hash: null });
    expect(mine.get(`${tag}_a`)!.started_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

    const wording = (await getPromptVersionsExportRows(asOf)).filter((p) => p.content.startsWith(tag));
    // base + session + every safety prompt, each once.
    expect(wording).toHaveLength(2 + SAFETY_PROMPT_IDS.length);
    expect(new Set(wording.map((p) => p.prompt_hash)).size).toBe(wording.length);
  });

  // version_record_missing on the session_integrity_flags view (migration
  // 147, which needs 140 and 141). The database is at the migration head, so
  // the column is there; a database that lacks it fails here, loudly.
  describe('integrity flag version_record_missing (migration 147)', () => {
    let hasColumn = false;
    beforeAll(async () => {
      const { rows } = await q(
        `SELECT 1 FROM information_schema.columns
          WHERE table_name = 'session_integrity_flags' AND column_name = 'version_record_missing'`,
      );
      hasColumn = rows.length > 0;
      expect(hasColumn, 'migration 147 is not applied to this database').toBe(true);
    });

    it('flags a failed record and a session with none; not a recorded one, not one from before records were kept', async () => {
      // Started long before the first record this database ever wrote.
      await q(
        `INSERT INTO therapy_sessions (session_id, user_id, is_demo, created_at) VALUES ($1, NULL, FALSE, '2001-01-01')`,
        [`${tag}_before`],
      );
      const ids = ['a', 'b', 'failed', 'bare', 'before'].map((suffix) => `${tag}_${suffix}`);
      const flags = await getSessionIntegrityFlags(ids);
      const of = (suffix: string) => flags!.get(`${tag}_${suffix}`)!;
      expect(of('a').version_record_missing).toBe(false);
      expect(of('b').version_record_missing).toBe(false);
      expect(of('failed').version_record_missing).toBe(true);
      expect(of('bare').version_record_missing).toBe(true);
      expect(of('before').version_record_missing).toBe(false);
      // It counts in any_flag, so the 'clean' filter leaves these sessions out.
      expect(of('failed').any_flag).toBe(true);
      expect(of('bare').any_flag).toBe(true);
      expect(of('a').any_flag).toBe(false);
      expect(of('before').any_flag).toBe(false);
    });

    it('the session list filters on it, and clean excludes it', async () => {
      const missing = await listSessions({ ...FILTERS, integrity: 'version_record_missing' });
      expect(missing.map((s) => s.session_id).sort()).toEqual([`${tag}_bare`, `${tag}_failed`, `${tag}_shape`].sort());
      const clean = (await listSessions({ ...FILTERS, integrity: 'clean' })).map((s) => s.session_id);
      expect(clean).toContain(`${tag}_a`);
      expect(clean).not.toContain(`${tag}_failed`);
      expect(clean).not.toContain(`${tag}_bare`);
    });

    it('sessions.csv carries it', async () => {
      const asOf = new Date(Date.now() + 60_000).toISOString();
      const byPseudonym = await getSessionIntegrityExport(asOf);
      const { rows } = await q(
        `SELECT entity_key, pseudonym FROM research_pseudonyms WHERE entity_type = 'session' AND entity_key = ANY($1)`,
        [[`${tag}_a`, `${tag}_failed`]],
      );
      const cell = (suffix: string) =>
        byPseudonym!.get(rows.find((r) => r.entity_key === `${tag}_${suffix}`)!.pseudonym)!
          .integrity_version_record_missing;
      expect(cell('a')).toBe(false);
      expect(cell('failed')).toBe(true);
    });

    it('a view without the column: the flag reads null (not recorded), the other flags still read, the filter refuses', async () => {
      // 141's view exactly as 141 creates it, in a schema of its own that is
      // searched first for the length of one transaction.
      const client = await pool.connect();
      const real = holder.pool;
      try {
        await client.query('BEGIN');
        await client.query(`CREATE SCHEMA ${tag}_v`);
        await client.query(`SET LOCAL search_path TO ${tag}_v, public`);
        await client.query(
          `CREATE VIEW ${tag}_v.session_integrity_flags AS
             SELECT session_id, vendor_cut, unscored_turn, assessor_degraded, redaction_failed, handoff_incomplete,
                    risk_check_undelivered, sideband_gap, pipeline_error, any_flag,
                    n_unscored_turns, n_degraded_turns, n_redaction_failed_messages
               FROM public.session_integrity_flags`,
        );
        holder.pool = client;
        const flags = await getSessionIntegrityFlags([`${tag}_a`]);
        expect(flags).not.toBeNull();
        expect(flags!.get(`${tag}_a`)).toMatchObject({ version_record_missing: null, vendor_cut: false });
        await client.query('SAVEPOINT before_filter');
        await expect(listSessions({ ...FILTERS, integrity: 'version_record_missing' })).rejects.toBeInstanceOf(
          IntegrityFilterUnavailableError,
        );
        await client.query('ROLLBACK TO SAVEPOINT before_filter');
        // The flags that are there still filter.
        await expect(listSessions({ ...FILTERS, integrity: 'vendor_cut' })).resolves.toEqual([]);
      } finally {
        holder.pool = real;
        await client.query('ROLLBACK');
        client.release();
      }
    });
  });

  it('the record goes when the session goes', async () => {
    await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [`${tag}_c`]);
    await expect(getSessionConfigRecord(`${tag}_c`)).resolves.toEqual({ state: 'not_recorded', reason: 'no_record' });
  });
});
