// db/sessionConfigRecords.queries.ts against a mocked pool: the write-once
// SQL, and that every read treats a missing migration 140 as "not recorded"
// rather than failing or inventing a row. The SQL itself is exercised against
// a real Postgres in sessionConfigRecords.queries.live.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query } }));

import {
  getPromptVersion,
  getPromptVersionsExportRows,
  getSessionConfigExportRows,
  getSessionConfigKeys,
  getSessionConfigRecord,
  insertFailedSessionConfigRecord,
  insertPromptVersions,
  insertSessionConfigRecord,
  isMigrationMissing,
  setReportedVoiceModel,
} from './sessionConfigRecords.queries.js';
import { SESSION_CONFIG_RECORD_VERSION, type SessionConfigSnapshot } from '../utils/sessionConfigRecord.js';

const pgError = (code: string) => Object.assign(new Error(`pg ${code}`), { code });
const sql = (call = 0): string => String(query.mock.calls[call][0]);

const snapshot: SessionConfigSnapshot = {
  version: SESSION_CONFIG_RECORD_VERSION,
  session: { channel: 'voice', voice_vendor: 'openai', variant: 'standard' },
  models: {
    chat: null,
    voice: 'gpt-live-1.2',
    voice_backend: 'gpt-5.6-terra',
    assessor: 'gpt-4o-mini',
    redaction: 'gpt-5',
  },
  prompts: { base: { hash: 'b'.repeat(64), label: 'code default' }, session: { hash: 'c'.repeat(64) }, safety: {} },
  switches: { 'features.voice_enabled': { state: 'set', value: true } },
  evaluated_config_fingerprint: 'f'.repeat(64),
  app_commit: 'abc1234',
};

beforeEach(() => {
  query.mockReset();
});

describe('writes are write-once', () => {
  it('prompt wording is inserted by hash and never overwritten', async () => {
    query.mockResolvedValue({ rowCount: 1 });
    await insertPromptVersions(
      [
        { hash: 'a'.repeat(64), kind: 'risk_assessor', label: null, text: 'rubric' },
        { hash: 'b'.repeat(64), kind: 'base.chat', label: 'code default', text: 'base' },
      ],
      'abc1234',
    );
    expect(query).toHaveBeenCalledTimes(2);
    expect(sql()).toMatch(/INSERT INTO prompt_versions/);
    expect(sql()).toMatch(/ON CONFLICT \(prompt_hash\) DO NOTHING/);
    expect(query.mock.calls[0][1]).toEqual(['a'.repeat(64), 'risk_assessor', null, 'rubric', 6, 'abc1234']);
  });

  it('a record is inserted once; a second insert for the session changes nothing', async () => {
    query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 0 });
    await expect(insertSessionConfigRecord('s1', 'h'.repeat(64), snapshot, 'gpt-live-1.2')).resolves.toBe(true);
    await expect(insertSessionConfigRecord('s1', 'h'.repeat(64), snapshot)).resolves.toBe(false);
    expect(sql()).toMatch(/ON CONFLICT \(session_id\) DO NOTHING/);
    expect(sql()).not.toMatch(/DO UPDATE/);
    const params = query.mock.calls[0][1] as unknown[];
    expect(params.slice(0, 9)).toEqual([
      's1',
      SESSION_CONFIG_RECORD_VERSION,
      'h'.repeat(64),
      'voice',
      'standard',
      'openai',
      null,
      'gpt-live-1.2',
      'gpt-live-1.2',
    ]);
    expect(JSON.parse(String(params[params.length - 1]))).toEqual(snapshot);
  });

  it('a failed capture is a row with the error and nothing else', async () => {
    query.mockResolvedValue({ rowCount: 1 });
    await insertFailedSessionConfigRecord('s1', SESSION_CONFIG_RECORD_VERSION, 'x'.repeat(900));
    expect(sql()).toMatch(/'failed'/);
    expect(sql()).toMatch(/ON CONFLICT \(session_id\) DO NOTHING/);
    const [, , error] = query.mock.calls[0][1] as [string, number, string];
    expect(error).toHaveLength(500);
  });

  it('the vendor-reported model only fills an empty column of a recorded row', async () => {
    query.mockResolvedValue({ rowCount: 1 });
    await expect(setReportedVoiceModel('s1', 'grok-voice-3.0')).resolves.toBe(true);
    expect(sql()).toMatch(/voice_model_reported IS NULL/);
    expect(sql()).toMatch(/status = 'recorded'/);
  });
});

