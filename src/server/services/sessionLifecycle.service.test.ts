import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('../config/db.js', () => ({
  pool: { query: queryMock, connect: vi.fn(), on: vi.fn() },
}));

const updateSessionStatusMock = vi.fn().mockResolvedValue(undefined);
const getSessionMock = vi.fn();
vi.mock('../db/sessions.queries.js', () => ({
  updateSessionStatus: (...args: unknown[]) => updateSessionStatusMock(...args),
  getSession: (...args: unknown[]) => getSessionMock(...args),
}));

const redactSessionMock = vi.fn().mockResolvedValue(undefined);
vi.mock('./sessionRedaction.service.js', () => ({ redactSession: redactSessionMock }));

const finalizeMock = vi.fn().mockResolvedValue(undefined);
vi.mock('./recorder.service.js', () => ({ finalize: finalizeMock }));

const generateSessionInsightsAsyncMock = vi.fn();
vi.mock('./sessionInsights.service.js', () => ({
  generateSessionInsightsAsync: generateSessionInsightsAsyncMock,
}));

const disconnectMock = vi.fn().mockResolvedValue(undefined);
vi.mock('./sidebandManager.service.js', () => ({ sidebandManager: { disconnect: disconnectMock } }));

const endChatSessionMock = vi.fn();
const evictEndedChatSessionsMock = vi.fn().mockResolvedValue(0);
vi.mock('./chatTherapy.service.js', () => ({
  endChatSession: endChatSessionMock,
  evictEndedChatSessions: evictEndedChatSessionsMock,
}));

// Why a session ended is recorded for the end screen and for staff (harness
// PRD P3, services/sessionEnding.service.ts).
const recordServerEndingMock = vi.fn().mockResolvedValue(undefined);
vi.mock('./sessionEnding.service.js', () => ({ recordServerEnding: recordServerEndingMock }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn().mockResolvedValue(undefined) }));

import {
  noteSessionActivity,
  scheduleAbandonCheck,
  serverEndSession,
  sweepAbandonedSessions,
  _lastActivitySizeForTests,
} from './sessionLifecycle.service.js';

beforeEach(() => {
  queryMock.mockReset();
  updateSessionStatusMock.mockClear();
  getSessionMock.mockReset();
  redactSessionMock.mockClear();
  finalizeMock.mockClear();
  disconnectMock.mockClear();
  generateSessionInsightsAsyncMock.mockClear();
  endChatSessionMock.mockClear();
  evictEndedChatSessionsMock.mockClear();
  recordServerEndingMock.mockClear();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('why a server-side end happened is recorded (harness PRD P3)', () => {
  it('the abandoned-session sweep records `abandoned`', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ session_id: 'abandoned-r' }] });
    await sweepAbandonedSessions();
    // `seenByThisProcess` (harness wave 4): this process never saw a sign of
    // life from it, which is what lets the ending record tell a session that
    // did not come back after a server restart from one that was left.
    expect(recordServerEndingMock).toHaveBeenCalledExactlyOnceWith('abandoned-r', 'abandoned', {
      endedBy: 'system',
      seenByThisProcess: false,
    });
  });

  it('the sweep says when this process DID see the session (a rejoin, audio), so it is never called a restart', async () => {
    noteSessionActivity('abandoned-seen');
    queryMock.mockResolvedValueOnce({ rows: [{ session_id: 'abandoned-seen' }] });
    await sweepAbandonedSessions();
    expect(recordServerEndingMock).toHaveBeenCalledExactlyOnceWith('abandoned-seen', 'abandoned', {
      endedBy: 'system',
      seenByThisProcess: true,
    });
  });

  it('a lost monitoring connection hands its specific cause to the ending record', async () => {
    getSessionMock.mockResolvedValue({ session_id: 's-cause', status: 'active' });
    await serverEndSession('s-cause', {
      endedBy: 'system',
      reason: 'sideband_lost',
      sidebandCause: 'no monitoring connection for 95 s (not back after a server restart)',
    });
    expect(recordServerEndingMock).toHaveBeenCalledExactlyOnceWith('s-cause', 'sideband_lost', {
      endedBy: 'system',
      sidebandCause: 'no monitoring connection for 95 s (not back after a server restart)',
    });
  });

  it.each([
    ['the monitoring connection was lost', 'system', 'sideband_lost'],
    ['the model ended it with the server\u2019s approval', 'model', 'model_end_session'],
    ['a crisis wind-down by a researcher', 'dr_lee', 'crisis_wind_down'],
    ['the account was changed', 'account_changed', 'account_changed'],
  ])('serverEndSession records the reason when %s', async (_label, endedBy, reason) => {
    getSessionMock.mockResolvedValue({ session_id: 's-end', status: 'active' });
    expect(await serverEndSession('s-end', { endedBy, reason })).toBe(true);
    expect(recordServerEndingMock).toHaveBeenCalledExactlyOnceWith('s-end', reason, { endedBy });
    // The voice connection is closed without waiting for the record.
    expect(disconnectMock).toHaveBeenCalledWith('s-end');
  });

  it('serverEndSession records nothing for a session that had already ended', async () => {
    getSessionMock.mockResolvedValue({ session_id: 's-done', status: 'ended' });
    expect(await serverEndSession('s-done', { endedBy: 'system', reason: 'duration_limit' })).toBe(false);
    expect(recordServerEndingMock).not.toHaveBeenCalled();
  });

  it('a failing record never stops the session from ending', async () => {
    recordServerEndingMock.mockRejectedValueOnce(new Error('db down'));
    getSessionMock.mockResolvedValue({ session_id: 's-err', status: 'active' });
    expect(await serverEndSession('s-err', { endedBy: 'system', reason: 'sideband_lost' })).toBe(true);
    expect(updateSessionStatusMock).toHaveBeenCalledWith('s-err', 'ended', 'system');
  });
});

