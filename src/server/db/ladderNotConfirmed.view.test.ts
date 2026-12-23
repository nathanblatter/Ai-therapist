// Migration 162 adds the integrity kind ladder_not_confirmed and appends the
// flag of the same name to the session_integrity_flags view. It and its
// rollback each carry a copy of the view as migration 154 left it; this fails
// when a copy drifts. Run against a real Postgres in
// harnessState.queries.live.test.ts.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { INTEGRITY_EVENT_KINDS, INTEGRITY_EVENT_KINDS_162, INTEGRITY_FLAGS } from '../../shared/sessionIntegrity.js';

const read = (file: string) =>
  readFileSync(fileURLToPath(new URL(`../../database/migrations/${file}`, import.meta.url)), 'utf8');
const viewSelect = (sql: string): string => {
  const match = /CREATE OR REPLACE VIEW session_integrity_flags AS\n([\s\S]*?);/.exec(sql);
  if (!match) throw new Error('no session_integrity_flags view in this file');
  return match[1].replace(/\s+/g, ' ').trim();
};
const anyFlag = (view: string) =>
  /\((?:(?!\) AS)[^;])*?\) AS any_flag/.exec(view.slice(view.indexOf('AS pipeline_error')))![0];

const before = viewSelect(read('154_owed_safety_steers_and_sideband_watch.sql'));
const forward = read('162_ladder_not_confirmed.sql');
const rollback = read('162_ladder_not_confirmed_rollback.sql');

const COLUMN = ', ev.ladder_not_confirmed AS ladder_not_confirmed';
const TERM = ", COALESCE(bool_or(e.kind = 'ladder_not_confirmed'), false) AS ladder_not_confirmed";

describe('migration 162', () => {
  it("is 154's view plus exactly the last column and its term; any_flag, which is exported, is unchanged", () => {
    const view = viewSelect(forward);
    expect(view.replace(COLUMN, '').replace(TERM, '')).toBe(before);
    expect(view).toContain(`${COLUMN} FROM therapy_sessions s`);
    expect(anyFlag(view)).toBe(anyFlag(before));
    expect(anyFlag(view)).not.toContain('ladder');
  });

  it('gives up a lock it cannot get, in both directions', () => {
    for (const sql of [forward, rollback]) expect(sql).toMatch(/\nBEGIN;\n\n(--.*\n)+SET LOCAL lock_timeout = '3s';\n/);
  });

  it('adds exactly its own kind, to the constraint as it stands', () => {
    expect(forward).toContain("wanted TEXT[] := ARRAY['ladder_not_confirmed'];");
    expect([...INTEGRITY_EVENT_KINDS_162]).toEqual(['ladder_not_confirmed']);
    expect(INTEGRITY_EVENT_KINDS).toContain('ladder_not_confirmed');
    expect(INTEGRITY_FLAGS.at(-1)).toBe('ladder_not_confirmed');
    expect(forward).toContain('pg_get_constraintdef');
    expect(forward).toMatch(/\nBEGIN;\n[^]*\nCOMMIT;\s*$/);
    expect(forward).not.toMatch(/^\s*(DELETE FROM|UPDATE|TRUNCATE|DROP VIEW)\b/m);
  });

  it("the rollback restores 154's view, text for text, and removes only its own kind", () => {
    expect(viewSelect(rollback)).toBe(before);
    expect(rollback.indexOf('DROP VIEW IF EXISTS session_integrity_flags')).toBeLessThan(
      rollback.indexOf('CREATE OR REPLACE VIEW'),
    );
    expect(rollback.match(/DELETE FROM .*/g)).toEqual([
      "DELETE FROM session_integrity_events WHERE kind = 'ladder_not_confirmed';",
    ]);
  });
});
