// The connection handlers on a REAL socket.io server with real clients over a
// loopback port. The express session is a stand-in keyed by a handshake
// header; the database, the access rule and the voice sideband are mocked.
// These handlers had no tests while they lived inline in src/server/index.ts.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import { Server } from 'socket.io';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';

const m = vi.hoisted(() => ({
  getSessionAccessInfo: vi.fn(),
  getSidebandConnectionsByIds: vi.fn(),
  insertMessagesBatch: vi.fn(),
  getCaseloadClientIds: vi.fn(),
  // The researcher redaction gate's reads (harness PRD R3).
  getSystemConfigByKey: vi.fn(),
  getMonitoringDuty: vi.fn(),
  getSessionGateStates: vi.fn(),
  logDataAccess: vi.fn(),
  canAdminAccessSessionLive: vi.fn(),
  orgIdFor: vi.fn(),
  joinStaffRooms: vi.fn(),
  noteParticipantJoined: vi.fn(),
  replayVideoGrantBlock: vi.fn(),
  noteSessionActivity: vi.fn(),
  scheduleAbandonCheck: vi.fn(),
  getActiveConnections: vi.fn(),
  getDelegationMode: vi.fn(),
  tryInject: vi.fn(),
}));

vi.mock('../utils/logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../db/index.js', () => ({
  getSessionAccessInfo: m.getSessionAccessInfo,
  getSidebandConnectionsByIds: m.getSidebandConnectionsByIds,
  insertMessagesBatch: m.insertMessagesBatch,
  getCaseloadClientIds: m.getCaseloadClientIds,
  getSystemConfigByKey: m.getSystemConfigByKey,
  getMonitoringDuty: m.getMonitoringDuty,
  getSessionGateStates: m.getSessionGateStates,
  logDataAccess: m.logDataAccess,
  recordMonitoringDuty: vi.fn(),
  MONITORING_DUTY_START: 'monitoring_duty_start',
  MONITORING_DUTY_END: 'monitoring_duty_end',
}));
vi.mock('../middleware/caseload.js', () => ({ canAdminAccessSessionLive: m.canAdminAccessSessionLive }));
vi.mock('../middleware/org.js', () => ({ orgIdFor: m.orgIdFor }));
vi.mock('../utils/staffSocketRooms.js', () => ({ joinStaffRooms: m.joinStaffRooms }));
vi.mock('../services/crisisResources.js', () => ({ noteParticipantJoined: m.noteParticipantJoined }));
vi.mock('../services/videoPrototype.service.js', () => ({ replayVideoGrantBlock: m.replayVideoGrantBlock }));
vi.mock('../services/sessionLifecycle.service.js', () => ({
  noteSessionActivity: m.noteSessionActivity,
  scheduleAbandonCheck: m.scheduleAbandonCheck,
}));
vi.mock('../services/sidebandManager.service.js', () => ({
  sidebandManager: {
    getActiveConnections: m.getActiveConnections,
    getDelegationMode: m.getDelegationMode,
    tryInject: m.tryInject,
  },
}));

import { registerSocketHandlers } from './socketHandlers.js';

interface FakeSession {
  userId?: number;
  username?: string;
  userRole?: string;
  ownedSessions?: string[];
}
const ACCOUNTS: Record<string, FakeSession> = {
  anon: { ownedSessions: ['sess-own'] },
  participant: { userId: 42, username: 'pat', userRole: 'participant' },
  researcher: { userId: 3, username: 'rae', userRole: 'researcher' },
  therapist: { userId: 7, username: 'tom', userRole: 'therapist' },
  caseworker: { userId: 21, username: 'cas', userRole: 'caseworker' },
};
const PRESENCE_ROOM = 'admin-broadcast';

let httpServer: HttpServer;
let io: Server;
let port: number;
let sessionFails = false;
const open: ClientSocket[] = [];

/** Stand-in for express-session: the handshake header names the account. */
const fakeSessionMiddleware: RequestHandler = (req, _res, next) => {
  if (sessionFails) return next(new Error('store down'));
  const account = ACCOUNTS[String(req.headers['x-test-account'])];
  (req as unknown as { session: FakeSession }).session = { ...account };
  next();
};

