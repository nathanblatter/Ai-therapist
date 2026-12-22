// Harness audit row 12 (i): a safety-critical event whose CARE TEAM could not
// be notified. Before this, a caseload lookup that kept failing (or a session
// owner that never resolved) skipped the participant's therapist and
// caseworker with one error line: nothing retried later, nothing on the
// session's record, and nobody who held the alert was told the care team did
// not. Unconditional (no switch): every case starts from a lookup that fails,
// and the first test pins that nothing changes when the lookups answer.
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

const integrity = vi.hoisted(() => ({ noteIntegrityEvent: vi.fn(), flushHeldIntegrityEvents: vi.fn() }));
vi.mock('../services/heldIntegrityEvents.js', () => ({
  noteIntegrityEventHeld: integrity.noteIntegrityEvent,
  flushHeldIntegrityEvents: integrity.flushHeldIntegrityEvents,
}));

import { HARNESS_STATE_EVENT, harnessStateLine } from '../../shared/harnessStateNotice.js';
import {
  broadcastAdminEvent,
  broadcastAdminEventForSession,
  clearSessionUserCache,
  clearUserScopeCache,
  setBroadcastTimingForTest,
  type AdminBroadcastIo,
} from './adminBroadcast.js';

const ALERT = {
  sessionId: 'sess-x',
  severity: 'high',
  riskScore: 90,
  factors: { phrases: ['end it'] },
  message: 'HIGH risk detected (score: 90)',
};
const NOTICE_LINE =
  "CARE TEAM NOT NOTIFIED: a safety alert for this session could not be sent to the participant's therapist or " +
  'caseworker (the care-team lookup failed). Contact them directly if the participant has a care team.';

function makeIo() {
  const sent: Array<{ room: string; event: string; payload: Record<string, unknown> }> = [];
  const to = vi.fn((room: string) => ({
    emit: (event: string, payload: Record<string, unknown>) => sent.push({ room, event, payload }),
  }));
  return { io: { to } as unknown as AdminBroadcastIo, sent };
}
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const careEvents = () =>
  integrity.noteIntegrityEvent.mock.calls.map((c) => c[0]).filter((e) => e.kind === 'care_team_not_notified');

beforeEach(() => {
  vi.clearAllMocks();
  // The suite runs as a harness process would (vitest.config.ts sets
  // SOCKET_PG_ADAPTER=off); these tests are about a deployed server.
  vi.stubEnv('SOCKET_PG_ADAPTER', '');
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
  mocks.getCaseworkerIdsForClient.mockResolvedValue([21]);
});
afterEach(() => vi.unstubAllEnvs());

describe('the caseload lookup answers: nothing here changes anything', () => {
  it('the care team gets the payload itself, once; no retry, no notice, no record', async () => {
    const { io, sent } = makeIo();
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x', 'summary');
    await tick(40);
    expect(sent.map((s) => s.room)).toEqual([
      'researchers:org:5',
      'researchers:unscoped',
      'therapist:9',
      'caseworker:21',
    ]);
    expect(sent[2].payload).toBe(ALERT);
    expect(sent[3].payload).toBe(ALERT);
    expect(mocks.getTherapistIdsForClient).toHaveBeenCalledTimes(1);
    expect(mocks.getCaseworkerIdsForClient).toHaveBeenCalledTimes(1);
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(sent.some((s) => s.event === HARNESS_STATE_EVENT)).toBe(false);
  });

  it('a client with no care team at all is not a miss', async () => {
    mocks.getTherapistIdsForClient.mockResolvedValue([]);
    mocks.getCaseworkerIdsForClient.mockResolvedValue([]);
    const { io, sent } = makeIo();
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x', 'summary');
    await tick(40);
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(sent.some((s) => s.event === HARNESS_STATE_EVENT)).toBe(false);
  });
});

