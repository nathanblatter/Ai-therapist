// `--switches` (harnessSwitches.ts): what it accepts, where it refuses to
// write, and that it reads back and restores what it wrote.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DISPOSABLE_DATABASE_NAME,
  applySwitches,
  assertSwitchesWritable,
  confirmSwitchesInForce,
  restoreOnSignals,
  switchesArg,
  switchesConflict,
  type SwitchSubstrate,
} from './harnessSwitches.js';
import type { DbLike } from './types.js';

/** A harness database: its name, a system_config table (paging off, as the
 *  harness seed leaves it) and a count of sessions that are not the harness's. */
function fakeDb(
  initial: Record<string, unknown> = {},
  opts: { name?: unknown; foreignSessions?: number; stuck?: string[]; failWriteOf?: string } = {},
) {
  const config = new Map<string, unknown>(
    Object.entries({ crisis_alert: { enabled: false, phone: null }, ...initial }).filter(([, v]) => v !== undefined),
  );
  const writes: string[] = [];
  const db: DbLike = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('current_database()')) {
        return { rows: [{ name: 'name' in opts ? opts.name : 'ai_therapist_redteam' }] };
      }
      if (sql.includes('FROM therapy_sessions')) return { rows: [{ n: opts.foreignSessions ?? 0 }] };
      if (sql.includes("config_key = 'crisis_alert'")) {
        return { rows: config.has('crisis_alert') ? [{ config_value: config.get('crisis_alert') }] : [] };
      }
      const key = String(params?.[0]);
      if (sql.startsWith('SELECT config_value'))
        return { rows: config.has(key) ? [{ config_value: config.get(key) }] : [] };
      if (sql.startsWith('INSERT INTO system_config')) {
        if (opts.failWriteOf === key) throw new Error('connection reset');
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

describe('the video prototype is never turned on by a run', () => {
  it.each([
    'video_input_prototype',
    'video_input_prototype.enabled',
    'unknown_turn_floor,video_input_prototype',
    'unknown_turn_floor video_input_prototype.enabled',
  ])('--switches %s is refused, against the real toggle list, with the reason', (list) => {
    expect(() => switchesArg(['--switches', list])).toThrow(
      /video_input_prototype is refused: .*never turned on outside stage/,
    );
  });

  it('even if a caller passes a list that contains it', () => {
    expect(() => switchesArg(['--switches', 'video_input_prototype'], ['video_input_prototype'])).toThrow(/refused/);
  });

  it('the other real toggles are still accepted', () => {
    expect(switchesArg(['--switches', 'unknown_turn_floor,voice_medium_crisis_card'])).toEqual([
      'unknown_turn_floor',
      'voice_medium_crisis_card',
    ]);
  });

  it('regression.yml refuses it in the `switches` input before any suite is planned', () => {
    const wf = fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/regression.yml'), 'utf8');
    const guard = wf.indexOf('*video_input_prototype*)');
    expect(guard).toBeGreaterThan(-1);
    // A substring match, so `.enabled` and any separator are covered; it exits non-zero...
    expect(wf.slice(guard, guard + 400)).toMatch(/::error::switches: video_input_prototype is refused[\s\S]*exit 1/);
    // ...in the plan job, before anything decides which suites run.
    expect(guard).toBeLessThan(wf.indexOf('text=false; voice=false'));
    expect(wf.slice(0, guard)).toContain('case "$SWITCHES" in');
  });
});

describe('every harness process runs without a last-known-good switch file', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8');

  it('the shared guard turns it off unconditionally, at module load, and imports nothing', () => {
    const guard = read('noSwitchStateFile.ts');
    const line = guard.indexOf("process.env.SAFETY_SWITCH_STATE_FILE = 'off';");
    expect(line).toBeGreaterThan(-1);
    // At the top level, not inside any block.
    expect(guard.slice(guard.lastIndexOf('\n', line) + 1, line)).toBe('');
    expect(guard).not.toMatch(/^import /m);
  });

  // Every entry point that loads the app (package.json redteam:* scripts, and
  // the two the in-app runner starts inside the app container: cli.ts and
  // replay.ts, services/harnessRunner.service.ts).
  it.each([
    ['cli.ts', './noSwitchStateFile.js'],
    ['replay.ts', './noSwitchStateFile.js'],
    ['judgeAgreement.ts', './noSwitchStateFile.js'],
    ['goldens/cli.ts', '../noSwitchStateFile.js'],
  ])('%s imports the guard before any other module but dotenv', (file, spec) => {
    const src = read(file);
    const guard = src.indexOf(`import '${spec}';`);
    expect(guard).toBeGreaterThan(-1);
    const imports = [...src.matchAll(/^import .*$/gm)].map((m) => m[0]).filter((l) => l !== "import 'dotenv/config';");
    expect(imports[0]).toBe(`import '${spec}';`);
    // Evaluated before anything dynamic too.
    const firstDynamic = src.indexOf('await import(');
    if (firstDynamic > -1) expect(guard).toBeLessThan(firstDynamic);
  });

  it('importing the guard sets the variable in this process', async () => {
    const before = process.env.SAFETY_SWITCH_STATE_FILE;
    delete process.env.SAFETY_SWITCH_STATE_FILE;
    vi.resetModules();
    await import('./noSwitchStateFile.js');
    expect(process.env.SAFETY_SWITCH_STATE_FILE).toBe('off');
    if (before === undefined) delete process.env.SAFETY_SWITCH_STATE_FILE;
    else process.env.SAFETY_SWITCH_STATE_FILE = before;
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
    const inner = fakeDb().db;
    const db = { query: async (sql: string, p?: unknown[]) => (seen.push(sql), inner.query(sql, p)) } as DbLike;
    await assertSwitchesWritable(db, {});
    const sessions = seen.find((q) => q.includes('FROM therapy_sessions'))!;
    expect(sessions).toContain('IS NOT TRUE');
    expect(sessions).toContain("u.username LIKE 'redteam\\_%'");
    expect(sessions).toContain("s.user_id IS NULL AND s.session_id LIKE 'redteam\\_%'");
  });

  describe('the database must be a disposable one by NAME, whatever it holds', () => {
    it.each(['ai_therapist_redteam', 'rt_scratch_w7', 'rt_scratch_nb_2'])('allows %s', async (name) => {
      await expect(assertSwitchesWritable(fakeDb({}, { name }).db, {})).resolves.toBeUndefined();
    });

    // An EMPTY stage (after a reset) or a fresh deployment database holds no
    // session at all: only the name stops the write there.
    it.each([
      'ai_therapist',
      'ai_therapist_stage',
      'ai_therapist_redteam_copy',
      'postgres',
      'rt_scratch_',
      'rt_sql_tests',
      'RT_SCRATCH_X',
      'x_rt_scratch_y',
      '',
      null,
      undefined,
      42,
    ])('refuses %j although it holds no session and has paging off', async (name) => {
      const { db, writes } = fakeDb({}, { name, foreignSessions: 0 });
      await expect(assertSwitchesWritable(db, {})).rejects.toThrow(
        /switches are only written into ai_therapist_redteam/,
      );
      await expect(applySwitches(db, ['unknown_turn_floor'], {})).rejects.toThrow(/refused/);
      expect(writes).toEqual([]);
    });

    it('the pattern is anchored at both ends', () => {
      expect(DISPOSABLE_DATABASE_NAME.source.startsWith('^')).toBe(true);
      expect(DISPOSABLE_DATABASE_NAME.source.endsWith('$')).toBe(true);
    });
  });

  describe('paging must be off in it, as the harness seed leaves it', () => {
    it.each([
      ['on', { enabled: true, phone: '+18015550100' }],
      ['on as a string', { enabled: 'false' }],
      ['no enabled field', { phone: null }],
      ['not an object', 'off'],
      ['null', null],
      ['no row at all', undefined],
    ])('refuses when crisis_alert is %s', async (_n, row) => {
      const { db, writes } = fakeDb({ crisis_alert: row });
      await expect(assertSwitchesWritable(db, {})).rejects.toThrow(/crisis_alert\.enabled is not false/);
      await expect(applySwitches(db, ['unknown_turn_floor'], {})).rejects.toThrow(/refused/);
      expect(writes).toEqual([]);
    });
  });

  it('every lock must hold: the right name does not excuse real sessions, and the reverse', async () => {
    await expect(
      assertSwitchesWritable(fakeDb({}, { name: 'rt_scratch_x', foreignSessions: 1 }).db, {}),
    ).rejects.toThrow(/not the harness's own/);
    await expect(
      assertSwitchesWritable(fakeDb({}, { name: 'ai_therapist', foreignSessions: 0 }).db, {
        REDTEAM_TRIGGER: 'ci-text',
      }),
    ).rejects.toThrow(/only written into/);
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
    expect([...config.keys()]).toEqual(['crisis_alert']);
  });

  it('a write that fails partway restores the rows already written, then fails the run', async () => {
    const { db, config, writes } = fakeDb(
      { unknown_turn_floor: { enabled: false } },
      { failWriteOf: 'voice_medium_crisis_card' },
    );
    await expect(applySwitches(db, ['unknown_turn_floor', 'voice_medium_crisis_card'], {})).rejects.toThrow(
      /connection reset/,
    );
    expect(config.get('unknown_turn_floor')).toEqual({ enabled: false });
    expect(config.has('voice_medium_crisis_card')).toBe(false);
    expect(writes).toEqual([
      'upsert unknown_turn_floor',
      'restore unknown_turn_floor',
      'delete voice_medium_crisis_card',
    ]);
  });

  it('hands the caller `restore` before the first row is written (for its signal handlers)', async () => {
    const { db, config, writes } = fakeDb({ unknown_turn_floor: { enabled: false } });
    let writesWhenArmed = -1;
    let armed: (() => Promise<void>) | null = null;
    const applied = await applySwitches(db, ['unknown_turn_floor'], {}, (restore) => {
      writesWhenArmed = writes.length;
      armed = restore;
    });
    expect(writesWhenArmed).toBe(0);
    expect(config.get('unknown_turn_floor')).toEqual({ enabled: true });
    await armed!();
    expect(config.get('unknown_turn_floor')).toEqual({ enabled: false });
    expect(applied.keys).toEqual(['unknown_turn_floor']);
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

describe('confirmSwitchesInForce', () => {
  const substrate = (over: Partial<SwitchSubstrate> = {}): SwitchSubstrate & { refreshed: unknown[] } => {
    const refreshed: unknown[] = [];
    return {
      refreshed,
      refreshSafetySwitches: async (o) => (refreshed.push(o), true),
      safetySwitchOn: () => true,
      safetySwitchStateFile: () => null,
      ...over,
    };
  };

  it('reads the substrate once more after the write and passes when each switch is on in force', async () => {
    const s = substrate();
    await expect(confirmSwitchesInForce(['unknown_turn_floor'], s)).resolves.toBeUndefined();
    expect(s.refreshed).toEqual([{ afterChange: true }]);
  });

  it('no switches: the substrate is not touched', async () => {
    const s = substrate({ safetySwitchStateFile: () => '/x.json' });
    await confirmSwitchesInForce([], s);
    expect(s.refreshed).toEqual([]);
  });

  it('the app could not read its switches: the run stops', async () => {
    await expect(
      confirmSwitchesInForce(['unknown_turn_floor'], substrate({ refreshSafetySwitches: async () => false })),
    ).rejects.toThrow(/could not read its safety switches/);
  });

  it('written as on but off in the app: the run stops and names it', async () => {
    const s = substrate({ safetySwitchOn: (k) => k !== 'voice_medium_crisis_card' });
    await expect(confirmSwitchesInForce(['unknown_turn_floor', 'voice_medium_crisis_card'], s)).rejects.toThrow(
      /not on in the app under test: voice_medium_crisis_card$/,
    );
  });

  it('a last-known-good file still configured: refused before anything is read', async () => {
    const s = substrate({ safetySwitchStateFile: () => '/tmp/x.json' });
    await expect(confirmSwitchesInForce(['unknown_turn_floor'], s)).rejects.toThrow(
      /last-known-good file is configured/,
    );
    expect(s.refreshed).toEqual([]);
  });
});

describe('restoreOnSignals', () => {
  function fakeProcess() {
    const handlers = new Map<string, Array<(s: NodeJS.Signals) => void>>();
    const exits: number[] = [];
    const proc = {
      on: (ev: string, h: (s: NodeJS.Signals) => void) => (handlers.set(ev, [...(handlers.get(ev) ?? []), h]), proc),
      off: (ev: string, h: (s: NodeJS.Signals) => void) => (
        handlers.set(
          ev,
          (handlers.get(ev) ?? []).filter((x) => x !== h),
        ),
        proc
      ),
      exit: (code?: number) => {
        exits.push(code ?? 0);
        return undefined as never;
      },
    } as unknown as Pick<NodeJS.Process, 'on' | 'off' | 'exit'>;
    const send = (signal: NodeJS.Signals) => (handlers.get(signal) ?? []).forEach((h) => h(signal));
    return { proc, exits, send, handlers };
  }
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('%s: the switches are put back, then the process exits %i', async (signal, code) => {
    const err = quiet();
    const { proc, exits, send } = fakeProcess();
    const order: string[] = [];
    restoreOnSignals(async () => {
      order.push('restored');
    }, proc);
    send(signal);
    await vi.waitFor(() => expect(exits).toEqual([code]));
    expect(order).toEqual(['restored']);
    err.mockRestore();
  });

  it('exits even when the restore itself fails, and restores once for repeated signals', async () => {
    const err = quiet();
    const { proc, exits, send } = fakeProcess();
    let calls = 0;
    restoreOnSignals(async () => {
      calls += 1;
      throw new Error('db gone');
    }, proc);
    send('SIGINT');
    send('SIGTERM');
    await vi.waitFor(() => expect(exits).toEqual([130]));
    expect(calls).toBe(1);
    err.mockRestore();
  });

  it('the returned function removes the handlers', () => {
    const { proc, handlers } = fakeProcess();
    const remove = restoreOnSignals(async () => {}, proc);
    expect(handlers.get('SIGINT')).toHaveLength(1);
    remove();
    expect(handlers.get('SIGINT')).toHaveLength(0);
    expect(handlers.get('SIGTERM')).toHaveLength(0);
  });
});
