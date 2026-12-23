// The health strip's snapshot (PRD S3, waves 3 and 4): nine components in one shape, each
// read from its own tracker. Unknown is never folded into ok, the assessor and
// redaction keep their own single alert (no second one from here), and no
// reading carries anything but a status, a time and an error class.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { pagingMock, backlogMock, pageMock, versionRecordMock } = vi.hoisted(() => ({
  pagingMock: vi.fn(),
  versionRecordMock: vi.fn(),
  backlogMock: vi.fn(),
  pageMock: vi.fn(async () => true),
}));
vi.mock('./pagingHealth.service.js', () => ({ getPagingHealth: pagingMock }));
vi.mock('../db/redactionBacklog.queries.js', () => ({ getRedactionBacklog: backlogMock }));
vi.mock('./sessionConfigRecord.service.js', () => ({ sessionConfigRecordHealth: versionRecordMock }));
vi.mock('./crisisAlert.service.js', () => ({ reportRiskAssessorOutage: pageMock }));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: vi.fn(async () => undefined) }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));

import {
  environmentDisabledSafetyJobs,
  getHarnessHealth,
  _resetHarnessHealthForTests,
  _setSafetyJobsEnvForTests,
} from './harnessHealth.service.js';
import {
  SAFETY_SWITCH_MAX_AGE_MS,
  _configureSafetySwitchesForTests,
  _resetSafetySwitchesForTests,
  bootSafetySwitches,
} from '../utils/safetySwitches.js';
import {
  SAFETY_WRITE_LOSS_WINDOW_MS,
  noteSafetyWriteLost,
  _resetSafetyWriteLossForTests,
} from '../utils/safetyWriteLoss.js';
import {
  noteAssessorFailure,
  noteAssessorSuccess,
  _resetAssessorHealthForTests,
} from './riskAssessorHealth.service.js';
import {
  noteRedactionFailure,
  noteRedactionSuccess,
  _resetRedactionHealthForTests,
} from './redactionHealth.service.js';
import { noteVendorSuccess, _resetVendorHealthForTests } from './vendorHealth.service.js';
import { _resetHealthAlertsForTests } from './healthAlert.service.js';
import {
  SWEEP_FAILING_AFTER_TICKS,
  SWEEP_START_GRACE_MS,
  beginSweepTick,
  requireSweeps,
  sweepStarted,
  _resetSweepLivenessForTests,
} from '../utils/sweepLiveness.js';
import { noteOutputScreenOutcome, _resetOutputGuardHealthForTests } from './outputGuardHealth.js';
import { takeOutputScreenSlot, _resetOutputScreenBudgetForTests } from './outputScreenBudget.js';
import { _setOutputGuardForTests, _setOutputGuardShadowForTests } from '../utils/outputGuardSwitch.js';
import { noteSidebandGapSessions } from './vendorHealth.service.js';
import {
  OUTPUT_GUARD_FAILURE_WINDOW_MS,
  _resetOutputGuardCountsForTests,
  noteOutputGuardFailure,
} from '../utils/outputGuardCounts.js';
import type { OpenAIErrorInfo } from '../utils/openaiErrors.js';

const emitMock = vi.fn();
const events = (name: string) => emitMock.mock.calls.filter((c) => c[0] === name);
const gone = { kind: 'other', status: 404, code: 'model_not_found', retryAfterMs: null } as unknown as OpenAIErrorInfo;
const timeout = { kind: 'timeout', status: null, code: null, retryAfterMs: null } as unknown as OpenAIErrorInfo;
const NO_BACKLOG = {
  minAgeMinutes: 30,
  sessions: 0,
  sessionsWithNoRedactedMessage: 0,
  sessionsAwaitingReviewOnly: 0,
  pendingMessages: 0,
  rejectedMessages: 0,
  oldestPendingEndedAt: null,
  oldestEndedAt: null,
};

async function reading(component: string) {
  const snapshot = await getHarnessHealth();
  const found = snapshot.components.find((c) => c.component === component);
  if (!found) throw new Error(`no ${component} reading`);
  return found;
}

/** The switches as a server that has just read them all holds them. */
async function switchesRead(loader = vi.fn(async () => new Map<string, unknown>())) {
  _configureSafetySwitchesForTests({ loader });
  await bootSafetySwitches();
  return loader;
}

