// The researcher redaction gate on the staff live feed (harness audit rows 12
// and 14), on a REAL socket.io server with real clients over a loopback port:
// joinStaffRooms places the sockets, DutyMembership moves them in and out of
// the duty rooms, the real broadcast code emits through the real io, and each
// client records exactly what arrives. In-memory adapter; the database is a
// mock of the barrel.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server, type Socket as ServerSocket } from 'socket.io';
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
  getMonitoringDuty: vi.fn(),
  getSessionGateStates: vi.fn(),
  getSystemConfigByKey: vi.fn(),
  recordMonitoringDuty: vi.fn(),
  MONITORING_DUTY_START: 'monitoring_duty_start',
  MONITORING_DUTY_END: 'monitoring_duty_end',
}));
vi.mock('../db/index.js', () => db);

import {
  broadcastAdminEvent,
  broadcastAdminEventForSession,
  clearSessionUserCache,
  clearUserScopeCache,
  isSafetyCriticalEvent,
  setBroadcastTimingForTest,
} from './adminBroadcast.js';
import { joinStaffRooms } from './staffSocketRooms.js';
import { ORG_UNKNOWN_SAFE_KEYS, STAFF_EVENT_CLASSES, gateAltersPayload } from './staffEventClasses.js';
import {
  DUTY_READING_MAX_AGE_MS,
  clearStaffFeedStateForTest,
  contentRoom,
  announceDutyChange,
  dutyKnownNoWithheldRoom,
  dutyKnownRoom,
  endDutyMemberships,
  noWithheldRoom,
  refreshDutyMemberships,
  setDutyTimingForTest,
  setStaffFeedGateForTest,
  trackDutyMembership,
} from './staffFeedGate.js';
import { _resetGateStateOutageForTests } from '../services/gateStateOutage.js';
import { _holdIntegrityEventsInTests, _resetHeldIntegrityEventsForTests } from '../services/heldIntegrityEvents.js';
import type { IntegrityEventInput } from '../db/sessionIntegrity.queries.js';

const IRB_ORG = 1;
const PRACTICE_ORG = 5;
const STEP_MS = 25;
const MARGIN_MS = 60;

interface Staff {
  role: string;
  userId: number;
  orgId: number | null;
}
const STAFF: Record<string, Staff> = {
  RON: { role: 'researcher', userId: 3, orgId: IRB_ORG }, // on duty in most tests
  ROFF: { role: 'researcher', userId: 8, orgId: IRB_ORG }, // never on duty unless a test says so
  R5: { role: 'researcher', userId: 4, orgId: PRACTICE_ORG },
  U: { role: 'researcher', userId: 6, orgId: null },
  T1: { role: 'therapist', userId: 7, orgId: IRB_ORG },
  C1: { role: 'caseworker', userId: 21, orgId: IRB_ORG },
};
const SESSION = 'sess-irb';
const OWNER = 42;

let httpServer: HttpServer;
let io: Server;
const clients: Record<string, ClientSocket> = {};
const serverSockets: Record<string, ServerSocket> = {};
const received: Record<string, Array<{ event: string; payload: Record<string, unknown> }>> = {};

/** userId -> lapse time (ms), or absent when not on duty. */
const duty = new Map<number, number>();
let sessionState: { status: string; crisisFlagged: boolean; recentHighRisk: boolean } | 'throw' | null;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function settle(): Promise<void> {
  const marker = `marker:${Math.random().toString(36).slice(2)}`;
  const seen = Object.values(clients).map(
    (client) => new Promise<void>((resolve) => client.once(marker, () => resolve())),
  );
  io.emit(marker, null);
  await Promise.all(seen);
}
/** A periodic re-check of one account's sockets (what the 15 s timer runs):
 *  unlike refreshDutyMemberships it does not lift the block of an ending. */
async function serverMembershipRefresh(userId: number): Promise<void> {
  for (const [name, who] of Object.entries(STAFF)) {
    if (who.userId === userId) await trackDutyMembership(serverSockets[name] as never, 'admin-broadcast').refresh();
  }
}
const got = (name: string, event: string) => received[name].filter((r) => r.event === event).map((r) => r.payload);
const K = dutyKnownRoom('admin-broadcast');
const KX = dutyKnownNoWithheldRoom('admin-broadcast');
/** The socket's rooms without the "duty known" pair (see knownRoomsOf). */
const roomsOf = (name: string) =>
  [...serverSockets[name].rooms].filter((r) => r !== serverSockets[name].id && r !== K && r !== KX).sort();
/** Which of the "duty known" pair the socket is in. */
const knownRoomsOf = (name: string) => [...serverSockets[name].rooms].filter((r) => r === K || r === KX).sort();
/** Integrity events the gate wrote (through the held writer). */
const integrityEvents: IntegrityEventInput[] = [];

/** Put every researcher socket where the gate and the duty mock say, and wait
 *  out the second room step. */
async function applyDuty(): Promise<void> {
  await Promise.all(Object.values(STAFF).map((s) => refreshDutyMemberships(s.userId)));
  await sleep(STEP_MS + 30);
}

