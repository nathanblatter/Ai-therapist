// The health strip's snapshot (PRD S3, wave 3): eight components in one shape, each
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
  it('always reports the eight components, in a fixed order, in one shape', async () => {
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
    });
    expect(snapshot.status).toBe('unknown');
    for (const c of snapshot.components.filter((x) => x.status === 'unknown' && x.component !== 'safety_switches')) {
      expect(c.since).not.toBeNull();
      expect(c.detail).toMatch(/_since_start$/);
    }
    expect(await reading('safety_switches')).toMatchObject({ detail: 'not_started' });
  });

  it('is ok only when all eight are ok; degraded outranks unknown', async () => {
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
    expect(snapshot.components).toHaveLength(8);
    expect(await reading('paging')).toMatchObject({ status: 'unknown', detail: 'health_read_failed' });
  });
});

describe('safety switches reading (wave 3)', () => {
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
    [{ NODE_ENV: 'test' }, /^NODE_ENV=test: integrity events and crisis card records are not written/],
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