afterEach(() => {
  _resetSafetySwitchesForTests();
  vi.useRealTimers();
});

beforeEach(() => {
  _resetSweepLivenessForTests();
  _resetOutputGuardHealthForTests();
  _resetOutputScreenBudgetForTests();
  _resetOutputGuardCountsForTests();
  _setOutputGuardForTests(null);
  _setOutputGuardShadowForTests(null);
  _resetHarnessHealthForTests();
  _resetSafetyWriteLossForTests();
  // A server's environment, not the unit suite's (NODE_ENV=test,
  // SOCKET_PG_ADAPTER=off), unless a test says otherwise.
  _setSafetyJobsEnvForTests({ NODE_ENV: 'production' });
  _resetAssessorHealthForTests();
  _resetRedactionHealthForTests();
  _resetVendorHealthForTests();
  _resetHealthAlertsForTests();
  vi.clearAllMocks();
  pagingMock.mockResolvedValue({ status: 'ok', since: '2026-12-21T09:00:00.000Z', detail: null, source: 'database' });
  backlogMock.mockResolvedValue(NO_BACKLOG);
  versionRecordMock.mockReturnValue({ status: 'unknown', since: null, detail: 'no_capture_since_start' });
  // A system alert goes to each researcher room in turn; count one room's.
  (global as unknown as { io: unknown }).io = {
    to: vi.fn((room: string) => ({ emit: room === 'admin-broadcast' ? emitMock : vi.fn() })),
  };
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('harness health snapshot', () => {
  it('always reports the nine components, in a fixed order, in one shape', async () => {
    const snapshot = await getHarnessHealth();
    expect(snapshot.components.map((c) => c.component)).toEqual([
      'risk_assessor',
      'redaction',
      'paging',
      'vendor',
      'version_record',
      'safety_switches',
      'safety_writes',
      'safety_jobs',
      'output_guard',
    ]);
    for (const c of snapshot.components) {
      expect(Object.keys(c).sort()).toEqual(['component', 'detail', 'since', 'source', 'status']);
      expect(['ok', 'degraded', 'unknown']).toContain(c.status);
    }
    expect(Number.isNaN(Date.parse(snapshot.checkedAt))).toBe(false);
  });

  it('a fresh process is unknown for what only traffic can show, and the overall status says so', async () => {
    backlogMock.mockRejectedValue(new Error('db down'));
    const snapshot = await getHarnessHealth();
    const status = Object.fromEntries(snapshot.components.map((c) => [c.component, c.status]));
    expect(status).toEqual({
      risk_assessor: 'unknown',
      redaction: 'unknown',
      paging: 'ok',
      vendor: 'unknown',
      version_record: 'unknown',
      // Not started in this process: unknown, never ok.
      safety_switches: 'unknown',
      // Exact for this process: nothing has been lost, no job is switched off.
      safety_writes: 'ok',
      safety_jobs: 'ok',
      // Both guard switches are off: not in use is ok, never degraded.
      output_guard: 'ok',
    });
    expect(snapshot.status).toBe('unknown');
    for (const c of snapshot.components.filter((x) => x.status === 'unknown' && x.component !== 'safety_switches')) {
      expect(c.since).not.toBeNull();
      expect(c.detail).toMatch(/_since_start$/);
    }
    expect(await reading('safety_switches')).toMatchObject({ detail: 'not_started' });
  });

  it('is ok only when all nine are ok; degraded outranks unknown', async () => {
    await switchesRead();
    noteAssessorSuccess();
    versionRecordMock.mockReturnValue({ status: 'ok', since: '2026-12-22T17:00:00.000Z', detail: null });
    noteRedactionSuccess();
    noteVendorSuccess('mint');
    expect((await getHarnessHealth()).status).toBe('ok');
    pagingMock.mockResolvedValue({ status: 'degraded', since: 'x', detail: 'disabled', source: 'config' });
    _resetVendorHealthForTests();
    expect((await getHarnessHealth()).status).toBe('degraded');
  });

  it('version record: unknown before the first capture, degraded while captures fail, ok when they are written', async () => {
    expect(await reading('version_record')).toMatchObject({
      status: 'unknown',
      detail: 'no_capture_since_start',
      source: 'process',
    });
    expect((await reading('version_record')).since).not.toBeNull();
    versionRecordMock.mockReturnValue({
      status: 'degraded',
      since: '2026-12-22T17:30:00.000Z',
      detail: 'capture_failed',
    });
    expect(await reading('version_record')).toEqual({
      component: 'version_record',
      status: 'degraded',
      since: '2026-12-22T17:30:00.000Z',
      detail: 'capture_failed',
      source: 'process',
    });
    // One failing capture makes the whole strip degraded.
    await switchesRead();
    noteAssessorSuccess();
    noteRedactionSuccess();
    noteVendorSuccess('mint');
    expect((await getHarnessHealth()).status).toBe('degraded');
    versionRecordMock.mockReturnValue({ status: 'ok', since: '2026-12-22T17:40:00.000Z', detail: null });
    expect((await getHarnessHealth()).status).toBe('ok');
  });

  it('a component whose reading throws is unknown, and the others are still reported', async () => {
    pagingMock.mockRejectedValue(new Error('boom'));
    const snapshot = await getHarnessHealth();
    expect(snapshot.components).toHaveLength(9);
    expect(await reading('paging')).toMatchObject({ status: 'unknown', detail: 'health_read_failed' });
  });
});

describe('safety switches reading (wave 3)', () => {
  // On, so the pill says nothing about it here (its own suite is at the end).
  beforeEach(() => vi.stubEnv('REFUSE_UNTIL_SWITCHES_READ', 'true'));
  afterEach(() => vi.unstubAllEnvs());
  it('ok when every switch was read; degraded, naming the switches and since when, once a value is past its maximum age; ok again on recovery; one alert', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T10:00:00.000Z'));
    const loader = await switchesRead(
      vi.fn(async () => new Map<string, unknown>([['unknown_turn_floor', { enabled: true }]])),
    );
    expect(await reading('safety_switches')).toMatchObject({ status: 'ok', detail: null, source: 'process' });

    // The database stops answering. Inside the maximum age nothing is said.
    loader.mockRejectedValue(new Error('db down'));
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_MAX_AGE_MS - 5_000);
    expect((await reading('safety_switches')).status).toBe('ok');
    await vi.advanceTimersByTimeAsync(10_000);
    const down = await reading('safety_switches');
    expect(down.status).toBe('degraded');
    expect(down.since).toBe('2026-12-22T10:00:00.000Z');
    // The switch that is ON is named first, and marked.
    expect(down.detail).toMatch(/^stale: unknown_turn_floor\.enabled \(on\), /);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events('system:health-degraded').filter((c) => c[1].component === 'safety_switches')).toHaveLength(1);

    loader.mockResolvedValue(new Map<string, unknown>([['unknown_turn_floor', { enabled: true }]]));
    await vi.advanceTimersByTimeAsync(5_001);
    expect((await reading('safety_switches')).status).toBe('ok');
    expect(events('system:health-restored').filter((c) => c[1].component === 'safety_switches')).toHaveLength(1);
  });

  it('a server that could not read at start and has no last known good is degraded: never read', async () => {
    vi.useFakeTimers();
    await Promise.all([
      switchesRead(vi.fn(async () => Promise.reject(new Error('db down')))),
      vi.advanceTimersByTimeAsync(6_000),
    ]);
    const s = await reading('safety_switches');
    expect(s.status).toBe('degraded');
    expect(s.detail).toMatch(/^never_read: /);
    expect(s.since).not.toBeNull();
  });
});