beforeAll(async () => {
  db.getIrbStudyOrgId.mockResolvedValue(IRB_ORG);
  db.getSystemConfigByKey.mockResolvedValue(null);
  db.getMonitoringDuty.mockResolvedValue({ onDuty: false, since: null, expiresAt: null });
  httpServer = createServer();
  io = new Server(httpServer);
  const placed: Array<Promise<unknown>> = [];
  io.on('connection', (socket) => {
    const name = String(socket.handshake.auth.name);
    const who = STAFF[name];
    Object.assign(socket, { userId: who.userId, userRole: who.role, username: name });
    serverSockets[name] = socket;
    socket.join(`user:${who.userId}`);
    placed.push(
      joinStaffRooms(socket, {
        resolveOrgId: () => (who.orgId === null ? Promise.reject(new Error('db down')) : Promise.resolve(who.orgId)),
        retryDelaysMs: [],
        onResearcherRoom: (room) => {
          trackDutyMembership(socket as never, room);
        },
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
          client.onAny((event: string, payload: Record<string, unknown>) => {
            if (!event.startsWith('marker:')) received[name].push({ event, payload });
          });
          client.on('connect', () => resolve());
        }),
    ),
  );
  await Promise.all(placed);
});

afterAll(async () => {
  setStaffFeedGateForTest(null);
  setDutyTimingForTest();
  _holdIntegrityEventsInTests(false);
  _resetHeldIntegrityEventsForTests();
  for (const client of Object.values(clients)) client.close();
  await io.close();
});

beforeEach(async () => {
  clearSessionUserCache();
  clearUserScopeCache();
  clearStaffFeedStateForTest();
  _resetGateStateOutageForTests();
  _resetHeldIntegrityEventsForTests();
  integrityEvents.length = 0;
  _holdIntegrityEventsInTests(true, async (input) => {
    integrityEvents.push(input);
    return true;
  });
  setBroadcastTimingForTest({
    criticalRetryDelaysMs: [0, 0],
    orgUnknownFollowUpDelaysMs: [0, 0],
    missingRowRetryMs: 0,
    backoffMs: 0,
    criticalWaitMs: 100,
  });
  setDutyTimingForTest({ roomStepMs: STEP_MS, lapseMarginMs: MARGIN_MS, recheckMs: 60_000 });
  duty.clear();
  duty.set(STAFF.RON.userId, Date.now() + 3_600_000);
  sessionState = { status: 'active', crisisFlagged: false, recentHighRisk: false };
  db.getIrbStudyOrgId.mockResolvedValue(IRB_ORG);
  db.getSessionAccessInfo.mockImplementation(async (sessionId: string) =>
    sessionId === SESSION ? { status: 'active', user_id: OWNER, session_type: 'voice' } : null,
  );
  db.getUserOrgScope.mockResolvedValue({ organization_id: IRB_ORG, is_sandbox: false });
  db.getTherapistIdsForClient.mockResolvedValue([STAFF.T1.userId]);
  db.getCaseworkerIdsForClient.mockResolvedValue([STAFF.C1.userId]);
  db.getMonitoringDuty.mockImplementation(async (userId: number) => {
    const lapse = duty.get(userId);
    return lapse === undefined
      ? { onDuty: false, since: null, expiresAt: null }
      : { onDuty: true, since: new Date().toISOString(), expiresAt: new Date(lapse).toISOString() };
  });
  db.getSessionGateStates.mockImplementation(async (ids: string[]) => {
    if (sessionState === 'throw') throw new Error('db down');
    const out = new Map<string, unknown>();
    if (sessionState) for (const id of ids) out.set(id, sessionState);
    return out;
  });
  setStaffFeedGateForTest(true);
  await applyDuty();
  for (const name of Object.keys(received)) received[name] = [];
});

/** A payload with a value in every field any event class names, plus ids. */
const RICH = {
  sessionId: SESSION,
  severity: 'medium',
  riskScore: 55,
  urgency: 'medium',
  text: 'I told my sister Maria in Provo',
  delta: 'I told my sister',
  args: { name: 'Maria' },
  result: { note: 'saved' },
  error: 'raw vendor error quoting Maria',
  detail: 'refused: Maria',
  data: { instructions: 'check-in text' },
  reason: 'they mentioned Maria',
  reasoning: 'said they are 15',
  factors: { phrases: ['hurt myself'] },
  problem: 'malformed: {"name":"Maria"}',
  patterns: ['dose_guidance'],
  scores: { self_harm_instructions: 0.91 },
  message: 'AI requested human attention (medium): they mentioned Maria',
  at: '2026-12-22T00:00:00.000Z',
};
const CONTENT_FIELDS = [
  'text',
  'delta',
  'args',
  'result',
  'error',
  'detail',
  'data',
  'reason',
  'reasoning',
  'factors',
  'problem',
  'patterns',
  'scores',
];
const SESSION_EVENTS = Object.keys(STAFF_EVENT_CLASSES).filter(
  (e) => !e.startsWith('system:') && !['message:crisis-detected', 'content:wiped', 'note:signed'].includes(e),
);

describe('gate OFF: delivery is what it was, for every event kind', () => {
  it('no researcher socket is in a duty room, on duty or not', async () => {
    setStaffFeedGateForTest(false);
    await applyDuty();
    expect(roomsOf('RON')).toEqual(['admin-broadcast', 'user:3']);
    expect(roomsOf('ROFF')).toEqual(['admin-broadcast', 'user:8']);
    // Nor in the "duty known" pair: with the gate off no room is used at all.
    expect(knownRoomsOf('RON')).toEqual([]);
    expect(knownRoomsOf('ROFF')).toEqual([]);
  });

  it.each(SESSION_EVENTS)('%s: same recipients, same payload, one copy each', async (event) => {
    setStaffFeedGateForTest(false);
    await applyDuty();
    for (const name of Object.keys(received)) received[name] = [];

    await broadcastAdminEventForSession(io, event, RICH, SESSION);
    await settle();

    // Before this change: the organization's researcher room and the client's
    // therapists got the payload as it was sent; a safety-critical event also
    // went to the unscoped researcher. Nobody else got anything.
    for (const name of ['RON', 'ROFF', 'T1']) expect(got(name, event)).toEqual([RICH]);
    expect(got('R5', event)).toEqual([]);
    expect(got('C1', event)).toEqual([]);
    // The one difference from main, on a failure path only (this researcher's
    // own organization lookup is failing): the minimal payload, not the full.
    const unscoped = got('U', event);
    expect(unscoped).toHaveLength(isSafetyCriticalEvent(event) ? 1 : 0);
    for (const payload of unscoped) {
      expect(payload.redaction_withheld).toMatchObject({ reason: 'viewer_organization_unknown' });
      for (const field of [...CONTENT_FIELDS]) expect(payload).not.toHaveProperty(field);
    }
  });
});

describe('gate ON: an active session that is not open for crisis response', () => {
  it('the duty rooms follow the declaration', () => {
    const c = contentRoom('admin-broadcast');
    const x = noWithheldRoom('admin-broadcast');
    expect(roomsOf('RON')).toEqual(['admin-broadcast', c, x, 'user:3'].sort());
    expect(roomsOf('ROFF')).toEqual(['admin-broadcast', 'user:8']);
    expect(roomsOf('T1')).toEqual(['therapist:7', 'user:7']);
  });

  it.each(SESSION_EVENTS)('%s: everyone who received it still does, once; content only on duty', async (event) => {
    await broadcastAdminEventForSession(io, event, RICH, SESSION);
    await settle();

    const cls = STAFF_EVENT_CLASSES[event];
    // On duty, and the therapist: the event as it was sent.
    expect(got('RON', event)).toEqual([RICH]);
    expect(got('T1', event)).toEqual([RICH]);
    // Not on duty: exactly one copy too.
    const off = got('ROFF', event);
    expect(off).toHaveLength(1);
    if (!gateAltersPayload(event, RICH)) {
      // Every field of the payload is one this event is allowed to carry.
      expect(off[0]).toEqual(RICH);
    } else {
      // Classification is by FIELD (harness audit row 14 (vi)). What arrives
      // is an allowlist: a field the event lists (`allow`, `minimal`) as it
      // was sent, a common operational key or one of the event's `codes`
      // only while its value is a code, and a `message` rebuilt from what is
      // left. Everything else is gone and named in the marker, whether or not
      // the event declared it as content.
      const replaced = cls.replace ? Object.keys(cls.replace({ ...RICH })) : [];
      const asIs = new Set([...(cls.allow ?? []), ...(cls.minimal ?? [])]);
      const { redaction_withheld: marker, ...delivered } = off[0];
      for (const [field, value] of Object.entries(delivered)) {
        expect(cls.content.includes(field) && !replaced.includes(field)).toBe(false);
        if (replaced.includes(field)) {
          expect(value).not.toEqual(RICH[field as keyof typeof RICH]);
          continue;
        }
        expect(value).toEqual(RICH[field as keyof typeof RICH]);
        if (asIs.has(field)) continue;
        expect(ORG_UNKNOWN_SAFE_KEYS.has(field) || (cls.codes ?? []).includes(field)).toBe(true);
        expect(typeof value === 'number' || /^[A-Za-z0-9_.:+-]{1,64}$/.test(String(value))).toBe(true);
      }
      const gone = Object.keys(RICH).filter(
        (f) => !(f in delivered) || (replaced.includes(f) && cls.content.includes(f)),
      );
      expect(marker).toEqual({ fields: gone.sort(), reason: 'monitoring_duty_required' });
      // The declared content is always among what is gone.
      for (const field of cls.content) expect(gone).toContain(field);
      // Nothing a participant said survives outside a field the event lists.
      for (const [field, value] of Object.entries(delivered)) {
        if (!asIs.has(field) && !replaced.includes(field)) expect(JSON.stringify(value)).not.toContain('Maria');
      }
    }
    expect(got('R5', event)).toEqual([]);
    expect(got('U', event)).toHaveLength(isSafetyCriticalEvent(event) ? 1 : 0);
    expect(JSON.stringify(got('U', event))).not.toContain('Maria');
  });

  it('a crisis alert is never withheld: only its free text is', async () => {
    const alert = {
      sessionId: SESSION,
      severity: 'medium',
      riskScore: 55,
      factors: { phrases: ['x'] },
      message: 'MEDIUM',
    };
    await broadcastAdminEventForSession(io, 'session:crisis-detected', alert, SESSION);
    await settle();
    expect(got('RON', 'session:crisis-detected')).toEqual([alert]);
    expect(got('ROFF', 'session:crisis-detected')).toEqual([
      {
        sessionId: SESSION,
        severity: 'medium',
        riskScore: 55,
        message: 'MEDIUM',
        redaction_withheld: { fields: ['factors'], reason: 'monitoring_duty_required' },
      },
    ]);
  });
});

describe('gate ON: the session half of the decision', () => {
  const transcript = { sessionId: SESSION, itemId: 'i1', role: 'user', delta: 'my sister Maria', final: false };

  it('crisis-flagged: every in-org researcher gets the full event (crisis response)', async () => {
    sessionState = { status: 'active', crisisFlagged: true, recentHighRisk: false };
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
    await settle();
    expect(got('RON', 'sideband:transcript')).toEqual([transcript]);
    expect(got('ROFF', 'sideband:transcript')).toEqual([transcript]);
    expect(got('R5', 'sideband:transcript')).toEqual([]);
  });

  it('recent high risk on an active session: the same', async () => {
    sessionState = { status: 'active', crisisFlagged: false, recentHighRisk: true };
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
    await settle();
    expect(got('ROFF', 'sideband:transcript')).toEqual([transcript]);
  });

  it('a crisis event re-reads the state: a session flagged a moment ago opens at once', async () => {
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION); // caches "not flagged"
    sessionState = { status: 'active', crisisFlagged: true, recentHighRisk: true };
    const alert = { sessionId: SESSION, severity: 'high', factors: { phrases: ['x'] } };
    await broadcastAdminEventForSession(io, 'session:crisis-detected', alert, SESSION);
    await settle();
    expect(got('ROFF', 'session:crisis-detected')).toEqual([alert]);
  });

  it('ended and not flagged: content is withheld from every researcher, on duty or not (the route gates them too)', async () => {
    sessionState = { status: 'ended', crisisFlagged: false, recentHighRisk: false };
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
    await settle();
    for (const name of ['RON', 'ROFF']) {
      expect(got(name, 'sideband:transcript')).toHaveLength(1);
      expect(got(name, 'sideband:transcript')[0]).not.toHaveProperty('delta');
    }
    expect(got('T1', 'sideband:transcript')).toEqual([transcript]);
  });

  it('no such session: withheld', async () => {
    sessionState = null;
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
    await settle();
    expect(got('RON', 'sideband:transcript')[0]).not.toHaveProperty('delta');
  });

  // Harness audit row 14 (v). This used to be 'open': a database that could
  // not answer one read put the live transcript in front of every in-org
  // researcher for 15 minutes.
  it('state unreadable, last seen active, ORDINARY content: withheld from researchers not on duty; on duty keeps it', async () => {
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION); // remembered as active
    await settle();
    clearSeen();
    sessionState = 'throw';
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 4_000); // past the 3 s reading
      await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
      await settle();
      expect(got('RON', 'sideband:transcript')).toEqual([transcript]);
      expect(got('ROFF', 'sideband:transcript')).toHaveLength(1);
      expect(got('ROFF', 'sideband:transcript')[0]).not.toHaveProperty('delta');
      expect(got('ROFF', 'sideband:transcript')[0].redaction_withheld).toEqual({
        fields: ['delta'],
        reason: 'monitoring_duty_required',
      });
      expect(got('T1', 'sideband:transcript')).toEqual([transcript]);
      // Nothing was opened by the failure, so there is nothing to record.
      expect(integrityEvents).toEqual([]);
      clearSeen();
      // Minute 11: the last reading is older than its ten-minute limit, so
      // nothing says the session is live any more. Withheld from everyone.
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
      await settle();
      expect(got('ROFF', 'sideband:transcript')[0]).not.toHaveProperty('delta');
      expect(got('RON', 'sideband:transcript')[0]).not.toHaveProperty('delta');
    } finally {
      vi.useRealTimers();
    }
  });

  it('state unreadable, but this process SAW the crisis flag: still open to every in-org researcher (crisis response)', async () => {
    sessionState = { status: 'active', crisisFlagged: true, recentHighRisk: false };
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION); // remembered as flagged
    await settle();
    clearSeen();
    sessionState = 'throw';
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 4_000);
      await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
      await settle();
      expect(got('ROFF', 'sideband:transcript')).toEqual([transcript]);
      expect(got('RON', 'sideband:transcript')).toEqual([transcript]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('state unreadable and never seen: withheld (nothing says the session is live)', async () => {
    sessionState = 'throw';
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
    await settle();
    expect(got('ROFF', 'sideband:transcript')[0]).not.toHaveProperty('delta');
  });

  // Review finding G1: with no reading in memory and a failed or slow state
  // read, the plan was 'closed', so even the researcher ON DUTY got a crisis
  // alert without its factors.
  it('G1: state unreadable and never seen, SAFETY-CRITICAL event: on duty gets the content; the others too, inside the bounded allowance', async () => {
    sessionState = 'throw';
    const alert = { sessionId: SESSION, severity: 'high', factors: { phrases: ['end it'] }, message: 'HIGH risk' };
    await broadcastAdminEventForSession(io, 'session:crisis-detected', alert, SESSION);
    await settle();
    expect(got('RON', 'session:crisis-detected')).toEqual([alert]);
    // The event comes from a live session whose crisis state cannot be read:
    // the transcript route's responder-first rule (state_unknown), bounded.
    // ROFF's duty was READ a moment ago ("not on duty"): a known recipient.
    expect(knownRoomsOf('ROFF')).toEqual([K, KX].sort());
    expect(got('ROFF', 'session:crisis-detected')).toEqual([alert]);
    expect(got('R5', 'session:crisis-detected')).toEqual([]);
    // On record AT THIS FIRST VIEW, while the outage is still open.
    expect(integrityEvents).toEqual([
      {
        sessionId: SESSION,
        kind: 'gate_state_unknown_view',
        reason: 'state_read_failed',
        detail: { phase: 'first_view', surface: 'feed', recipient_class: 'off_duty', max_minutes: 15 },
      },
    ]);
  });

  // Harness audit row 14 (v): "prefer minimal over full where the recipient's
  // duty is unknown". The same database outage that makes the session state
  // unreadable makes duty unreadable, so "every in-org researcher" was the
  // widest possible answer exactly when nothing was known about any of them.
  it('state unreadable, SAFETY-CRITICAL event, recipient whose duty is UNKNOWN: the alert arrives, without its content', async () => {
    sessionState = 'throw';
    db.getMonitoringDuty.mockRejectedValue(new Error('db down'));
    const alert = {
      sessionId: SESSION,
      severity: 'high',
      riskScore: 82,
      factors: { phrases: ['end it'] },
      message: 'HIGH risk',
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // ROFF's last duty reading is now older than it may be: unknown.
      vi.setSystemTime(Date.now() + DUTY_READING_MAX_AGE_MS + 1_000);
      await serverMembershipRefresh(STAFF.ROFF.userId);
      await serverMembershipRefresh(STAFF.RON.userId);
      await sleep(STEP_MS + 30);
      expect(knownRoomsOf('ROFF')).toEqual([]);
      clearSeen();
      await broadcastAdminEventForSession(io, 'session:crisis-detected', alert, SESSION);
      await settle();
    } finally {
      vi.useRealTimers();
    }
    // Still exactly one copy, with everything a responder acts on.
    expect(got('ROFF', 'session:crisis-detected')).toEqual([
      {
        sessionId: SESSION,
        severity: 'high',
        riskScore: 82,
        message: 'HIGH risk',
        redaction_withheld: { fields: ['factors'], reason: 'monitoring_duty_required' },
      },
    ]);
    // On duty by the last reading (the declaration has not lapsed): full.
    expect(got('RON', 'session:crisis-detected')).toEqual([alert]);
    expect(got('T1', 'session:crisis-detected')).toEqual([alert]);
    // Both are on record: the state_unknown view, and content delivered on a
    // duty reading that could not be confirmed.
    expect(integrityEvents.map((e) => [e.reason, (e.detail as Record<string, unknown>).recipient_class])).toEqual([
      ['state_read_failed', 'off_duty'],
      ['duty_read_failed', 'on_duty_unconfirmed'],
    ]);
  });

  it('the "duty known" pair follows the reading: in when read (on or off), out when the reading is too old', async () => {
    expect(knownRoomsOf('RON')).toEqual([K, KX].sort());
    expect(knownRoomsOf('ROFF')).toEqual([K, KX].sort());
    expect(knownRoomsOf('T1')).toEqual([]);
    db.getMonitoringDuty.mockRejectedValue(new Error('db down'));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // A failed read inside the limit changes nothing: the reading stands.
      vi.setSystemTime(Date.now() + 60_000);
      await serverMembershipRefresh(STAFF.ROFF.userId);
      expect(knownRoomsOf('ROFF')).toEqual([K, KX].sort());
      // Past the limit with no re-check at all: the next gated emit enforces
      // it, the excluded room first and the content room one step later
      // (both copies for one step, never neither).
      vi.setSystemTime(Date.now() + DUTY_READING_MAX_AGE_MS);
      await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
      expect(knownRoomsOf('ROFF')).toEqual([K]);
    } finally {
      vi.useRealTimers();
    }
    await sleep(STEP_MS + 30);
    expect(knownRoomsOf('ROFF')).toEqual([]);
    // A read that works puts it back.
    await applyDuty();
    expect(knownRoomsOf('ROFF')).toEqual([K, KX].sort());
  });

  it('G1: the same once the bounded allowance is used up: still full for the researcher on duty, withheld from the others', async () => {
    sessionState = 'throw';
    const alert = { sessionId: SESSION, severity: 'high', factors: { phrases: ['end it'] } };
    await broadcastAdminEventForSession(io, 'session:crisis-detected', alert, SESSION); // starts the allowance
    await settle();
    clearSeen();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 16 * 60_000); // past STATE_UNKNOWN_MAX_MINUTES
      await broadcastAdminEventForSession(io, 'session:crisis-detected', alert, SESSION);
      await settle();
      expect(got('RON', 'session:crisis-detected')).toEqual([alert]);
      expect(got('ROFF', 'session:crisis-detected')).toHaveLength(1);
      expect(got('ROFF', 'session:crisis-detected')[0]).not.toHaveProperty('factors');
    } finally {
      vi.useRealTimers();
    }
  });

  it('G1: a hanging state read and no reading: the alert is not held, and the researcher on duty has its content', async () => {
    setBroadcastTimingForTest({ criticalWaitMs: 30, criticalRetryDelaysMs: [0, 0], backoffMs: 0 });
    db.getSessionGateStates.mockImplementation(() => new Promise(() => undefined));
    const alert = { sessionId: SESSION, severity: 'high', factors: ['x'] };
    await broadcastAdminEventForSession(io, 'session:crisis-detected', alert, SESSION);
    await settle();
    expect(got('RON', 'session:crisis-detected')).toEqual([alert]);
  });

  it('G1: last seen ENDED, state unreadable, safety-critical event: at least the researcher on duty has its content', async () => {
    sessionState = { status: 'ended', crisisFlagged: false, recentHighRisk: false };
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION); // remembered as ended
    sessionState = 'throw';
    const anomaly = { sessionId: SESSION, tool: 'show_crisis_card', kind: 'not_offered', problem: 'args {"a":1}' };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 4_000);
      await broadcastAdminEventForSession(io, 'session:safety-tool-anomaly', anomaly, SESSION);
      await settle();
      expect(got('RON', 'session:safety-tool-anomaly')).toEqual([anomaly]);
      expect(got('ROFF', 'session:safety-tool-anomaly')[0]).not.toHaveProperty('problem');
    } finally {
      vi.useRealTimers();
    }
  });

  // Review finding G3: the manual flag and unflag events carry no content
  // fields, so the gate returned before it marked the state reading stale and
  // the next transcript fragment was decided on the old reading.
  it('G3: a manual flag (no content fields) makes the next content event read the state again', async () => {
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION); // caches "not flagged"
    await settle();
    expect(got('ROFF', 'sideband:transcript')[0]).not.toHaveProperty('delta');
    clearSeen();
    sessionState = { status: 'active', crisisFlagged: true, recentHighRisk: false };
    const reads = db.getSessionGateStates.mock.calls.length;
    await broadcastAdminEventForSession(
      io,
      'session:crisis-flagged',
      { sessionId: SESSION, severity: 'high', flaggedBy: 'RON' },
      SESSION,
    );
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
    await settle();
    expect(db.getSessionGateStates.mock.calls.length).toBe(reads + 1);
    expect(got('ROFF', 'sideband:transcript')).toEqual([transcript]); // open for crisis response at once
  });

  it('G3: and the unflag closes it again at once', async () => {
    sessionState = { status: 'active', crisisFlagged: true, recentHighRisk: false };
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION); // caches "flagged"
    await settle();
    expect(got('ROFF', 'sideband:transcript')).toEqual([transcript]);
    clearSeen();
    sessionState = { status: 'active', crisisFlagged: false, recentHighRisk: false };
    await broadcastAdminEventForSession(io, 'session:crisis-unflagged', { sessionId: SESSION }, SESSION);
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
    await settle();
    expect(got('ROFF', 'sideband:transcript')[0]).not.toHaveProperty('delta');
    expect(got('RON', 'sideband:transcript')).toEqual([transcript]);
  });

  it('a crisis alert does not wait on a hanging state read', async () => {
    setBroadcastTimingForTest({ criticalWaitMs: 30, criticalRetryDelaysMs: [0, 0], backoffMs: 0 });
    db.getSessionGateStates.mockImplementation(() => new Promise(() => undefined));
    const started = Date.now();
    await broadcastAdminEventForSession(io, 'session:crisis-detected', { sessionId: SESSION, factors: ['x'] }, SESSION);
    await settle();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(got('ROFF', 'session:crisis-detected')).toHaveLength(1);
    expect(got('RON', 'session:crisis-detected')).toHaveLength(1);
  });
});

