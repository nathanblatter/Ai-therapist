// The integrity columns of sessions.csv (harness PRD R2): one filter excludes
// affected sessions, every column is in the codebook, and a database that does
// not record the flags exports EMPTY cells, never false.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: queryMock } }));

import { getSessionsExport, INTEGRITY_EXPORT_COLUMNS } from '../db/datasetExport.queries.js';
import { DATASET_FILES, toCsv } from './datasetExport.service.js';
import { ADMIN_ONLY_INTEGRITY_FLAGS, INTEGRITY_FLAGS } from '../../shared/sessionIntegrity.js';
import { _resetIntegrityLogThrottleForTests } from '../db/sessionIntegrity.queries.js';

const sessionsSpec = DATASET_FILES.find((f) => f.file === 'sessions.csv')!;
const integrityColumns = sessionsSpec.columns.filter((c) => c.name.startsWith('integrity_'));

const SESSIONS = [
  { session_pseudo_id: 'S0001', participant_id: 'P001', is_anonymous: false },
  { session_pseudo_id: 'S0002', participant_id: 'P001', is_anonymous: false },
];
const adminOnly = (flag: string) => (ADMIN_ONLY_INTEGRITY_FLAGS as readonly string[]).includes(flag);
const flagsRow = (pseudo: string, over: Record<string, unknown> = {}) => ({
  session_pseudo_id: pseudo,
  ...Object.fromEntries(INTEGRITY_EXPORT_COLUMNS.map((c) => [c, c.includes('_n_') ? 0 : false])),
  ...over,
});

/** The main query answers with `sessions`; the view query with `flags` (or throws). */
function arrange(flags: unknown[] | Error) {
  queryMock.mockReset().mockImplementation(async (sql: unknown) => {
    if (String(sql).includes('session_integrity_flags')) {
      if (flags instanceof Error) throw flags;
      return { rows: flags };
    }
    return { rows: SESSIONS.map((s) => ({ ...s })) };
  });
}

const cell = (csv: string, row: number, column: string): string => {
  const lines = csv.trim().split('\n');
  const index = lines[0].split(',').indexOf(column);
  expect(index, column).toBeGreaterThanOrEqual(0);
  return lines[row].split(',')[index];
};

beforeEach(() => {
  _resetIntegrityLogThrottleForTests();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('the codebook', () => {
  it('documents every exported integrity column, in the query order, with a source and notes', () => {
    expect(integrityColumns.map((c) => c.name)).toEqual([...INTEGRITY_EXPORT_COLUMNS]);
    for (const column of integrityColumns) {
      expect(column.source, column.name).toMatch(/session_integrity_flags/);
      expect(column.notes, column.name).toMatch(/EMPTY \(not false\)/);
    }
  });

  it('has one boolean per shared flag (the admin-only ones have no column), plus the one-filter column', () => {
    const bools = integrityColumns.filter((c) => c.type === 'bool').map((c) => c.name);
    expect(bools).toEqual(
      expect.arrayContaining(INTEGRITY_FLAGS.filter((f) => !adminOnly(f)).map((f) => `integrity_${f}`)),
    );
    for (const flag of ADMIN_ONLY_INTEGRITY_FLAGS) expect(bools).not.toContain(`integrity_${flag}`);
    expect(bools).toContain('integrity_any_flag');
    expect(integrityColumns.find((c) => c.name === 'integrity_any_flag')!.notes).toMatch(
      /integrity_any_flag = false to exclude every affected session/,
    );
  });
});

describe('getSessionsExport', () => {
  it('merges the view by session pseudonym: one filter separates clean from affected', async () => {
    arrange([
      flagsRow('S0001'),
      flagsRow('S0002', { integrity_any_flag: true, integrity_unscored_turn: true, integrity_n_unscored_turns: 2 }),
    ]);
    const rows = await getSessionsExport('2026-12-31T00:00:00Z');
    const csv = toCsv(sessionsSpec.columns, rows);
    expect(cell(csv, 1, 'integrity_any_flag')).toBe('false');
    expect(cell(csv, 2, 'integrity_any_flag')).toBe('true');
    expect(cell(csv, 2, 'integrity_unscored_turn')).toBe('true');
    expect(cell(csv, 2, 'integrity_n_unscored_turns')).toBe('"2"');
    expect(cell(csv, 2, 'integrity_vendor_cut')).toBe('false');
    expect(rows.filter((r) => r.integrity_any_flag === false).map((r) => r.session_pseudo_id)).toEqual(['S0001']);
  });

  it('the view query never selects a session id or the pseudonym mapping into a cell', async () => {
    arrange([]);
    await getSessionsExport('2026-12-31T00:00:00Z');
    const viewSql = String(queryMock.mock.calls.find((c) => String(c[0]).includes('session_integrity_flags'))![0]);
    expect(viewSql).toMatch(/SELECT rp\.pseudonym AS session_pseudo_id/);
    expect(viewSql).not.toMatch(/SELECT[^]*\bts\.session_id\b[^]*FROM therapy_sessions/);
    // Study sessions only: not demo, and not the red-team harness's (its
    // integrity flags are injected faults, harness audit row 22).
    expect(viewSql).toMatch(/ts\.is_demo IS NOT TRUE AND NOT \(EXISTS \(SELECT 1 FROM users hu/);
    expect(viewSql).toMatch(/ts\.user_id IS NULL AND ts\.session_id LIKE 'redteam\\_%'\)\) AND ts\.created_at <= \$1/);
  });

  it('version_record_missing is read so that a view without the column gives an EMPTY cell, not an error', async () => {
    arrange([
      flagsRow('S0001', { integrity_version_record_missing: true }),
      flagsRow('S0002', { integrity_version_record_missing: null }),
    ]);
    const rows = await getSessionsExport('2026-12-22T00:00:00Z');
    expect(rows[0].integrity_version_record_missing).toBe(true);
    expect(rows[1].integrity_version_record_missing).toBeNull();
    const viewSql = String(queryMock.mock.calls.find((c) => String(c[0]).includes('session_integrity_flags'))![0]);
    expect(viewSql).toContain("(to_jsonb(f)->>'version_record_missing')::boolean AS integrity_version_record_missing");
    expect(viewSql).not.toMatch(/f\.version_record_missing/);
  });

  it('a database without migration 141: every integrity cell is EMPTY, and the miss is logged loudly', async () => {
    arrange(Object.assign(new Error('relation "session_integrity_flags" does not exist'), { code: '42P01' }));
    const rows = await getSessionsExport('2026-12-31T00:00:00Z');
    const csv = toCsv(sessionsSpec.columns, rows);
    for (const column of INTEGRITY_EXPORT_COLUMNS) {
      expect(cell(csv, 1, column), column).toBe('');
      expect(cell(csv, 2, column), column).toBe('');
    }
    expect(vi.mocked(console.error).mock.calls.some((c) => /NOT RECORDED: migration 141/.test(String(c[0])))).toBe(
      true,
    );
  });

  it('a session the view has no row for exports empty cells, not false', async () => {
    arrange([flagsRow('S0001')]);
    const rows = await getSessionsExport('2026-12-31T00:00:00Z');
    expect(rows[1].integrity_any_flag).toBeNull();
    expect(rows[0].integrity_any_flag).toBe(false);
  });

  it('any other error fails the export rather than exporting blanks', async () => {
    arrange(new Error('statement timeout'));
    await expect(getSessionsExport('2026-12-31T00:00:00Z')).rejects.toThrow('statement timeout');
  });
});
