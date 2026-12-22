// Room membership of staff sockets per role and organization, and (with the
// real broadcast code on a room-tracking fake io) who actually receives which
// event (ai-therapist-498).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const logMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('./logger.js', () => ({ createLogger: () => logMock }));

const db = vi.hoisted(() => ({
  getTherapistIdsForClient: vi.fn(),
  getCaseworkerIdsForClient: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  getUserOrgScope: vi.fn(),
  getIrbStudyOrgId: vi.fn(),
}));
vi.mock('../db/index.js', () => db);

import {
  broadcastAdminEventForSession,
  broadcastSystemAlert,
  clearSessionUserCache,
  clearUserScopeCache,
  setBroadcastTimingForTest,
  type AdminBroadcastIo,
} from './adminBroadcast.js';
import { joinStaffRooms, type StaffSocket } from './staffSocketRooms.js';

const IRB_ORG = 1;
const PRACTICE_ORG = 5;

interface FakeSocket extends StaffSocket {
  rooms: Set<string>;
  received: Array<{ event: string; payload: unknown }>;
  sentTo: Array<{ room: string; event: string; payload: unknown }>;
}

function makeSocket(role: string | undefined, userId: number | undefined, username = `${role}-${userId}`): FakeSocket {
  const socket: FakeSocket = {
    id: `sock-${username}`,
    userId,
    username,
    userRole: role,
    connected: true,
    rooms: new Set(),
    received: [],
    sentTo: [],
    join: (room) => socket.rooms.add(room),
    leave: (room) => socket.rooms.delete(room),
    to: (room) => ({ emit: (event, payload) => socket.sentTo.push({ room, event, payload }) }),
  };
  return socket;
}

/** A fake io that delivers an emit to every socket currently in the room. */
function makeIo(sockets: FakeSocket[]): AdminBroadcastIo {
  return {
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => {
        for (const s of sockets) if (s.rooms.has(room)) s.received.push({ event, payload });
        return true;
      },
    }),
  } as unknown as AdminBroadcastIo;
}

const never = (): Promise<number | null> => Promise.reject(new Error('org lookup must not be needed'));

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
  db.getIrbStudyOrgId.mockResolvedValue(IRB_ORG);
  db.getTherapistIdsForClient.mockResolvedValue([]);
  db.getCaseworkerIdsForClient.mockResolvedValue([]);
});