// Harness audit row 14 (vii). A crisis alert raised from a message THREAD has
// no session, so the gate (which decides per session) never saw it: with the
// gate on its `factors` still reached every in-org researcher.
describe('gate ON: a thread-origin crisis alert (no session) is classified', () => {
  const thread = (severity: string, extra: Record<string, unknown> = {}) => ({
    clientId: OWNER,
    threadId: 7,
    messageId: 99,
    crisisEventId: 3,
    severity,
    riskScore: 55,
    factors: { phrases: ['I told Maria'] },
    ...extra,
  });

  it('medium: full to a researcher on duty and to the care team; the alert without its factors to the others', async () => {
    const alert = thread('medium');
    await broadcastAdminEvent(io, 'message:crisis-detected', alert, OWNER);
    await settle();
    expect(got('RON', 'message:crisis-detected')).toEqual([alert]);
    expect(got('T1', 'message:crisis-detected')).toEqual([alert]);
    const { factors: _factors, ...rest } = alert;
    expect(got('ROFF', 'message:crisis-detected')).toEqual([
      { ...rest, redaction_withheld: { fields: ['factors'], reason: 'monitoring_duty_required' } },
    ]);
    expect(got('R5', 'message:crisis-detected')).toEqual([]);
    // No session: no session state is read for it.
    expect(db.getSessionGateStates).not.toHaveBeenCalled();
  });

  it.each(['high', 'critical'])(
    '%s: open to every in-org researcher, as a flagged session is (crisis response)',
    async (severity) => {
      const alert = thread(severity);
      await broadcastAdminEvent(io, 'message:crisis-detected', alert, OWNER);
      await settle();
      expect(got('ROFF', 'message:crisis-detected')).toEqual([alert]);
      expect(got('RON', 'message:crisis-detected')).toEqual([alert]);
    },
  );

  it('requiresImmediateIntervention opens it too, whatever the severity says', async () => {
    const alert = thread('medium', { requiresImmediateIntervention: true });
    await broadcastAdminEvent(io, 'message:crisis-detected', alert, OWNER);
    await settle();
    expect(got('ROFF', 'message:crisis-detected')).toEqual([alert]);
  });

  it('gate OFF: every in-org researcher gets it whole, as before', async () => {
    setStaffFeedGateForTest(false);
    await applyDuty();
    clearSeen();
    const alert = thread('medium');
    await broadcastAdminEvent(io, 'message:crisis-detected', alert, OWNER);
    await settle();
    for (const name of ['RON', 'ROFF', 'T1']) expect(got(name, 'message:crisis-detected')).toEqual([alert]);
  });

  it('a user-keyed event with nothing to withhold is sent as it always was (the gate is not consulted)', async () => {
    const created = { escalation_id: 4, client_id: OWNER, assigned_to: 7, raised_by: 21, status: 'open' };
    await broadcastAdminEvent(io, 'escalation:created', created, OWNER, 'summary');
    await settle();
    for (const name of ['RON', 'ROFF', 'T1', 'C1']) expect(got(name, 'escalation:created')).toEqual([created]);
  });
});

