// Routing matrix for organization- and caseload-aware admin event fan-out
// (docs/caseload-rbac.md; organization rooms: ai-therapist-498).
//
// Researchers receive a participant's events only through the researcher room
// of that participant's organization ('admin-broadcast' is the irb-study
// organization's); therapists only for participants on their caseload. An
// event whose organization cannot be determined goes to no researcher, unless
// it is safety-critical: then it goes to every researcher.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const logMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('./logger.js', () => ({ createLogger: () => logMock }));

const mocks = vi.hoisted(() => ({
  getTherapistIdsForClient: vi.fn(),
  getCaseworkerIdsForClient: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  getUserOrgScope: vi.fn(),
  getIrbStudyOrgId: vi.fn(),
}));

vi.mock('../db/index.js', () => mocks);

import {
  ALL_RESEARCHER_ROOMS,
  broadcastAdminEvent,
  broadcastAdminEventForSession,
  broadcastSystemAlert,
  clearSessionUserCache,
  clearUserScopeCache,
  isSafetyCriticalEvent,
  researcherRoomForOrg,
  setCriticalRetryDelaysForTest,
  type AdminBroadcastIo,
} from './adminBroadcast.js';

const IRB_ORG = 1;
const OTHER_ORG = 5;
/** userId -> row of getUserOrgScope. */
const USERS: Record<number, { organization_id: number | null; is_sandbox: boolean }> = {
  42: { organization_id: IRB_ORG, is_sandbox: false },
  77: { organization_id: OTHER_ORG, is_sandbox: false },
  88: { organization_id: 9, is_sandbox: true },
  99: { organization_id: null, is_sandbox: false },
};
const EVERY_RESEARCHER = ['admin-broadcast', 'researchers:other-orgs', 'researchers:unscoped'];

