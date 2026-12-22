// Migration 154 redefines the session_integrity_flags view (141, as
// redefined by 147) with ONE change: a `sideband_gap` event corrected to
// `declared_after_call_finished` does not set the sideband_gap flag. Both 154
// and its rollback therefore carry a copy of 147's view text. This file
// fails when a copy drifts: a change to the view in a later migration has to
// keep 154's term, and a change in 147 has to be made here too.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

const dir = join(dirname(fileURLToPath(import.meta.url)), '../../database/migrations');
const read = (file: string) => readFileSync(join(dir, file), 'utf8');

/** The SELECT of `CREATE OR REPLACE VIEW session_integrity_flags AS ...`, whitespace-normalised. */
function viewSelect(sql: string): string {
  const match = /CREATE OR REPLACE VIEW session_integrity_flags AS\n([\s\S]*?);/.exec(sql);
  if (!match) throw new Error('no session_integrity_flags view in this file');
  return match[1].replace(/\s+/g, ' ').trim();
}

const before = viewSelect(read('147_version_record_missing_flag.sql'));
const forward = read('154_owed_safety_steers_and_sideband_watch.sql');
const rollback = read('154_owed_safety_steers_and_sideband_watch_rollback.sql');

const OLD_TERM = "COALESCE(bool_or(e.kind = 'sideband_gap'), false) AS sideband_gap";
const NEW_TERM =
  "COALESCE(bool_or(e.kind = 'sideband_gap' AND e.reason IS DISTINCT FROM 'declared_after_call_finished'), false) AS sideband_gap";

describe("migration 154's copy of the session_integrity_flags view", () => {
  it("is 147's view with exactly one term changed: a corrected false declaration is not a gap", () => {
    expect(before.split(OLD_TERM)).toHaveLength(2);
    expect(viewSelect(forward)).toBe(before.replace(OLD_TERM, NEW_TERM));
  });

  it('refuses to run without the view of 141 and the column of 147, before it touches anything', () => {
    expect(forward).toMatch(/IF to_regclass\('session_integrity_flags'\) IS NULL [^;]*THEN\s+RAISE EXCEPTION/);
    expect(forward).toMatch(/column_name = 'version_record_missing'\) THEN\s+RAISE EXCEPTION/);
    expect(forward.indexOf('RAISE EXCEPTION')).toBeLessThan(forward.indexOf('CREATE TABLE'));
    expect(forward).not.toMatch(/CREATE VIEW|DROP VIEW/);
  });

  it("the rollback restores 147's view, text for text", () => {
    expect(viewSelect(rollback)).toBe(before);
    expect(rollback).not.toMatch(/DROP VIEW/);
  });

  it('no later migration redefines the view without the term', () => {
    // A migration numbered after 154 that redefines the view must carry the term.
    const later = readdirSync(dir).filter(
      (f) => /^\d+_/.test(f) && Number(f.split('_')[0]) > 154 && !f.endsWith('_rollback.sql'),
    );
    for (const file of later) {
      const sql = read(file);
      if (!/CREATE OR REPLACE VIEW session_integrity_flags AS/.test(sql)) continue;
      expect(viewSelect(sql), file).toContain("e.reason IS DISTINCT FROM 'declared_after_call_finished'");
    }
  });
});