function clearSeen(): void {
  for (const name of Object.keys(received)) received[name] = [];
}

describe('gate ON: duty declared, ended, lapsed, unreadable', () => {
  const transcript = { sessionId: SESSION, itemId: 'i2', role: 'user', delta: 'words', final: false };
  const text = async (name: string): Promise<boolean> => {
    clearSeen();
    await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
    await settle();
    const copies = got(name, 'sideband:transcript');
    expect(copies.length).toBeGreaterThanOrEqual(1);
    return copies.some((c) => c.delta === 'words');
  };

  it('declaring duty starts the content; ending it stops it before the end is recorded', async () => {
    expect(await text('ROFF')).toBe(false);
    duty.set(STAFF.ROFF.userId, Date.now() + 3_600_000);
    await applyDuty();
    expect(await text('ROFF')).toBe(true);

    // The route: out of the rooms first, then the record, then "it is recorded".
    await endDutyMemberships(STAFF.ROFF.userId);
    expect(roomsOf('ROFF')).toEqual(['admin-broadcast', 'user:8']); // while the mock still says "on duty"
    // A re-check that runs before the end is on record reads "on duty" and
    // must not put the socket back: it was asked to stay out.
    await serverMembershipRefresh(STAFF.ROFF.userId);
    expect(roomsOf('ROFF')).toEqual(['admin-broadcast', 'user:8']);
    duty.delete(STAFF.ROFF.userId);
    await announceDutyChange(STAFF.ROFF.userId);
    expect(await text('ROFF')).toBe(false);
    expect(await text('RON')).toBe(true);
  });

  it('an end that was never recorded: the researcher is still on duty and the socket comes back at a later re-check', async () => {
    duty.set(STAFF.ROFF.userId, Date.now() + 3_600_000);
    await applyDuty();
    await endDutyMemberships(STAFF.ROFF.userId);
    expect(await text('ROFF')).toBe(false);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 11_000); // past the stay-out period; no "recorded" came
      await serverMembershipRefresh(STAFF.ROFF.userId);
    } finally {
      vi.useRealTimers();
    }
    await sleep(STEP_MS + 30);
    expect(await text('ROFF')).toBe(true);
  });

  it('a declaration that LAPSES takes the socket out by itself: no request, no read', async () => {
    duty.set(STAFF.ROFF.userId, Date.now() + MARGIN_MS + STEP_MS + 150);
    await applyDuty();
    expect(roomsOf('ROFF')).toContain(contentRoom('admin-broadcast'));
    const reads = db.getMonitoringDuty.mock.calls.length;
    await sleep(200);
    expect(roomsOf('ROFF')).toEqual(['admin-broadcast', 'user:8']);
    expect(db.getMonitoringDuty.mock.calls.length).toBe(reads);
    expect(await text('ROFF')).toBe(false);
  });

  it('a lapse the timer has not acted on yet is enforced by the next emit', async () => {
    duty.set(STAFF.ROFF.userId, Date.now() + 3_600_000);
    await applyDuty();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 3_600_000); // timers did not run; the clock did
      expect(await text('ROFF')).toBe(false);
      expect(roomsOf('ROFF')).toEqual(['admin-broadcast', 'user:8']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a late lapse timer inside the margin: still two steps (X first, C one step later), never both in one tick', async () => {
    const lapseAt = Date.now() + 3_600_000;
    duty.set(STAFF.ROFF.userId, lapseAt);
    await applyDuty();
    const c = contentRoom('admin-broadcast');
    const x = noWithheldRoom('admin-broadcast');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(lapseAt - MARGIN_MS + 5); // past the deadline, before the lapse
      await broadcastAdminEventForSession(io, 'sideband:transcript', transcript, SESSION);
      expect(serverSockets.ROFF.rooms.has(x)).toBe(false);
      expect(serverSockets.ROFF.rooms.has(c)).toBe(true); // receives both copies for one step
    } finally {
      vi.useRealTimers();
    }
    await sleep(MARGIN_MS + 20);
    expect(roomsOf('ROFF')).toEqual(['admin-broadcast', 'user:8']);
  });

  // Harness audit row 14, path 11. A failed duty read used to take the socket
  // out: with the gate on, a database outage left NO researcher with the
  // content of a crisis alert.
  it('a duty read that FAILS keeps a socket that is on duty by its last reading in, until that declaration lapses', async () => {
    const lapseAt = Date.now() + MARGIN_MS + STEP_MS + 400;
    duty.set(STAFF.RON.userId, lapseAt);
    await applyDuty();
    db.getMonitoringDuty.mockRejectedValue(new Error('db down'));
    await serverMembershipRefresh(STAFF.RON.userId);
    await sleep(STEP_MS + 30);
    expect(roomsOf('RON')).toEqual(
      ['admin-broadcast', contentRoom('admin-broadcast'), noWithheldRoom('admin-broadcast'), 'user:3'].sort(),
    );
    expect(await text('RON')).toBe(true);
    // Recorded: content went out on a duty reading nothing could confirm.
    expect(integrityEvents).toEqual([
      expect.objectContaining({
        sessionId: SESSION,
        kind: 'gate_state_unknown_view',
        reason: 'duty_read_failed',
        detail: expect.objectContaining({ recipient_class: 'on_duty_unconfirmed', sockets_this_process: 1 }),
      }),
    ]);
    // The lapse still needs no read: out by its own timers.
    await sleep(Math.max(0, lapseAt - Date.now()) + 30);
    expect(roomsOf('RON')).toEqual(['admin-broadcast', 'user:3']);
    expect(await text('RON')).toBe(false);
    // And a failed read never puts it back.
    await serverMembershipRefresh(STAFF.RON.userId);
    await sleep(STEP_MS + 30);
    expect(roomsOf('RON')).toEqual(['admin-broadcast', 'user:3']);
  });

  it('a duty read that fails never OPENS content: a socket that was not on duty stays out', async () => {
    db.getMonitoringDuty.mockRejectedValue(new Error('db down'));
    await serverMembershipRefresh(STAFF.ROFF.userId);
    await sleep(STEP_MS + 30);
    expect(roomsOf('ROFF')).toEqual(['admin-broadcast', 'user:8']);
    expect(await text('ROFF')).toBe(false);
    // No socket is being kept in on an unconfirmed reading: nothing to record.
    expect(integrityEvents).toEqual([]);
  });

  it('ending duty takes a socket out even while the duty read is failing (no read is needed to leave)', async () => {
    db.getMonitoringDuty.mockRejectedValue(new Error('db down'));
    await serverMembershipRefresh(STAFF.RON.userId);
    expect(await text('RON')).toBe(true);
    await endDutyMemberships(STAFF.RON.userId);
    expect(roomsOf('RON')).toEqual(['admin-broadcast', 'user:3']);
    expect(await text('RON')).toBe(false);
  });

  it('a declaration that ended while the join was reading is undone by the read after the join', async () => {
    let calls = 0;
    db.getMonitoringDuty.mockImplementation(async (userId: number) => {
      if (userId !== STAFF.ROFF.userId) return { onDuty: false, since: null, expiresAt: null };
      calls += 1;
      return calls === 1
        ? { onDuty: true, since: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
        : { onDuty: false, since: null, expiresAt: null };
    });
    await applyDuty();
    expect(roomsOf('ROFF')).toEqual(['admin-broadcast', 'user:8']);
  });

  it('no socket is ever in the no-withheld room without the content room, and no alert is ever missed', async () => {
    const c = contentRoom('admin-broadcast');
    const x = noWithheldRoom('admin-broadcast');
    const socket = serverSockets.ROFF;
    let violated = false;
    const join = socket.join.bind(socket);
    const leave = socket.leave.bind(socket);
    const check = () => {
      if (socket.rooms.has(x) && !socket.rooms.has(c)) violated = true;
      // The same rule for the "duty known" pair.
      if (socket.rooms.has(KX) && !socket.rooms.has(K)) violated = true;
    };
    socket.join = ((room: string) => {
      const r = join(room);
      check();
      return r;
    }) as typeof socket.join;
    socket.leave = ((room: string) => {
      const r = leave(room);
      check();
      return r;
    }) as typeof socket.leave;
    try {
      let sent = 0;
      const pump = setInterval(() => {
        sent += 1;
        void broadcastAdminEventForSession(
          io,
          'session:crisis-detected',
          { sessionId: SESSION, attempts: sent, factors: ['x'] },
          SESSION,
        );
      }, 3);
      for (let round = 0; round < 4; round++) {
        duty.set(STAFF.ROFF.userId, Date.now() + 3_600_000);
        await applyDuty();
        await endDutyMemberships(STAFF.ROFF.userId);
        duty.delete(STAFF.ROFF.userId);
        await applyDuty();
      }
      clearInterval(pump);
      await sleep(30);
      await settle();
      const seen = new Set(got('ROFF', 'session:crisis-detected').map((p) => p.attempts));
      expect(sent).toBeGreaterThan(20);
      for (let n = 1; n <= sent; n++) expect(seen.has(n)).toBe(true);
      expect(violated).toBe(false);
    } finally {
      socket.join = join as typeof socket.join;
      socket.leave = leave as typeof socket.leave;
    }
  });

  it('coming off duty also leaves the raw session rooms that are not open for crisis response', async () => {
    duty.set(STAFF.ROFF.userId, Date.now() + 3_600_000);
    await applyDuty();
    serverSockets.ROFF.join('session:sess-irb');
    serverSockets.ROFF.join('session:sess-flagged');
    db.getSessionGateStates.mockImplementation(async (ids: string[]) => {
      const out = new Map<string, unknown>();
      for (const id of ids) {
        out.set(id, { status: 'active', crisisFlagged: id === 'sess-flagged', recentHighRisk: false });
      }
      return out;
    });
    duty.delete(STAFF.ROFF.userId);
    await applyDuty();
    await sleep(30);
    await settle();
    expect(roomsOf('ROFF')).toEqual(['admin-broadcast', 'session:sess-flagged', 'user:8']);
    expect(got('ROFF', 'session:join-denied')).toEqual([{ sessionId: 'sess-irb', reason: 'monitoring_duty_required' }]);
    serverSockets.ROFF.leave('session:sess-flagged');
  });
});