describe('joinStaffRooms: room membership per role and organization', () => {
  it('an irb-study researcher ends in admin-broadcast only', async () => {
    const socket = makeSocket('researcher', 3);
    const state = await joinStaffRooms(socket, { resolveOrgId: async () => IRB_ORG });
    expect([...socket.rooms]).toEqual(['admin-broadcast']);
    expect(state.presenceRoom).toBe('admin-broadcast');
  });

  it("another organization's researcher ends in that organization's room and the other-orgs room, never admin-broadcast", async () => {
    const socket = makeSocket('researcher', 4);
    const state = await joinStaffRooms(socket, { resolveOrgId: async () => PRACTICE_ORG });
    expect([...socket.rooms].sort()).toEqual(['researchers:org:5', 'researchers:other-orgs']);
    expect(socket.rooms.has('admin-broadcast')).toBe(false);
    expect(state.presenceRoom).toBe('researchers:org:5');
  });

  it('a researcher sits in the unscoped room from the first instant, before the organization lookup answers', async () => {
    const socket = makeSocket('researcher', 3);
    let release: (orgId: number) => void = () => undefined;
    const pending = joinStaffRooms(socket, {
      resolveOrgId: () =>
        new Promise<number>((resolve) => {
          release = resolve;
        }),
    });
    expect([...socket.rooms]).toEqual(['researchers:unscoped']);
    release(IRB_ORG);
    await pending;
    expect([...socket.rooms]).toEqual(['admin-broadcast']);
  });

  it.each([
    ['the lookup throws', () => Promise.reject(new Error('db down'))],
    ['the session has no organization', () => Promise.resolve(null)],
  ])(
    'a researcher joins NO organization room when %s: unscoped only, and the lookup is retried',
    async (_l, resolve) => {
      const socket = makeSocket('researcher', 3);
      const scheduled: Array<{ fn: () => void; ms: number }> = [];
      const state = await joinStaffRooms(socket, {
        resolveOrgId: resolve as () => Promise<number | null>,
        retryDelaysMs: [1000, 5000],
        schedule: (fn, ms) => scheduled.push({ fn, ms }),
      });
      expect([...socket.rooms]).toEqual(['researchers:unscoped']);
      expect(state.presenceRoom).toBeNull();
      expect(scheduled.map((s) => s.ms)).toEqual([1000]);
      expect(logMock.error).toHaveBeenCalled();
    },
  );

  it('a retry that succeeds moves the researcher into their organization room; the last delay repeats until then', async () => {
    const socket = makeSocket('researcher', 3);
    const scheduled: Array<{ fn: () => void; ms: number }> = [];
    const resolveOrgId = vi
      .fn<() => Promise<number | null>>()
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue(PRACTICE_ORG);
    const state = await joinStaffRooms(socket, {
      resolveOrgId,
      retryDelaysMs: [1000, 5000],
      schedule: (fn, ms) => scheduled.push({ fn, ms }),
    });
    for (let i = 0; i < 3; i++) {
      expect([...socket.rooms]).toEqual(['researchers:unscoped']);
      scheduled[i].fn();
      await vi.waitFor(() => expect(resolveOrgId).toHaveBeenCalledTimes(i + 2));
      await Promise.resolve();
    }
    await vi.waitFor(() => expect(socket.rooms.has('researchers:org:5')).toBe(true));
    expect(scheduled.map((s) => s.ms)).toEqual([1000, 5000, 5000]);
    expect([...socket.rooms].sort()).toEqual(['researchers:org:5', 'researchers:other-orgs']);
    expect(state.presenceRoom).toBe('researchers:org:5');
  });

  it('stops retrying once the socket has disconnected', async () => {
    const socket = makeSocket('researcher', 3);
    const scheduled: Array<() => void> = [];
    const resolveOrgId = vi.fn<() => Promise<number | null>>().mockRejectedValue(new Error('db down'));
    await joinStaffRooms(socket, { resolveOrgId, retryDelaysMs: [1000], schedule: (fn) => scheduled.push(fn) });
    socket.connected = false;
    scheduled[0]();
    await Promise.resolve();
    expect(resolveOrgId).toHaveBeenCalledTimes(1);
    expect(scheduled).toHaveLength(1);
  });

  // Harness audit row 12 (ii): orgIdFor now refuses an account whose row is
  // gone. A socket of such an account used to sit in the unscoped room for
  // ever (every safety-critical event, minimal form), retrying a lookup that
  // could never succeed.
  it('a researcher whose ACCOUNT IS GONE leaves the unscoped room, is disconnected, and is not retried', async () => {
    const socket = makeSocket('researcher', 3);
    const disconnect = vi.fn();
    socket.disconnect = disconnect;
    const scheduled: Array<() => void> = [];
    const gone = Object.assign(new Error('Access denied'), { status: 403, code: 'account_not_found' });
    const resolveOrgId = vi.fn<() => Promise<number | null>>().mockRejectedValue(gone);
    await joinStaffRooms(socket, { resolveOrgId, retryDelaysMs: [1000], schedule: (fn) => scheduled.push(fn) });
    expect([...socket.rooms]).toEqual([]);
    expect(disconnect).toHaveBeenCalledWith(true);
    expect(scheduled).toEqual([]);
    expect(resolveOrgId).toHaveBeenCalledTimes(1);
    // And it receives nothing: not even a system alert.
    const io = makeIo([socket]);
    broadcastSystemAlert(io, 'system:health-degraded', { component: 'db' });
    expect(socket.received).toEqual([]);
  });

  it('any OTHER lookup failure still keeps the researcher unscoped and retrying (a failed read is not "account gone")', async () => {
    const socket = makeSocket('researcher', 3);
    const disconnect = vi.fn();
    socket.disconnect = disconnect;
    const scheduled: Array<() => void> = [];
    await joinStaffRooms(socket, {
      resolveOrgId: () => Promise.reject(new Error('db down')),
      retryDelaysMs: [1000],
      schedule: (fn) => scheduled.push(fn),
    });
    expect([...socket.rooms]).toEqual(['researchers:unscoped']);
    expect(disconnect).not.toHaveBeenCalled();
    expect(scheduled).toHaveLength(1);
  });

  it('a researcher whose organization is unknown because the irb-study organization cannot be read stays unscoped', async () => {
    db.getIrbStudyOrgId.mockResolvedValue(null);
    const socket = makeSocket('researcher', 3);
    await joinStaffRooms(socket, { resolveOrgId: async () => PRACTICE_ORG, retryDelaysMs: [] });
    expect([...socket.rooms]).toEqual(['researchers:unscoped']);
  });

  it('a therapist joins therapist:<id> only, whatever the organization lookup does', async () => {
    for (const resolveOrgId of [async () => IRB_ORG, async () => PRACTICE_ORG, never]) {
      const socket = makeSocket('therapist', 7);
      await joinStaffRooms(socket, { resolveOrgId });
      expect([...socket.rooms]).toEqual(['therapist:7']);
    }
  });

  it('a caseworker joins caseworker:<id> only (never a therapist or researcher room)', async () => {
    for (const resolveOrgId of [async () => IRB_ORG, never]) {
      const socket = makeSocket('caseworker', 21);
      await joinStaffRooms(socket, { resolveOrgId });
      expect([...socket.rooms]).toEqual(['caseworker:21']);
    }
  });

  it('a care-team socket with no numeric user id joins nothing', async () => {
    const socket = makeSocket('therapist', undefined);
    await joinStaffRooms(socket, { resolveOrgId: async () => IRB_ORG });
    expect([...socket.rooms]).toEqual([]);
  });

  it.each(['participant', 'demo', 'anonymous', undefined])('a %s socket joins no staff room', async (role) => {
    const socket = makeSocket(role, 50);
    const resolveOrgId = vi.fn(async () => IRB_ORG);
    const state = await joinStaffRooms(socket, { resolveOrgId });
    expect([...socket.rooms]).toEqual([]);
    expect(resolveOrgId).not.toHaveBeenCalled();
    expect(state.presenceRoom).toBeNull();
  });

  it('announces a join to the researchers of the SAME organization only', async () => {
    const practiceResearcher = makeSocket('researcher', 4, 'pr');
    await joinStaffRooms(practiceResearcher, { resolveOrgId: async () => PRACTICE_ORG });
    expect(practiceResearcher.sentTo).toEqual([
      { room: 'researchers:org:5', event: 'admin:joined', payload: { username: 'pr', role: 'researcher' } },
    ]);

    const practiceTherapist = makeSocket('therapist', 30, 'pt');
    await joinStaffRooms(practiceTherapist, { resolveOrgId: async () => PRACTICE_ORG });
    expect(practiceTherapist.sentTo.map((s) => s.room)).toEqual(['researchers:org:5']);

    const unresolved = makeSocket('researcher', 3);
    await joinStaffRooms(unresolved, { resolveOrgId: never, retryDelaysMs: [] });
    expect(unresolved.sentTo).toEqual([]);
  });
});