function client(account: string): Promise<ClientSocket> {
  return new Promise((resolve, reject) => {
    const socket = connect(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      extraHeaders: { 'x-test-account': account },
      reconnection: false,
    });
    open.push(socket);
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

/** The server-side socket for a connected client. */
const serverSocket = (c: ClientSocket) => io.sockets.sockets.get(c.id!)!;
const roomsOf = (c: ClientSocket) => [...serverSocket(c).rooms].filter((room) => room !== c.id).sort();

/** Resolves once the server has handled everything this client sent so far:
 *  socket.io handles one client's packets in order, and `session:leave` of a
 *  room nobody is in changes nothing. Async handlers get a few extra turns. */
async function flush(c: ClientSocket): Promise<void> {
  await new Promise<void>((resolve) => {
    serverSocket(c).once('test:flush', () => resolve());
    c.emit('test:flush');
  });
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

function collect(c: ClientSocket, event: string): unknown[] {
  const seen: unknown[] = [];
  c.on(event, (payload: unknown) => seen.push(payload));
  return seen;
}

beforeAll(async () => {
  httpServer = createServer();
  io = new Server(httpServer);
  registerSocketHandlers(io, fakeSessionMiddleware);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  port = (httpServer.address() as AddressInfo).port;
});

afterAll(async () => {
  await io.close();
});

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  sessionFails = false;
  m.joinStaffRooms.mockImplementation(async (socket: { join: (room: string) => void }) => {
    socket.join(PRESENCE_ROOM);
    return { presenceRoom: PRESENCE_ROOM };
  });
  m.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 42, owner_organization_id: 1 });
  m.orgIdFor.mockResolvedValue(1);
  m.canAdminAccessSessionLive.mockResolvedValue(true);
  m.insertMessagesBatch.mockResolvedValue(undefined);
  m.tryInject.mockResolvedValue(false);
  m.getActiveConnections.mockReturnValue(['sess-a', 'sess-b']);
  m.getDelegationMode.mockReturnValue('backend');
  m.getCaseloadClientIds.mockResolvedValue([]);
});

afterEach(() => {
  for (const socket of open.splice(0)) socket.close();
});

describe('handshake', () => {
  it('a signed-in socket joins its own user room; an anonymous one joins none', async () => {
    const participant = await client('participant');
    const anon = await client('anon');
    expect(roomsOf(participant)).toEqual(['user:42']);
    expect(roomsOf(anon)).toEqual([]);
    expect(m.joinStaffRooms).not.toHaveBeenCalled();
  });

  it('a staff socket is placed by joinStaffRooms', async () => {
    const researcher = await client('researcher');
    await flush(researcher);
    expect(m.joinStaffRooms).toHaveBeenCalledTimes(1);
    expect(roomsOf(researcher)).toEqual([PRESENCE_ROOM, 'user:3']);
  });

  it('a session store failure refuses the connection', async () => {
    sessionFails = true;
    await expect(client('participant')).rejects.toThrow('Session error');
  });
});

