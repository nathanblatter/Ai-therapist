// Crisis card delivery over a REAL socket.io server with real clients on a
// loopback port (harness PRD wave 3, audit rows 1 and 2): the join that says
// "I confirm cards", the card that was emitted while the browser was away
// arriving on its rejoin, the confirmation and its answer, and who may send
// one. crisisResources.ts and crisisCardDelivery.service.ts are the real
// modules; only the database, the staff broadcast and the unrelated join
// hooks are stand-ins.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import { Server } from 'socket.io';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';

const store = vi.hoisted(() => ({
  shown: new Map<string, string>(),
  marks: [] as { sessionId: string; keys: string[]; source: string }[],
}));

vi.mock('../utils/logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../db/index.js', () => ({
  getSessionAccessInfo: vi.fn(async () => ({ status: 'active', user_id: 42, owner_organization_id: 1 })),
  getSidebandConnectionsByIds: vi.fn(),
  insertMessagesBatch: vi.fn(),
  getCaseloadClientIds: vi.fn(),
  logDataAccess: vi.fn(),
}));
vi.mock('../db/crisisCardDelivery.queries.js', () => ({
  getPendingCrisisCards: vi.fn(async () => []),
  getShownCrisisCardKeys: vi.fn(async (keys: string[]) => keys.filter((key) => store.shown.has(key))),
  markCrisisCardsShown: vi.fn(async (sessionId: string, keys: string[], source: string) => {
    store.marks.push({ sessionId, keys, source });
    for (const key of keys) store.shown.set(key, source);
    return keys.map((key) => ({
      emit_key: key,
      named: true,
      not_shown_at: null,
      not_shown_reason: null,
      not_shown_alert_at: null,
    }));
  }),
  noteCrisisCardsClosedUnseen: vi.fn(async () => 1),
  markCardNotShownAlertSent: vi.fn(async () => true),
  isHarnessOrDemoSession: vi.fn(async () => false),
  noteCrisisCardResent: vi.fn(async () => true),
  claimCardNotShown: vi.fn(async () => ({ outcome: 'settled' })),
  getOverdueUnshownHighCards: vi.fn(async () => []),
}));
vi.mock('../db/sessionTrace.queries.js', () => ({ insertCrisisResourceEmit: vi.fn(async () => true) }));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: vi.fn(async () => null) }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));
vi.mock('../services/sessionIntegrity.service.js', () => ({ noteIntegrityEvent: vi.fn() }));
vi.mock('../services/liveOpening.service.js', () => ({ noteLiveOpeningCrisis: vi.fn() }));
vi.mock('../utils/modelEndAuthorization.js', () => ({ noteCrisisRaised: vi.fn() }));
vi.mock('../middleware/caseload.js', () => ({ canAdminAccessSessionLive: vi.fn(async () => true) }));
vi.mock('../middleware/org.js', () => ({ orgIdFor: vi.fn(async () => 1) }));
vi.mock('../utils/staffSocketRooms.js', () => ({ joinStaffRooms: vi.fn(async () => ({ presenceRoom: null })) }));
vi.mock('../services/researcherRedactionGate.service.js', () => ({
  researcherViewOfSession: vi.fn(async () => ({ legacy: true, basis: 'gate_off' })),
}));
vi.mock('../services/videoPrototype.service.js', () => ({ replayVideoGrantBlock: vi.fn() }));
vi.mock('../services/sessionLifecycle.service.js', () => ({
  noteSessionActivity: vi.fn(),
  scheduleAbandonCheck: vi.fn(),
}));
vi.mock('../services/sidebandManager.service.js', () => ({ sidebandManager: {} }));

import { registerSocketHandlers, CARD_ACK_SOCKET_LIMIT } from './socketHandlers.js';
import { clearCrisisResourceState, emitCrisisResources } from '../services/crisisResources.js';
import * as delivery from '../services/crisisCardDelivery.service.js';
import {
  CARD_ACK_CAPABILITY,
  CARD_ACK_EVENT,
  CARD_DELIVERY_CONFIG_EVENT,
  CARD_REDELIVERY_DELAYS_MS,
} from '../../shared/crisisCardDelivery.js';

const ACCOUNTS: Record<string, { userId?: number; username?: string; userRole?: string; ownedSessions?: string[] }> = {
  owner: { ownedSessions: ['sess-own'] },
  stranger: { ownedSessions: ['sess-theirs'] },
  researcher: { userId: 3, username: 'rae', userRole: 'researcher' },
};

let httpServer: HttpServer;
let io: Server;
let port: number;
const open: ClientSocket[] = [];