describe('reads tolerate a missing migration 140', () => {
  it('isMigrationMissing: undefined table and undefined column only', () => {
    expect(isMigrationMissing(pgError('42P01'))).toBe(true);
    expect(isMigrationMissing(pgError('42703'))).toBe(true);
    expect(isMigrationMissing(pgError('57014'))).toBe(false);
    expect(isMigrationMissing(new Error('x'))).toBe(false);
    expect(isMigrationMissing(null)).toBe(false);
  });

  it('getSessionConfigRecord: recorded, failed, no row, no table', async () => {
    query.mockResolvedValueOnce({ rows: [{ session_id: 's1', status: 'recorded', config_hash: 'h' }] });
    await expect(getSessionConfigRecord('s1')).resolves.toMatchObject({ state: 'recorded' });
    query.mockResolvedValueOnce({ rows: [{ session_id: 's1', status: 'failed', error: 'boom' }] });
    await expect(getSessionConfigRecord('s1')).resolves.toMatchObject({ state: 'failed', row: { error: 'boom' } });
    query.mockResolvedValueOnce({ rows: [] });
    await expect(getSessionConfigRecord('s1')).resolves.toEqual({ state: 'not_recorded', reason: 'no_record' });
    query.mockRejectedValueOnce(pgError('42P01'));
    await expect(getSessionConfigRecord('s1')).resolves.toEqual({
      state: 'not_recorded',
      reason: 'migration_missing',
    });
  });

  it('getSessionConfigRecord: any other database error is an error, not "not recorded"', async () => {
    query.mockRejectedValueOnce(pgError('57014'));
    await expect(getSessionConfigRecord('s1')).rejects.toThrow();
  });

  it('getSessionConfigKeys: a session without a row is not_recorded with a null hash', async () => {
    query.mockResolvedValueOnce({
      rows: [
        { session_id: 'a', status: 'recorded', config_hash: 'h1', app_commit: 'abc' },
        { session_id: 'b', status: 'failed', config_hash: null, app_commit: null },
      ],
    });
    const keys = await getSessionConfigKeys(['a', 'b', 'c']);
    expect(keys.get('a')).toEqual({ config_hash: 'h1', config_record_status: 'recorded', app_commit: 'abc' });
    expect(keys.get('b')).toEqual({ config_hash: null, config_record_status: 'failed', app_commit: null });
    expect(keys.get('c')).toEqual({ config_hash: null, config_record_status: 'not_recorded', app_commit: null });
  });

  it('getSessionConfigKeys: no table means every session is not_recorded; no ids means no query', async () => {
    query.mockRejectedValueOnce(pgError('42P01'));
    const keys = await getSessionConfigKeys(['a']);
    expect(keys.get('a')).toEqual({ config_hash: null, config_record_status: 'not_recorded', app_commit: null });
    query.mockClear();
    expect((await getSessionConfigKeys([])).size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  it('getPromptVersion: null for an unknown hash and for a missing table', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(getPromptVersion('a'.repeat(64))).resolves.toBeNull();
    query.mockRejectedValueOnce(pgError('42P01'));
    await expect(getPromptVersion('a'.repeat(64))).resolves.toBeNull();
  });

  it('export: without the table every in-scope session is still listed, with no record', async () => {
    query
      .mockRejectedValueOnce(pgError('42P01'))
      .mockResolvedValueOnce({ rows: [{ session_pseudo_id: 'S0001', started_at: '2026-12-01T00:00:00Z' }] });
    const out = await getSessionConfigExportRows('2026-12-31T23:59:59Z');
    expect(out.available).toBe(false);
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ session_pseudo_id: 'S0001', status: null, config_hash: null, snapshot: null });
    // The fallback does not name the missing table.
    expect(sql(1)).not.toMatch(/session_config_records/);
    expect(sql(1)).toMatch(/is_demo IS NOT TRUE/);
  });

  it('export: demo sessions are out of scope and the pseudonym map is the only identifier', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await getSessionConfigExportRows('2026-12-31T23:59:59Z');
    expect(sql()).toMatch(/is_demo IS NOT TRUE/);
    expect(sql()).toMatch(/research_pseudonyms/);
    // Red-team harness output is out of scope too (harness audit row 22).
    expect(sql()).toContain(
      'AND NOT (EXISTS (SELECT 1 FROM users hu WHERE hu.userid = ts.user_id AND hu.username LIKE',
    );
    expect(sql()).not.toMatch(/\bts\.session_id AS\b|user_id AS/);
    // No identifier is SELECTED: a username is only read inside that predicate.
    expect(sql().slice(0, sql().indexOf('FROM therapy_sessions'))).not.toMatch(/username/);
  });

  it('prompt wording export: empty without the table', async () => {
    query.mockRejectedValueOnce(pgError('42P01'));
    await expect(getPromptVersionsExportRows('2026-12-31T23:59:59Z')).resolves.toEqual([]);
  });
});
