// The messages the staff feed gate sends between server processes (review
// finding G2), against a stand-in for the socket.io server. The real Postgres
// adapter between two real processes is staffFeedGate.cluster.live.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({ getMonitoringDuty: vi.fn(), getSessionGateStates: vi.fn() }));
vi.mock('../db/index.js', () => db);
vi.mock('../services/researcherRedactionGate.service.js', () => ({
  researcherRedactionGateEnabled: vi.fn().mockResolvedValue(true),
}));

import {
  DUTY_ANNOUNCE_TIMEOUT_MS,
  announceDutyChange,
  clearDutyMembershipsForTest,
  clearFeedClusterSyncForTest,
  clearStaffFeedStateForTest,
  dutyKnownNoWithheldRoom,
  dutyKnownRoom,
  endDutyMemberships,
  feedPlanForSession,
  noWithheldRoom,
  setDutyTimingForTest,
  noteCrisisSignalForFeed,
  registerFeedClusterSync,
  setStaffFeedGateForTest,
  trackDutyMembership,
  contentRoom,
  type FeedClusterIo,
} from './staffFeedGate.js';

type Listener = (...args: unknown[]) => void;

function fakeIo(serverCount: number | (() => Promise<number>)) {
  const listeners = new Map<string, Listener>();
  const sent: Array<{ event: string; args: unknown[] }> = [];
  let onAnnounce: (ack: (err: unknown, replies?: unknown) => void) => void = (ack) => ack(null, ['applied']);
  const io = {
    on: (event: string, listener: Listener) => listeners.set(event, listener),
    serverSideEmit: (event: string, ...args: unknown[]) => {
      const ack = typeof args[args.length - 1] === 'function' ? (args.pop() as Parameters<typeof onAnnounce>[0]) : null;
      sent.push({ event, args });
      if (ack) onAnnounce(ack);
    },
    of: () => ({ adapter: { serverCount: typeof serverCount === 'function' ? serverCount : () => serverCount } }),
  };
  return {
    io: io as unknown as FeedClusterIo,
    listeners,
    sent,
    answerWith: (fn: typeof onAnnounce) => (onAnnounce = fn),
  };
}

