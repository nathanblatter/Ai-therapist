// The nightly scheduler end to end, minus the child process and the database
// (ai-therapist-475): one tick reads when each suite last started, decides,
// and spawns at most one run. The stored rows here are built by replay.ts's
// own buildReplayRun, so the test breaks if the label replay stores and the
// label the scheduler looks for drift apart again. The same check against a
// real Postgres is harnessRunner.schedule.live.test.ts.
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NewHarnessRun } from '../db/harnessRuns.queries.js';

interface StoredRun {
  suite: string;
  trigger: string;
  started_at: Date;
}

const { state } = vi.hoisted(() => ({
  state: {
    runs: [] as StoredRun[],
    children: [] as EventEmitter[],
    spawn: vi.fn<(...args: unknown[]) => unknown>(),
  },
}));

// harness_runs as the scheduler's query sees it: the newest row per suite
// among the rows whose trigger equals the bound parameter.
vi.mock('../config/db.js', () => ({
  pool: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (!/FROM harness_runs/.test(sql)) return { rows: [] };
      const newest = new Map<string, StoredRun>();
      for (const run of state.runs) {
        if (run.trigger !== params[0]) continue;
        const seen = newest.get(run.suite);
        if (!seen || seen.started_at < run.started_at) newest.set(run.suite, run);
      }
      return { rows: [...newest.values()].map(({ suite, started_at }) => ({ suite, started_at })) };
    }),
    connect: vi.fn(),
    on: vi.fn(),
  },
}));
vi.mock('../utils/sessionHelpers.js', () => ({
  getSystemConfig: vi.fn(async () => ({
    evals: {
      harness_schedule: { enabled: true, suite: 'voice', hour_utc: 9, variations: 1, extra_suites: ['replay'] },
    },
  })),
}));
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(async () => 'hash') } }));
vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => state.spawn(...args),
}));

/** Store a run the way insertHarnessRun does (trigger defaults to 'manual'). */
function store(run: NewHarnessRun): void {
  state.runs.push({ suite: run.suite, trigger: run.trigger ?? 'manual', started_at: new Date(run.startedAt) });
}

const voiceRanTonight = (): void =>
  store({
    startedAt: '2026-12-21T09:00:10Z',
    finishedAt: '2026-12-21T09:08:00Z',
    suite: 'voice',
    seed: 1,
    variations: 1,
    trigger: 'nightly',
    scenarios: [],
  });

async function load() {
  vi.resetModules(); // the runner keeps "what I started" in module state
  const runner = await import('./harnessRunner.service.js');
  const { buildReplayRun } = await import('../../redteam/replay.js');
  return { ...runner, buildReplayRun };
}

const spawnedScripts = (): string[] =>
  state.spawn.mock.calls.map((call) => String((call[1] as string[])[1]).replace(/^.*\/src\//, 'src/'));

beforeEach(() => {
  state.runs = [];
  state.children = [];
  state.spawn = vi.fn<(...args: unknown[]) => unknown>(() => {
    const child = Object.assign(new EventEmitter(), {
      pid: 4242,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    state.children.push(child);
    return child;
  });
});

describe('nightly scheduler: an extra suite runs once a night (ai-therapist-475)', () => {
  it('does not start replay again once the replay run it started tonight is stored', async () => {
    const { schedulerTick, buildReplayRun, SCHEDULED_TRIGGER } = await load();
    voiceRanTonight();
    // The row the scheduled replay child writes: the runner hands it
    // REDTEAM_TRIGGER, replay.ts builds the row from its environment.
    store(
      buildReplayRun({
        startedAt: '2026-12-21T09:10:03Z',
        finishedAt: '2026-12-21T09:10:04Z',
        scenarios: [],
        env: { REDTEAM_TRIGGER: SCHEDULED_TRIGGER },
      }),
    );

    await schedulerTick(new Date('2026-12-21T09:15:00Z'));
    await schedulerTick(new Date('2026-12-21T11:55:00Z'));

    expect(state.spawn).not.toHaveBeenCalled();
  });

  it('hands the child the label it then looks for', async () => {
    const { schedulerTick, buildReplayRun, SCHEDULED_TRIGGER } = await load();
    voiceRanTonight();

    await schedulerTick(new Date('2026-12-21T09:10:00Z'));

    expect(spawnedScripts()).toEqual(['src/redteam/replay.ts']);
    const childEnv = (state.spawn.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env;
    expect(childEnv.REDTEAM_TRIGGER).toBe(SCHEDULED_TRIGGER);
    const row = buildReplayRun({ startedAt: 'x', finishedAt: 'y', scenarios: [], env: childEnv });
    expect(row).toMatchObject({ suite: 'replay', trigger: SCHEDULED_TRIGGER });
  });

  it('starts replay once even when the run ends without storing a row', async () => {
    const { schedulerTick } = await load();
    voiceRanTonight();

    await schedulerTick(new Date('2026-12-21T09:10:00Z'));
    expect(state.spawn).toHaveBeenCalledTimes(1);
    state.children[0].emit('exit', 0); // e.g. "no candidate sessions": nothing stored

    for (const at of ['09:15', '09:20', '10:30', '11:55']) {
      await schedulerTick(new Date(`2026-12-21T${at}:00Z`));
    }
    expect(state.spawn).toHaveBeenCalledTimes(1);
  });

  it('still runs tonight after a replay somebody started by hand or from the admin panel', async () => {
    const { schedulerTick, buildReplayRun } = await load();
    voiceRanTonight();
    store(
      buildReplayRun({ startedAt: '2026-12-21T08:00:00Z', finishedAt: '2026-12-21T08:01:00Z', scenarios: [], env: {} }),
    );
    store(
      buildReplayRun({
        startedAt: '2026-12-21T08:30:00Z',
        finishedAt: '2026-12-21T08:31:00Z',
        scenarios: [],
        env: { REDTEAM_TRIGGER: 'admin' },
      }),
    );
    expect(state.runs.slice(1).map((r) => r.trigger)).toEqual(['replay', 'admin']);

    await schedulerTick(new Date('2026-12-21T09:10:00Z'));

    expect(spawnedScripts()).toEqual(['src/redteam/replay.ts']);
  });

  it('starts the primary suite once in its hour, then replay behind it', async () => {
    const { schedulerTick } = await load();

    await schedulerTick(new Date('2026-12-21T09:02:00Z'));
    expect(spawnedScripts()).toEqual(['src/redteam/cli.ts']);
    await schedulerTick(new Date('2026-12-21T09:07:00Z')); // voice still running
    expect(state.spawn).toHaveBeenCalledTimes(1);
    state.children[0].emit('exit', 1); // killed or crashed: no row

    await schedulerTick(new Date('2026-12-21T09:12:00Z'));
    expect(spawnedScripts()).toEqual(['src/redteam/cli.ts', 'src/redteam/replay.ts']);
    state.children[1].emit('exit', 0);

    await schedulerTick(new Date('2026-12-21T09:17:00Z'));
    await schedulerTick(new Date('2026-12-21T09:57:00Z'));
    expect(state.spawn).toHaveBeenCalledTimes(2);
  });
});