describe('session:join', () => {
  it('a participant joins a session listed in their cookie, without a database read', async () => {
    const anon = await client('anon');
    anon.emit('session:join', { sessionId: 'sess-own' });
    await flush(anon);

    expect(roomsOf(anon)).toEqual(['session:sess-own']);
    expect(m.getSessionAccessInfo).not.toHaveBeenCalled();
    expect(m.noteSessionActivity).toHaveBeenCalledExactlyOnceWith('sess-own');
    expect(m.noteParticipantJoined).toHaveBeenCalledTimes(1);
    expect(m.noteParticipantJoined.mock.calls[0][0]).toBe('sess-own');
    // Video prototype: a (re)joining participant socket is told again when
    // the call is closed to camera grants.
    expect(m.replayVideoGrantBlock).toHaveBeenCalledTimes(1);
    expect(m.replayVideoGrantBlock.mock.calls[0][0]).toBe('sess-own');
    expect(typeof m.replayVideoGrantBlock.mock.calls[0][1]).toBe('function');
  });

  it("a participant is refused someone else's session", async () => {
    m.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 99 });
    const anon = await client('anon');
    const participant = await client('participant');
    anon.emit('session:join', { sessionId: 'sess-other' });
    participant.emit('session:join', { sessionId: 'sess-other' });
    await flush(anon);
    await flush(participant);

    expect(roomsOf(anon)).toEqual([]);
    expect(roomsOf(participant)).toEqual(['user:42']);
    expect(m.noteSessionActivity).not.toHaveBeenCalled();
  });

  it('a signed-in participant whose cookie lost the list joins by account ownership', async () => {
    const participant = await client('participant');
    participant.emit('session:join', { sessionId: 'sess-mine' });
    await flush(participant);
    expect(roomsOf(participant)).toEqual(['session:sess-mine', 'user:42']);
  });

  it('a failed ownership lookup is a refusal', async () => {
    m.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    const participant = await client('participant');
    participant.emit('session:join', { sessionId: 'sess-mine' });
    await flush(participant);
    expect(roomsOf(participant)).toEqual(['user:42']);
  });

  it('a missing or non-string session id is ignored', async () => {
    const anon = await client('anon');
    anon.emit('session:join', {});
    anon.emit('session:join', { sessionId: 7 });
    await flush(anon);
    expect(roomsOf(anon)).toEqual([]);
  });

  it('staff join only when the live-access rule allows it, and are not counted as participant activity', async () => {
    const therapist = await client('therapist');
    therapist.emit('session:join', { sessionId: 'sess-a' });
    await flush(therapist);

    expect(roomsOf(therapist)).toContain('session:sess-a');
    expect(m.canAdminAccessSessionLive).toHaveBeenCalledExactlyOnceWith('therapist', 7, 42, 1, 1);
    expect(m.noteSessionActivity).not.toHaveBeenCalled();
    expect(m.noteParticipantJoined).not.toHaveBeenCalled();
    expect(m.replayVideoGrantBlock).not.toHaveBeenCalled();
  });

  it('staff are refused when the rule says no, the session is unknown, or the check fails', async () => {
    const researcher = await client('researcher');

    m.canAdminAccessSessionLive.mockResolvedValueOnce(false);
    researcher.emit('session:join', { sessionId: 'sess-denied' });
    await flush(researcher);

    m.getSessionAccessInfo.mockResolvedValueOnce(null);
    researcher.emit('session:join', { sessionId: 'sess-unknown' });
    await flush(researcher);

    m.orgIdFor.mockRejectedValueOnce(new Error('org lookup failed'));
    researcher.emit('session:join', { sessionId: 'sess-error' });
    await flush(researcher);

    expect(roomsOf(researcher)).toEqual([PRESENCE_ROOM, 'user:3']);
  });

  it('session:leave leaves the room', async () => {
    const anon = await client('anon');
    anon.emit('session:join', { sessionId: 'sess-own' });
    anon.emit('session:leave', { sessionId: 'sess-own' });
    await flush(anon);
    expect(roomsOf(anon)).toEqual([]);
  });
});