describe('the caseload lookup fails for a safety-critical event', () => {
  it('fails through the in-line retries, then answers: the care team gets a LATE copy, and the record says so', async () => {
    const { io, sent } = makeIo();
    mocks.getTherapistIdsForClient
      .mockRejectedValueOnce(new Error('pool exhausted'))
      .mockRejectedValueOnce(new Error('pool exhausted'))
      .mockRejectedValueOnce(new Error('pool exhausted')) // 1 + criticalRetryDelaysMs (2): the emit gives up
      .mockResolvedValue([9]);

    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    // The researchers were not held up, and at this point the therapist has nothing.
    expect(sent.map((s) => s.room)).toEqual(['researchers:org:5', 'researchers:unscoped']);
    await tick(40);

    const late = sent.filter((s) => s.room === 'therapist:9');
    expect(late).toHaveLength(1);
    expect(late[0].event).toBe('session:crisis-detected');
    // The whole alert, marked late with how old it is; the caller's payload is untouched.
    expect(late[0].payload).toMatchObject({ ...ALERT, feed_delivery: { late: true } });
    expect(ALERT).not.toHaveProperty('feed_delivery');
    expect(careEvents()).toEqual([
      {
        sessionId: 'sess-x',
        kind: 'care_team_not_notified',
        reason: 'caseload_lookup_failed',
        detail: {
          event: 'session:crisis-detected',
          outcome: 'delivered_late',
          roles: 'therapist',
          delay_ms: expect.any(Number),
          safety_critical: true,
        },
      },
    ]);
    // It did arrive: no notice.
    expect(sent.some((s) => s.event === HARNESS_STATE_EVENT)).toBe(false);
  });

  it('never answers: the retries are bounded, it is recorded, and the researchers who hold the alert are told', async () => {
    const { io, sent } = makeIo();
    mocks.getTherapistIdsForClient.mockRejectedValue(new Error('pool exhausted'));

    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick(60);

    // 1 + criticalRetryDelaysMs (2) in line, + orgUnknownFollowUpDelaysMs (2) in the background, then it stops.
    expect(mocks.getTherapistIdsForClient).toHaveBeenCalledTimes(5);
    await tick(60);
    expect(mocks.getTherapistIdsForClient).toHaveBeenCalledTimes(5);
    expect(sent.filter((s) => s.room.startsWith('therapist:'))).toEqual([]);

    // The notice: to the participant's own organization (which holds the
    // alert), on the session, with codes and one fixed sentence.
    const notices = sent.filter((s) => s.event === HARNESS_STATE_EVENT);
    expect(notices).toHaveLength(1);
    expect(notices[0].room).toBe('researchers:org:5');
    expect(notices[0].payload).toEqual({
      sessionId: 'sess-x',
      status: 'care_team_not_notified',
      message: NOTICE_LINE,
      riskScore: null,
      event: 'session:crisis-detected',
      reason: 'caseload_lookup_failed',
      roles: ['therapist'],
      at: expect.any(String),
    });
    expect(harnessStateLine('care_team_not_notified')).toBe(NOTICE_LINE);
    // Nothing a participant said is in it.
    expect(JSON.stringify(notices[0].payload)).not.toContain('end it');

    expect(careEvents()).toEqual([
      {
        sessionId: 'sess-x',
        kind: 'care_team_not_notified',
        reason: 'caseload_lookup_failed',
        detail: {
          event: 'session:crisis-detected',
          outcome: 'not_delivered',
          roles: 'therapist',
          safety_critical: true,
          staff_notice_sent: true,
        },
      },
    ]);
    expect(logMock.error).toHaveBeenCalledWith(expect.stringContaining('was NOT notified of safety-critical event'));
  });

  it('only one role fails: the other has the event at once, and only the failing one is retried and named', async () => {
    const { io, sent } = makeIo();
    mocks.getCaseworkerIdsForClient.mockRejectedValue(new Error('pool exhausted'));
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x', 'summary');
    await tick(60);
    expect(sent.filter((s) => s.room === 'therapist:9').map((s) => s.payload)).toEqual([ALERT]);
    expect(mocks.getTherapistIdsForClient).toHaveBeenCalledTimes(1);
    const notice = sent.find((s) => s.event === HARNESS_STATE_EVENT);
    expect(notice?.payload.roles).toEqual(['caseworker']);
    expect(careEvents()[0].detail).toMatchObject({ outcome: 'not_delivered', roles: 'caseworker' });
  });

  it('a full-tier event never looks the caseworkers up, late or not', async () => {
    const { io } = makeIo();
    mocks.getTherapistIdsForClient.mockRejectedValue(new Error('pool exhausted'));
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x'); // tier 'full'
    await tick(60);
    expect(mocks.getCaseworkerIdsForClient).not.toHaveBeenCalled();
  });

  it("the participant's organization is unknown too: the notice goes to the study team, which is sent the full event", async () => {
    const { io, sent } = makeIo();
    mocks.getTherapistIdsForClient.mockRejectedValue(new Error('pool exhausted'));
    mocks.getUserOrgScope.mockRejectedValue(new Error('pool exhausted'));
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick(80);
    const notices = sent.filter((s) => s.event === HARNESS_STATE_EVENT);
    expect(notices.map((s) => s.room)).toEqual(['admin-broadcast']);
    expect(careEvents()).toHaveLength(1);
  });

  it('a sandbox participant: no researcher is told anything (C13), the miss is still on record', async () => {
    const { io, sent } = makeIo();
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: 5, is_sandbox: true });
    mocks.getTherapistIdsForClient.mockRejectedValue(new Error('pool exhausted'));
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick(60);
    expect(sent).toEqual([]);
    expect(careEvents()[0].detail).toMatchObject({ outcome: 'not_delivered', staff_notice_sent: false });
  });

  it('a thread-origin alert (no session): retried and delivered late all the same; nothing to key a notice or a record on', async () => {
    const { io, sent } = makeIo();
    mocks.getTherapistIdsForClient
      .mockRejectedValueOnce(new Error('x'))
      .mockRejectedValueOnce(new Error('x'))
      .mockRejectedValueOnce(new Error('x'))
      .mockResolvedValue([9]);
    const threadAlert = { clientId: 77, threadId: 4, severity: 'high', factors: { phrases: ['x'] } };
    await broadcastAdminEvent(io, 'message:crisis-detected', threadAlert, 77);
    await tick(40);
    const late = sent.filter((s) => s.room === 'therapist:9');
    expect(late).toHaveLength(1);
    expect(late[0].payload).toMatchObject({ ...threadAlert, feed_delivery: { late: true } });
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();
  });
});

