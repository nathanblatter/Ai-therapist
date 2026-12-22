// The same routing as staffSocketRooms.test.ts, on a REAL socket.io server and
// real clients over a loopback port: joinStaffRooms places real sockets, the
// real broadcast code emits through the real io, and each client records what
// actually arrives (ai-therapist-498). In-memory adapter, no database.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';

vi.mock('./logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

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
} from './adminBroadcast.js';
import { joinStaffRooms } from './staffSocketRooms.js';

const IRB_ORG = 1;
const PRACTICE_ORG = 5;

interface Staff {
  role: string;
  userId: number;
  /** null: the organization lookup fails for this account. */
  orgId: number | null;
}
const STAFF: Record<string, Staff> = {
  R1: { role: 'researcher', userId: 3, orgId: IRB_ORG },
  R5: { role: 'researcher', userId: 4, orgId: PRACTICE_ORG },
  U: { role: 'researcher', userId: 6, orgId: null },
  T1: { role: 'therapist', userId: 7, orgId: IRB_ORG },
  T5: { role: 'therapist', userId: 30, orgId: PRACTICE_ORG },
  C1: { role: 'caseworker', userId: 21, orgId: IRB_ORG },
  P: { role: 'participant', userId: 42, orgId: IRB_ORG },
};
const SESSIONS: Record<string, number | null> = { 'sess-irb': 42, 'sess-practice': 77, 'sess-anon': null };
const ORG_OF: Record<number, number> = { 42: IRB_ORG, 77: PRACTICE_ORG };
const THERAPISTS_OF: Record<number, number[]> = { 42: [7], 77: [30] };
const CASEWORKERS_OF: Record<number, number[]> = { 42: [21] };

let httpServer: HttpServer;
let io: Server;
const clients: Record<string, ClientSocket> = {};
const received: Record<string, string[]> = {};

/** Emit, then wait until a marker sent to every socket afterwards has arrived
 *  everywhere: by then anything emitted before it has been delivered too. */
async function settle(): Promise<void> {
  const marker = `marker:${Math.random().toString(36).slice(2)}`;
  const seen = Object.values(clients).map(
    (client) => new Promise<void>((resolve) => client.once(marker, () => resolve())),
  );
  io.emit(marker, null);
  await Promise.all(seen);
}
const receivers = (event: string) => Object.keys(STAFF).filter((name) => received[name].includes(event));
const copies = (event: string) =>
  Object.fromEntries(Object.keys(STAFF).map((name) => [name, received[name].filter((e) => e === event).length]));