function fakeSocket(id: string, userId: number) {
  const rooms = new Set<string>();
  return {
    id,
    userId,
    connected: true,
    rooms,
    join: (room: string) => rooms.add(room),
    leave: (room: string) => rooms.delete(room),
    emit: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearFeedClusterSyncForTest();
  clearDutyMembershipsForTest();
  clearStaffFeedStateForTest();
  setStaffFeedGateForTest(true);
  db.getMonitoringDuty.mockResolvedValue({
    onDuty: true,
    since: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
});

describe('announceDutyChange', () => {
  it('one server process: the local sockets are put where the duty says and nothing is sent', async () => {
    const { io, sent } = fakeIo(1);
    registerFeedClusterSync(io);
    const socket = fakeSocket('a', 7);
    db.getMonitoringDuty.mockResolvedValueOnce({ onDuty: false, since: null, expiresAt: null });
    trackDutyMembership(socket, 'admin-broadcast');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(socket.rooms.has(contentRoom('admin-broadcast'))).toBe(false);
    expect(await announceDutyChange(7)).toBe('single');
    expect(socket.rooms.has(contentRoom('admin-broadcast'))).toBe(true);
    expect(sent).toEqual([]);
  });

  it('no server registered (a unit test, a script): still applies locally', async () => {
    expect(await announceDutyChange(7)).toBe('single');
  });

  it('several processes: announced with a bounded wait, and resolved when every other process has answered', async () => {
    const { io, sent } = fakeIo(3);
    registerFeedClusterSync(io);
    expect(await announceDutyChange(7)).toBe('applied');
    expect(sent).toEqual([{ event: 'feed:duty-changed', args: [7] }]);
  });

  it('a process that never answers at all: given up on after DUTY_ANNOUNCE_TIMEOUT_MS', async () => {
    const { io, answerWith } = fakeIo(2);
    registerFeedClusterSync(io);
    answerWith(() => undefined);
    vi.useFakeTimers();
    try {
      const pending = announceDutyChange(7);
      await vi.advanceTimersByTimeAsync(DUTY_ANNOUNCE_TIMEOUT_MS + 10);
      expect(await pending).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a process that does not answer in time: the request is not held; it catches up at its re-check', async () => {
    const { io, answerWith } = fakeIo(2);
    registerFeedClusterSync(io);
    answerWith((ack) => ack(new Error('timeout reached: only 0 responses received out of 1')));
    expect(await announceDutyChange(7)).toBe('timeout');
  });

  it('an adapter that throws: logged, the local sockets are still applied, nothing is thrown', async () => {
    const { io } = fakeIo(() => Promise.reject(new Error('adapter closed')));
    registerFeedClusterSync(io);
    expect(await announceDutyChange(7)).toBe('failed');
  });
});

describe('what a process does with an announcement from another', () => {
  it("feed:duty-changed: re-reads that account's duty for its own sockets, then answers", async () => {
    const { io, listeners } = fakeIo(2);
    registerFeedClusterSync(io);
    db.getMonitoringDuty.mockResolvedValueOnce({ onDuty: false, since: null, expiresAt: null });
    const socket = fakeSocket('b', 7);
    const other = fakeSocket('c', 8);
    trackDutyMembership(socket, 'admin-broadcast');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(socket.rooms.has(contentRoom('admin-broadcast'))).toBe(false);
    db.getMonitoringDuty.mockClear();

    const answered = new Promise<string>((resolve) => listeners.get('feed:duty-changed')!(7, resolve));
    expect(await answered).toBe('applied');
    // In the content room when the answer goes out, and only this account was read.
    expect(socket.rooms.has(contentRoom('admin-broadcast'))).toBe(true);
    expect(other.rooms.size).toBe(0);
    expect(db.getMonitoringDuty.mock.calls.every(([userId]) => userId === 7)).toBe(true);
  });

  it('a malformed announcement is answered and ignored', async () => {
    const { io, listeners } = fakeIo(2);
    registerFeedClusterSync(io);
    const answered = new Promise<string>((resolve) => listeners.get('feed:duty-changed')!('7; drop', resolve));
    expect(await answered).toBe('ignored');
    expect(db.getMonitoringDuty).not.toHaveBeenCalled();
  });

  it('feed:crisis-signal: the next gated emit of that session reads its state again', async () => {
    const { io, listeners } = fakeIo(2);
    registerFeedClusterSync(io);
    db.getSessionGateStates.mockResolvedValue(
      new Map([['s1', { status: 'active', crisisFlagged: false, recentHighRisk: false }]]),
    );
    expect(await feedPlanForSession('s1', 100)).toBe('duty');
    expect(await feedPlanForSession('s1', 100)).toBe('duty');
    expect(db.getSessionGateStates).toHaveBeenCalledTimes(1); // the reading is reused
    db.getSessionGateStates.mockResolvedValue(
      new Map([['s1', { status: 'active', crisisFlagged: true, recentHighRisk: false }]]),
    );
    listeners.get('feed:crisis-signal')!('s1');
    expect(await feedPlanForSession('s1', 100)).toBe('open');
    expect(db.getSessionGateStates).toHaveBeenCalledTimes(2);
  });
});

/** The socket's rooms of the on-duty pair (C and X), not the "duty known" pair. */
const dutyRooms = (socket: { rooms: Set<string> }) =>
  [...socket.rooms]
    .filter((r) => r === contentRoom('admin-broadcast') || r === noWithheldRoom('admin-broadcast'))
    .sort();

describe('ending duty', () => {
  it('each process takes its OWN sockets out (X, then C a step later) and keeps them out until the end is announced as recorded', async () => {
    const { io, listeners, sent } = fakeIo(2);
    registerFeedClusterSync(io);
    setDutyTimingForTest({ roomStepMs: 10 });
    const mine = fakeSocket('m', 7);
    trackDutyMembership(mine, 'admin-broadcast');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(dutyRooms(mine)).toEqual([contentRoom('admin-broadcast'), noWithheldRoom('admin-broadcast')]);

    // The process that serves the request: asks the others, and does its own.
    expect(await endDutyMemberships(7)).toBe('applied');
    expect(sent).toEqual([{ event: 'feed:duty-ending', args: [7] }]);
    expect(dutyRooms(mine)).toEqual([]);

    // A process that is asked: the same for its own sockets, answered when both rooms are left.
    const theirs = fakeSocket('t', 7);
    trackDutyMembership(theirs, 'admin-broadcast');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(dutyRooms(theirs)).toHaveLength(2);
    const answered = new Promise<string>((resolve) => listeners.get('feed:duty-ending')!(7, resolve));
    expect(theirs.rooms.has(noWithheldRoom('admin-broadcast'))).toBe(false); // X at once
    expect(theirs.rooms.has(contentRoom('admin-broadcast'))).toBe(true); // C one step later
    expect(await answered).toBe('applied');
    expect(dutyRooms(theirs)).toEqual([]);

    // The duty read still says "on duty" (the end is not on record yet): a
    // re-check must not put either back.
    await trackDutyMembership(theirs, 'admin-broadcast').refresh();
    expect(dutyRooms(theirs)).toEqual([]);
    // "It is recorded" lifts that; the read decides again.
    db.getMonitoringDuty.mockResolvedValue({ onDuty: false, since: null, expiresAt: null });
    await new Promise<string>((resolve) => listeners.get('feed:duty-changed')!(7, resolve));
    expect(dutyRooms(theirs)).toEqual([]);
    // Ending duty says nothing about whether the duty is KNOWN: the socket
    // stays in the "duty known" pair (its duty was read), which only the
    // 'responder' plan uses.
    expect([...theirs.rooms].sort()).toEqual(
      [dutyKnownRoom('admin-broadcast'), dutyKnownNoWithheldRoom('admin-broadcast')].sort(),
    );
    setDutyTimingForTest();
  });
});

describe('noteCrisisSignalForFeed', () => {
  it('announces only when asked to, and never throws', () => {
    const { io, sent } = fakeIo(2);
    registerFeedClusterSync(io);
    noteCrisisSignalForFeed('s1');
    expect(sent).toEqual([]);
    noteCrisisSignalForFeed('s1', true);
    expect(sent).toEqual([{ event: 'feed:crisis-signal', args: ['s1'] }]);
    (io as unknown as { serverSideEmit: () => never }).serverSideEmit = () => {
      throw new Error('adapter closed');
    };
    expect(() => noteCrisisSignalForFeed('s1', true)).not.toThrow();
  });
});