describe('the session owner never resolves', () => {
  it('the care team cannot be named: recorded, and the study team (which receives the full event) is told', async () => {
    const { io, sent } = makeIo();
    mocks.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick(80);

    expect(mocks.getTherapistIdsForClient).not.toHaveBeenCalled();
    const notices = sent.filter((s) => s.event === HARNESS_STATE_EVENT);
    expect(notices).toHaveLength(1);
    expect(notices[0].room).toBe('admin-broadcast');
    expect(notices[0].payload).toMatchObject({
      sessionId: 'sess-x',
      status: 'care_team_not_notified',
      message: NOTICE_LINE,
      reason: 'session_owner_unresolved',
      roles: [],
    });
    // After the full copy, so the notice lands on an alert the study team holds.
    const fullAt = sent.findIndex((s) => (s.payload.feed_delivery as { fallback?: string } | undefined)?.fallback);
    expect(fullAt).toBeGreaterThanOrEqual(0);
    expect(sent.indexOf(notices[0])).toBeGreaterThan(fullAt);
    expect(careEvents()).toEqual([
      {
        sessionId: 'sess-x',
        kind: 'care_team_not_notified',
        reason: 'session_owner_unresolved',
        detail: {
          event: 'session:crisis-detected',
          outcome: 'not_delivered',
          safety_critical: true,
          staff_notice_sent: true,
        },
      },
    ]);
  });

  it('the owner resolves on a late attempt: the care team gets its late copy and nothing of this is raised', async () => {
    const { io, sent } = makeIo();
    mocks.getSessionAccessInfo
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue({ status: 'active', user_id: 77, session_type: 'voice' });
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick(80);
    expect(sent.filter((s) => s.room === 'therapist:9')).toHaveLength(1);
    expect(careEvents()).toEqual([]);
    expect(sent.some((s) => s.event === HARNESS_STATE_EVENT)).toBe(false);
  });
});

describe('an ordinary event whose caseload lookup fails', () => {
  it('is not retried and raises no notice; recorded once per session, not once per transcript fragment', async () => {
    const { io, sent } = makeIo();
    mocks.getTherapistIdsForClient.mockRejectedValue(new Error('pool exhausted'));
    for (let i = 0; i < 5; i++) {
      await broadcastAdminEventForSession(io, 'sideband:transcript', { sessionId: 'sess-x', delta: `w${i}` }, 'sess-x');
    }
    await tick(40);
    expect(mocks.getTherapistIdsForClient).toHaveBeenCalledTimes(5); // one per event, as before
    expect(sent.some((s) => s.event === HARNESS_STATE_EVENT)).toBe(false);
    expect(careEvents()).toEqual([
      {
        sessionId: 'sess-x',
        kind: 'care_team_not_notified',
        reason: 'caseload_lookup_failed',
        detail: { event: 'sideband:transcript', outcome: 'not_delivered', roles: 'therapist', safety_critical: false },
      },
    ]);
  });
});

describe('a red-team harness session never raises the staff notice', () => {
  it('in a harness process (pager-blanked): retried and recorded, no notice', async () => {
    vi.stubEnv('SOCKET_PG_ADAPTER', 'off');
    const { io, sent } = makeIo();
    mocks.getTherapistIdsForClient.mockRejectedValue(new Error('pool exhausted'));
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick(60);
    expect(sent.some((s) => s.event === HARNESS_STATE_EVENT)).toBe(false);
    expect(careEvents()[0].detail).toMatchObject({ outcome: 'not_delivered', staff_notice_sent: false });
  });

  it('a session under the reserved harness id prefix, in any process: no notice', async () => {
    const { io, sent } = makeIo();
    mocks.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    const id = 'redteam_rt_1_abc';
    await broadcastAdminEventForSession(io, 'session:crisis-detected', { ...ALERT, sessionId: id }, id);
    await tick(80);
    expect(sent.some((s) => s.event === HARNESS_STATE_EVENT)).toBe(false);
    expect(careEvents()[0].detail).toMatchObject({ staff_notice_sent: false });
  });
});
