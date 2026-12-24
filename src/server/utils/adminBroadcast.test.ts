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
  broadcastAdminEventForOrg,
  broadcastAdminEventForSession,
  broadcastSystemAlert,
  clearSessionUserCache,
  clearUserScopeCache,
  invalidateUserOrgScope,
  isSafetyCriticalEvent,
  researcherRoomForOrg,
  setBroadcastTimingForTest,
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
  setBroadcastTimingForTest({
    criticalRetryDelaysMs: [0, 0],
    orgUnknownFollowUpDelaysMs: [0, 0],
    missingRowRetryMs: 0,
    backoffMs: 0,
    criticalWaitMs: 100,
  });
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
    'sideband:error',
    'sideband:disconnected',
    'session:eligibility-violation',
    'session:safety-tool-anomaly',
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

  it('caches the organization lookup across events', async () => {
    const { io } = makeIo();
    for (let i = 0; i < 5; i++) await broadcastAdminEvent(io, 'session:activity', {}, 42);
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(1);
  });
});

describe('the organization cache: expiry, a failing database, and safety-critical events', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
  const never = () => new Promise<never>(() => undefined);
  /** Warm the cache for user 42 (irb-study), then make it 31 seconds old. */
  async function warmThenExpire(): Promise<void> {
    vi.useFakeTimers({ toFake: ['Date'] });
    await broadcastAdminEvent(makeIo().io, 'session:activity', {}, 42);
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 31_000);
  }

  it('an expired entry is used at once and refreshed in the background: the emit never waits on the refresh', async () => {
    await warmThenExpire();
    mocks.getUserOrgScope.mockImplementation(never); // the refresh hangs
    const { io, rooms } = makeIo();

    await broadcastAdminEvent(io, 'sideband:transcript', {}, 42); // resolves although the lookup never does

    expect(rooms()).toEqual(['admin-broadcast']);
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(2);
  });

  it('a successful background refresh takes effect for the next event', async () => {
    await warmThenExpire();
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: OTHER_ORG, is_sandbox: false });
    const first = makeIo();
    await broadcastAdminEvent(first.io, 'session:activity', {}, 42);
    expect(first.rooms()).toEqual(['admin-broadcast']); // the last known answer, not held up
    await flush();
    const second = makeIo();
    await broadcastAdminEvent(second.io, 'session:activity', {}, 42);
    expect(second.rooms()).toEqual(['researchers:org:5']);
  });

  it('STALE-WHILE-ERROR: when the lookup fails, the last known organization keeps being used, however old', async () => {
    await warmThenExpire();
    mocks.getUserOrgScope.mockRejectedValue(new Error('pool exhausted'));
    mocks.getTherapistIdsForClient.mockResolvedValue([7]);

    const ordinary = makeIo();
    await broadcastAdminEvent(ordinary.io, 'sideband:transcript', {}, 42);
    await flush();
    await broadcastAdminEvent(ordinary.io, 'sideband:tool-call', {}, 42);
    expect(ordinary.rooms()).toEqual(['admin-broadcast', 'therapist:7', 'admin-broadcast', 'therapist:7']);

    // An hour into the outage it is still the last known answer.
    vi.setSystemTime(Date.now() + 3_600_000);
    const later = makeIo();
    await broadcastAdminEvent(later.io, 'session:activity', {}, 42);
    await broadcastAdminEvent(later.io, 'session:crisis-detected', {}, 42);
    expect(later.rooms()).toEqual([
      'admin-broadcast',
      'therapist:7',
      'admin-broadcast',
      'researchers:unscoped',
      'therapist:7',
    ]);
    // Never the every-researcher fallback: the organization IS known.
    expect(later.rooms()).not.toContain('researchers:other-orgs');
  });

  it('a failing refresh is not re-issued per fragment: one query per back-off window', async () => {
    setBroadcastTimingForTest({ backoffMs: 2000, criticalRetryDelaysMs: [0, 0] });
    await warmThenExpire();
    mocks.getUserOrgScope.mockRejectedValue(new Error('pool exhausted'));
    const { io, rooms } = makeIo();

    for (let i = 0; i < 20; i++) {
      await broadcastAdminEvent(io, 'sideband:transcript', { i }, 42);
      await flush();
    }
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(2); // the warm-up and ONE failed refresh
    expect(rooms()).toHaveLength(20); // every fragment still delivered

    vi.setSystemTime(Date.now() + 2100);
    await broadcastAdminEvent(io, 'sideband:transcript', {}, 42);
    await flush();
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(3);
  });

  it('a participant never seen, lookup failing: unknown, and the failure is remembered for the back-off window', async () => {
    setBroadcastTimingForTest({ backoffMs: 2000, criticalRetryDelaysMs: [0, 0] });
    vi.useFakeTimers({ toFake: ['Date'] });
    mocks.getUserOrgScope.mockRejectedValue(new Error('pool exhausted'));
    const { io, rooms } = makeIo();

    for (let i = 0; i < 20; i++) await broadcastAdminEvent(io, 'sideband:transcript', { i }, 42);
    expect(rooms()).toEqual([]);
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(1);

    // The database recovers; after the window the next event routes normally.
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: IRB_ORG, is_sandbox: false });
    vi.setSystemTime(Date.now() + 2100);
    await broadcastAdminEvent(io, 'sideband:transcript', {}, 42);
    expect(rooms()).toEqual(['admin-broadcast']);
  });

  it('single flight: events arriving while one lookup is in the air share it', async () => {
    let answer: (row: { organization_id: number; is_sandbox: boolean }) => void = () => undefined;
    mocks.getUserOrgScope.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const { io, rooms } = makeIo();
    const sends = Array.from({ length: 8 }, (_, i) => broadcastAdminEvent(io, 'sideband:transcript', { i }, 77));
    await flush();
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(1);
    answer({ organization_id: OTHER_ORG, is_sandbox: false });
    await Promise.all(sends);
    expect(rooms()).toEqual(Array(8).fill('researchers:org:5'));
  });

  it('SAFETY-CRITICAL never waits on a hanging lookup: every researcher within the short wait', async () => {
    setBroadcastTimingForTest({ criticalWaitMs: 20, criticalRetryDelaysMs: [0, 0], backoffMs: 0 });
    mocks.getUserOrgScope.mockImplementation(never);
    mocks.getTherapistIdsForClient.mockResolvedValue([7]);
    const { io, rooms } = makeIo();
    const started = Date.now();

    await broadcastAdminEvent(io, 'session:crisis-detected', {}, 42);

    expect(Date.now() - started).toBeLessThan(500);
    expect(rooms()).toEqual([...EVERY_RESEARCHER, 'therapist:7']);
  });

  it('SAFETY-CRITICAL with a cached organization and a hanging refresh: emitted at once to the last known audience', async () => {
    await warmThenExpire();
    setBroadcastTimingForTest({ criticalWaitMs: 60_000, criticalRetryDelaysMs: [0, 0] }); // would hang if it waited
    mocks.getUserOrgScope.mockImplementation(never);
    const { io, rooms } = makeIo();

    await broadcastAdminEvent(io, 'session:crisis-detected', {}, 42);

    expect(rooms()).toEqual(['admin-broadcast', 'researchers:unscoped']);
  });

  it('SAFETY-CRITICAL, first event for a participant, healthy database: the organization room, not every researcher', async () => {
    const { io, rooms } = makeIo();
    await broadcastAdminEvent(io, 'session:crisis-detected', {}, 77);
    expect(rooms()).toEqual(['researchers:org:5', 'researchers:unscoped']);
  });

  it('an ordinary event for a participant never seen does wait for the lookup (it has nowhere safe to go meanwhile)', async () => {
    let answer: (row: { organization_id: number; is_sandbox: boolean }) => void = () => undefined;
    mocks.getUserOrgScope.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const { io, rooms } = makeIo();
    const send = broadcastAdminEvent(io, 'sideband:tool-call', {}, 77);
    await flush();
    expect(rooms()).toEqual([]);
    answer({ organization_id: OTHER_ORG, is_sandbox: false });
    await send;
    expect(rooms()).toEqual(['researchers:org:5']);
  });

  it('invalidateUserOrgScope: the next event re-reads the organization instead of using the old one', async () => {
    const before = makeIo();
    await broadcastAdminEvent(before.io, 'session:activity', {}, 42);
    expect(before.rooms()).toEqual(['admin-broadcast']);

    mocks.getUserOrgScope.mockResolvedValue({ organization_id: OTHER_ORG, is_sandbox: false });
    invalidateUserOrgScope(42);

    const after = makeIo();
    await broadcastAdminEvent(after.io, 'session:crisis-detected', {}, 42);
    expect(after.rooms()).toEqual(['researchers:org:5', 'researchers:unscoped']);
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(2);
  });

  it('a refresh that finds the user gone replaces the old entry (a definite answer is not a failure)', async () => {
    await warmThenExpire();
    mocks.getUserOrgScope.mockResolvedValue(null);
    await broadcastAdminEvent(makeIo().io, 'session:activity', {}, 42);
    await flush();
    const { io, rooms } = makeIo();
    await broadcastAdminEvent(io, 'session:activity', {}, 42);
    expect(rooms()).toEqual([]);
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

    expect(rooms().slice(0, 3)).toEqual(EVERY_RESEARCHER);
    if (Number.isFinite(userId)) expect(rooms()).toContain('therapist:7');
    // Researchers of every organization: that it happened, and nothing that
    // says who or what. The care team gets the event as it was.
    for (const [index, room] of rooms().entries()) {
      const sent = emit.mock.calls[index][1];
      if (room === 'therapist:7') expect(sent).toEqual(payload);
      else if (sent.feed_delivery) {
        // Nothing can ever resolve a participant id that is not a number: the
        // full event goes to the irb-study researchers at once (the fallback).
        expect(room).toBe('admin-broadcast');
        expect(sent.feed_delivery).toMatchObject({ late: true, fallback: 'irb_study' });
      } else {
        expect(sent).toMatchObject({ sessionId: 's1', severity: 'high' });
        expect(sent.redaction_withheld.reason).toBe('organization_unknown');
      }
    }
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

    // Every researcher first, as the minimal payload (the session could be
    // any organization's). When the database answers: the full event to the
    // owning organization's researchers, and the participant's therapist.
    // (A researcher with no organization of their own keeps the one minimal
    // copy: no second one when the full event follows.)
    expect(rooms()).toEqual([...EVERY_RESEARCHER, 'researchers:org:5', 'therapist:9']);
    const minimal = {
      sessionId: 'sess-crisis',
      severity: 'high',
      message: expect.stringMatching(
        /^HIGH risk detected \[UNCONFIRMED: this session's organisation could not be determined/,
      ),
      redaction_withheld: {
        fields: [],
        reason: 'organization_unknown',
        alertId: expect.any(String),
        at: expect.any(String),
      },
    };
    expect(emit.mock.calls.slice(0, 3)).toEqual(EVERY_RESEARCHER.map(() => ['session:crisis-detected', minimal]));
    // The full event is a late copy: the payload plus which alert it completes.
    const late = { ...payload, feed_delivery: expect.objectContaining({ late: true, alertId: expect.any(String) }) };
    expect(emit.mock.calls[3]).toEqual(['session:crisis-detected', late]); // researchers:org:5
    expect(emit.mock.calls[4]).toEqual(['session:crisis-detected', late]); // therapist:9
    expect(payload).toEqual({ sessionId: 'sess-crisis', severity: 'high' }); // the caller's object is untouched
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

  it('CRISIS ALERT, session row missing then present a moment later: routed normally, to the owner organization', async () => {
    const { io, rooms } = makeIo();
    mocks.getSessionAccessInfo
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ status: 'active', user_id: 42, session_type: 'chat' });
    mocks.getTherapistIdsForClient.mockResolvedValue([7]);

    await broadcastAdminEventForSession(io, 'session:crisis-flagged', {}, 'sess-race');

    expect(rooms()).toEqual(['admin-broadcast', 'researchers:unscoped', 'therapist:7']);
  });

  it('CRISIS ALERT, session row still missing: every researcher, and the care team once the row lands', async () => {
    const { io, rooms } = makeIo();
    mocks.getSessionAccessInfo
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ status: 'active', user_id: 42, session_type: 'chat' });
    mocks.getTherapistIdsForClient.mockResolvedValue([7]);

    await broadcastAdminEventForSession(io, 'session:crisis-flagged', {}, 'sess-race-2');

    // Minimal to everyone, then the full event to the owner's organization.
    expect(rooms()).toEqual([...EVERY_RESEARCHER, 'admin-broadcast', 'therapist:7']);
  });

  it('CRISIS ALERT never waits on a hanging session lookup: every researcher within the short wait, the care team when it answers', async () => {
    setBroadcastTimingForTest({
      criticalWaitMs: 20,
      criticalRetryDelaysMs: [0, 0],
      backoffMs: 0,
      missingRowRetryMs: 0,
    });
    let answer: (row: unknown) => void = () => undefined;
    mocks.getSessionAccessInfo.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    mocks.getTherapistIdsForClient.mockResolvedValue([9]);
    const { io, rooms } = makeIo();

    const send = broadcastAdminEventForSession(io, 'session:crisis-detected', {}, 'sess-slow');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(rooms()).toEqual(EVERY_RESEARCHER); // sent while the lookup is still hanging

    answer({ status: 'active', user_id: 77, session_type: 'voice' });
    await send;
    // Then the full event, to the owning organization only, and the care team.
    expect(rooms()).toEqual([...EVERY_RESEARCHER, 'researchers:org:5', 'therapist:9']);
  });

  it('ORDINARY event, session row not there yet: looks once more shortly, then delivers', async () => {
    setBroadcastTimingForTest({ missingRowRetryMs: 30, backoffMs: 0 });
    const { io, rooms } = makeIo();
    mocks.getSessionAccessInfo
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ status: 'active', user_id: 77, session_type: 'voice' });
    const started = Date.now();

    await broadcastAdminEventForSession(io, 'session:started', {}, 'sess-early');

    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(mocks.getSessionAccessInfo).toHaveBeenCalledTimes(2);
    expect(rooms()).toEqual(['researchers:org:5']);
  });

  it('ORDINARY events for a session that stays missing or keeps failing: one lookup per back-off window, not one per fragment', async () => {
    setBroadcastTimingForTest({ missingRowRetryMs: 0, backoffMs: 2000 });
    vi.useFakeTimers({ toFake: ['Date'] });
    const { io, rooms } = makeIo();

    mocks.getSessionAccessInfo.mockResolvedValue(null);
    for (let i = 0; i < 20; i++) await broadcastAdminEventForSession(io, 'sideband:transcript', { i }, 'sess-gone');
    expect(mocks.getSessionAccessInfo).toHaveBeenCalledTimes(2); // the look and the one retry

    mocks.getSessionAccessInfo.mockClear().mockRejectedValue(new Error('pool exhausted'));
    for (let i = 0; i < 20; i++) await broadcastAdminEventForSession(io, 'sideband:transcript', { i }, 'sess-fail');
    expect(mocks.getSessionAccessInfo).toHaveBeenCalledTimes(1); // a failure is not retried at once
    expect(rooms()).toEqual([]);

    // After the window the session is looked up again, and found.
    mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 42, session_type: 'voice' });
    vi.setSystemTime(Date.now() + 2100);
    await broadcastAdminEventForSession(io, 'sideband:transcript', {}, 'sess-fail');
    expect(rooms()).toEqual(['admin-broadcast']);
  });

  it('single flight: fragments arriving while the session lookup is in the air share it, and keep their order', async () => {
    let answer: (row: unknown) => void = () => undefined;
    mocks.getSessionAccessInfo.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const { io, emit } = makeIo();
    const sends = Array.from({ length: 6 }, (_, i) =>
      broadcastAdminEventForSession(io, 'sideband:transcript', { i }, 'sess-burst'),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mocks.getSessionAccessInfo).toHaveBeenCalledTimes(1);
    answer({ status: 'active', user_id: 42, session_type: 'voice' });
    await Promise.all(sends);
    expect(emit.mock.calls.map((call) => (call[1] as { i: number }).i)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('a session already resolved needs no lookup at all while the database is down', async () => {
    mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 42, session_type: 'voice' });
    await broadcastAdminEventForSession(makeIo().io, 'session:activity', {}, 'sess-live');
    mocks.getSessionAccessInfo.mockClear().mockRejectedValue(new Error('pool exhausted'));
    mocks.getUserOrgScope.mockClear().mockRejectedValue(new Error('pool exhausted'));

    const { io, rooms } = makeIo();
    await broadcastAdminEventForSession(io, 'sideband:transcript', {}, 'sess-live');
    await broadcastAdminEventForSession(io, 'session:crisis-detected', {}, 'sess-live');

    expect(rooms()).toEqual(['admin-broadcast', 'admin-broadcast', 'researchers:unscoped']);
    expect(mocks.getSessionAccessInfo).not.toHaveBeenCalled();
    expect(mocks.getUserOrgScope).not.toHaveBeenCalled();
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

describe('broadcastAdminEventForOrg', () => {
  it.each([
    [IRB_ORG, 'admin-broadcast'],
    [OTHER_ORG, `researchers:org:${OTHER_ORG}`],
  ])('organization %i: only the room of its own researchers', async (org, room) => {
    mocks.getIrbStudyOrgId.mockResolvedValue(IRB_ORG);
    const { io, rooms, emit } = makeIo();
    await broadcastAdminEventForOrg(io, 'adverse-event:drafts-missing', { missing: 2 }, org);
    expect(rooms()).toEqual([room]);
    expect(emit).toHaveBeenCalledExactlyOnceWith('adverse-event:drafts-missing', { missing: 2 });
  });

  it('sends nothing when the room cannot be resolved', async () => {
    mocks.getIrbStudyOrgId.mockResolvedValue(null);
    const { io, to } = makeIo();
    await expect(broadcastAdminEventForOrg(io, 'adverse-event:drafts-missing', {}, OTHER_ORG)).rejects.toThrow();
    expect(to).not.toHaveBeenCalled();
  });
});