function makeIo() {
  const emit = vi.fn();
  const to = vi.fn((_room: string) => ({ emit }));
  const rooms = () => to.mock.calls.map((c) => c[0]);
  return { io: { to } as unknown as AdminBroadcastIo, to, emit, rooms };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearSessionUserCache();
  clearUserScopeCache();
  setCriticalRetryDelaysForTest([0, 0]);
  mocks.getIrbStudyOrgId.mockResolvedValue(IRB_ORG);
  mocks.getUserOrgScope.mockImplementation(async (userId: number) => USERS[userId] ?? null);
  mocks.getTherapistIdsForClient.mockResolvedValue([]);
  mocks.getCaseworkerIdsForClient.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('researcher rooms', () => {
  it("the irb-study organization's room keeps the legacy name; any other organization has its own", async () => {
    await expect(researcherRoomForOrg(IRB_ORG)).resolves.toBe('admin-broadcast');
    await expect(researcherRoomForOrg(OTHER_ORG)).resolves.toBe('researchers:org:5');
  });

  it('throws when the irb-study organization cannot be resolved (never guesses a room)', async () => {
    mocks.getIrbStudyOrgId.mockResolvedValue(null);
    await expect(researcherRoomForOrg(OTHER_ORG)).rejects.toThrow(/irb-study/);
    mocks.getIrbStudyOrgId.mockRejectedValue(new Error('db down'));
    await expect(researcherRoomForOrg(IRB_ORG)).rejects.toThrow('db down');
  });

  it('the three all-researcher rooms are the irb-study room, the other-orgs room and the unscoped room', () => {
    expect([...ALL_RESEARCHER_ROOMS]).toEqual(EVERY_RESEARCHER);
  });

  it('a system alert (no participant data) goes to every researcher room', () => {
    const { io, rooms, emit } = makeIo();
    broadcastSystemAlert(io, 'system:on-call-paging-failed', { delivered: false });
    expect(rooms()).toEqual(EVERY_RESEARCHER);
    expect(emit).toHaveBeenCalledWith('system:on-call-paging-failed', { delivered: false });
  });
});

describe('isSafetyCriticalEvent', () => {
  it.each([
    'session:crisis-detected',
    'session:crisis-flagged',
    'session:crisis-emergency',
    'session:crisis-event-created',
    'session:crisis-something-added-later',
    'message:crisis-detected',
    'session:page-decision',
    'session:escalation-requested',
    'session:risk-check-required',
    'session:risk-assessment-degraded',
    'sideband:unmonitored',
  ])('%s is safety-critical', (event) => {
    expect(isSafetyCriticalEvent(event)).toBe(true);
  });

  it.each([
    'session:activity',
    'session:started',
    'session:ended',
    'sideband:transcript',
    'sideband:tool-call',
    'session:tool-event',
    'session:notable-moment',
    'session:risk-score-updated',
    'content:wiped',
  ])('%s is an ordinary event', (event) => {
    expect(isSafetyCriticalEvent(event)).toBe(false);
  });
});

describe('broadcastAdminEvent: routing by the participant organization', () => {
  it('an irb-study participant: the irb-study researcher room and each assigned therapist', async () => {
    const { io, rooms, emit } = makeIo();
    mocks.getTherapistIdsForClient.mockResolvedValue([7, 12]);

    await broadcastAdminEvent(io, 'session:started', { sessionId: 's1' }, 42);

    expect(rooms()).toEqual(['admin-broadcast', 'therapist:7', 'therapist:12']);
    expect(emit).toHaveBeenCalledTimes(3);
    expect(emit).toHaveBeenCalledWith('session:started', { sessionId: 's1' });
    expect(mocks.getTherapistIdsForClient).toHaveBeenCalledWith(42);
  });

  it("another organization's participant: that organization's room only, NEVER the irb-study room", async () => {
    const { io, rooms } = makeIo();
    mocks.getTherapistIdsForClient.mockResolvedValue([30]);

    // The payloads the audit named: raw tool arguments and notable moments.
    await broadcastAdminEvent(io, 'sideband:tool-call', { name: 'remember_this', arguments: '{"fact":"x"}' }, 77);
    await broadcastAdminEvent(io, 'session:notable-moment', { reason: 'r' }, 77);
    await broadcastAdminEvent(io, 'sideband:transcript', { delta: 'x' }, 77);

    expect(rooms()).toEqual([
      'researchers:org:5',
      'therapist:30',
      'researchers:org:5',
      'therapist:30',
      'researchers:org:5',
      'therapist:30',
    ]);
    expect(rooms()).not.toContain('admin-broadcast');
  });

  it("an irb-study participant's events never reach another organization's room", async () => {
    const { io, rooms } = makeIo();
    await broadcastAdminEvent(io, 'sideband:tool-call', {}, 42);
    await broadcastAdminEvent(io, 'session:crisis-detected', {}, 42);
    expect(rooms().filter((r) => r.startsWith('researchers:org:') || r === 'researchers:other-orgs')).toEqual([]);
  });

  it('a safety-critical event with a known organization also reaches researchers whose own organization is unresolved', async () => {
    const { io, rooms } = makeIo();
    mocks.getTherapistIdsForClient.mockResolvedValue([7]);

    await broadcastAdminEvent(io, 'session:crisis-detected', {}, 42);
    await broadcastAdminEvent(io, 'session:crisis-flagged', {}, 77);

    expect(rooms()).toEqual([
      'admin-broadcast',
      'researchers:unscoped',
      'therapist:7',
      'researchers:org:5',
      'researchers:unscoped',
      'therapist:7',
    ]);
  });

  it.each([null, undefined])(
    'an ownerless event (participantUserId=%s) is IRB-study custody: the irb-study room only, no lookups',
    async (uid) => {
      const { io, rooms } = makeIo();

      await broadcastAdminEvent(io, 'sideband:transcript', { delta: 'x' }, uid);

      expect(rooms()).toEqual(['admin-broadcast']);
      expect(mocks.getTherapistIdsForClient).not.toHaveBeenCalled();
      expect(mocks.getUserOrgScope).not.toHaveBeenCalled();
    },
  );

  it('a sandbox participant: no researcher room at all (C13), even for a crisis event; their care team still gets it', async () => {
    const { io, rooms } = makeIo();
    mocks.getTherapistIdsForClient.mockResolvedValue([7]);

    await broadcastAdminEvent(io, 'session:activity', {}, 88);
    await broadcastAdminEvent(io, 'session:crisis-detected', {}, 88);

    expect(rooms()).toEqual(['therapist:7', 'therapist:7']);
  });

  it('caches the organization lookup across events, and re-reads it after 30 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { io } = makeIo();

    await broadcastAdminEvent(io, 'session:activity', {}, 42);
    await broadcastAdminEvent(io, 'session:activity', {}, 42);
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(1);

    // The participant moves organization (a consumed invite): the old room
    // stops receiving once the cached entry expires.
    USERS[42] = { organization_id: OTHER_ORG, is_sandbox: false };
    try {
      vi.setSystemTime(Date.now() + 31_000);
      const next = makeIo();
      await broadcastAdminEvent(next.io, 'session:activity', {}, 42);
      expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(2);
      expect(next.rooms()).toEqual(['researchers:org:5']);
    } finally {
      USERS[42] = { organization_id: IRB_ORG, is_sandbox: false };
    }
  });
});

