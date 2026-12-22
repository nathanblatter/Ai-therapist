// The red-team harness's reserved name prefix (harness audit row 22): one
// prefix, and everything that classes an account or a session as "harness"
// agrees on it.
import { describe, it, expect } from 'vitest';
import { HARNESS_NAME_PREFIX, isHarnessReservedName } from './harnessReservedNames.js';
import { HARNESS_USERNAME } from './harness.js';
import { harnessSessionSql } from '../db/paging.queries.js';

describe('the harness name prefix', () => {
  it('is the one the SQL rule matches on, for accounts and for ownerless session ids', () => {
    const sql = harnessSessionSql('ts');
    expect(sql).toContain(`hu.username LIKE '${HARNESS_NAME_PREFIX.replace('_', '\\_')}%'`);
    expect(sql).toContain(`ts.session_id LIKE '${HARNESS_NAME_PREFIX.replace('_', '\\_')}%'`);
  });

  it("covers the harness's own account and session ids", () => {
    expect(isHarnessReservedName(HARNESS_USERNAME)).toBe(true);
    expect(isHarnessReservedName('redteam_ms_main')).toBe(true);
    expect(isHarnessReservedName('redteam_rt_1766400000000_ab12cd')).toBe(true);
  });

  it('is a superset of what the (case-sensitive) SQL matches: case and surrounding space are ignored', () => {
    expect(isHarnessReservedName('RedTeam_x')).toBe(true);
    expect(isHarnessReservedName('  redteam_x')).toBe(true);
  });

  it('reserves nothing else', () => {
    for (const name of [
      'redteam',
      'redteamer',
      'my_redteam_x',
      'demo_ab12',
      'rt_1',
      'chat_1_x',
      '',
      null,
      undefined,
      7,
    ]) {
      expect(isHarnessReservedName(name)).toBe(false);
    }
  });
});