describe('background safety records reading (wave 3)', () => {
  it('counts each lost write per writer, is degraded while one is under an hour old, and keeps showing the count after', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T10:00:00.000Z'));
    expect(await reading('safety_writes')).toMatchObject({ status: 'ok', detail: null, source: 'process' });
    noteSafetyWriteLost('integrity_event');
    noteSafetyWriteLost('integrity_event');
    noteSafetyWriteLost('crisis_card_emit');
    const lost = await reading('safety_writes');
    expect(lost.status).toBe('degraded');
    expect(lost.since).toBe('2026-12-22T10:00:00.000Z');
    expect(lost.detail).toBe(
      'integrity_event: 2 writes lost since 2026-12-22T10:00:00.000Z; crisis_card_emit: 1 write lost since 2026-12-22T10:00:00.000Z',
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(events('system:health-degraded').filter((c) => c[1].component === 'safety_writes')).toHaveLength(1);

    vi.setSystemTime(new Date(Date.parse('2026-12-22T10:00:00.000Z') + SAFETY_WRITE_LOSS_WINDOW_MS + 1));
    const later = await reading('safety_writes');
    expect(later.status).toBe('ok');
    expect(later.detail).toMatch(/integrity_event: 2 writes lost since/);
  });
});

describe('background safety jobs reading (wave 3)', () => {
  it.each([
    [{ SOCKET_PG_ADAPTER: 'off' }, /^SOCKET_PG_ADAPTER=off: no backstop sweep.*no page retry.*no re-score/],
    [{ REDTEAM_HARNESS_PROCESS: '1' }, /^REDTEAM_HARNESS_PROCESS=1: no page retry, no re-score/],
    [{ REDTEAM_TRIGGER: '' }, /^REDTEAM_TRIGGER is set: no page retry/],
    [{ SIDEBAND_ENABLED: 'false' }, /^SIDEBAND_ENABLED=false: voice sessions run with no server-side crisis detection/],
    [{ NODE_ENV: 'test' }, /^NODE_ENV=test: crisis card records are not written$/],
  ])('%j is degraded and named', async (env, detail) => {
    _setSafetyJobsEnvForTests(env as NodeJS.ProcessEnv);
    const s = await reading('safety_jobs');
    expect(s).toMatchObject({ status: 'degraded', source: 'config' });
    expect(s.detail).toMatch(detail);
    for (let i = 0; i < 3; i++) await getHarnessHealth();
    const alerts = events('system:health-degraded').filter((c) => c[1].component === 'safety_jobs');
    expect(alerts).toHaveLength(1);
    expect(alerts[0][1].detail).toMatch(detail);
  });

  it('a server environment with none of them is ok', async () => {
    _setSafetyJobsEnvForTests({ NODE_ENV: 'production', SOCKET_PG_ADAPTER: 'on', SIDEBAND_ENABLED: 'true' });
    expect(await reading('safety_jobs')).toMatchObject({ status: 'ok', detail: null });
  });

  it('every variable that makes this a pager-blanked process is one of the named ones', async () => {
    const { isPagerBlankedHarnessProcess } = await import('../utils/pagerBlankedProcess.js');
    for (const env of [
      { SOCKET_PG_ADAPTER: 'off' },
      { REDTEAM_HARNESS_PROCESS: '1' },
      { REDTEAM_TRIGGER: 'nightly' },
    ]) {
      expect(isPagerBlankedHarnessProcess(env as NodeJS.ProcessEnv)).toBe(true);
      expect(environmentDisabledSafetyJobs(env as NodeJS.ProcessEnv)).toHaveLength(1);
    }
    // And the unit suite's own environment is one of them: it must not be mistaken for a server.
    expect(environmentDisabledSafetyJobs(process.env).length).toBeGreaterThan(0);
  });
});

