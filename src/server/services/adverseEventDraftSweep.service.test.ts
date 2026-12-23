import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  config: vi.fn(),
  missing: vi.fn(),
  studyOrg: vi.fn(),
  reported: vi.fn(),
  draft: vi.fn(),
  enqueue: vi.fn(),
  claim: vi.fn(),
  items: vi.fn(),
  refresh: vi.fn(),
  expire: vi.fn(),
  notice: vi.fn(),
  logWarn: vi.fn(),
}));
vi.mock('../utils/logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: m.logWarn, error: vi.fn() }),
}));
vi.mock('../db/index.js', () => ({
  getAeDraftRetryConfig: m.config,
  getMissingCrisisDrafts: m.missing,
  getIrbStudyOrgId: m.studyOrg,
  incidentHasCrisisAdverseEvent: m.reported,
  listWorkItemsBySourcePrefix: m.items,
  refreshOpenWorkItem: m.refresh,
  expireWorkItem: m.expire,
}));
vi.mock('../db/sessionJudge.queries.js', () => ({ withSessionJudgeClaim: m.claim }));
vi.mock('./adverseEvent.service.js', () => ({ draftAdverseEventFromCrisis: m.draft }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForOrg: m.notice }));
vi.mock('./workQueue.service.js', () => ({ enqueueWorkItem: m.enqueue }));

import {
  AE_DRAFTS_PER_PASS,
  AE_DRAFT_OVERDUE_RETRY_MS,
  AE_DRAFT_SWEEP_INTERVAL_MS,
  _resetAdverseEventDraftSweepForTests,
  startAdverseEventDraftSweeper,
  sweepMissingAdverseEventDrafts,
} from './adverseEventDraftSweep.service.js';
import { sweepProblemLabel } from './harnessHealth.service.js';
import { readAeDraftRetry } from '../utils/aeDraftRetryConfig.js';
import { _resetSweepLivenessForTests, sweepReading } from '../utils/sweepLiveness.js';

const MIN = 60_000;
const NOW = new Date('2026-12-23T12:00:00Z');
const saved = new Date('2026-12-20T00:00:00Z');
const flag = (eventId: number, minutesAgo: number, extra: object = {}) => ({
  eventId,
  sessionId: `s${eventId}`,
  flaggedAt: new Date(Date.now() - minutesAgo * MIN),
  organizationId: 1,
  recoveryDisclosure: false,
  ...extra,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  for (const fn of Object.values(m)) fn.mockReset();
  m.config.mockResolvedValue({ value: { enabled: true }, updatedAt: saved });
  m.missing.mockResolvedValue([]);
  m.studyOrg.mockResolvedValue(1);
  m.reported.mockResolvedValue(false);
  m.draft.mockResolvedValue(1);
  m.enqueue.mockResolvedValue({ item_id: 1 });
  m.refresh.mockResolvedValue({ item_id: 1 });
  m.items.mockResolvedValue([]);
  global.io = {} as typeof global.io;
  m.claim.mockImplementation(async (_n, _s, _v, fn: () => Promise<unknown>) => ({
    acquired: true,
    result: await fn(),
  }));
  _resetSweepLivenessForTests();
  _resetAdverseEventDraftSweepForTests();
});
afterEach(() => {
  _resetAdverseEventDraftSweepForTests();
  global.io = undefined as unknown as typeof global.io;
  vi.useRealTimers();
});

describe('the switch and where it starts', () => {
  it('off without the row or with enabled: false; anything it cannot read is off and said to be invalid', () => {
    expect(readAeDraftRetry(null)).toEqual({ state: 'off' });
    expect(readAeDraftRetry({ value: { enabled: false, since: 'x' }, updatedAt: saved })).toEqual({ state: 'off' });
    for (const value of [null, 'on', true, {}, { enabled: 'true' }, { since: '2026-01-01T00:00:00Z' }]) {
      expect(readAeDraftRetry({ value, updatedAt: saved })).toEqual({ state: 'invalid' });
    }
  });

  it('starts when the row was saved; earlier only with a full time that has an offset', () => {
    const on = (since: unknown) => readAeDraftRetry({ value: { enabled: true, since }, updatedAt: saved });
    expect(readAeDraftRetry({ value: { enabled: true }, updatedAt: saved })).toEqual({ state: 'on', since: saved });
    expect(on('2026-08-01T00:00:00Z')).toEqual({ state: 'on', since: new Date('2026-08-01T00:00:00Z') });
    expect(on('2026-08-01T00:00:00.5-06:00')).toEqual({ state: 'on', since: new Date('2026-08-01T06:00:00.500Z') });
    for (const since of [
      'last week',
      '2026',
      '2026-08-01',
      '2026-08-01T00:00:00',
      '2026-08-01 00:00:00Z',
      '2026-02-30T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-08-01T25:00:00Z',
      '',
      null,
      1785542400000,
    ]) {
      expect(on(since), String(since)).toEqual({ state: 'invalid' });
    }
  });

  it.each([
    ['config_invalid', { enabled: true, since: '2026-08-01' }],
    ['starts_in_future', { enabled: true, since: '2027-08-01T00:00:00Z' }],
  ])('%s: does nothing, and the health line names it until it is put right', async (problem, value) => {
    startAdverseEventDraftSweeper();
    m.config.mockResolvedValue({ value, updatedAt: saved });
    expect(await sweepMissingAdverseEventDrafts()).toBe(0);
    for (const fn of [m.claim, m.missing, m.draft, m.enqueue]) expect(fn).not.toHaveBeenCalled();
    expect(sweepProblemLabel(sweepReading('adverse_event_draft_sweep'))).toBe(
      `sweep_${problem}: adverse_event_draft_sweep`,
    );
    m.config.mockResolvedValue({ value: { enabled: true }, updatedAt: saved });
    await sweepMissingAdverseEventDrafts();
    expect(sweepReading('adverse_event_draft_sweep').problem).toBeNull();
  });

  it('off: looks for nothing, drafts nothing, tells nobody', async () => {
    m.config.mockResolvedValue(null);
    expect(await sweepMissingAdverseEventDrafts()).toBe(0);
    for (const fn of [m.claim, m.missing, m.draft, m.enqueue]) expect(fn).not.toHaveBeenCalled();
  });
});