describe('who receives what: two organizations, the real broadcast code', () => {
  // irb-study: researcher R1, therapist T1 (client 42), caseworker C1 (client 42).
  // practice org 5: researcher R5, therapist T5 (client 77).
  // U: a researcher whose organization lookup is failing.
  const SESSIONS: Record<string, number | null> = { 'sess-irb': 42, 'sess-practice': 77, 'sess-anon': null };
  const ORG_OF: Record<number, number> = { 42: IRB_ORG, 77: PRACTICE_ORG };
  const THERAPISTS_OF: Record<number, number[]> = { 42: [7], 77: [30] };
  const CASEWORKERS_OF: Record<number, number[]> = { 42: [21], 77: [] };

  async function world() {
    const R1 = makeSocket('researcher', 3, 'R1');
    const R5 = makeSocket('researcher', 4, 'R5');
    const U = makeSocket('researcher', 6, 'U');
    const T1 = makeSocket('therapist', 7, 'T1');
    const T5 = makeSocket('therapist', 30, 'T5');
    const C1 = makeSocket('caseworker', 21, 'C1');
    const P = makeSocket('participant', 42, 'P');
    await joinStaffRooms(R1, { resolveOrgId: async () => IRB_ORG });
    await joinStaffRooms(R5, { resolveOrgId: async () => PRACTICE_ORG });
    await joinStaffRooms(U, { resolveOrgId: () => Promise.reject(new Error('db down')), retryDelaysMs: [] });
    await joinStaffRooms(T1, { resolveOrgId: async () => IRB_ORG });
    await joinStaffRooms(T5, { resolveOrgId: async () => PRACTICE_ORG });
    await joinStaffRooms(C1, { resolveOrgId: async () => IRB_ORG });
    await joinStaffRooms(P, { resolveOrgId: async () => IRB_ORG });
    const all = { R1, R5, U, T1, T5, C1, P };
    const io = makeIo(Object.values(all));
    const receivers = (event: string) =>
      Object.entries(all)
        .filter(([, s]) => s.received.some((r) => r.event === event))
        .map(([name]) => name);
    const copies = (event: string) =>
      Object.fromEntries(
        Object.entries(all).map(([name, s]) => [name, s.received.filter((r) => r.event === event).length]),
      );
    return { io, receivers, copies };
  }

  beforeEach(() => {
    db.getSessionAccessInfo.mockImplementation(async (sessionId: string) =>
      sessionId in SESSIONS ? { status: 'active', user_id: SESSIONS[sessionId], session_type: 'voice' } : null,
    );
    db.getUserOrgScope.mockImplementation(async (userId: number) =>
      userId in ORG_OF ? { organization_id: ORG_OF[userId], is_sandbox: false } : null,
    );
    db.getTherapistIdsForClient.mockImplementation(async (userId: number) => THERAPISTS_OF[userId] ?? []);
    db.getCaseworkerIdsForClient.mockImplementation(async (userId: number) => CASEWORKERS_OF[userId] ?? []);
  });

  it("a practice participant's tool arguments reach the practice researcher and therapist, and nobody in the irb-study org", async () => {
    const { io, receivers } = await world();
    await broadcastAdminEventForSession(io, 'sideband:tool-call', { arguments: '{"fact":"x"}' }, 'sess-practice');
    expect(receivers('sideband:tool-call')).toEqual(['R5', 'T5']);
  });

  it("an irb-study participant's tool arguments reach the irb-study researcher and therapist, and nobody in the practice org", async () => {
    const { io, receivers } = await world();
    await broadcastAdminEventForSession(io, 'sideband:tool-call', { arguments: '{"fact":"y"}' }, 'sess-irb');
    expect(receivers('sideband:tool-call')).toEqual(['R1', 'T1']);
  });

  it('a summary-tier event additionally reaches the participant caseworker, never another organization', async () => {
    const { io, receivers } = await world();
    await broadcastAdminEventForSession(io, 'session:ended', {}, 'sess-irb', 'summary');
    expect(receivers('session:ended')).toEqual(['R1', 'T1', 'C1']);
  });

  it('an anonymous session is IRB-study custody: the irb-study researcher only', async () => {
    const { io, receivers } = await world();
    await broadcastAdminEventForSession(io, 'sideband:transcript', {}, 'sess-anon');
    expect(receivers('sideband:transcript')).toEqual(['R1']);
  });

  it('a crisis alert with a known organization: that organization, its care team, and the unscoped researcher; not the other organization', async () => {
    const { io, receivers, copies } = await world();
    await broadcastAdminEventForSession(io, 'session:crisis-detected', {}, 'sess-practice');
    expect(receivers('session:crisis-detected')).toEqual(['R5', 'U', 'T5']);
    expect(copies('session:crisis-detected')).toMatchObject({ R5: 1, U: 1, T5: 1 });
  });

  it('an ordinary event for a session that cannot be resolved reaches no member of staff', async () => {
    const { io, receivers } = await world();
    await broadcastAdminEventForSession(io, 'sideband:tool-call', { arguments: 'secret' }, 'sess-unknown');
    db.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    await broadcastAdminEventForSession(io, 'sideband:tool-call', { arguments: 'secret' }, 'sess-irb-2');
    expect(receivers('sideband:tool-call')).toEqual([]);
  });

  it('a crisis alert for a session that cannot be resolved reaches every researcher exactly once, and no participant', async () => {
    const { io, receivers, copies } = await world();
    db.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    await broadcastAdminEventForSession(io, 'session:crisis-detected', {}, 'sess-practice');
    expect(receivers('session:crisis-detected')).toEqual(['R1', 'R5', 'U']);
    expect(copies('session:crisis-detected')).toMatchObject({ R1: 1, R5: 1, U: 1, P: 0 });
  });

  it('a crisis alert whose session lookup recovers on retry also reaches the entitled therapist', async () => {
    const { io, receivers, copies } = await world();
    db.getSessionAccessInfo
      .mockRejectedValueOnce(new Error('db blip'))
      .mockImplementation(async (sessionId: string) => ({
        status: 'active',
        user_id: SESSIONS[sessionId],
        session_type: 'voice',
      }));
    await broadcastAdminEventForSession(io, 'session:crisis-detected', {}, 'sess-practice');
    expect(receivers('session:crisis-detected')).toEqual(['R1', 'R5', 'U', 'T5']);
    // Every researcher got the minimal alert while the organization was
    // unknown; the owning organization (R5) then got the full event. The
    // unscoped researcher keeps the one minimal copy.
    expect(copies('session:crisis-detected')).toMatchObject({ R1: 1, R5: 2, U: 1, T5: 1, T1: 0 });
  });

  it('a system alert reaches every researcher exactly once, and no care-team or participant socket', async () => {
    const { io, receivers, copies } = await world();
    broadcastSystemAlert(io, 'system:on-call-paging-failed', { delivered: false });
    expect(receivers('system:on-call-paging-failed')).toEqual(['R1', 'R5', 'U']);
    expect(copies('system:on-call-paging-failed')).toMatchObject({ R1: 1, R5: 1, U: 1 });
  });
});