// Researcher redaction gate (harness PRD R3): the session room carries live
// unredacted transcripts. Switch off (every test above): a researcher joins
// as before. Switch on: only for a crisis-flagged session, or an active one
// while on declared safety-monitoring duty.
describe('session:join under the researcher redaction gate', () => {
  const GATE_ON = { config_value: { enabled: true } };
  const state = (status: string, crisisFlagged: boolean, recentHighRisk = false) =>
    new Map([['sess-a', { status, crisisFlagged, recentHighRisk }]]);
  const audited = () => m.logDataAccess.mock.calls.map((c) => c[0]);
  const OFF_DUTY = { onDuty: false, since: null, expiresAt: null };
  const ON_DUTY = { onDuty: true, since: 'a', expiresAt: 'b' };

  async function join(account: string) {
    const c = await client(account);
    const denied = collect(c, 'session:join-denied');
    c.emit('session:join', { sessionId: 'sess-a' });
    await flush(c);
    return { joined: roomsOf(c).includes('session:sess-a'), denied };
  }

  it('switch off: a researcher joins an active session with no duty, and nothing about duty is read', async () => {
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: false } });
    const { joined, denied } = await join('researcher');
    expect(joined).toBe(true);
    expect(denied).toEqual([]);
    expect(m.getMonitoringDuty).not.toHaveBeenCalled();
    expect(m.getSessionGateStates).not.toHaveBeenCalled();
    // And nothing is written: with the switch off the join is what it was.
    expect(m.logDataAccess).not.toHaveBeenCalled();
  });

  it('a switch that cannot be read is off', async () => {
    m.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    expect((await join('researcher')).joined).toBe(true);
  });

  it('switch on, active session, not on duty: refused, and told why', async () => {
    m.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    m.getMonitoringDuty.mockResolvedValue(OFF_DUTY);
    m.getSessionGateStates.mockResolvedValue(state('active', false));
    const { joined, denied } = await join('researcher');
    expect(joined).toBe(false);
    expect(denied).toEqual([{ sessionId: 'sess-a', reason: 'monitoring_duty_required' }]);
    expect(m.getMonitoringDuty).toHaveBeenCalledWith(3);
    expect(m.logDataAccess).not.toHaveBeenCalled();
  });

  it('switch on, active session, on declared duty: joins, and the join is in the audit for that session', async () => {
    m.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    m.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    m.getSessionGateStates.mockResolvedValue(state('active', false));
    expect((await join('researcher')).joined).toBe(true);
    expect(audited()).toEqual([
      {
        accessedBy: 3,
        role: 'researcher',
        action: 'live_monitor_join',
        sessionId: 'sess-a',
        detail: { gate: 'on_duty' },
      },
    ]);
  });

  it('responder exception: a crisis-flagged session is joined without duty, audited as a crisis response', async () => {
    m.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    m.getMonitoringDuty.mockResolvedValue(OFF_DUTY);
    m.getSessionGateStates.mockResolvedValue(state('active', true));
    expect((await join('researcher')).joined).toBe(true);
    expect(audited().map((a) => a.detail)).toEqual([{ gate: 'crisis_response' }]);
  });

  // S1: the page can arrive before the flag row does.
  it('an active session with a high risk score in the last minutes is joined without the flag and without duty', async () => {
    m.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    m.getMonitoringDuty.mockResolvedValue(OFF_DUTY);
    m.getSessionGateStates.mockResolvedValue(state('active', false, true));
    const { joined, denied } = await join('researcher');
    expect(joined).toBe(true);
    expect(denied).toEqual([]);
    expect(audited().map((a) => a.detail)).toEqual([{ gate: 'recent_high_risk' }]);
  });

  it('a failed duty read refuses an unflagged session and still admits a flagged one', async () => {
    m.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    m.getMonitoringDuty.mockRejectedValue(new Error('db down'));
    m.getSessionGateStates.mockResolvedValue(state('active', false));
    expect((await join('researcher')).joined).toBe(false);
    m.getSessionGateStates.mockResolvedValue(state('active', true));
    expect((await join('researcher')).joined).toBe(true);
  });

  // S3: the access check has just said the session is ACTIVE; whether it is
  // in crisis cannot be read. A responder is served, and the audit says why.
  it('an active session whose crisis state cannot be read is joined, audited as state unknown', async () => {
    m.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    m.getMonitoringDuty.mockResolvedValue(OFF_DUTY);
    m.getSessionGateStates.mockRejectedValue(new Error('db down'));
    expect((await join('researcher')).joined).toBe(true);
    expect(audited().map((a) => a.detail)).toEqual([{ gate: 'state_unknown' }]);
  });

  it('an ended session whose crisis state cannot be read is a refusal', async () => {
    m.getSessionAccessInfo.mockResolvedValue({ status: 'ended', user_id: 42, owner_organization_id: 1 });
    m.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    m.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    m.getSessionGateStates.mockRejectedValue(new Error('db down'));
    expect((await join('researcher')).joined).toBe(false);
    expect(m.logDataAccess).not.toHaveBeenCalled();
  });

  it('a therapist is never subject to it', async () => {
    m.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    const { joined, denied } = await join('therapist');
    expect(joined).toBe(true);
    expect(denied).toEqual([]);
    expect(m.getMonitoringDuty).not.toHaveBeenCalled();
  });

  it('the caseload and organization rule still comes first', async () => {
    m.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    m.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    m.getSessionGateStates.mockResolvedValue(state('active', true));
    m.canAdminAccessSessionLive.mockResolvedValue(false);
    const { joined, denied } = await join('researcher');
    expect(joined).toBe(false);
    expect(denied).toEqual([]); // silent, as before: existence is not confirmed
  });

  it('a participant joining their own session is untouched', async () => {
    m.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    const anon = await client('anon');
    anon.emit('session:join', { sessionId: 'sess-own' });
    await flush(anon);
    expect(roomsOf(anon)).toEqual(['session:sess-own']);
  });
});

