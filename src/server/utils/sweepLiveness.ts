// Liveness of the background safety sweeps (harness PRD, third audit 4(c) and
// part E N8: "a sweep that throws every tick, hangs or never started reads
// ok, and a dead gap watch reads 'no gaps'").
//
// Every sweep that keeps a safety promise between "recorded" and "done" tells
// this module three things, in memory:
//   - that it was started here, and how often it runs (sweepStarted);
//   - when a pass began and when it finished (beginSweepTick ... end);
//   - whether that pass failed (fail). The sweeps swallow their own errors,
//     so "failed" is said at the catch that swallows, and where a query
//     helper answers null for "could not be read".
// A booted server also says which sweeps it is supposed to run
// (requireSweeps, startup/backgroundJobs.ts), so one whose start failed, or
// was never reached, is not silently absent.
//
// The reading (sweepProblems), per sweep:
//   not_started  required here, and not started SWEEP_START_GRACE_MS later
//   stalled      started, and no pass has FINISHED within
//                SWEEP_STALLED_AFTER_INTERVALS of its intervals (never less
//                than SWEEP_STALL_FLOOR_MS). "Finished", not "began": a pass
//                that hangs keeps a timer firing and must not read alive.
//   failing      its last SWEEP_FAILING_AFTER_TICKS passes all failed
//   config_invalid, starts_in_future
//                it runs, and its own switch says something it cannot act on
//                (setSweepConfigProblem)
// A sweep that is neither required nor started in this process (a unit test,
// the red-team harness's child, a script) is not judged: there is nothing to
// say about a job this process was never meant to run.
//
// Read by services/harnessHealth.service.ts (the "Safety jobs" component of
// the health strip, and the voice vendor component for the gap watch). No
// dependencies, so the lowest-level modules can report here.

export const SWEEPS = [
  'message_safety_scan',
  'page_retry',
  'unknown_turn_rescore',
  'owed_response_backstop',
  'sideband_gap_watch',
  'owed_steer_sweep',
  'card_delivery_sweep',
  'switch_refresh',
  'adverse_event_draft_sweep',
] as const;
export type SweepName = (typeof SWEEPS)[number];

/** A started sweep with no finished pass for this many intervals is stalled. */
export const SWEEP_STALLED_AFTER_INTERVALS = 3;
/** ...and never sooner than this (a 5 s sweep is not stalled by one long pause). */
export const SWEEP_STALL_FLOOR_MS = 30_000;
/** This many failed passes in a row is failing. */
export const SWEEP_FAILING_AFTER_TICKS = 3;
/** A required sweep that has not been started this long after it was required. */
export const SWEEP_START_GRACE_MS = 60_000;

interface SweepState {
  requiredAt: number | null;
  startedAt: number | null;
  intervalMs: number | null;
  lastTickAt: number | null;
  lastDoneAt: number | null;
  lastOkAt: number | null;
  consecutiveFailures: number;
  failingSince: number | null;
  configProblem: SweepConfigProblem | null;
  configProblemSince: number | null;
}

export type SweepConfigProblem = 'config_invalid' | 'starts_in_future';

const fresh = (): SweepState => ({
  requiredAt: null,
  startedAt: null,
  intervalMs: null,
  lastTickAt: null,
  lastDoneAt: null,
  lastOkAt: null,
  consecutiveFailures: 0,
  failingSince: null,
  configProblem: null,
  configProblemSince: null,
});

const state = new Map<SweepName, SweepState>();
const of = (name: SweepName): SweepState => {
  let s = state.get(name);
  if (!s) {
    s = fresh();
    state.set(name, s);
  }
  return s;
};

/** A booted server is supposed to run these sweeps. Idempotent. */
export function requireSweeps(names: readonly SweepName[], now: number = Date.now()): void {
  for (const name of names) of(name).requiredAt ??= now;
}