describe('broadcastAdminEvent: organization unknown', () => {
  const unknownCases: Array<[string, () => void, number]> = [
    ['the organization lookup throws', () => mocks.getUserOrgScope.mockRejectedValue(new Error('db down')), 42],
    ['the user row is missing', () => undefined, 12345],
    ['the user has no organization', () => undefined, 99],
    ['the irb-study organization cannot be resolved', () => mocks.getIrbStudyOrgId.mockResolvedValue(null), 77],
    ['the irb-study lookup throws', () => mocks.getIrbStudyOrgId.mockRejectedValue(new Error('db down')), 42],
    ['the participant id is not a number', () => undefined, Number.NaN],
  ];

  it.each(unknownCases)('an ordinary event reaches NO researcher when %s', async (_label, arrange, userId) => {
    const { io, rooms } = makeIo();
    arrange();
    mocks.getTherapistIdsForClient.mockResolvedValue([7]);

    await expect(
      broadcastAdminEvent(io, 'sideband:tool-call', { arguments: 'secret' }, userId),
    ).resolves.toBeUndefined();

    // The participant's own therapist is still reached when the participant
    // is known: caseload routing does not depend on the organization.
    expect(rooms()).toEqual(Number.isFinite(userId) ? ['therapist:7'] : []);
    for (const room of EVERY_RESEARCHER) expect(rooms()).not.toContain(room);
  });

  it.each(unknownCases)('a crisis alert reaches EVERY researcher when %s', async (_label, arrange, userId) => {
    const { io, rooms, emit } = makeIo();
    arrange();
    mocks.getTherapistIdsForClient.mockResolvedValue([7]);
    const payload = { sessionId: 's1', severity: 'high' };

    await broadcastAdminEvent(io, 'session:crisis-detected', payload, userId);

    expect(rooms()).toEqual(Number.isFinite(userId) ? [...EVERY_RESEARCHER, 'therapist:7'] : EVERY_RESEARCHER);
    expect(emit).toHaveBeenCalledWith('session:crisis-detected', payload);
    expect(logMock.error).toHaveBeenCalledWith(expect.stringMatching(/no resolvable organization.*every researcher/));
  });

  it('does not cache a failed organization lookup: the next event routes normally', async () => {
    const first = makeIo();
    mocks.getUserOrgScope.mockRejectedValueOnce(new Error('db down'));
    await broadcastAdminEvent(first.io, 'session:activity', {}, 42);
    expect(first.rooms()).toEqual([]);

    const second = makeIo();
    await broadcastAdminEvent(second.io, 'session:activity', {}, 42);
    expect(second.rooms()).toEqual(['admin-broadcast']);
  });

  it('warns once per event and subject for dropped ordinary events (a transcript stream must not flood the log)', async () => {
    const { io } = makeIo();
    mocks.getUserOrgScope.mockResolvedValue(null);
    logMock.warn.mockClear();
    for (let i = 0; i < 5; i++) await broadcastAdminEvent(io, 'sideband:transcript', {}, 31337);
    expect(logMock.warn).toHaveBeenCalledTimes(1);
  });
});