describe('a pass', () => {
  it('drafts each missing flag by its own event, a bounded number per pass', async () => {
    m.missing.mockResolvedValue(Array.from({ length: 9 }, (_, i) => flag(i + 1, 10)));
    expect(await sweepMissingAdverseEventDrafts()).toBe(AE_DRAFTS_PER_PASS);
    expect(m.draft).toHaveBeenNthCalledWith(1, 's1', {
      crisisEventId: 1,
      late: { excerptTimeoutMs: 60_000, allowMissingExcerpt: false },
    });
  });

  it('nothing while another instance holds the claim', async () => {
    m.claim.mockResolvedValue({ acquired: false });
    m.missing.mockResolvedValue([flag(1, 10)]);
    expect(await sweepMissingAdverseEventDrafts()).toBe(0);
    expect(m.draft).not.toHaveBeenCalled();
  });

  it('tells staff once per organization, only about drafts that failed and are over 30 minutes old', async () => {
    m.draft.mockResolvedValue(null);
    m.missing.mockResolvedValue([
      flag(1, 45),
      flag(2, 40, { organizationId: null }),
      flag(3, 40, { organizationId: 7 }),
      flag(4, 10),
    ]);
    await sweepMissingAdverseEventDrafts();
    expect(m.enqueue).toHaveBeenCalledTimes(2);
    expect(m.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        itemType: 'adverse_event',
        orgId: 1,
        sourceId: 'missing_drafts:1',
        title: '2 adverse event drafts missing after a high-risk flag',
        detail: expect.objectContaining({ missing: 2, crisis_event_ids: [1, 2], session_ids: ['s1', 's2'] }),
        reopen: true,
      }),
    );
    expect(m.notice.mock.calls.map(([, event, payload, org]) => [event, payload, org])).toEqual([
      ['adverse-event:drafts-missing', { missing: 2, at: NOW.toISOString() }, 1],
      ['adverse-event:drafts-missing', { missing: 1, at: NOW.toISOString() }, 7],
    ]);
    expect(m.draft).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ late: { excerptTimeoutMs: 60_000, allowMissingExcerpt: true } }),
    );
  });

  it('names a flag covered by a report filed by hand once in the log, with the count, and tells nobody', async () => {
    m.missing.mockImplementation(async (input: { filedByHand?: boolean }) =>
      input.filedByHand ? [flag(8, 60), flag(9, 60)] : [],
    );
    for (let pass = 0; pass < 3; pass++) await sweepMissingAdverseEventDrafts();
    expect(m.logWarn.mock.calls).toEqual([
      [{ crisisEventIds: [8, 9] }, 'high flags left alone: a report was filed by hand after the flag'],
      [{ drafted: 0, leftAloneFiledByHand: 2 }, 'checked for missing adverse-event drafts'],
    ]);
    for (const fn of [m.draft, m.enqueue, m.notice]) expect(fn).not.toHaveBeenCalled();
  });

  it('a backlog: a draft that was not tried yet is not called missing', async () => {
    const backlog = Array.from({ length: 12 }, (_, i) => flag(i + 1, 600));
    m.missing.mockImplementation(async (input: { filedByHand?: boolean }) =>
      input.filedByHand ? [] : backlog.slice(m.draft.mock.calls.length),
    );
    expect(await sweepMissingAdverseEventDrafts()).toBe(AE_DRAFTS_PER_PASS);
    expect(m.enqueue).not.toHaveBeenCalled();
    expect(m.notice).not.toHaveBeenCalled();
  });

  it('a draft that keeps failing is tried hourly and does not hold up newer ones', async () => {
    m.draft.mockResolvedValue(null);
    const stuck = Array.from({ length: AE_DRAFTS_PER_PASS }, (_, i) => flag(i + 1, 60));
    m.missing.mockResolvedValue(stuck);
    await sweepMissingAdverseEventDrafts();
    m.draft.mockClear();
    m.missing.mockResolvedValue([...stuck, flag(50, 10)]);
    await sweepMissingAdverseEventDrafts();
    expect(m.draft.mock.calls.map((c) => c[0])).toEqual(['s50']);
    m.draft.mockClear();
    vi.advanceTimersByTime(AE_DRAFT_OVERDUE_RETRY_MS);
    await sweepMissingAdverseEventDrafts();
    expect(m.draft).toHaveBeenCalledTimes(AE_DRAFTS_PER_PASS);
  });

  it('a recovery-session disclosure whose incident is reported is not missing', async () => {
    m.missing.mockResolvedValue([flag(1, 60, { recoveryDisclosure: true })]);
    m.reported.mockResolvedValue(true);
    await sweepMissingAdverseEventDrafts();
    expect(m.draft).not.toHaveBeenCalled();
    expect(m.enqueue).not.toHaveBeenCalled();
  });

  it('never throws, and says so when it could not look', async () => {
    m.config.mockRejectedValue(new Error('db down'));
    startAdverseEventDraftSweeper();
    await vi.advanceTimersByTimeAsync(3 * AE_DRAFT_SWEEP_INTERVAL_MS);
    expect(sweepReading('adverse_event_draft_sweep').problem).toBe('failing');
  });
});