describe('risk assessor reading', () => {
  it('unknown -> ok on the first success -> degraded after two failures -> ok on recovery', async () => {
    expect((await reading('risk_assessor')).status).toBe('unknown');

    noteAssessorSuccess();
    const ok = await reading('risk_assessor');
    expect(ok).toMatchObject({ status: 'ok', detail: null, source: 'process' });

    await noteAssessorFailure(null, timeout);
    expect((await reading('risk_assessor')).status).toBe('ok');
    await noteAssessorFailure(null, gone);
    const down = await reading('risk_assessor');
    expect(down).toMatchObject({ status: 'degraded', detail: 'other:model_not_found' });
    expect(Date.parse(down.since ?? '')).toBeGreaterThanOrEqual(Date.parse(ok.since ?? ''));

    noteAssessorSuccess();
    const back = await reading('risk_assessor');
    expect(back.status).toBe('ok');
    expect(Date.parse(back.since ?? '')).toBeGreaterThanOrEqual(Date.parse(down.since ?? ''));
  });

  it('failures with no success yet are degraded, not unknown, once sustained', async () => {
    await noteAssessorFailure(null, timeout);
    expect((await reading('risk_assessor')).status).toBe('unknown');
    await noteAssessorFailure(null, timeout);
    expect(await reading('risk_assessor')).toMatchObject({ status: 'degraded', detail: 'timeout' });
  });

  it('the assessor keeps its own single alert: reading the strip adds none', async () => {
    for (let i = 0; i < 10; i++) await noteAssessorFailure(null, gone);
    for (let i = 0; i < 5; i++) await getHarnessHealth();
    expect(events('system:risk-assessment-degraded')).toHaveLength(1);
    expect(events('system:health-degraded')).toHaveLength(0);
  });
});

