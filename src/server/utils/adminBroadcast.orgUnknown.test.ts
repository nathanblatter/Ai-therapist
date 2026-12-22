// Harness audit row 12 (a) and the audience-cache rule ("new fail-open path
// 6"): what the staff broadcast does when an organization, or a participant's
// sandbox status, is not known. Nothing here is behind a switch; every case
// starts from a lookup that fails or is slow, and the first test pins that
// nothing changes when the lookups answer.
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

const integrity = vi.hoisted(() => ({ noteIntegrityEvent: vi.fn() }));
vi.mock('../services/sessionIntegrity.service.js', () => integrity);

import {
  USER_SCOPE_MAX_AGE_MS,
  broadcastAdminEvent,
  broadcastAdminEventForSession,
  clearSessionUserCache,
  clearUserScopeCache,
  setBroadcastTimingForTest,
  type AdminBroadcastIo,
} from './adminBroadcast.js';

const EVERY_RESEARCHER = ['admin-broadcast', 'researchers:other-orgs', 'researchers:unscoped'];
const ALERT = {
  sessionId: 'sess-x',
  severity: 'high',
  riskScore: 90,
  factors: { phrases: ['end it'] },
  username: 'jdoe',
  message: 'HIGH risk detected (score: 90)',
};

function makeIo() {
  const sent: Array<{ room: string; event: string; payload: Record<string, unknown> }> = [];
  const to = vi.fn((room: string) => ({
    emit: (event: string, payload: Record<string, unknown>) => sent.push({ room, event, payload }),
  }));
  return { io: { to } as unknown as AdminBroadcastIo, sent, rooms: () => sent.map((s) => s.room) };
}
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  vi.clearAllMocks();
  clearSessionUserCache();
  clearUserScopeCache();
  setBroadcastTimingForTest({
    criticalRetryDelaysMs: [0, 0],
    orgUnknownFollowUpDelaysMs: [0, 0],
    missingRowRetryMs: 0,
    backoffMs: 0,
    criticalWaitMs: 50,
  });
  mocks.getIrbStudyOrgId.mockResolvedValue(1);
  mocks.getUserOrgScope.mockResolvedValue({ organization_id: 5, is_sandbox: false });
  mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 77, session_type: 'voice' });
  mocks.getTherapistIdsForClient.mockResolvedValue([9]);
  mocks.getCaseworkerIdsForClient.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('lookups answer: nothing here changes anything', () => {
  it('a crisis alert goes to the owning organization in full, the payload object untouched, and nothing is recorded', async () => {
    const { io, sent } = makeIo();
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick();
    expect(sent.map((s) => s.room)).toEqual(['researchers:org:5', 'researchers:unscoped', 'therapist:9']);
    expect(sent[0].payload).toBe(ALERT);
    expect(sent[2].payload).toBe(ALERT);
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('an ordinary event too', async () => {
    const { io, sent } = makeIo();
    const payload = { sessionId: 'sess-x', delta: 'words' };
    await broadcastAdminEventForSession(io, 'sideband:transcript', payload, 'sess-x');
    expect(sent.map((s) => s.room)).toEqual(['researchers:org:5', 'therapist:9']);
    for (const s of sent) expect(s.payload).toBe(payload);
  });
});

describe('a safety-critical event whose organization is unknown', () => {
  it('session lookup fails, then recovers: minimal to every organization, then the full event to the owner, recorded', async () => {
    const { io, sent } = makeIo();
    mocks.getSessionAccessInfo
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue({ status: 'active', user_id: 77, session_type: 'voice' });

    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');

    const minimal = sent.slice(0, 3);
    expect(minimal.map((s) => s.room)).toEqual(EVERY_RESEARCHER);
    for (const s of minimal) {
      expect(s.payload).toMatchObject({ sessionId: 'sess-x', severity: 'high', riskScore: 90 });
      expect(s.payload.redaction_withheld).toEqual({
        fields: ['factors', 'message', 'username'],
        reason: 'organization_unknown',
      });
      expect(JSON.stringify(s.payload)).not.toContain('jdoe');
      expect(JSON.stringify(s.payload)).not.toContain('end it');
    }
    // The full event: the owning organization's room and the care team only.
    const full = sent.filter((s) => s.payload === ALERT).map((s) => s.room);
    expect(full).toEqual(['researchers:org:5', 'therapist:9']);
    expect(sent.filter((s) => s.room === 'researchers:other-orgs')).toHaveLength(1);
    expect(sent.filter((s) => s.room === 'admin-broadcast')).toHaveLength(1);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 'sess-x',
      kind: 'org_unknown_broadcast',
      reason: 'session_lookup_failed',
      detail: { event: 'session:crisis-detected', full_delivered: true },
    });
  });

  it('never resolves: everyone keeps the minimal alert, the attempts are bounded, and the record says so', async () => {
    const { io, sent } = makeIo();
    mocks.getSessionAccessInfo.mockRejectedValue(new Error('db down'));

    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick(60);

    expect(sent.map((s) => s.room)).toEqual(EVERY_RESEARCHER);
    // 1 + criticalRetryDelaysMs (2) + orgUnknownFollowUpDelaysMs (2), then it stops.
    expect(mocks.getSessionAccessInfo).toHaveBeenCalledTimes(5);
    await tick(60);
    expect(mocks.getSessionAccessInfo).toHaveBeenCalledTimes(5);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'org_unknown_broadcast',
        detail: expect.objectContaining({ full_delivered: false }),
      }),
    );
  });

  it('resolves only on a late attempt: the caller was not kept waiting for it', async () => {
    setBroadcastTimingForTest({ criticalRetryDelaysMs: [0, 0], orgUnknownFollowUpDelaysMs: [40], criticalWaitMs: 50 });
    const { io, sent } = makeIo();
    mocks.getSessionAccessInfo
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue({ status: 'active', user_id: 77, session_type: 'voice' });

    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    expect(sent.map((s) => s.room)).toEqual(EVERY_RESEARCHER); // returned with the follow-up still owed
    await tick(120);
    expect(sent.filter((s) => s.payload === ALERT).map((s) => s.room)).toEqual(['researchers:org:5', 'therapist:9']);
  });

  it("the participant's organization lookup fails, then recovers: the same, and the care team is not held up", async () => {
    const { io, sent } = makeIo();
    mocks.getUserOrgScope
      .mockRejectedValueOnce(new Error('pool exhausted'))
      .mockRejectedValueOnce(new Error('pool exhausted'))
      .mockResolvedValue({ organization_id: 5, is_sandbox: false });

    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick(60);

    expect(sent.slice(0, 3).map((s) => s.room)).toEqual(EVERY_RESEARCHER);
    for (const s of sent.slice(0, 3)) expect(s.payload.redaction_withheld).toBeDefined();
    expect(
      sent
        .filter((s) => s.payload === ALERT)
        .map((s) => s.room)
        .sort(),
    ).toEqual(['researchers:org:5', 'therapist:9']);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 'sess-x',
      kind: 'org_unknown_broadcast',
      reason: 'organization_lookup_failed',
      detail: { event: 'session:crisis-detected', full_delivered: true },
    });
  });

  it('an ordinary event is still sent to no researcher, and nothing is recorded', async () => {
    const { io, sent } = makeIo();
    mocks.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    await broadcastAdminEventForSession(io, 'sideband:transcript', { delta: 'words' }, 'sess-x');
    await tick();
    expect(sent).toEqual([]);
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('a researcher whose own organization is unresolved gets the minimal payload of a known-organization alert', async () => {
    const { io, sent } = makeIo();
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    const unscoped = sent.find((s) => s.room === 'researchers:unscoped')!;
    expect(unscoped.payload.redaction_withheld).toMatchObject({ reason: 'organization_unknown' });
    expect(unscoped.payload).not.toHaveProperty('factors');
    expect(unscoped.payload).not.toHaveProperty('username');
  });
});

