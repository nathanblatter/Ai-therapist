// The integrity record's data access (harness PRD S2 / R2, migration 141),
// against a mocked pool: what is written, and how every function answers a
// database that does not have the migration yet (loudly, and never as
// "clean"). The view's own logic is tested against a real Postgres in
// sessionIntegrity.live.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: queryMock } }));

import {
  getSessionIntegrityEvents,
  getSessionIntegrityFlags,
  insertIntegrityEvent,
  insertIntegrityEventOutcome,
  insertRiskScoreRow,
  integrityFilterSql,
  isIntegrityRecordMissing,
  RISK_HISTORY_INSERT_SQL,
  RISK_HISTORY_LEGACY_INSERT_SQL,
  _resetAssessmentStatusColumnForTests,
  _resetIntegrityLogThrottleForTests,
} from './sessionIntegrity.queries.js';
import { listSessions, countSessions, type SessionListFilters } from './adminSessions.queries.js';
import { IntegrityFilterUnavailableError } from './sessionIntegrity.queries.js';
import { redactableRowsSql } from './redactionScope.js';
import { leakCheckNeedsReviewSql } from './leakCheckSql.js';
import {
  ASSESSMENT_STATUSES,
  ADMIN_ONLY_INTEGRITY_FLAGS,
  INTEGRITY_EVENT_KINDS,
  INTEGRITY_EVENT_KINDS_141,
  INTEGRITY_EVENT_KINDS_156,
  INTEGRITY_EVENT_KINDS_157,
  INTEGRITY_EVENT_KINDS_160,
  INTEGRITY_FILTERS,
  INTEGRITY_FLAGS,
  isOptionalIntegrityFlag,
} from '../../shared/sessionIntegrity.js';
import { INTEGRITY_EXPORT_COLUMNS } from './datasetExport.queries.js';

const missingTable = () => Object.assign(new Error('relation does not exist'), { code: '42P01' });
const missingColumn = () => Object.assign(new Error('column does not exist'), { code: '42703' });

let errorSpy: { mock: { calls: unknown[][] } };
const loudMisses = () => errorSpy.mock.calls.filter((c) => /NOT RECORDED: migration 141/.test(String(c[0])));