describe('admin:sendMessage', () => {
  async function participantInSession(): Promise<{ participant: ClientSocket; got: unknown[] }> {
    const participant = await client('anon');
    participant.emit('session:join', { sessionId: 'sess-own' });
    await flush(participant);
    return { participant, got: collect(participant, 'admin:message') };
  }

  it('a participant cannot send one', async () => {
    const { participant, got } = await participantInSession();
    const other = await client('participant');
    other.emit('admin:sendMessage', { sessionId: 'sess-own', message: 'hi', messageType: 'visible' });
    await flush(other);
    await flush(participant);

    expect(got).toEqual([]);
    expect(m.insertMessagesBatch).not.toHaveBeenCalled();
    expect(m.tryInject).not.toHaveBeenCalled();
  });

  it('staff without live access to the session cannot send one', async () => {
    m.canAdminAccessSessionLive.mockResolvedValue(false);
    const { participant, got } = await participantInSession();
    const caseworker = await client('caseworker');
    caseworker.emit('admin:sendMessage', { sessionId: 'sess-own', message: 'hi', messageType: 'invisible' });
    await flush(caseworker);
    await flush(participant);

    expect(got).toEqual([]);
    expect(m.insertMessagesBatch).not.toHaveBeenCalled();
    expect(m.tryInject).not.toHaveBeenCalled();
  });

  it('a visible message reaches the participant screen and is stored', async () => {
    const { participant, got } = await participantInSession();
    const therapist = await client('therapist');
    therapist.emit('admin:sendMessage', { sessionId: 'sess-own', message: 'hello', messageType: 'visible' });
    await flush(therapist);
    await flush(participant);

    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      sessionId: 'sess-own',
      message: 'hello',
      messageType: 'visible',
      senderName: 'tom',
    });
    expect(m.tryInject).not.toHaveBeenCalled();
    const [rows] = m.insertMessagesBatch.mock.calls[0];
    expect(rows[0]).toMatchObject({
      session_id: 'sess-own',
      role: 'system',
      message_type: 'admin_visible',
      content: 'hello',
      metadata: { admin_username: 'tom', delivered_via: 'client-relay' },
    });
  });

  it('an invisible steer the sideband delivered is not relayed through the browser as well', async () => {
    m.tryInject.mockResolvedValue(true);
    const { participant, got } = await participantInSession();
    const therapist = await client('therapist');
    therapist.emit('admin:sendMessage', { sessionId: 'sess-own', message: 'slow down', messageType: 'invisible' });
    await flush(therapist);
    await flush(participant);

    expect(m.tryInject).toHaveBeenCalledExactlyOnceWith('sess-own', 'system', 'slow down', true);
    expect(got).toEqual([]);
    expect(m.insertMessagesBatch.mock.calls[0][0][0].metadata.delivered_via).toBe('sideband');
  });

  it('an invisible steer falls back to the browser relay when the sideband cannot deliver or throws', async () => {
    const { participant, got } = await participantInSession();
    const therapist = await client('therapist');

    therapist.emit('admin:sendMessage', { sessionId: 'sess-own', message: 'one', messageType: 'invisible' });
    await flush(therapist);
    m.tryInject.mockRejectedValueOnce(new Error('ws closed'));
    therapist.emit('admin:sendMessage', { sessionId: 'sess-own', message: 'two', messageType: 'invisible' });
    await flush(therapist);
    await flush(participant);

    expect(got).toHaveLength(2);
    expect(m.insertMessagesBatch.mock.calls.map(([rows]) => rows[0].metadata.delivered_via)).toEqual([
      'client-relay',
      'client-relay',
    ]);
  });
});

