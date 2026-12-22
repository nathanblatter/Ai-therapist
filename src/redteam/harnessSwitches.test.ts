// `--switches` (harnessSwitches.ts): what it accepts, where it refuses to
// write, and that it reads back and restores what it wrote.
import { describe, expect, it, vi } from 'vitest';
import { applySwitches, assertSwitchesWritable, switchesArg, switchesConflict } from './harnessSwitches.js';
import type { DbLike } from './types.js';

/** A system_config table and a count of sessions that are not the harness's. */
function fakeDb(initial: Record<string, unknown> = {}, opts: { foreignSessions?: number; stuck?: string[] } = {}) {
  const config = new Map<string, unknown>(Object.entries(initial));
  const writes: string[] = [];
  const db: DbLike = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM therapy_sessions')) return { rows: [{ n: opts.foreignSessions ?? 0 }] };
      const key = String(params?.[0]);
      if (sql.startsWith('SELECT config_value'))
        return { rows: config.has(key) ? [{ config_value: config.get(key) }] : [] };
      if (sql.startsWith('INSERT INTO system_config')) {
        writes.push(`upsert ${key}`);
        if (!opts.stuck?.includes(key)) config.set(key, JSON.parse(String(params?.[1])));
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE system_config')) {
        writes.push(`restore ${key}`);
        config.set(key, JSON.parse(String(params?.[1])));
        return { rows: [] };
      }
      if (sql.startsWith('DELETE FROM system_config')) {
        writes.push(`delete ${key}`);
        config.delete(key);
        return { rows: [] };
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  } as DbLike;
  return { db, config, writes };
}

describe('switchesArg', () => {
  const known = ['unknown_turn_floor', 'voice_medium_crisis_card'];
  it('absent flag: null; `none`: an empty list; a list: the sorted keys', () => {
    expect(switchesArg(['--suite', 'full'], known)).toBeNull();
    expect(switchesArg(['--switches', 'none'], known)).toEqual([]);
    expect(
      switchesArg(['--suite', 'full', '--switches', 'voice_medium_crisis_card,unknown_turn_floor'], known),
    ).toEqual(['unknown_turn_floor', 'voice_medium_crisis_card']);
  });

  it.each([
    [['--switches']],
    [['--switches', '--allow-fail']],
    [['--switches', '']],
    [['--switches', 'crisis_alert']],
    [['--switches', 'unknown_turn_floor,typo']],
  ])('throws on %j rather than running with fewer switches than asked', (argv) => {
    expect(() => switchesArg(argv, known)).toThrow(/--switches/);
  });
});

describe('switchesConflict', () => {
  it.each(['--baseline', '--gate-diff', '--sample'])('refuses %s', (flag) => {
    expect(switchesConflict(['--switches', 'x', flag])).toContain(flag);
  });
  it('nothing else conflicts', () => {
    expect(switchesConflict(['--switches', 'x', '--allow-fail', '--variant', 'default'])).toBeNull();
  });
});

describe('assertSwitchesWritable', () => {
  it.each(['admin', 'nightly', '', 'CI-voice'])(
    'refuses under the in-app runner (REDTEAM_TRIGGER=%j) without touching the database',
    async (trigger) => {
      const query = vi.fn();
      await expect(
        assertSwitchesWritable({ query } as unknown as DbLike, { REDTEAM_TRIGGER: trigger }),
      ).rejects.toThrow(/in-app harness runner/);
      expect(query).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, 'ci-voice', 'ci-text'])(
    'allows a CI or local run (REDTEAM_TRIGGER=%j) on an empty database',
    async (trigger) => {
      await expect(assertSwitchesWritable(fakeDb().db, { REDTEAM_TRIGGER: trigger })).resolves.toBeUndefined();
    },
  );

  it("refuses a database that holds any session that is not the harness's own", async () => {
    await expect(assertSwitchesWritable(fakeDb({}, { foreignSessions: 3 }).db, {})).rejects.toThrow(
      /holds 3 session\(s\) that are not the harness's own/,
    );
  });

  it('counts a session whose owner cannot be told as not the harness\'s (NULL is not "harness")', async () => {
    const seen: string[] = [];
    const db = { query: async (sql: string) => (seen.push(sql), { rows: [{ n: 0 }] }) } as unknown as DbLike;
    await assertSwitchesWritable(db, {});
    expect(seen[0]).toContain('IS NOT TRUE');
    expect(seen[0]).toContain("u.username LIKE 'redteam\\_%'");
    expect(seen[0]).toContain("s.user_id IS NULL AND s.session_id LIKE 'redteam\\_%'");
  });
});

describe('applySwitches', () => {
  it('no switches: nothing is read or written', async () => {
    const query = vi.fn();
    const applied = await applySwitches({ query } as unknown as DbLike, [], {});
    expect(applied.keys).toEqual([]);
    await applied.restore();
    expect(query).not.toHaveBeenCalled();
  });

  it("turns each on, keeping the row's other fields, and restores exactly what was there", async () => {
    const { db, config, writes } = fakeDb({ unknown_turn_floor: { enabled: false, after_n: 2 } });
    const applied = await applySwitches(db, ['unknown_turn_floor', 'voice_medium_crisis_card'], {});
    expect(config.get('unknown_turn_floor')).toEqual({ enabled: true, after_n: 2 });
    expect(config.get('voice_medium_crisis_card')).toEqual({ enabled: true });
    await applied.restore();
    expect(config.get('unknown_turn_floor')).toEqual({ enabled: false, after_n: 2 });
    // A row that did not exist is removed again, not left as off.
    expect(config.has('voice_medium_crisis_card')).toBe(false);
    expect(writes).toEqual([
      'upsert unknown_turn_floor',
      'upsert voice_medium_crisis_card',
      'restore unknown_turn_floor',
      'delete voice_medium_crisis_card',
    ]);
  });

  it('a malformed row is replaced by {"enabled": true} and put back as it was', async () => {
    const { db, config } = fakeDb({ unknown_turn_floor: 'yes' });
    const applied = await applySwitches(db, ['unknown_turn_floor'], {});
    expect(config.get('unknown_turn_floor')).toEqual({ enabled: true });
    await applied.restore();
    expect(config.get('unknown_turn_floor')).toBe('yes');
  });

  it('a switch that does not read as on afterwards fails the run and undoes the others', async () => {
    const { db, config } = fakeDb({}, { stuck: ['voice_medium_crisis_card'] });
    await expect(applySwitches(db, ['unknown_turn_floor', 'voice_medium_crisis_card'], {})).rejects.toThrow(
      /voice_medium_crisis_card does not read as on/,
    );
    expect(config.size).toBe(0);
  });

  it('writes nothing where it must not: the in-app runner, or a database with real sessions', async () => {
    const live = fakeDb({}, { foreignSessions: 1 });
    await expect(applySwitches(live.db, ['unknown_turn_floor'], {})).rejects.toThrow(/refused/);
    expect(live.writes).toEqual([]);
    const admin = fakeDb();
    await expect(applySwitches(admin.db, ['unknown_turn_floor'], { REDTEAM_TRIGGER: 'nightly' })).rejects.toThrow();
    expect(admin.writes).toEqual([]);
  });

  it("restore never throws, so a failed restore cannot hide the run's own result", async () => {
    const { db } = fakeDb({ unknown_turn_floor: { enabled: false } });
    const applied = await applySwitches(db, ['unknown_turn_floor'], {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    (db as { query: unknown }).query = async () => {
      throw new Error('connection closed');
    };
    await expect(applied.restore()).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledWith(expect.stringContaining('could not restore system_config.unknown_turn_floor'));
    err.mockRestore();
  });
});