describe('a cached "sandbox" answer never suppresses a safety-critical event on its own', () => {
  async function warmAsSandbox(): Promise<void> {
    vi.useFakeTimers({ toFake: ['Date'] });
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: 9, is_sandbox: true });
    await broadcastAdminEvent(makeIo().io, 'session:activity', {}, 88);
  }

  it('read just now: a current answer, the alert is not sent to researchers (a sandbox account is not a participant)', async () => {
    await warmAsSandbox();
    const { io, rooms } = makeIo();
    await broadcastAdminEvent(io, 'session:crisis-detected', ALERT, 88);
    expect(rooms()).toEqual(['therapist:9']);
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(1);
  });

  it('older than the reuse window and confirmed by the lookup: not sent, as before', async () => {
    await warmAsSandbox();
    vi.setSystemTime(Date.now() + 31_000);
    const { io, rooms } = makeIo();
    await broadcastAdminEvent(io, 'session:crisis-detected', ALERT, 88);
    expect(rooms()).toEqual(['therapist:9']);
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(2);
  });

  it('older than the reuse window and the lookup FAILS: sent to every organization, minimal (main suppressed it)', async () => {
    await warmAsSandbox();
    vi.setSystemTime(Date.now() + 31_000);
    mocks.getUserOrgScope.mockRejectedValue(new Error('pool exhausted'));
    const { io, sent } = makeIo();
    await broadcastAdminEvent(io, 'session:crisis-detected', ALERT, 88);
    expect(sent.slice(0, 3).map((s) => s.room)).toEqual(EVERY_RESEARCHER);
    expect(sent[0].payload.redaction_withheld).toMatchObject({ reason: 'organization_unknown' });
  });

  it('older than the reuse window and the lookup HANGS: sent within the short wait', async () => {
    await warmAsSandbox();
    vi.setSystemTime(Date.now() + 31_000);
    mocks.getUserOrgScope.mockImplementation(() => new Promise(() => undefined));
    mocks.getTherapistIdsForClient.mockResolvedValue([]);
    const { io, rooms } = makeIo();
    const started = performance.now();
    await broadcastAdminEvent(io, 'session:crisis-detected', ALERT, 88);
    expect(performance.now() - started).toBeLessThan(500);
    expect(rooms()).toEqual(EVERY_RESEARCHER);
  });

  it('the account turned out not to be sandbox: the alert goes to its organization', async () => {
    await warmAsSandbox();
    vi.setSystemTime(Date.now() + 31_000);
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: 5, is_sandbox: false });
    const { io, sent } = makeIo();
    await broadcastAdminEvent(io, 'session:crisis-detected', ALERT, 88);
    expect(sent[0]).toMatchObject({ room: 'researchers:org:5' });
    expect(sent[0].payload).toBe(ALERT);
  });

  it('for an ordinary event the answer has a maximum age: past it the participant is looked up again, one query per back-off', async () => {
    setBroadcastTimingForTest({ backoffMs: 2000, criticalRetryDelaysMs: [0, 0], orgUnknownFollowUpDelaysMs: [] });
    await warmAsSandbox();
    mocks.getUserOrgScope.mockRejectedValue(new Error('pool exhausted'));
    mocks.getTherapistIdsForClient.mockResolvedValue([]);

    // Inside the maximum age the cached answer stands and nothing waits.
    vi.setSystemTime(Date.now() + USER_SCOPE_MAX_AGE_MS - 5_000);
    const within = makeIo();
    await broadcastAdminEvent(within.io, 'session:activity', {}, 88);
    expect(within.rooms()).toEqual([]);

    // Past it the reading is not an answer: unknown while the lookup fails
    // (an ordinary event still reaches no researcher; nothing is suppressed
    // on the strength of the old reading).
    vi.setSystemTime(Date.now() + 10_000);
    const calls = mocks.getUserOrgScope.mock.calls.length;
    const past = makeIo();
    for (let i = 0; i < 5; i++) await broadcastAdminEvent(past.io, 'session:activity', {}, 88);
    expect(past.rooms()).toEqual([]);
    expect(mocks.getUserOrgScope.mock.calls.length - calls).toBe(1);
    expect(logMock.warn).toHaveBeenCalledWith(expect.stringMatching(/no resolvable organization/));
  });

  it('a known ORGANIZATION is kept while lookups fail, however old: it can only route to the owner and suppresses nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await broadcastAdminEvent(makeIo().io, 'session:activity', {}, 77);
    vi.setSystemTime(Date.now() + 3_600_000);
    mocks.getUserOrgScope.mockRejectedValue(new Error('pool exhausted'));
    const { io, sent } = makeIo();
    await broadcastAdminEvent(io, 'session:crisis-detected', ALERT, 77);
    expect(sent[0]).toMatchObject({ room: 'researchers:org:5' });
    expect(sent[0].payload).toBe(ALERT);
  });
});