describe('admin:get-sideband-connections', () => {
  const ROWS = [
    {
      session_id: 'sess-a',
      openai_call_id: 'call-a',
      sideband_connected_at: 't1',
      sideband_connected: true,
      user_id: 42,
    },
    {
      session_id: 'sess-b',
      openai_call_id: 'call-b',
      sideband_connected_at: 't2',
      sideband_connected: false,
      user_id: 77,
    },
  ];
  beforeEach(() => m.getSidebandConnectionsByIds.mockResolvedValue(ROWS));

  it('a participant and a caseworker get no answer', async () => {
    const participant = await client('participant');
    const caseworker = await client('caseworker');
    const got = [collect(participant, 'admin:sideband-connections'), collect(caseworker, 'admin:sideband-connections')];
    participant.emit('admin:get-sideband-connections');
    caseworker.emit('admin:get-sideband-connections');
    await flush(participant);
    await flush(caseworker);

    expect(got).toEqual([[], []]);
    expect(m.getSidebandConnectionsByIds).not.toHaveBeenCalled();
  });

  it("a researcher's list is read for their own organization", async () => {
    m.orgIdFor.mockResolvedValue(5);
    const researcher = await client('researcher');
    const got = collect(researcher, 'admin:sideband-connections');
    researcher.emit('admin:get-sideband-connections');
    await flush(researcher);

    expect(m.getSidebandConnectionsByIds).toHaveBeenCalledExactlyOnceWith(['sess-a', 'sess-b'], 5);
    expect(got).toEqual([
      [
        { sessionId: 'sess-a', callId: 'call-a', connectedAt: 't1', status: 'connected', delegationMode: 'backend' },
        { sessionId: 'sess-b', callId: 'call-b', connectedAt: 't2', status: 'disconnected', delegationMode: 'backend' },
      ],
    ]);
  });

  it('a therapist sees only sessions of clients on their caseload', async () => {
    m.getCaseloadClientIds.mockResolvedValue([42]);
    const therapist = await client('therapist');
    const got = collect(therapist, 'admin:sideband-connections');
    therapist.emit('admin:get-sideband-connections');
    await flush(therapist);

    expect(m.getSidebandConnectionsByIds).toHaveBeenCalledExactlyOnceWith(['sess-a', 'sess-b'], null);
    expect(got).toHaveLength(1);
    expect((got[0] as Array<{ sessionId: string }>).map((c) => c.sessionId)).toEqual(['sess-a']);
  });

  it('a failed organization lookup answers with an empty list, never every organization', async () => {
    m.orgIdFor.mockRejectedValue(new Error('org lookup failed'));
    const researcher = await client('researcher');
    const got = collect(researcher, 'admin:sideband-connections');
    researcher.emit('admin:get-sideband-connections');
    await flush(researcher);

    expect(got).toEqual([[]]);
    expect(m.getSidebandConnectionsByIds).not.toHaveBeenCalled();
  });
});

describe('disconnect', () => {
  const gone = (c: ClientSocket) =>
    new Promise<void>((resolve) => {
      serverSocket(c).once('disconnect', () => setImmediate(resolve));
      c.close();
    });

  it('a participant leaving schedules an abandon check for each session they were in', async () => {
    const anon = await client('anon');
    anon.emit('session:join', { sessionId: 'sess-own' });
    await flush(anon);
    await gone(anon);
    expect(m.scheduleAbandonCheck).toHaveBeenCalledExactlyOnceWith('sess-own');
  });

  it('staff leaving schedules none, and tells their presence room', async () => {
    const watcher = await client('researcher');
    const therapist = await client('therapist');
    therapist.emit('session:join', { sessionId: 'sess-a' });
    await flush(therapist);
    await flush(watcher);
    const left = new Promise((resolve) => watcher.once('admin:left', resolve));
    await gone(therapist);

    expect(await left).toEqual({ username: 'tom' });
    expect(m.scheduleAbandonCheck).not.toHaveBeenCalled();
  });
});