describe('nothing addresses the researcher room by name', () => {
  // A direct `io.to('admin-broadcast').emit(...)` skips the organization
  // routing (and, for a system alert, misses researchers outside the
  // irb-study room). Participant events go through broadcastAdminEvent,
  // system alerts through broadcastSystemAlert; only this module family may
  // name the room.
  const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const ROOM_OWNERS = new Set(['utils/researcherRooms.ts', 'utils/adminBroadcast.ts', 'utils/staffSocketRooms.ts']);

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(full);
      return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [full] : [];
    });
  }

  it("no server code outside the room modules names 'admin-broadcast' or its constant", () => {
    const offenders: string[] = [];
    let scanned = 0;
    for (const file of sourceFiles(serverDir)) {
      const rel = path.relative(serverDir, file).split(path.sep).join('/');
      if (ROOM_OWNERS.has(rel)) continue;
      scanned++;
      // Comment lines may name the room; code may not.
      const source = readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
        .join('\n');
      if (/\bADMIN_BROADCAST_ROOM\b/.test(source)) offenders.push(`${rel}: uses ADMIN_BROADCAST_ROOM`);
      if (/['"`]admin-broadcast['"`]/.test(source)) offenders.push(`${rel}: names 'admin-broadcast'`);
    }
    expect(offenders).toEqual([]);
    expect(scanned).toBeGreaterThan(100);
  });
});