/** The sweep's timer was started in this process. Idempotent (the first start counts). */
export function sweepStarted(name: SweepName, intervalMs: number, now: number = Date.now()): void {
  const s = of(name);
  s.startedAt ??= now;
  s.intervalMs = intervalMs;
}

/** The sweep's timer was stopped on purpose: it is no longer judged as started. */
export function sweepStopped(name: SweepName): void {
  const s = of(name);
  s.startedAt = null;
  s.intervalMs = null;
}

/** What the sweep's own switch says cannot be acted on; null when it can. */
export function setSweepConfigProblem(
  name: SweepName,
  problem: SweepConfigProblem | null,
  now: number = Date.now(),
): void {
  const s = of(name);
  if (s.configProblem !== problem) s.configProblemSince = problem ? now : null;
  s.configProblem = problem;
}

export interface SweepTick {
  /** This pass could not do its work (said where the error is swallowed). */
  fail(): void;
  /** The pass is over. Call exactly once, in a finally. */
  end(): void;
}

/** A pass begins. Never throws. */
export function beginSweepTick(name: SweepName, now: number = Date.now()): SweepTick {
  const s = of(name);
  s.lastTickAt = now;
  let failed = false;
  let ended = false;
  return {
    fail: () => {
      failed = true;
    },
    end: () => {
      if (ended) return;
      ended = true;
      const at = Date.now();
      s.lastDoneAt = at;
      if (failed) {
        s.consecutiveFailures += 1;
        s.failingSince ??= at;
      } else {
        s.lastOkAt = at;
        s.consecutiveFailures = 0;
        s.failingSince = null;
      }
    },
  };
}

export interface SweepReading {
  name: SweepName;
  required: boolean;
  started: boolean;
  intervalMs: number | null;
  lastTickAt: string | null;
  lastOkAt: string | null;
  consecutiveFailures: number;
  problem: 'not_started' | 'stalled' | 'failing' | SweepConfigProblem | null;
  /** When the problem began (ISO); null when there is none. */
  since: string | null;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function readingOf(name: SweepName, now: number): SweepReading {
  const s = state.get(name) ?? fresh();
  let problem: SweepReading['problem'] = null;
  let since: number | null = null;
  if (s.startedAt === null) {
    if (s.requiredAt !== null && now - s.requiredAt > SWEEP_START_GRACE_MS) {
      problem = 'not_started';
      since = s.requiredAt;
    }
  } else {
    const allowance = Math.max(SWEEP_STALLED_AFTER_INTERVALS * (s.intervalMs ?? 0), SWEEP_STALL_FLOOR_MS);
    // A pass finished before the (first) start does not count for it.
    const last = Math.max(s.startedAt, s.lastDoneAt ?? 0);
    if (now - last > allowance) {
      problem = 'stalled';
      since = last;
    } else if (s.consecutiveFailures >= SWEEP_FAILING_AFTER_TICKS) {
      problem = 'failing';
      since = s.failingSince;
    } else if (s.configProblem) {
      problem = s.configProblem;
      since = s.configProblemSince;
    }
  }
  return {
    name,
    required: s.requiredAt !== null,
    started: s.startedAt !== null,
    intervalMs: s.intervalMs,
    lastTickAt: iso(s.lastTickAt),
    lastOkAt: iso(s.lastOkAt),
    consecutiveFailures: s.consecutiveFailures,
    problem,
    since: iso(since),
  };
}

/** Every sweep, in a fixed order. */
export function sweepLivenessSnapshot(now: number = Date.now()): SweepReading[] {
  return SWEEPS.map((name) => readingOf(name, now));
}

/** The sweeps that are not running as they should, in a fixed order. */
export function sweepProblems(now: number = Date.now()): SweepReading[] {
  return sweepLivenessSnapshot(now).filter((r) => r.problem !== null);
}

/** One sweep's reading. */
export function sweepReading(name: SweepName, now: number = Date.now()): SweepReading {
  return readingOf(name, now);
}

/** Test hook: forget everything. */
export function _resetSweepLivenessForTests(): void {
  state.clear();
}