describe('sweepAbandonedSessions', () => {
  it('queries for active, non-demo sessions idle past the inactivity cutoff', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });

    await sweepAbandonedSessions();

    const [sql] = queryMock.mock.calls[0];
    expect(sql).toContain("ts.status = 'active'");
    expect(sql).toContain('ts.is_demo IS NOT TRUE');
    expect(sql).toContain('GREATEST(ts.created_at, COALESCE(MAX(m.created_at), ts.created_at))');
  });

  it('finalizes every abandoned session found: ends it, disconnects sideband, redacts, uploads recording', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ session_id: 'abandoned-1' }] }); // the sweep SELECT

    const result = await sweepAbandonedSessions();

    expect(result).toEqual({ finalized: 1 });
    expect(updateSessionStatusMock).toHaveBeenCalledWith('abandoned-1', 'ended', 'system');
    expect(disconnectMock).toHaveBeenCalledWith('abandoned-1');
    expect(redactSessionMock).toHaveBeenCalledWith('abandoned-1');
    expect(finalizeMock).toHaveBeenCalledWith('abandoned-1');
  });

  it('generates post-session insights for abandoned sessions (ai-therapist-256)', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ session_id: 'abandoned-2' }] });

    await sweepAbandonedSessions();

    expect(generateSessionInsightsAsyncMock).toHaveBeenCalledWith('abandoned-2');
  });

  it('does nothing when no sessions are idle past the cutoff', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    const result = await sweepAbandonedSessions();
    expect(result).toEqual({ finalized: 0 });
    expect(updateSessionStatusMock).not.toHaveBeenCalled();
  });

  it('frees the in-memory chat transcript of each finalized session and runs the eviction backstop (ai-therapist-224)', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ session_id: 'abandoned-3' }] });

    await sweepAbandonedSessions();

    expect(endChatSessionMock).toHaveBeenCalledWith('abandoned-3');
    expect(evictEndedChatSessionsMock).toHaveBeenCalledTimes(1);
  });

  it('runs the eviction backstop even when nothing was abandoned', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    await sweepAbandonedSessions();
    expect(evictEndedChatSessionsMock).toHaveBeenCalledTimes(1);
  });
});

describe('noteSessionActivity / scheduleAbandonCheck', () => {
  it('cancels a pending abandon-check when activity is noted before the grace window elapses', async () => {
    scheduleAbandonCheck('sess-1', 1000);
    noteSessionActivity('sess-1'); // rejoin/audio chunk arrives before the timer fires

    await vi.advanceTimersByTimeAsync(1000);

    // getSession would only be called if the check actually ran.
    expect(getSessionMock).not.toHaveBeenCalled();
  });

  // Leak regression: nothing ever deleted last-activity entries, so the map
  // grew one entry per session for the life of the process.
  it('prunes dead sessions from the last-activity map instead of growing forever', () => {
    for (let i = 0; i < 549; i++) noteSessionActivity(`leak-${i}`);
    // All fresh: nothing to prune yet.
    expect(_lastActivitySizeForTests()).toBeGreaterThanOrEqual(549);
    // Everything above is now older than the inactivity timeout — dead.
    vi.advanceTimersByTime(21 * 60 * 1000);
    noteSessionActivity('fresh-1');
    expect(_lastActivitySizeForTests()).toBeLessThan(10);
  });

  it('re-checks the DB and leaves an already-ended session alone', async () => {
    getSessionMock.mockResolvedValueOnce({ status: 'ended', created_at: new Date() });

    scheduleAbandonCheck('sess-2', 1000);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.runAllTicks();

    expect(getSessionMock).toHaveBeenCalledWith('sess-2');
    expect(updateSessionStatusMock).not.toHaveBeenCalled();
  });
});