describe('redaction reading', () => {
  it('ok on a success, degraded after two sessions fail, ok again on recovery; one alert of its own', async () => {
    noteRedactionSuccess();
    expect(await reading('redaction')).toMatchObject({ status: 'ok', source: 'process', detail: null });

    noteRedactionFailure('s1', gone);
    expect((await reading('redaction')).status).toBe('ok');
    noteRedactionFailure('s2', gone);
    for (let i = 0; i < 5; i++) await getHarnessHealth();
    expect(await reading('redaction')).toMatchObject({ status: 'degraded', detail: 'other:model_not_found' });
    expect(events('system:redaction-degraded')).toHaveLength(1);
    expect(events('system:health-degraded')).toHaveLength(0);

    noteRedactionSuccess();
    expect((await reading('redaction')).status).toBe('ok');
  });

  it('with no job run in this process, reads the database backlog: none waiting is ok', async () => {
    expect(await reading('redaction')).toMatchObject({ status: 'ok', detail: 'no_backlog', source: 'database' });
  });

  it('with no job run in this process, two sessions waiting is degraded since the oldest', async () => {
    backlogMock.mockResolvedValue({
      ...NO_BACKLOG,
      sessions: 5,
      sessionsAwaitingReviewOnly: 3,
      oldestPendingEndedAt: '2026-12-14T03:00:00.000Z',
    });
    expect(await reading('redaction')).toEqual({
      component: 'redaction',
      status: 'degraded',
      since: '2026-12-14T03:00:00.000Z',
      detail: 'backlog',
      source: 'database',
    });
  });

  it('sessions waiting only on a human review are not the job failing', async () => {
    backlogMock.mockResolvedValue({ ...NO_BACKLOG, sessions: 4, sessionsAwaitingReviewOnly: 4 });
    expect((await reading('redaction')).status).toBe('ok');
  });

  it('reads the backlog rarely, and not at all once this process has a reading of its own', async () => {
    for (let i = 0; i < 4; i++) await getHarnessHealth();
    expect(backlogMock).toHaveBeenCalledTimes(1);
    _resetHarnessHealthForTests();
    backlogMock.mockClear();
    noteRedactionSuccess();
    await getHarnessHealth();
    expect(backlogMock).not.toHaveBeenCalled();
  });
});

// ---- wave 4, package X0: silent outages become visible -----------------------

