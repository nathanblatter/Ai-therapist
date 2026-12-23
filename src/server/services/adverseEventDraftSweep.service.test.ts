import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  config: vi.fn(),
  missing: vi.fn(),
  studyOrg: vi.fn(),
  reported: vi.fn(),
  draft: vi.fn(),
  enqueue: vi.fn(),
  claim: vi.fn(),
}));
vi.mock('../db/index.js', () => ({
  getAeDraftRetryConfig: m.config,
  getMissingCrisisDrafts: m.missing,
  getIrbStudyOrgId: m.studyOrg,
  incidentHasCrisisAdverseEvent: m.reported,
}));
vi.mock('../db/sessionJudge.queries.js', () => ({ withSessionJudgeClaim: m.claim }));
vi.mock('./adverseEvent.service.js', () => ({ draftAdverseEventFromCrisis: m.draft }));
vi.mock('./workQueue.service.js', () => ({ enqueueWorkItem: m.enqueue }));

import {
  AE_DRAFTS_PER_PASS,
  AE_DRAFT_OVERDUE_RETRY_MS,
  AE_DRAFT_SWEEP_INTERVAL_MS,
  _resetAdverseEventDraftSweepForTests,
  aeDraftRetryStart,
  startAdverseEventDraftSweeper,
  sweepMissingAdverseEventDrafts,
} from './adverseEventDraftSweep.service.js';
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
  m.claim.mockImplementation(async (_n, _s, _v, fn: () => Promise<unknown>) => ({
    acquired: true,
    result: await fn(),
  }));
  _resetSweepLivenessForTests();
  _resetAdverseEventDraftSweepForTests();
});
afterEach(() => {
  _resetAdverseEventDraftSweepForTests();
  vi.useRealTimers();
});

describe('the switch and where it starts', () => {
  it('is off without the row, and with anything but enabled: true', () => {
    expect(aeDraftRetryStart(null)).toBeNull();
    for (const value of [null, 'on', true, {}, { enabled: false }, { enabled: 'true' }, { since: '2026-01-01' }]) {
      expect(aeDraftRetryStart({ value, updatedAt: saved })).toBeNull();
    }
  });

  it('starts when the row was saved; earlier only with a written date', () => {
    expect(aeDraftRetryStart({ value: { enabled: true }, updatedAt: saved })).toEqual(saved);
    expect(aeDraftRetryStart({ value: { enabled: true, since: 'last week' }, updatedAt: saved })).toEqual(saved);
    expect(aeDraftRetryStart({ value: { enabled: true, since: null }, updatedAt: saved })).toEqual(saved);
    expect(aeDraftRetryStart({ value: { enabled: true, since: '2026-08-01T00:00:00Z' }, updatedAt: saved })).toEqual(
      new Date('2026-08-01T00:00:00Z'),
    );
    expect(aeDraftRetryStart({ value: { enabled: true }, updatedAt: null })).toBeNull();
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
    expect(m.draft).toHaveBeenNthCalledWith(
      1,
      's1',
      expect.objectContaining({ crisisEventId: 1, allowMissingExcerpt: false }),
    );
  });

  it('nothing while another instance holds the claim', async () => {
    m.claim.mockResolvedValue({ acquired: false });
    m.missing.mockResolvedValue([flag(1, 10)]);
    expect(await sweepMissingAdverseEventDrafts()).toBe(0);
    expect(m.draft).not.toHaveBeenCalled();
  });

  it('tells staff once per organization, only about drafts missing for over 30 minutes', async () => {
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
        detail: { missing: 2, session_ids: ['s1', 's2'] },
        reopen: true,
        reopenIfClosedBefore: new Date(NOW.getTime() - 10 * MIN),
      }),
    );
    expect(m.draft).toHaveBeenCalledWith('s1', expect.objectContaining({ allowMissingExcerpt: true }));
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