const fakeSessionMiddleware: RequestHandler = (req, _res, next) => {
  (req as unknown as { session: unknown }).session = { ...ACCOUNTS[String(req.headers['x-test-account'])] };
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

function collect(c: ClientSocket, event: string): Record<string, unknown>[] {
  const seen: Record<string, unknown>[] = [];
  c.on(event, (payload: Record<string, unknown>) => seen.push(payload));
  return seen;
}

/** Everything this client has sent so far has been handled by the server. */
async function flush(c: ClientSocket): Promise<void> {
  await new Promise<void>((resolve) => {
    io.sockets.sockets.get(c.id!)!.once('test:flush', () => resolve());
    c.emit('test:flush');
  });
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20)); // the server's emits reach the client
}

const sendAck = (c: ClientSocket, payload: unknown) =>
  new Promise<{ ok: boolean; recorded: boolean }>((resolve) => c.emit(CARD_ACK_EVENT, payload, resolve));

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
  store.shown.clear();
  store.marks = [];
  clearCrisisResourceState();
  delivery._enableCardDeliveryInTests(true);
  (global as unknown as { io: unknown }).io = io;
});

afterEach(() => {
  for (const socket of open.splice(0)) socket.close();
  delivery._enableCardDeliveryInTests(false);
  delete (global as unknown as { io?: unknown }).io;
});

describe('a card emitted while the browser was disconnected', () => {
  it('REPRODUCTION of audit row 1: the browser was in the room, dropped, the card went out, it rejoined: it gets the card', async () => {
    // The first connection joins, so this is not the "before the FIRST join"
    // case main already replayed.
    const first = await client('owner');
    first.emit('session:join', { sessionId: 'sess-own', cardAck: CARD_ACK_CAPABILITY });
    await flush(first);
    first.close();
    await new Promise((resolve) => setTimeout(resolve, 30));

    // High turn while nobody is connected: the room emit reaches no one.
    expect(emitCrisisResources('sess-own', { reason: 'high_risk', severity: 'high', riskScore: 91 })).toBe(true);

    const back = await client('owner');
    const cards = collect(back, 'session:crisis-emergency');
    const config = collect(back, CARD_DELIVERY_CONFIG_EVENT);
    back.emit('session:join', { sessionId: 'sess-own', cardAck: CARD_ACK_CAPABILITY });
    await flush(back);

    expect(config).toEqual([{ sessionId: 'sess-own', represent: false }]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ sessionId: 'sess-own', severity: 'high', riskScore: 91, reason: 'high_risk' });
    expect(cards[0].emitId).toMatch(/^[0-9a-f-]{36}$/);

    // It confirms; the server answers and records it against that card.
    expect(await sendAck(back, { sessionId: 'sess-own', emitIds: [cards[0].emitId], surface: 'card' })).toEqual({
      ok: true,
      recorded: true,
    });
    expect(store.marks).toEqual([{ sessionId: 'sess-own', keys: [cards[0].emitId], source: 'socket:card' }]);
    expect(delivery._cardDeliveryStateForTests('sess-own')).toMatchObject({ pending: null, timer: null });
  });

  it('a connected browser that says nothing is sent the same card again by the timer; its confirmation stops that', async () => {
    const browser = await client('owner');
    const cards = collect(browser, 'session:crisis-emergency');
    browser.emit('session:join', { sessionId: 'sess-own', cardAck: CARD_ACK_CAPABILITY });
    await flush(browser);
    emitCrisisResources('sess-own', { reason: 'high_risk', severity: 'high', riskScore: 91 });
    await new Promise((resolve) => setTimeout(resolve, CARD_REDELIVERY_DELAYS_MS[0] + 250));
    expect(cards).toHaveLength(2); // the room emit, then one timed re-send
    expect(cards[1]).toEqual(cards[0]);
    await sendAck(browser, { sessionId: 'sess-own', emitIds: [cards[0].emitId], surface: 'card' });
    expect(delivery._cardDeliveryStateForTests('sess-own').timer).toBeNull();
  }, 10_000);
});