describe('broadcastAdminEvent: care-team lookups', () => {
  it('an ordinary event: a failed caseload lookup skips therapists, is not retried, and does not throw', async () => {
    const { io, rooms } = makeIo();
    mocks.getTherapistIdsForClient.mockRejectedValue(new Error('db down'));

    await expect(broadcastAdminEvent(io, 'session:activity', {}, 42)).resolves.toBeUndefined();

    expect(rooms()).toEqual(['admin-broadcast']);
    expect(mocks.getTherapistIdsForClient).toHaveBeenCalledTimes(1);
    expect(logMock.error).toHaveBeenCalled();
  });

  it('a crisis alert: a failed caseload lookup is retried, so the assigned therapist still receives it', async () => {
    const { io, rooms } = makeIo();
    mocks.getTherapistIdsForClient.mockRejectedValueOnce(new Error('db blip')).mockResolvedValue([7]);

    await broadcastAdminEvent(io, 'session:crisis-detected', {}, 42);

    expect(rooms()).toEqual(['admin-broadcast', 'researchers:unscoped', 'therapist:7']);
    expect(mocks.getTherapistIdsForClient).toHaveBeenCalledTimes(2);
  });

  it('a crisis alert whose caseload lookup keeps failing still reached the researchers first', async () => {
    const { io, rooms } = makeIo();
    mocks.getTherapistIdsForClient.mockRejectedValue(new Error('db down'));

    await expect(broadcastAdminEvent(io, 'session:crisis-detected', {}, 42)).resolves.toBeUndefined();

    expect(rooms()).toEqual(['admin-broadcast', 'researchers:unscoped']);
    expect(mocks.getTherapistIdsForClient).toHaveBeenCalledTimes(3);
  });
});

describe('broadcastAdminEventForSession', () => {
  it('resolves the session owner and routes by the owner organization and caseload', async () => {
    const { io, rooms } = makeIo();
    mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 77, session_type: 'voice' });
    mocks.getTherapistIdsForClient.mockResolvedValue([9]);

    await broadcastAdminEventForSession(io, 'sideband:transcript', { delta: 'hi' }, 'sess-1');

    expect(mocks.getSessionAccessInfo).toHaveBeenCalledWith('sess-1');
    expect(mocks.getTherapistIdsForClient).toHaveBeenCalledWith(77);
    expect(rooms()).toEqual(['researchers:org:5', 'therapist:9']);
  });

  it('caches the session->user resolution across calls', async () => {
    const { io } = makeIo();
    mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 42, session_type: 'voice' });

    await broadcastAdminEventForSession(io, 'sideband:transcript', {}, 'sess-1');
    await broadcastAdminEventForSession(io, 'sideband:transcript', {}, 'sess-1');
    await broadcastAdminEventForSession(io, 'sideband:transcript', {}, 'sess-1');

    expect(mocks.getSessionAccessInfo).toHaveBeenCalledTimes(1);
    expect(mocks.getTherapistIdsForClient).toHaveBeenCalledTimes(3); // caseload re-resolved per event
  });

  it('coerces string user_id from the session row', async () => {
    const { io, rooms } = makeIo();
    mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: '42', session_type: 'voice' });
    mocks.getTherapistIdsForClient.mockResolvedValue([3]);

    await broadcastAdminEventForSession(io, 'session:ended', {}, 'sess-2');

    expect(mocks.getTherapistIdsForClient).toHaveBeenCalledWith(42);
    expect(rooms()).toEqual(['admin-broadcast', 'therapist:3']);
  });

  it('an anonymous session (row exists, user_id null) is IRB-study custody: the irb-study room only', async () => {
    const { io, rooms } = makeIo();
    mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: null, session_type: 'voice' });

    await broadcastAdminEventForSession(io, 'sideband:tool-call', {}, 'sess-anon');
    await broadcastAdminEventForSession(io, 'session:crisis-detected', {}, 'sess-anon');

    expect(rooms()).toEqual(['admin-broadcast', 'admin-broadcast', 'researchers:unscoped']);
    expect(mocks.getTherapistIdsForClient).not.toHaveBeenCalled();
    expect(mocks.getSessionAccessInfo).toHaveBeenCalledTimes(1); // cached
  });

  it('a missing session row: an ordinary event reaches nobody, and the miss is not cached', async () => {
    const { io, rooms } = makeIo();
    mocks.getSessionAccessInfo.mockResolvedValue(null);

    await broadcastAdminEventForSession(io, 'sideband:tool-call', { arguments: 'secret' }, 'sess-missing');
    expect(rooms()).toEqual([]);

    // The row lands; the next event routes to the owner organization.
    mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 77, session_type: 'voice' });
    const next = makeIo();
    await broadcastAdminEventForSession(next.io, 'sideband:tool-call', {}, 'sess-missing');
    expect(next.rooms()).toEqual(['researchers:org:5']);
  });

  it('a failed session lookup: an ordinary event reaches nobody, is not retried, and nothing is cached', async () => {
    const { io, rooms } = makeIo();
    mocks.getSessionAccessInfo.mockRejectedValue(new Error('db down'));

    await expect(broadcastAdminEventForSession(io, 'sideband:transcript', {}, 'sess-3')).resolves.toBeUndefined();
    await broadcastAdminEventForSession(io, 'sideband:transcript', {}, 'sess-3');

    expect(rooms()).toEqual([]);
    expect(mocks.getSessionAccessInfo).toHaveBeenCalledTimes(2); // once per event: no retry, no cache
    expect(mocks.getTherapistIdsForClient).not.toHaveBeenCalled();
  });

  it('CRISIS ALERT, session lookup failing: every researcher at once, then the lookup is retried for the care team', async () => {
    const { io, rooms, emit } = makeIo();
    mocks.getSessionAccessInfo
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue({ status: 'active', user_id: 77, session_type: 'voice' });
    mocks.getTherapistIdsForClient.mockResolvedValue([9]);
    const payload = { sessionId: 'sess-crisis', severity: 'high' };

    await broadcastAdminEventForSession(io, 'session:crisis-detected', payload, 'sess-crisis');

    // Every researcher first; when the database answers, the participant's
    // therapist. The researchers are not sent it a second time.
    expect(rooms()).toEqual([...EVERY_RESEARCHER, 'therapist:9']);
    expect(emit).toHaveBeenCalledTimes(4);
    for (const call of emit.mock.calls) expect(call).toEqual(['session:crisis-detected', payload]);
  });

  it('CRISIS ALERT, database down throughout: every researcher still receives it, and nothing throws', async () => {
    const { io, rooms } = makeIo();
    mocks.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    mocks.getUserOrgScope.mockRejectedValue(new Error('db down'));
    mocks.getTherapistIdsForClient.mockRejectedValue(new Error('db down'));

    // The record that could not be written because the database is down
    // (crisisPaging reportUnrecordedCrisisRecord) is exactly this case.
    await expect(
      broadcastAdminEventForSession(io, 'session:page-decision', { outcome: 'unrecorded' }, 'sess-down'),
    ).resolves.toBeUndefined();

    expect(rooms()).toEqual(EVERY_RESEARCHER);
    expect(mocks.getSessionAccessInfo).toHaveBeenCalledTimes(3);
  });

  it('CRISIS ALERT, session row missing: every researcher, and the care team once the row lands', async () => {
    const { io, rooms } = makeIo();
    mocks.getSessionAccessInfo
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ status: 'active', user_id: 42, session_type: 'chat' });
    mocks.getTherapistIdsForClient.mockResolvedValue([7]);

    await broadcastAdminEventForSession(io, 'session:crisis-flagged', {}, 'sess-race');

    expect(rooms()).toEqual([...EVERY_RESEARCHER, 'therapist:7']);
  });
});