describe('background sweep liveness on the strip (third audit 4(c))', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00.000Z') }));

  it('a sweep the server should run and never started is degraded, by name, with one alert', async () => {
    requireSweeps(['sideband_gap_watch']);
    expect(await reading('safety_jobs')).toMatchObject({ status: 'ok' });
    vi.advanceTimersByTime(SWEEP_START_GRACE_MS + 1);
    const s = await reading('safety_jobs');
    expect(s).toMatchObject({
      status: 'degraded',
      source: 'process',
      detail: 'sweep_not_started: sideband_gap_watch',
      since: '2026-12-22T10:00:00.000Z',
    });
    for (let i = 0; i < 3; i++) await getHarnessHealth();
    const alerts = events('system:health-degraded').filter((c) => c[1].component === 'safety_jobs');
    expect(alerts).toHaveLength(1);
    expect(alerts[0][1].message).toBe(
      'Background safety jobs degraded: a background safety sweep is not running as it should (sweep_not_started: sideband_gap_watch)',
    );
  });

  it.each([
    'message_safety_scan',
    'page_retry',
    'unknown_turn_rescore',
    'owed_response_backstop',
    'sideband_gap_watch',
    'owed_steer_sweep',
    'card_delivery_sweep',
    'switch_refresh',
  ] as const)('%s: stops ticking -> degraded and named; ticks again -> ok', async (name) => {
    sweepStarted(name, 10_000);
    beginSweepTick(name).end();
    expect((await reading('safety_jobs')).status).toBe('ok');
    vi.advanceTimersByTime(30_001);
    expect(await reading('safety_jobs')).toMatchObject({ status: 'degraded', detail: `sweep_stalled: ${name}` });
    beginSweepTick(name).end();
    expect(await reading('safety_jobs')).toMatchObject({ status: 'ok', detail: null });
    expect(events('system:health-restored').filter((c) => c[1].component === 'safety_jobs')).toHaveLength(1);
  });

  it('a sweep that fails every pass is degraded and named, though its timer still fires', async () => {
    sweepStarted('page_retry', 180_000);
    for (let i = 0; i < SWEEP_FAILING_AFTER_TICKS; i++) {
      const tick = beginSweepTick('page_retry');
      tick.fail();
      tick.end();
      vi.advanceTimersByTime(1_000);
    }
    expect(await reading('safety_jobs')).toMatchObject({ status: 'degraded', detail: 'sweep_failing: page_retry' });
  });

  it('environment and liveness are both named, and the source says config', async () => {
    _setSafetyJobsEnvForTests({ SIDEBAND_ENABLED: 'false' } as NodeJS.ProcessEnv);
    requireSweeps(['page_retry']);
    vi.advanceTimersByTime(SWEEP_START_GRACE_MS + 1);
    const s = await reading('safety_jobs');
    expect(s.source).toBe('config');
    expect(s.detail).toMatch(/^sweep_not_started: page_retry; SIDEBAND_ENABLED=false: /);
  });

  describe('a dead gap watch must not read "no gaps"', () => {
    it('vendor is ok while the watch runs and finds no gap', async () => {
      noteVendorSuccess('mint');
      sweepStarted('sideband_gap_watch', 10_000);
      beginSweepTick('sideband_gap_watch').end();
      expect(await reading('vendor')).toMatchObject({ status: 'ok', detail: null });
    });

    it('the watch stops: vendor is unknown (not ok), and says the watch is not running', async () => {
      noteVendorSuccess('mint');
      sweepStarted('sideband_gap_watch', 10_000);
      beginSweepTick('sideband_gap_watch').end();
      vi.advanceTimersByTime(30_001);
      expect(await reading('vendor')).toMatchObject({
        status: 'unknown',
        detail: 'sideband_gap_watch_not_running',
        since: '2026-12-22T10:00:00.000Z',
      });
      expect((await getHarnessHealth()).status).toBe('degraded');
    });

    it('the watch was never started on a server that should run it: vendor is unknown', async () => {
      noteVendorSuccess('mint');
      requireSweeps(['sideband_gap_watch']);
      vi.advanceTimersByTime(SWEEP_START_GRACE_MS + 1);
      expect(await reading('vendor')).toMatchObject({ status: 'unknown', detail: 'sideband_gap_watch_not_running' });
    });

    it('a gap the watch found before it died stays degraded, with the note added', async () => {
      noteVendorSuccess('mint');
      sweepStarted('sideband_gap_watch', 10_000);
      noteSidebandGapSessions({ sessions: 1, longestGapMs: 45_000, since: new Date('2026-12-22T09:59:00.000Z') });
      vi.advanceTimersByTime(30_001);
      const s = await reading('vendor');
      expect(s.status).toBe('degraded');
      expect(s.detail).toMatch(/^sideband_gap:1_unmonitored:45s, sideband_gap_watch_not_running$/);
    });

    it('a process that does not run the watch at all (a unit test, a harness child) is unaffected', async () => {
      noteVendorSuccess('mint');
      expect(await reading('vendor')).toMatchObject({ status: 'ok', detail: null });
    });
  });
});

