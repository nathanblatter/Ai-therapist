// The health strip's snapshot (PRD S3): five components in one shape, each
// read from its own tracker. Unknown is never folded into ok, the assessor and
// redaction keep their own single alert (no second one from here), and no
// reading carries anything but a status, a time and an error class.
import { describe, it, expect, vi, beforeEach } from 'vitest';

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

import { getHarnessHealth, _resetHarnessHealthForTests } from './harnessHealth.service.js';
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

beforeEach(() => {
  _resetHarnessHealthForTests();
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
  it('always reports the five components, in a fixed order, in one shape', async () => {
    const snapshot = await getHarnessHealth();
    expect(snapshot.components.map((c) => c.component)).toEqual([
      'risk_assessor',
      'redaction',
      'paging',
      'vendor',
      'version_record',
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
    });
    expect(snapshot.status).toBe('unknown');
    for (const c of snapshot.components.filter((x) => x.status === 'unknown')) {
      expect(c.since).not.toBeNull();
      expect(c.detail).toMatch(/_since_start$/);
    }
  });

  it('is ok only when all five are ok; degraded outranks unknown', async () => {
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
    expect(snapshot.components).toHaveLength(5);
    expect(await reading('paging')).toMatchObject({ status: 'unknown', detail: 'health_read_failed' });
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