describe('a single-organization deployment behaves as before', () => {
  // Every account is in the irb-study organization: the deployment as it is
  // today. The researcher room and its events are what they were before
  // organization rooms existed ('admin-broadcast', plus caseload rooms). The
  // only addition is the 'researchers:unscoped' copy of a safety-critical
  // event, a room that is empty unless a researcher's own lookup is failing.
  const EVENTS = [
    'session:started',
    'session:activity',
    'session:ended',
    'sideband:transcript',
    'sideband:tool-call',
    'session:tool-event',
    'session:notable-moment',
    'session:crisis-detected',
    'session:page-decision',
  ];

  it.each(EVENTS)('%s for a participant goes to admin-broadcast and the caseload rooms', async (event) => {
    const { io, rooms } = makeIo();
    mocks.getTherapistIdsForClient.mockResolvedValue([7]);
    mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 42, session_type: 'voice' });

    await broadcastAdminEventForSession(io, event, {}, 'sess-single');

    const legacy = ['admin-broadcast', 'therapist:7'];
    expect(rooms().filter((r) => r !== 'researchers:unscoped')).toEqual(legacy);
    expect(rooms().includes('researchers:unscoped')).toBe(isSafetyCriticalEvent(event));
  });

  it.each(EVENTS)('%s for an anonymous session goes to admin-broadcast only', async (event) => {
    const { io, rooms } = makeIo();
    mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: null, session_type: 'voice' });

    await broadcastAdminEventForSession(io, event, {}, 'sess-single-anon');

    expect(rooms().filter((r) => r !== 'researchers:unscoped')).toEqual(['admin-broadcast']);
  });
});
