// Crisis card delivery over HTTP (harness PRD wave 3): owner only. The
// ownership rule is the real isSessionOwner (utils/sessionOwnership.ts), not a
// stand-in: these tests are about who gets a card and who may confirm one.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const m = vi.hoisted(() => ({
  getSessionAccessInfo: vi.fn(),
  pendingCardsForPoll: vi.fn(),
  acknowledgeCards: vi.fn(),
  canAdminAccessSessionLive: vi.fn(),
  orgIdFor: vi.fn(),
}));
vi.mock('../../db/index.js', () => ({ getSessionAccessInfo: m.getSessionAccessInfo }));
vi.mock('../../services/crisisCardDelivery.service.js', () => ({
  pendingCardsForPoll: m.pendingCardsForPoll,
  acknowledgeCards: m.acknowledgeCards,
}));
// Staff would pass mayAccessSession for this session. They must not pass here.
vi.mock('../../middleware/caseload.js', () => ({ canAdminAccessSessionLive: m.canAdminAccessSessionLive }));
vi.mock('../../middleware/org.js', () => ({ orgIdFor: m.orgIdFor }));

import crisisCardsRoutes, { CARD_ACK_LIMIT_PER_MIN, CARD_POLL_LIMIT_PER_MIN } from './crisisCards.routes.js';

const SESSION_ID = 'sess-1';
const EMIT_ID = '0b0f2a52-6f0e-4d2a-9d55-3f1f5a8f1c11';
const CARD = {
  event: 'session:crisis-emergency',
  payload: { sessionId: SESSION_ID, severity: 'high', riskScore: 90, reason: 'high_risk', emitId: EMIT_ID },
};
const PENDING = `/api/sessions/${SESSION_ID}/crisis-cards/pending`;
const ACK = `/api/sessions/${SESSION_ID}/crisis-cards/ack`;

function makeApp(session: Record<string, unknown> | null) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (session) req.session = session as unknown as typeof req.session;
    next();
  });
  app.use(crisisCardsRoutes());
  return app;
}

const OWNER_BY_COOKIE = { ownedSessions: [SESSION_ID] };
const OWNER_BY_ACCOUNT = { userId: 42, userRole: 'participant' };
const NOT_OWNERS: [string, Record<string, unknown> | null][] = [
  ['no session at all', null],
  ['an anonymous browser that owns another session', { ownedSessions: ['sess-2'] }],
  ['another participant', { userId: 43, userRole: 'participant' }],
  // Staff of the same organization, who can open this session everywhere else.
  ['a researcher', { userId: 3, userRole: 'researcher' }],
  ['a therapist with this participant on their caseload', { userId: 7, userRole: 'therapist' }],
  ['a caseworker', { userId: 21, userRole: 'caseworker' }],
];

beforeEach(() => {
  vi.clearAllMocks();
  m.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 42, owner_organization_id: 1 });
  m.pendingCardsForPoll.mockResolvedValue({ cards: [CARD], represent: false });
  m.acknowledgeCards.mockResolvedValue({ accepted: true, recorded: true });
  m.canAdminAccessSessionLive.mockResolvedValue(true);
  m.orgIdFor.mockResolvedValue(1);
});

describe('GET /api/sessions/:id/crisis-cards/pending', () => {
  it("answers the session's unconfirmed card to the browser that created it", async () => {
    const res = await request(makeApp(OWNER_BY_COOKIE)).get(PENDING).expect(200);
    expect(res.body).toEqual({ cards: [CARD], represent: false });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(m.pendingCardsForPoll).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
  });

  it('and to the logged-in participant the session belongs to', async () => {
    const res = await request(makeApp(OWNER_BY_ACCOUNT)).get(PENDING).expect(200);
    expect(res.body.cards).toEqual([CARD]);
  });

  it.each(NOT_OWNERS)('gives nothing to %s: 403, and the card is not even read', async (_who, session) => {
    const res = await request(makeApp(session)).get(PENDING).expect(403);
    expect(res.body).toEqual({ error: 'Access denied' });
    expect(JSON.stringify(res.body)).not.toContain(EMIT_ID);
    expect(m.pendingCardsForPoll).not.toHaveBeenCalled();
  });

  it("the owner of one session gets nothing for another's", async () => {
    await request(makeApp({ ownedSessions: ['sess-2'] }))
      .get(PENDING)
      .expect(403);
    // And for their own, only their own is asked about.
    m.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: null });
    await request(makeApp({ ownedSessions: ['sess-2'] }))
      .get('/api/sessions/sess-2/crisis-cards/pending')
      .expect(200);
    expect(m.pendingCardsForPoll).toHaveBeenCalledExactlyOnceWith('sess-2');
  });

  it('a session that does not exist is a 404', async () => {
    m.getSessionAccessInfo.mockResolvedValue(null);
    await request(makeApp(OWNER_BY_COOKIE)).get(PENDING).expect(404);
    expect(m.pendingCardsForPoll).not.toHaveBeenCalled();
  });

  it('a failed lookup is a 500 (the browser asks again), never an empty list that reads as "no card"', async () => {
    m.getSessionAccessInfo.mockRejectedValue(new Error('pool exhausted'));
    const res = await request(makeApp(OWNER_BY_COOKIE)).get(PENDING).expect(500);
    expect(res.body.cards).toBeUndefined();
  });
});