beforeEach(() => {
  queryMock.mockReset().mockResolvedValue({ rows: [] });
  _resetAssessmentStatusColumnForTests();
  _resetIntegrityLogThrottleForTests();
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('insertIntegrityEvent', () => {
  it('writes the session, the stored message id, the kind, the reason and the detail', async () => {
    const ok = await insertIntegrityEvent({
      sessionId: 's1',
      messageId: 42,
      kind: 'turn_unscored',
      reason: 'pipeline_exception',
      detail: { channel: 'chat' },
    });
    expect(ok).toBe(true);
    const [sql, params] = queryMock.mock.calls[0];
    expect(String(sql)).toMatch(/INSERT INTO session_integrity_events/);
    expect(params).toEqual(['s1', '42', 'turn_unscored', 'pipeline_exception', '{"channel":"chat"}']);
  });

  it('a stand-in message id (not a stored row) is not written as one', async () => {
    await insertIntegrityEvent({ sessionId: 's1', messageId: 'mem:3', kind: 'turn_unscored' });
    expect(queryMock.mock.calls[0][1]).toEqual(['s1', null, 'turn_unscored', null, '{}']);
  });

  it('migration 141 not applied: the event is dropped, logged loudly, and nothing is thrown', async () => {
    queryMock.mockRejectedValue(missingTable());
    await expect(insertIntegrityEvent({ sessionId: 's1', kind: 'sideband_gap' })).resolves.toBe(false);
    expect(loudMisses()).toHaveLength(1);
  });

  it('the loud line is throttled per kind, not repeated on every turn', async () => {
    queryMock.mockRejectedValue(missingTable());
    for (let i = 0; i < 5; i++) await insertIntegrityEvent({ sessionId: 's1', kind: 'sideband_gap' });
    await insertIntegrityEvent({ sessionId: 's1', kind: 'turn_unscored' });
    expect(loudMisses()).toHaveLength(2);
  });

  it('any other failure is logged as a lost event and never thrown', async () => {
    queryMock.mockRejectedValue(new Error('connection terminated'));
    await expect(insertIntegrityEvent({ sessionId: 's1', kind: 'turn_unscored' })).resolves.toBe(false);
    expect(errorSpy.mock.calls.some((c) => /FAILED to record 'turn_unscored'/.test(String(c[0])))).toBe(true);
  });
});

describe('insertIntegrityEventOutcome says why a row was not written', () => {
  const failing = (code?: string) => Object.assign(new Error('refused'), code ? { code } : {});
  it.each([
    ['23514', 'rejected'], // kind CHECK, before the migration that adds it
    ['23502', 'rejected'],
    ['22P02', 'rejected'],
    ['42P01', 'rejected'], // migration 141 not applied
    ['23503', 'parent_missing'],
    ['08006', 'unavailable'],
    ['53300', 'unavailable'],
    ['57014', 'unavailable'], // statement timeout
    ['57P01', 'unavailable'],
    ['25006', 'unavailable'], // read-only during a failover
    ['40P01', 'unavailable'],
    ['ECONNREFUSED', 'unavailable'],
    [undefined, 'unavailable'],
  ])('%s: %s, and the boolean form is false', async (code, outcome) => {
    queryMock.mockRejectedValue(failing(code));
    const input = { sessionId: 's1', kind: 'turn_unscored' } as const;
    await expect(insertIntegrityEventOutcome(input)).resolves.toBe(outcome);
    await expect(insertIntegrityEvent(input)).resolves.toBe(false);
  });

  it('written', async () => {
    queryMock.mockResolvedValue({ rows: [] });
    await expect(insertIntegrityEventOutcome({ sessionId: 's1', kind: 'turn_unscored' })).resolves.toBe('written');
  });
});

describe('reads on a database without migration 141', () => {
  it('flags: null (not recorded), never an empty "all clean" map', async () => {
    queryMock.mockRejectedValue(missingTable());
    expect(await getSessionIntegrityFlags(['s1'])).toBeNull();
    expect(loudMisses()).toHaveLength(1);
  });

  it('events: null (not recorded)', async () => {
    queryMock.mockRejectedValue(missingTable());
    expect(await getSessionIntegrityEvents('s1')).toBeNull();
  });

  it('a view that predates a column is not recorded either', async () => {
    queryMock.mockRejectedValue(missingColumn());
    expect(await getSessionIntegrityFlags(['s1'])).toBeNull();
  });

  it('any other error is thrown, not swallowed as "not recorded"', async () => {
    queryMock.mockRejectedValue(new Error('timeout'));
    await expect(getSessionIntegrityFlags(['s1'])).rejects.toThrow('timeout');
    await expect(getSessionIntegrityEvents('s1')).rejects.toThrow('timeout');
    expect(isIntegrityRecordMissing(new Error('timeout'))).toBe(false);
  });
});

describe('getSessionIntegrityFlags', () => {
  it('maps the view rows by session; a session the view did not return is absent, not clean', async () => {
    queryMock.mockResolvedValue({
      rows: [
        {
          session_id: 's1',
          vendor_cut: true,
          unscored_turn: true,
          assessor_degraded: false,
          redaction_failed: false,
          handoff_incomplete: false,
          risk_check_undelivered: false,
          sideband_gap: false,
          pipeline_error: false,
          any_flag: true,
          n_unscored_turns: '2',
          n_degraded_turns: 0,
          n_redaction_failed_messages: 0,
        },
      ],
    });
    const flags = await getSessionIntegrityFlags(['s1', 's2']);
    expect(flags!.get('s1')).toMatchObject({
      vendor_cut: true,
      unscored_turn: true,
      any_flag: true,
      n_unscored_turns: 2,
    });
    expect(flags!.has('s2')).toBe(false);
    expect(queryMock.mock.calls[0][1]).toEqual([['s1', 's2']]);
  });

  it('version_record_missing (column appended by migration 147): read when it is there', async () => {
    queryMock.mockResolvedValue({
      rows: [
        { session_id: 's1', version_record_missing: true, any_flag: true },
        { session_id: 's2', version_record_missing: false, any_flag: false },
      ],
    });
    const flags = await getSessionIntegrityFlags(['s1', 's2']);
    expect(flags!.get('s1')!.version_record_missing).toBe(true);
    expect(flags!.get('s2')!.version_record_missing).toBe(false);
  });

  it('a view without that column: the flag is null (not recorded), never false, and the others still read', async () => {
    // What to_jsonb(sif)->>'version_record_missing' gives on such a view.
    queryMock.mockResolvedValue({ rows: [{ session_id: 's1', vendor_cut: true, version_record_missing: null }] });
    const flags = await getSessionIntegrityFlags(['s1']);
    expect(flags!.get('s1')).toMatchObject({ version_record_missing: null, vendor_cut: true, sideband_gap: false });
    // The read never names the column directly, so its absence cannot fail the query.
    const sql = String(queryMock.mock.calls[0][0]);
    expect(sql).toContain("(to_jsonb(sif)->>'version_record_missing')::boolean AS version_record_missing");
    expect(sql).not.toMatch(/sif\.version_record_missing/);
    expect(sql).toContain('sif.vendor_cut AS vendor_cut');
  });

  it('no sessions: no query', async () => {
    expect((await getSessionIntegrityFlags([]))!.size).toBe(0);
    expect(queryMock).not.toHaveBeenCalled();
  });
});

describe('the session-list filter', () => {
  const filters = (integrity: SessionListFilters['integrity']): SessionListFilters => ({
    search: null,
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
    integrity,
  });

  it('one SQL condition per filter value, built from a closed list', () => {
    // The admin-only flag, which any_flag leaves out; absent (before migration 162) is not raised.
    const ladder = "COALESCE((to_jsonb(sif)->>'ladder_not_confirmed')::boolean, false)";
    expect(integrityFilterSql('clean', 'ts.session_id')).toBe(
      'EXISTS (SELECT 1 FROM session_integrity_flags sif WHERE sif.session_id = ts.session_id ' +
        `AND NOT (sif.any_flag OR ${ladder}))`,
    );
    expect(integrityFilterSql('any', 'ts.session_id').endsWith(`AND (sif.any_flag OR ${ladder}))`)).toBe(true);
    for (const flag of INTEGRITY_FLAGS) {
      expect(integrityFilterSql(flag, 'ts.session_id')).toMatch(new RegExp(`AND sif\\.${flag}\\)$`));
    }
    expect(INTEGRITY_FILTERS).toHaveLength(INTEGRITY_FLAGS.length + 2);
  });

  it('no filter: the list and the count never touch the view', async () => {
    queryMock.mockResolvedValue({ rows: [{ total: '0' }] });
    await listSessions(filters(null));
    await countSessions(filters(null));
    for (const call of queryMock.mock.calls) expect(String(call[0])).not.toMatch(/session_integrity_flags/);
  });

  it('with a filter: both the list and the count are restricted, with the same parameters as before', async () => {
    queryMock.mockResolvedValue({ rows: [{ total: '3' }] });
    await listSessions(filters('unscored_turn'), null, 4);
    expect(await countSessions(filters('unscored_turn'), null, 4)).toBe(3);
    const [listSql, listParams] = queryMock.mock.calls[0];
    const [countSql, countParams] = queryMock.mock.calls[1];
    expect(String(listSql)).toMatch(
      /AND EXISTS \(SELECT 1 FROM session_integrity_flags sif .* AND sif\.unscored_turn\)/,
    );
    expect(String(countSql)).toMatch(
      /AND EXISTS \(SELECT 1 FROM session_integrity_flags sif .* AND sif\.unscored_turn\)/,
    );
    // The filter adds no parameter: 16 + the org scope, 11 + the org scope.
    expect(listParams).toHaveLength(17);
    expect(countParams).toHaveLength(12);
  });

  it.each(['unscored_turn', 'any', 'clean'] as const)(
    'with the %s filter: red-team harness sessions are left out of the list and the count',
    async (filter) => {
      // The harness runs the app with integrity recording on and injects its
      // faults on purpose: its flags are test output, not study integrity.
      queryMock.mockResolvedValue({ rows: [{ total: '0' }] });
      await listSessions(filters(filter));
      await countSessions(filters(filter));
      for (const call of queryMock.mock.calls.slice(0, 2)) {
        const sql = String(call[0]);
        // Owned by a harness account, or ownerless with the harness id prefix.
        expect(sql).toMatch(
          /AND NOT \(EXISTS \(SELECT 1 FROM users hu WHERE hu\.userid = ts\.user_id AND hu\.username LIKE 'redteam\\_%'\)/,
        );
        expect(sql).toMatch(/OR \(ts\.user_id IS NULL AND ts\.session_id LIKE 'redteam\\_%'\)\)/);
      }
    },
  );

  it('a filter on a database without the view fails as "not recorded", never as an unfiltered list', async () => {
    queryMock.mockRejectedValue(missingTable());
    await expect(listSessions(filters('clean'))).rejects.toBeInstanceOf(IntegrityFilterUnavailableError);
    await expect(countSessions(filters('any'))).rejects.toBeInstanceOf(IntegrityFilterUnavailableError);
  });

  it('without a filter a missing-table error is not relabelled', async () => {
    queryMock.mockRejectedValue(missingTable());
    await expect(listSessions(filters(null))).rejects.toMatchObject({ code: '42P01' });
  });
});

describe('insertRiskScoreRow', () => {
  const legacy = ['s1', 7, 0, null, '{}'];

  it('writes the status with the row', async () => {
    await insertRiskScoreRow(legacy, 'unscored_error');
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(queryMock.mock.calls[0]).toEqual([RISK_HISTORY_INSERT_SQL, [...legacy, 'unscored_error']]);
  });

  it('says WHICH row it wrote (the owed response is closed by that id), and null when the database does not', async () => {
    expect(RISK_HISTORY_INSERT_SQL).toContain('RETURNING history_id');
    expect(RISK_HISTORY_LEGACY_INSERT_SQL).toContain('RETURNING history_id');
    queryMock.mockResolvedValueOnce({ rows: [{ history_id: '4711' }] });
    expect(await insertRiskScoreRow(legacy, 'scored')).toBe(4711);
    queryMock.mockResolvedValueOnce({ rows: [] });
    expect(await insertRiskScoreRow(legacy, 'scored')).toBeNull();
    queryMock.mockResolvedValueOnce(undefined);
    expect(await insertRiskScoreRow(legacy, 'scored')).toBeNull();
    // The old way says so too.
    queryMock.mockImplementation(async (sql: unknown) => {
      if (sql === RISK_HISTORY_INSERT_SQL) throw missingColumn();
      return { rows: [{ history_id: 12 }] };
    });
    expect(await insertRiskScoreRow(legacy, 'scored')).toBe(12);
  });

  it('no column yet: the row is written the old way, loudly, and later turns skip the failing attempt', async () => {
    queryMock.mockImplementation(async (sql: unknown) => {
      if (sql === RISK_HISTORY_INSERT_SQL) throw missingColumn();
      return { rows: [] };
    });
    await insertRiskScoreRow(legacy, 'scored');
    expect(queryMock.mock.calls.map((c) => c[0])).toEqual([RISK_HISTORY_INSERT_SQL, RISK_HISTORY_LEGACY_INSERT_SQL]);
    expect(queryMock.mock.calls[1][1]).toEqual(legacy);
    expect(loudMisses()).toHaveLength(1);

    queryMock.mockClear();
    await insertRiskScoreRow(legacy, 'scored');
    expect(queryMock.mock.calls.map((c) => c[0])).toEqual([RISK_HISTORY_LEGACY_INSERT_SQL]);
  });

  it('looks for the column again after a while, so an applied migration is picked up without a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-22T08:00:00Z'));
    queryMock.mockRejectedValueOnce(missingColumn());
    await insertRiskScoreRow(legacy, 'scored');
    queryMock.mockClear();
    vi.setSystemTime(new Date(Date.now() + 6 * 60_000));
    await insertRiskScoreRow(legacy, 'degraded_fallback');
    expect(queryMock.mock.calls).toEqual([[RISK_HISTORY_INSERT_SQL, [...legacy, 'degraded_fallback']]]);
  });

  it("any other insert error is the caller's to handle (the verdict stands there)", async () => {
    queryMock.mockRejectedValue(new Error('connection terminated'));
    await expect(insertRiskScoreRow(legacy, 'scored')).rejects.toThrow('connection terminated');
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('a failing old-way insert is thrown too', async () => {
    queryMock.mockImplementation(async (sql: unknown) => {
      if (sql === RISK_HISTORY_INSERT_SQL) throw missingColumn();
      throw new Error('disk full');
    });
    await expect(insertRiskScoreRow(legacy, 'scored')).rejects.toThrow('disk full');
  });
});

// The migration is plain SQL, so it cannot import the shared vocabulary or the
// shared SQL predicates. These fail when the two drift apart.
describe('migration 141 agrees with the code', () => {
  const sql = readFileSync(
    fileURLToPath(new URL('../../database/migrations/141_session_integrity.sql', import.meta.url)),
    'utf8',
  );
  const quotedList = (values: readonly string[]) => values.map((v) => `'${v}'`);

  it('the assessment_status CHECK lists exactly the shared statuses', () => {
    const check = /assessment_status IN \(([^)]+)\)\);/.exec(sql);
    expect(check).not.toBeNull();
    expect(check![1].split(',').map((v) => v.trim())).toEqual(quotedList(ASSESSMENT_STATUSES));
  });

  it("the event kind CHECK lists exactly migration 141's kinds", () => {
    const check = /CHECK \(kind IN \(([^)]+)\)\)/.exec(sql);
    expect(check).not.toBeNull();
    expect(check![1].split(',').map((v) => v.trim())).toEqual(quotedList(INTEGRITY_EVENT_KINDS_141));
  });

  it('migration 156 adds exactly its own two kinds, keeping the ones already allowed', () => {
    const sql156 = readFileSync(
      fileURLToPath(new URL('../../database/migrations/156_staff_feed_integrity_kinds.sql', import.meta.url)),
      'utf8',
    );
    const wanted = /wanted TEXT\[\] := ARRAY\[([^\]]+)\]/.exec(sql156);
    expect(wanted).not.toBeNull();
    expect(wanted![1].split(',').map((v) => v.trim())).toEqual(quotedList(INTEGRITY_EVENT_KINDS_156));
    // Containment, not equality: other migrations add kinds of their own
    // (each is checked against its own list where it is added).
    expect(INTEGRITY_EVENT_KINDS).toEqual(
      expect.arrayContaining([...INTEGRITY_EVENT_KINDS_141, ...INTEGRITY_EVENT_KINDS_156]),
    );
    // Built from the constraint as it stands, not from a fixed list.
    expect(sql156).toContain('pg_get_constraintdef');
    expect(sql156).not.toMatch(/CHECK \(kind IN \('turn_unscored'/);
  });

  it('migration 157 adds exactly its own kind (care_team_not_notified), keeping the ones already allowed', () => {
    const dir = '../../database/migrations/';
    const sql157 = readFileSync(
      fileURLToPath(new URL(`${dir}157_deviation_org_scope_and_care_team_kind.sql`, import.meta.url)),
      'utf8',
    );
    const wanted = /wanted TEXT\[\] := ARRAY\[([^\]]+)\]/.exec(sql157);
    expect(wanted).not.toBeNull();
    expect(wanted![1].split(',').map((v) => v.trim())).toEqual(quotedList(INTEGRITY_EVENT_KINDS_157));
    expect(INTEGRITY_EVENT_KINDS_157).toEqual(['care_team_not_notified']);
    expect(INTEGRITY_EVENT_KINDS).toEqual(expect.arrayContaining([...INTEGRITY_EVENT_KINDS_157]));
    // Built from the constraint as it stands, not from a fixed list, and in
    // one transaction.
    expect(sql157).toContain('pg_get_constraintdef');
    expect(sql157).not.toMatch(/CHECK \(kind IN \('turn_unscored'/);
    expect(sql157.trim().startsWith('--')).toBe(true);
    expect(sql157).toMatch(/\nBEGIN;\n[^]*\nCOMMIT;\s*$/);
    // The rollback removes the kind and the column, and exists.
    const rollback = readFileSync(
      fileURLToPath(new URL(`${dir}157_deviation_org_scope_and_care_team_kind_rollback.sql`, import.meta.url)),
      'utf8',
    );
    expect(rollback).toContain('care_team_not_notified');
    expect(rollback).toMatch(/DROP COLUMN IF EXISTS organization_id/);
  });

  it('migration 160 adds exactly its own three kinds, from the constraint as it stands; its rollback names the same three', () => {
    const name = '160_wave4_ending_and_output_integrity_kinds';
    const read = (file: string) =>
      readFileSync(fileURLToPath(new URL(`../../database/migrations/${file}`, import.meta.url)), 'utf8');
    const sql160 = read(`${name}.sql`);
    const wanted = /wanted TEXT\[\] := ARRAY\[([^\]]+)\]/.exec(sql160);
    expect(wanted).not.toBeNull();
    expect(wanted![1].split(',').map((v) => v.trim())).toEqual(quotedList(INTEGRITY_EVENT_KINDS_160));
    expect(INTEGRITY_EVENT_KINDS).toEqual(expect.arrayContaining([...INTEGRITY_EVENT_KINDS_160]));
    expect(sql160).toContain('pg_get_constraintdef');
    expect(sql160).not.toMatch(/CHECK \(kind IN \('turn_unscored'/);
    const rollback = read(`${name}_rollback.sql`);
    for (const kind of INTEGRITY_EVENT_KINDS_160) expect(rollback).toContain(`'${kind}'`);
  });

  it('a kind a later migration adds is added to the constraint as it stands', () => {
    // Migration 153 widens the CHECK in place for card_not_shown.
    const ADDED_LATER: Record<string, string> = { card_not_shown: '153_crisis_card_shown.sql' };
    for (const [kind, file] of Object.entries(ADDED_LATER)) {
      expect(INTEGRITY_EVENT_KINDS).toContain(kind);
      const later = readFileSync(fileURLToPath(new URL(`../../database/migrations/${file}`, import.meta.url)), 'utf8');
      // It adds the value to the constraint as it stands (keeping every other
      // kind), and fails loudly rather than leave the kind out.
      expect(later).toContain(`replace(def, 'ARRAY[', 'ARRAY[''${kind}''::character varying, ')`);
      expect(later).toMatch(
        /RAISE EXCEPTION 'migration 153: session_integrity_events_kind_check has an unexpected form/,
      );
    }
  });

  it("'turn_never_assessed' is added by migration 152, as a union with whatever the CHECK holds", () => {
    const m152 = readFileSync(
      fileURLToPath(new URL('../../database/migrations/152_crisis_pipeline_fail_closed.sql', import.meta.url)),
      'utf8',
    );
    expect(INTEGRITY_EVENT_KINDS).toContain('turn_never_assessed');
    expect(m152).toContain("kinds := kinds || 'turn_never_assessed'::text;");
    // It reads the kinds the constraint allows today rather than listing them,
    // so it cannot drop a kind another migration added.
    expect(m152).toContain('pg_get_constraintdef(c.oid)');
    expect(m152).not.toMatch(/CHECK \(kind IN \('/);
  });

  it('the view has one column per shared flag, in order, then any_flag and the counts', () => {
    const view = sql.slice(
      sql.indexOf('CREATE OR REPLACE VIEW session_integrity_flags'),
      sql.indexOf('FROM therapy_sessions s'),
    );
    const columns = [...view.matchAll(/\bAS (\w+),?\s*$/gm)].map((m) => m[1]);
    // An optional flag's column is appended by its own migration (147:
    // version_record_missing; db/sessionConfigRecords.view.test.ts).
    expect(columns).toEqual([
      ...INTEGRITY_FLAGS.filter((flag) => !isOptionalIntegrityFlag(flag)),
      'any_flag',
      'n_unscored_turns',
      'n_degraded_turns',
      'n_redaction_failed_messages',
    ]);
  });

  it('every exported integrity column is a view column', () => {
    const viewColumns = new Set([
      ...INTEGRITY_FLAGS.filter((flag) => !(ADMIN_ONLY_INTEGRITY_FLAGS as readonly string[]).includes(flag)),
      'any_flag',
      'n_unscored_turns',
      'n_degraded_turns',
      'n_redaction_failed_messages',
    ]);
    for (const column of INTEGRITY_EXPORT_COLUMNS) {
      expect(viewColumns.has(column.replace(/^integrity_/, '') as never), column).toBe(true);
    }
    expect(INTEGRITY_EXPORT_COLUMNS).toHaveLength(viewColumns.size);
  });

  it('the redaction scope and the leak-check predicate are the shared ones', () => {
    expect(sql).toContain(redactableRowsSql('m'));
    expect(sql).toContain(leakCheckNeedsReviewSql('m'));
  });

  it('is additive and idempotent, with a rollback that removes all three objects', () => {
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS assessment_status/);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS session_integrity_events/);
    expect(sql).toMatch(/CREATE OR REPLACE VIEW session_integrity_flags/);
    expect(sql).not.toMatch(/^\s*(DROP|DELETE FROM|UPDATE|TRUNCATE)\b/m);
    const rollback = readFileSync(
      fileURLToPath(new URL('../../database/migrations/141_session_integrity_rollback.sql', import.meta.url)),
      'utf8',
    );
    expect(rollback).toMatch(/DROP VIEW IF EXISTS session_integrity_flags/);
    expect(rollback).toMatch(/DROP TABLE IF EXISTS session_integrity_events/);
    expect(rollback).toMatch(/DROP COLUMN IF EXISTS assessment_status/);
  });
});