beforeAll(async () => {
  db.getIrbStudyOrgId.mockResolvedValue(IRB_ORG);
  httpServer = createServer();
  io = new Server(httpServer);
  const placed: Array<Promise<unknown>> = [];
  io.on('connection', (socket) => {
    const who = STAFF[String(socket.handshake.auth.name)];
    Object.assign(socket, { userId: who.userId, userRole: who.role, username: String(socket.handshake.auth.name) });
    placed.push(
      joinStaffRooms(socket, {
        resolveOrgId: () => (who.orgId === null ? Promise.reject(new Error('db down')) : Promise.resolve(who.orgId)),
        retryDelaysMs: [],
      }),
    );
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;
  await Promise.all(
    Object.keys(STAFF).map(
      (name) =>
        new Promise<void>((resolve) => {
          const client = connect(`http://127.0.0.1:${port}`, { auth: { name }, transports: ['websocket'] });
          clients[name] = client;
          received[name] = [];
          client.onAny((event: string) => {
            if (!event.startsWith('marker:')) received[name].push(event);
          });
          client.on('connect', () => resolve());
        }),
    ),
  );
  await Promise.all(placed);
});

afterAll(async () => {
  for (const client of Object.values(clients)) client.close();
  await io.close();
});

beforeEach(() => {
  for (const name of Object.keys(received)) received[name] = [];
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
  db.getSessionAccessInfo.mockImplementation(async (sessionId: string) =>
    sessionId in SESSIONS ? { status: 'active', user_id: SESSIONS[sessionId], session_type: 'voice' } : null,
  );
  db.getUserOrgScope.mockImplementation(async (userId: number) =>
    userId in ORG_OF ? { organization_id: ORG_OF[userId], is_sandbox: false } : null,
  );
  db.getTherapistIdsForClient.mockImplementation(async (userId: number) => THERAPISTS_OF[userId] ?? []);
  db.getCaseworkerIdsForClient.mockImplementation(async (userId: number) => CASEWORKERS_OF[userId] ?? []);
});

describe('real sockets: who receives a live event', () => {
  it('server-side room membership per role and organization', () => {
    const roomsOf = (name: string) => {
      const socket = [...io.sockets.sockets.values()].find((s) => s.handshake.auth.name === name)!;
      return [...socket.rooms].filter((room) => room !== socket.id).sort();
    };
    expect(roomsOf('R1')).toEqual(['admin-broadcast']);
    expect(roomsOf('R5')).toEqual(['researchers:org:5', 'researchers:other-orgs']);
    expect(roomsOf('U')).toEqual(['researchers:unscoped']);
    expect(roomsOf('T1')).toEqual(['therapist:7']);
    expect(roomsOf('T5')).toEqual(['therapist:30']);
    expect(roomsOf('C1')).toEqual(['caseworker:21']);
    expect(roomsOf('P')).toEqual([]);
  });

  it('tool arguments of a practice participant arrive at the practice researcher and therapist only', async () => {
    await broadcastAdminEventForSession(io, 'sideband:tool-call', { arguments: '{"fact":"x"}' }, 'sess-practice');
    await settle();
    expect(receivers('sideband:tool-call')).toEqual(['R5', 'T5']);
  });

  it('tool arguments of an irb-study participant arrive at the irb-study researcher and therapist only', async () => {
    await broadcastAdminEventForSession(io, 'sideband:tool-call', { arguments: '{"fact":"y"}' }, 'sess-irb');
    await broadcastAdminEventForSession(io, 'session:notable-moment', { reason: 'r' }, 'sess-irb');
    await settle();
    expect(receivers('sideband:tool-call')).toEqual(['R1', 'T1']);
    expect(receivers('session:notable-moment')).toEqual(['R1', 'T1']);
  });

  it('an anonymous session arrives at the irb-study researcher only; a summary event also at the caseworker', async () => {
    await broadcastAdminEventForSession(io, 'sideband:transcript', {}, 'sess-anon');
    await broadcastAdminEventForSession(io, 'session:ended', {}, 'sess-irb', 'summary');
    await settle();
    expect(receivers('sideband:transcript')).toEqual(['R1']);
    expect(receivers('session:ended')).toEqual(['R1', 'T1', 'C1']);
  });

  it('an ordinary event of an unresolvable session arrives nowhere', async () => {
    db.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    await broadcastAdminEventForSession(io, 'sideband:tool-call', { arguments: 'secret' }, 'sess-practice');
    await settle();
    expect(receivers('sideband:tool-call')).toEqual([]);
  });

  it('a crisis alert of an unresolvable session arrives at every researcher exactly once, and at no one else', async () => {
    db.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    await broadcastAdminEventForSession(io, 'session:crisis-detected', { severity: 'high' }, 'sess-practice');
    await settle();
    expect(copies('session:crisis-detected')).toEqual({ R1: 1, R5: 1, U: 1, T1: 0, T5: 0, C1: 0, P: 0 });
  });

  it('a crisis alert with a known organization: that organization and its care team, plus the unscoped researcher', async () => {
    await broadcastAdminEventForSession(io, 'session:crisis-detected', { severity: 'high' }, 'sess-practice');
    await settle();
    expect(copies('session:crisis-detected')).toEqual({ R1: 0, R5: 1, U: 1, T1: 0, T5: 1, C1: 0, P: 0 });
  });

  it('a system alert arrives at every researcher exactly once', async () => {
    broadcastSystemAlert(io, 'system:on-call-paging-failed', { delivered: false });
    await settle();
    expect(copies('system:on-call-paging-failed')).toEqual({ R1: 1, R5: 1, U: 1, T1: 0, T5: 0, C1: 0, P: 0 });
  });
});
