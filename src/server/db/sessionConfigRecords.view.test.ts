// Migration 147 appends version_record_missing to the session_integrity_flags
// view that migration 141 defines, and 147's rollback puts 141's view back.
// Both therefore carry a copy of 141's view text. This file fails when a copy
// drifts from the original: a change to the view in 141 (or in a later
// migration that redefines it) has to be made in 147 and its rollback too.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { INTEGRITY_FLAGS, OPTIONAL_INTEGRITY_FLAGS } from '../../shared/sessionIntegrity.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), '../../database/migrations');
const read = (file: string) => readFileSync(join(dir, file), 'utf8');

/** The SELECT of `CREATE OR REPLACE VIEW session_integrity_flags AS ...`, whitespace-normalised. */
function viewSelect(sql: string): string {
  const match = /CREATE OR REPLACE VIEW session_integrity_flags AS\n([\s\S]*?);/.exec(sql);
  if (!match) throw new Error('no session_integrity_flags view in this file');
  return match[1].replace(/\s+/g, ' ').trim();
}

const original = viewSelect(read('141_session_integrity.sql'));
const forward = read('147_version_record_missing_flag.sql');
const rollback = read('147_version_record_missing_flag_rollback.sql');
const tables = read('140_session_config_records.sql');

// The three additions 147 makes, and nothing else.
const ANY_FLAG_TERM = ' OR vr.missing)';
const LAST_COLUMN = ', vr.missing AS version_record_missing';
const LATERAL = `CROSS JOIN LATERAL ( SELECT COALESCE( (SELECT c.status <> 'recorded' FROM session_config_records c WHERE c.session_id = s.session_id), s.created_at >= (SELECT MIN(c.recorded_at) FROM session_config_records c), false ) AS missing ) vr`;

describe("migration 147's copy of the session_integrity_flags view", () => {
  it("is 141's view plus exactly the any_flag term, the last column and the last join", () => {
    const mine = viewSelect(forward);
    for (const addition of [ANY_FLAG_TERM, LAST_COLUMN, LATERAL]) {
      expect(mine.split(addition), addition).toHaveLength(2);
    }
    const stripped = mine.replace(ANY_FLAG_TERM, ')').replace(LAST_COLUMN, '').replace(LATERAL, '').trim();
    expect(stripped).toBe(original);
  });

  it('appends the new column at the END of the select list (CREATE OR REPLACE VIEW allows nothing else)', () => {
    const list = viewSelect(forward).split(' FROM therapy_sessions s ')[0];
    expect(list.endsWith('AS version_record_missing')).toBe(true);
    // Every earlier column keeps its position.
    const names = (select: string) =>
      [...select.split(' FROM therapy_sessions s ')[0].matchAll(/ AS (\w+)(?=,|$)/g)].map((m) => m[1]);
    expect(names(viewSelect(forward)).slice(0, -1)).toEqual(names(original));
  });

  it('refuses to run without the objects of 140 and of 141, and is idempotent', () => {
    expect(forward).toMatch(/IF to_regclass\('session_config_records'\) IS NULL THEN\s+RAISE EXCEPTION/);
    expect(forward).toMatch(/IF to_regclass\('session_integrity_flags'\) IS NULL [^;]*THEN\s+RAISE EXCEPTION/);
    expect(forward.indexOf('RAISE EXCEPTION')).toBeLessThan(forward.indexOf('\nCREATE OR REPLACE VIEW'));
    expect(forward).toContain('CREATE INDEX IF NOT EXISTS');
    expect(forward).not.toMatch(/CREATE VIEW|DROP VIEW/);
  });

  it("the rollback restores 141's view, text for text, and leaves the version records alone", () => {
    expect(viewSelect(rollback)).toBe(original);
    expect(rollback.indexOf('DROP VIEW IF EXISTS session_integrity_flags')).toBeGreaterThan(-1);
    expect(rollback.indexOf('DROP VIEW IF EXISTS session_integrity_flags')).toBeLessThan(
      rollback.indexOf('CREATE OR REPLACE VIEW'),
    );
    expect(rollback).not.toMatch(/DROP TABLE/);
  });

  it('migration 140 is its own tables only: it does not touch the view', () => {
    expect(tables).not.toContain('session_integrity_flags');
    expect(read('140_session_config_records_rollback.sql')).not.toMatch(/CREATE OR REPLACE VIEW|DROP VIEW/);
  });

  it('the flag is in the shared list, as an optional one (its column can be absent)', () => {
    expect(INTEGRITY_FLAGS).toContain('version_record_missing');
    expect(OPTIONAL_INTEGRITY_FLAGS).toEqual(['version_record_missing', 'ladder_not_confirmed']);
  });
});