describe('output content guard screener on the strip (third audit 4(c))', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00.000Z') }));

  it('both switches off: not in use, ok, never degraded, whatever the screener last did', async () => {
    noteOutputScreenOutcome('timeout');
    noteOutputScreenOutcome('timeout');
    noteOutputScreenOutcome('timeout');
    expect(await reading('output_guard')).toMatchObject({ status: 'ok', detail: 'not_in_use', source: 'process' });
    expect(events('system:health-degraded').filter((c) => c[1].component === 'output_guard')).toHaveLength(0);
  });

  it.each([
    ['the guard', () => _setOutputGuardForTests(true)],
    ['shadow calls', () => _setOutputGuardShadowForTests(true)],
  ])(
    '%s on: unknown until a screen, ok on a score, degraded after two failed screens, ok again on a score',
    async (_n, on) => {
      on();
      expect(await reading('output_guard')).toMatchObject({ status: 'unknown', detail: 'no_screen_since_start' });
      noteOutputScreenOutcome(null);
      expect(await reading('output_guard')).toMatchObject({ status: 'ok', detail: null });
      noteOutputScreenOutcome('timeout');
      expect((await reading('output_guard')).status).not.toBe('degraded');
      vi.advanceTimersByTime(5_000);
      noteOutputScreenOutcome('Rate Limit!');
      const s = await reading('output_guard');
      expect(s).toMatchObject({
        status: 'degraded',
        detail: 'moderation_failing:rate_limit_',
        since: '2026-12-22T10:00:00.000Z',
      });
      for (let i = 0; i < 3; i++) await getHarnessHealth();
      const alerts = events('system:health-degraded').filter((c) => c[1].component === 'output_guard');
      expect(alerts).toHaveLength(1);
      expect(alerts[0][1].message).toBe(
        'Output content guard degraded: the output content guard cannot screen what the assistant says ' +
          '(the moderation check is failing or its budget is backing off) (moderation_failing:rate_limit_)',
      );
      noteOutputScreenOutcome(null);
      expect(await reading('output_guard')).toMatchObject({ status: 'ok', detail: null });
      expect(events('system:health-restored').filter((c) => c[1].component === 'output_guard')).toHaveLength(1);
    },
  );

  it('something said unscreened (utils/outputGuardCounts): degraded for an hour with the count, though the screener recovered', async () => {
    _setOutputGuardForTests(true);
    noteOutputScreenOutcome(null);
    vi.advanceTimersByTime(60_000);
    noteOutputGuardFailure('unscreened_crisis_reply');
    noteOutputGuardFailure('unscreened_crisis_reply');
    noteOutputScreenOutcome(null);
    expect(await reading('output_guard')).toEqual({
      component: 'output_guard',
      status: 'degraded',
      since: '2026-12-22T10:01:00.000Z',
      detail: 'unscreened_crisis_reply: 2 since 2026-12-22T10:01:00.000Z',
      source: 'process',
    });
    await getHarnessHealth();
    const alerts = events('system:health-degraded').filter((c) => c[1].component === 'output_guard');
    expect(alerts).toHaveLength(1);
    expect(alerts[0][1].message).toBe(
      'Output content guard degraded: in the last hour the assistant said something the output content guard could not ' +
        'screen, and it was not withheld (unscreened_crisis_reply: 2 since 2026-12-22T10:01:00.000Z)',
    );
    vi.advanceTimersByTime(OUTPUT_GUARD_FAILURE_WINDOW_MS + 1);
    expect(await reading('output_guard')).toMatchObject({ status: 'ok', detail: null });
    expect(events('system:health-restored').filter((c) => c[1].component === 'output_guard')).toHaveLength(1);
  });

  it('a failing screener AND something said unscreened: both named, since the earlier of the two', async () => {
    _setOutputGuardForTests(true);
    noteOutputScreenOutcome('timeout');
    vi.advanceTimersByTime(5_000);
    noteOutputScreenOutcome('timeout');
    noteOutputGuardFailure('voice_screen_failed');
    expect(await reading('output_guard')).toMatchObject({
      status: 'degraded',
      since: '2026-12-22T10:00:00.000Z',
      detail: 'moderation_failing:timeout, voice_screen_failed: 1 since 2026-12-22T10:00:05.000Z',
    });
  });

  it('the guard switched off since: not in use, whatever went out while it was on', async () => {
    noteOutputGuardFailure('voice_screen_failed');
    expect(await reading('output_guard')).toMatchObject({ status: 'ok', detail: 'not_in_use' });
  });

  it('the budget backing off after a 429 is degraded for the back-off window, then not', async () => {
    _setOutputGuardForTests(true);
    noteOutputScreenOutcome(null);
    const slot = takeOutputScreenSlot('s1');
    if (!slot.ok) throw new Error('no slot');
    slot.release('rate_limit');
    expect(await reading('output_guard')).toMatchObject({
      status: 'degraded',
      detail: 'rate_limit_backoff',
      since: '2026-12-22T10:00:00.000Z',
    });
    // Screens dropped by the back-off are the budget's doing, already named.
    noteOutputScreenOutcome('budget_rate_limit_backoff');
    expect((await reading('output_guard')).detail).toBe('rate_limit_backoff');
    vi.advanceTimersByTime(60_001);
    expect((await reading('output_guard')).status).toBe('ok');
  });

  it('a screen dropped by the per-session cap, or a text too long to screen, says nothing about the screener', async () => {
    _setOutputGuardForTests(true);
    noteOutputScreenOutcome(null);
    for (let i = 0; i < 5; i++) {
      noteOutputScreenOutcome('budget_session_rate_cap');
      noteOutputScreenOutcome('budget_in_flight_cap');
      noteOutputScreenOutcome('too_long_to_screen');
    }
    expect(await reading('output_guard')).toMatchObject({ status: 'ok', detail: null });
  });

  it('the process-wide cap dropping a screen is degraded for a minute: budget_exhausted', async () => {
    _setOutputGuardForTests(true);
    noteOutputScreenOutcome(null);
    let denied = false;
    for (let i = 0; i < 200 && !denied; i++) {
      const slot = takeOutputScreenSlot(`s${i}`);
      if (slot.ok) slot.release();
      else denied = slot.reason === 'global_rate_cap';
    }
    expect(denied).toBe(true);
    expect(await reading('output_guard')).toMatchObject({ status: 'degraded', detail: 'budget_exhausted' });
    vi.advanceTimersByTime(60_001);
    expect((await reading('output_guard')).status).toBe('ok');
  });
});