describe('who is sent re-sends, and who may confirm', () => {
  it('a browser from before confirmation existed (no cardAck in its join) is treated exactly as before', async () => {
    emitCrisisResources('sess-own', { reason: 'high_risk', severity: 'high', riskScore: 91 });
    const legacy = await client('owner');
    const cards = collect(legacy, 'session:crisis-emergency');
    const config = collect(legacy, CARD_DELIVERY_CONFIG_EVENT);
    legacy.emit('session:join', { sessionId: 'sess-own' });
    await flush(legacy);
    expect(cards).toHaveLength(1); // the first-join replay main has always done
    expect(config).toEqual([]);
    expect(delivery._cardDeliveryStateForTests('sess-own')).toMatchObject({ sockets: 0, timer: null });
    expect(io.sockets.sockets.get(legacy.id!)!.data).toMatchObject({
      participantSessions: ['sess-own'],
      cardAck: false,
    });
  });

  it('staff monitoring the room are never sent a re-send and cannot confirm for the participant', async () => {
    emitCrisisResources('sess-own', { reason: 'high_risk', severity: 'high', riskScore: 91 });
    const emitId = delivery._cardDeliveryStateForTests('sess-own').pending;
    const staff = await client('researcher');
    const cards = collect(staff, 'session:crisis-emergency');
    staff.emit('session:join', { sessionId: 'sess-own', cardAck: CARD_ACK_CAPABILITY });
    await flush(staff);
    expect(cards).toEqual([]);
    expect(await sendAck(staff, { sessionId: 'sess-own', emitIds: [emitId], surface: 'card' })).toEqual({
      ok: false,
      recorded: false,
    });
    expect(store.marks).toEqual([]);
    expect(delivery._cardDeliveryStateForTests('sess-own').pending).toBe(emitId);
  });

  it('a participant cannot confirm a card of a session they did not join as its participant', async () => {
    emitCrisisResources('sess-own', { reason: 'high_risk', severity: 'high', riskScore: 91 });
    const emitId = delivery._cardDeliveryStateForTests('sess-own').pending;
    const stranger = await client('stranger');
    stranger.emit('session:join', { sessionId: 'sess-theirs', cardAck: CARD_ACK_CAPABILITY });
    await flush(stranger);
    expect(await sendAck(stranger, { sessionId: 'sess-own', emitIds: [emitId], surface: 'card' })).toEqual({
      ok: false,
      recorded: false,
    });
    // Naming their own session with the other session's card changes nothing either.
    await sendAck(stranger, { sessionId: 'sess-theirs', emitIds: [emitId], surface: 'card' });
    expect(delivery._cardDeliveryStateForTests('sess-own').pending).toBe(emitId);
  });

  it('a malformed confirmation is answered, not thrown on', async () => {
    const browser = await client('owner');
    browser.emit('session:join', { sessionId: 'sess-own', cardAck: CARD_ACK_CAPABILITY });
    await flush(browser);
    expect(await sendAck(browser, undefined)).toEqual({ ok: false, recorded: false });
    expect(await sendAck(browser, { sessionId: 'sess-own', emitIds: ['x'], surface: 'card' })).toEqual({
      ok: false,
      recorded: false,
    });
    browser.emit(CARD_ACK_EVENT, { sessionId: 'sess-own' }); // no callback at all
    await flush(browser);
  });

  it('a card closed while it was not on screen is accepted and confirms nothing', async () => {
    const browser = await client('owner');
    browser.emit('session:join', { sessionId: 'sess-own', cardAck: CARD_ACK_CAPABILITY });
    await flush(browser);
    emitCrisisResources('sess-own', { reason: 'high_risk', severity: 'high', riskScore: 91 });
    const emitId = delivery._cardDeliveryStateForTests('sess-own').pending;
    expect(await sendAck(browser, { sessionId: 'sess-own', emitIds: [emitId], surface: 'closed_unseen' })).toEqual({
      ok: true,
      recorded: true,
    });
    expect(store.marks).toEqual([]);
    expect(delivery._cardDeliveryStateForTests('sess-own').pending).toBe(emitId);
  });

  it('confirmations are rate-limited per socket: past the limit the answer is "not ok" and nothing is written', async () => {
    const browser = await client('owner');
    browser.emit('session:join', { sessionId: 'sess-own', cardAck: CARD_ACK_CAPABILITY });
    await flush(browser);
    const id = (n: number) => `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`;
    const answers: { ok: boolean }[] = [];
    for (let n = 0; n < CARD_ACK_SOCKET_LIMIT + 5; n++) {
      answers.push(await sendAck(browser, { sessionId: 'sess-own', emitIds: [id(n)], surface: 'card' }));
    }
    expect(answers.filter((a) => a.ok)).toHaveLength(CARD_ACK_SOCKET_LIMIT);
    expect(answers.slice(CARD_ACK_SOCKET_LIMIT).every((a) => !a.ok)).toBe(true);
    expect(store.marks).toHaveLength(CARD_ACK_SOCKET_LIMIT);
    // Another socket is not affected by this one's flood.
    const other = await client('owner');
    other.emit('session:join', { sessionId: 'sess-own', cardAck: CARD_ACK_CAPABILITY });
    await flush(other);
    expect((await sendAck(other, { sessionId: 'sess-own', emitIds: [id(999)], surface: 'card' })).ok).toBe(true);
  });

  it('leaving the room or disconnecting stops the timer for that socket', async () => {
    const browser = await client('owner');
    browser.emit('session:join', { sessionId: 'sess-own', cardAck: CARD_ACK_CAPABILITY });
    await flush(browser);
    emitCrisisResources('sess-own', { reason: 'high_risk', severity: 'high', riskScore: 91 });
    expect(delivery._cardDeliveryStateForTests('sess-own')).toMatchObject({ sockets: 1 });
    expect(delivery._cardDeliveryStateForTests('sess-own').timer).not.toBeNull();
    browser.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(delivery._cardDeliveryStateForTests('sess-own')).toMatchObject({ sockets: 0, timer: null });
    // Still owed.
    expect(delivery._cardDeliveryStateForTests('sess-own').pending).not.toBeNull();
  });
});