describe('POST /api/sessions/:id/crisis-cards/ack', () => {
  const body = { emitIds: [EMIT_ID], surface: 'card' };

  it("records the owner's confirmation, as the HTTP channel", async () => {
    const res = await request(makeApp(OWNER_BY_COOKIE)).post(ACK).send(body).expect(200);
    expect(res.body).toEqual({ ok: true, recorded: true });
    expect(m.acknowledgeCards).toHaveBeenCalledExactlyOnceWith({
      sessionId: SESSION_ID,
      emitIds: [EMIT_ID],
      surface: 'card',
      channel: 'http',
    });
  });

  it('says so when the confirmation is held in memory but not yet in the record', async () => {
    m.acknowledgeCards.mockResolvedValue({ accepted: true, recorded: false });
    const res = await request(makeApp(OWNER_BY_ACCOUNT)).post(ACK).send(body).expect(200);
    expect(res.body).toEqual({ ok: true, recorded: false });
  });

  it.each(NOT_OWNERS)(
    'refuses %s: nobody but the participant can say the participant saw it',
    async (_who, session) => {
      await request(makeApp(session)).post(ACK).send(body).expect(403);
      expect(m.acknowledgeCards).not.toHaveBeenCalled();
    },
  );

  it('a confirmation the service does not accept is a 400', async () => {
    m.acknowledgeCards.mockResolvedValue({ accepted: false, recorded: false });
    await request(makeApp(OWNER_BY_COOKIE))
      .post(ACK)
      .send({ emitIds: ['x'], surface: 'card' })
      .expect(400);
    await request(makeApp(OWNER_BY_COOKIE)).post(ACK).send({}).expect(400);
  });

  it('a session that does not exist is a 404', async () => {
    m.getSessionAccessInfo.mockResolvedValue(null);
    await request(makeApp(OWNER_BY_COOKIE)).post(ACK).send(body).expect(404);
  });
});

describe('both routes are rate-limited', () => {
  it('the poll: past the limit a 429, which the browser reads as "ask again", and the card is not read', async () => {
    const app = makeApp(OWNER_BY_COOKIE);
    const agent = request(app);
    const statuses: number[] = [];
    for (let n = 0; n < CARD_POLL_LIMIT_PER_MIN + 3; n++) statuses.push((await agent.get(PENDING)).status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(CARD_POLL_LIMIT_PER_MIN);
    expect(statuses.slice(CARD_POLL_LIMIT_PER_MIN)).toEqual([429, 429, 429]);
    expect(m.pendingCardsForPoll).toHaveBeenCalledTimes(CARD_POLL_LIMIT_PER_MIN);
  });

  it('the confirmation: past the limit a 429 and nothing is recorded', async () => {
    const app = makeApp(OWNER_BY_COOKIE);
    const agent = request(app);
    const statuses: number[] = [];
    for (let n = 0; n < CARD_ACK_LIMIT_PER_MIN + 2; n++) {
      statuses.push((await agent.post(ACK).send({ emitIds: [EMIT_ID], surface: 'card' })).status);
    }
    expect(statuses.filter((status) => status === 200)).toHaveLength(CARD_ACK_LIMIT_PER_MIN);
    expect(statuses.slice(CARD_ACK_LIMIT_PER_MIN)).toEqual([429, 429]);
    expect(m.acknowledgeCards).toHaveBeenCalledTimes(CARD_ACK_LIMIT_PER_MIN);
  });

  it('a request that is refused for who it is still counts: probing other sessions is limited too', async () => {
    const app = makeApp({ ownedSessions: ['sess-2'] });
    const agent = request(app);
    let last = 0;
    for (let n = 0; n < CARD_POLL_LIMIT_PER_MIN + 1; n++) last = (await agent.get(PENDING)).status;
    expect(last).toBe(429);
    expect(m.pendingCardsForPoll).not.toHaveBeenCalled();
  });
});

describe('a card closed while it was not on screen', () => {
  it('is passed on as what it is, not as a confirmation', async () => {
    m.acknowledgeCards.mockResolvedValue({ accepted: true, recorded: true });
    await request(makeApp(OWNER_BY_COOKIE))
      .post(ACK)
      .send({ emitIds: [EMIT_ID], surface: 'closed_unseen' })
      .expect(200);
    expect(m.acknowledgeCards).toHaveBeenCalledExactlyOnceWith({
      sessionId: SESSION_ID,
      emitIds: [EMIT_ID],
      surface: 'closed_unseen',
      channel: 'http',
    });
  });
});