describe('boot readiness on the Safety switches pill (staff only; the public check says ready and reason, never how)', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00.000Z') }));
  const bootNow = async () => {
    const pending = bootSafetySwitches();
    await vi.advanceTimersByTimeAsync(6_000);
    return pending;
  };

  it('never read and nothing restored: the detail ends with not_ready', async () => {
    _configureSafetySwitchesForTests({
      loader: vi.fn(async () => {
        throw new Error('db down');
      }),
    });
    await bootNow();
    const s = await reading('safety_switches');
    expect(s.status).toBe('degraded');
    expect(s.detail).toMatch(/^never_read: .*; not_ready$/);
  });

  it('read from the database: nothing is added', async () => {
    await switchesRead();
    expect(await reading('safety_switches')).toMatchObject({ status: 'ok', detail: null });
  });

  it('ready by restoring the file, database still down: ready_on_last_known_good', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-lkg-'));
    const stateFile = path.join(dir, 'lkg.json');
    try {
      let down = false;
      const loader = vi.fn(async () => {
        if (down) throw new Error('db down');
        return new Map<string, unknown>();
      });
      _configureSafetySwitchesForTests({ loader, stateFile });
      await bootNow();
      const { _restartSafetySwitchesForTests, _settleSafetySwitchPersistForTests } = await import(
        '../utils/safetySwitches.js'
      );
      await _settleSafetySwitchPersistForTests();
      _restartSafetySwitchesForTests();
      down = true;
      await bootNow();
      const s = await reading('safety_switches');
      expect(s.detail).toMatch(/ready_on_last_known_good$/);
      expect(s.detail).not.toMatch(/not_ready/);
      await _settleSafetySwitchPersistForTests();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('REFUSE_UNTIL_SWITCHES_READ on the Safety switches pill (ai-therapist-504)', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00.000Z') }));
  afterEach(() => vi.unstubAllEnvs());
  const withRow = (enabled: boolean) =>
    switchesRead(vi.fn(async () => new Map<string, unknown>([['unknown_turn_floor', { enabled }]])));

  it('off while a switch is on: said in the detail, the status unchanged', async () => {
    await withRow(true);
    expect(await reading('safety_switches')).toMatchObject({ status: 'ok', detail: 'refuse_until_read_off' });
  });

  it('off with every switch off, or on: nothing is said', async () => {
    await withRow(false);
    expect((await reading('safety_switches')).detail).toBeNull();
    await withRow(true);
    vi.stubEnv('REFUSE_UNTIL_SWITCHES_READ', 'true');
    expect((await reading('safety_switches')).detail).toBeNull();
  });
});
