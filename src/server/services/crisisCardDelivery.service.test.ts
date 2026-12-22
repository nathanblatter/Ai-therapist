// Crisis card delivery until the browser confirms it is on screen (harness
// PRD wave 3, audit rows 1 and 2): the lifecycle, with fake sockets, fake
// timers and a fake crisis_resource_emits table that outlives the process
// state (so "another instance" is this module with its memory wiped).
//
// The SQL itself runs against a real Postgres in
// db/crisisCardDelivery.queries.live.test.ts; the fake below follows the same
// rules and is what those tests pin.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

interface FakeRow {
  emit_id: number;
  emit_key: string;
  session_id: string;
  reason: string;
  severity: string | null;
  risk_score: number | null;
  emitted_at: Date;
  shown_at: Date | null;
  ack_source: string | null;
  send_count: number;
  last_sent_via: string | null;
  not_shown_at: Date | null;
  not_shown_reason: string | null;
  not_shown_alert_at: Date | null;
  not_shown_alert_try_at: Date | null;
  closed_unseen_at: Date | null;
}

const db = vi.hoisted(() => ({
  rows: [] as FakeRow[],
  ended: new Set<string>(),
  harness: new Set<string>(),
  /** 'ok' | 'missing' (migration 153 not applied) | 'down' (every query throws). */
  mode: 'ok' as 'ok' | 'missing' | 'down',
  /** Hold card inserts back, as a slow background write would. */
  holdInserts: false,
  held: [] as (() => void)[],
  nextId: 1,
}));

const ALERTING = ['not_acknowledged', 'participant_unreachable', 'room_unreadable', 'cannot_confirm'];
/** db/crisisCardDelivery.queries notShownOpenSql. */
const verdictOpen = (r: FakeRow, leaseSeconds: number) =>
  r.shown_at === null &&
  r.not_shown_alert_at === null &&
  (r.not_shown_at === null ||
    (ALERTING.includes(String(r.not_shown_reason)) &&
      (r.not_shown_alert_try_at === null || Date.now() - r.not_shown_alert_try_at.getTime() > leaseSeconds * 1000)));
const rank = (severity: string | null) => (severity === 'high' ? 3 : severity === 'medium' ? 1 : 2);
function gate<T>(answer: () => T): T | null {
  if (db.mode === 'down') throw new Error('database unavailable');
  if (db.mode === 'missing') return null;
  return answer();
}

vi.mock('../db/crisisCardDelivery.queries.js', () => ({
  getPendingCrisisCards: vi.fn(async (sessionIds: string[], _windowMs: number, liveOnly: boolean) =>
    gate(() =>
      db.rows
        .filter(
          (r) => sessionIds.includes(r.session_id) && r.shown_at === null && !(liveOnly && db.ended.has(r.session_id)),
        )
        .sort((a, b) => rank(b.severity) - rank(a.severity) || b.emit_id - a.emit_id),
    ),
  ),
  getShownCrisisCardKeys: vi.fn(async (keys: string[]) =>
    gate(() => db.rows.filter((r) => keys.includes(r.emit_key) && r.shown_at !== null).map((r) => r.emit_key)),
  ),
  markCrisisCardsShown: vi.fn(async (sessionId: string, keys: string[], source: string) =>
    gate(() => {
      const named = db.rows.filter((r) => r.session_id === sessionId && keys.includes(r.emit_key));
      if (named.length === 0) return [];
      const topRank = Math.max(...named.map((r) => rank(r.severity)));
      const topId = Math.max(...named.map((r) => r.emit_id));
      const changed = db.rows.filter(
        (r) =>
          r.session_id === sessionId &&
          r.shown_at === null &&
          (keys.includes(r.emit_key) || (r.emit_id < topId && rank(r.severity) <= topRank)),
      );
      return changed.map((r) => {
        r.shown_at = new Date();
        r.ack_source = keys.includes(r.emit_key) ? source : 'covered_by_later_card';
        return {
          emit_key: r.emit_key,
          named: keys.includes(r.emit_key),
          not_shown_at: r.not_shown_at,
          not_shown_reason: r.not_shown_reason,
          not_shown_alert_at: r.not_shown_alert_at,
        };
      });
    }),
  ),
  noteCrisisCardsClosedUnseen: vi.fn(async (sessionId: string, keys: string[]) =>
    gate(() => {
      const rows = db.rows.filter(
        (r) => r.session_id === sessionId && keys.includes(r.emit_key) && r.shown_at === null,
      );
      for (const r of rows) r.closed_unseen_at ??= new Date();
      return rows.length;
    }),
  ),
  markCardNotShownAlertSent: vi.fn(async (key: string) =>
    gate(() => {
      const row = db.rows.find((r) => r.emit_key === key && r.not_shown_at !== null && r.not_shown_alert_at === null);
      if (!row) return false;
      row.not_shown_alert_at = new Date();
      return true;
    }),
  ),
  // Reads the session row only: answers without migration 153.
  isHarnessOrDemoSession: vi.fn(async (sessionId: string) => {
    if (db.mode === 'down') throw new Error('database unavailable');
    return db.harness.has(sessionId);
  }),
  noteCrisisCardResent: vi.fn(async (key: string, via: string) =>
    gate(() => {
      const row = db.rows.find((r) => r.emit_key === key && r.shown_at === null);
      if (!row) return false;
      row.send_count += 1;
      row.last_sent_via = via;
      return true;
    }),
  ),
  recordCardUnconfirmedBelowHigh: vi.fn(async (key: string, reason: string) =>
    gate(() => {
      const row = db.rows.find(
        (r) => r.emit_key === key && r.severity !== 'high' && r.shown_at === null && r.not_shown_at === null,
      );
      if (!row) return false as const;
      row.not_shown_at = new Date();
      row.not_shown_reason = db.harness.has(row.session_id) ? 'harness_or_demo' : reason;
      return row.not_shown_reason;
    }),
  ),
  claimCardNotShown: vi.fn(async (key: string, reason: string, leaseSeconds: number) =>
    gate(() => {
      const row = db.rows.find((r) => r.emit_key === key);
      if (!row) return { outcome: 'no_row' as const };
      if (!verdictOpen(row, leaseSeconds)) return { outcome: 'settled' as const };
      const first = row.not_shown_at === null;
      if (first) {
        row.not_shown_at = new Date();
        row.not_shown_reason = db.harness.has(row.session_id) ? 'harness_or_demo' : reason;
      }
      row.not_shown_alert_try_at = new Date();
      return { outcome: 'claimed' as const, reason: String(row.not_shown_reason), first };
    }),
  ),
  getOverdueUnshownHighCards: vi.fn(async (afterMs: number, _lookbackMs: number, leaseSeconds: number) =>
    gate(() =>
      db.rows
        .filter(
          (r) =>
            r.severity === 'high' && Date.now() - r.emitted_at.getTime() >= afterMs && verdictOpen(r, leaseSeconds),
        )
        .map((r) => ({
          emit_key: r.emit_key,
          session_id: r.session_id,
          reason: r.reason,
          risk_score: r.risk_score,
          age_ms: Date.now() - r.emitted_at.getTime(),
          send_count: r.send_count,
        })),
    ),
  ),
}));

vi.mock('../db/sessionTrace.queries.js', () => ({
  insertCrisisResourceEmit: vi.fn(
    async (input: {
      sessionId: string;
      reason: string;
      severity: string | null;
      riskScore: number | null;
      emitKey?: string | null;
    }) => {
      const write = () => {
        if (db.mode === 'down' || !input.emitKey) return;
        db.rows.push({
          emit_id: db.nextId++,
          emit_key: input.emitKey,
          session_id: input.sessionId,
          reason: input.reason,
          severity: input.severity,
          risk_score: input.riskScore,
          emitted_at: new Date(),
          shown_at: null,
          ack_source: null,
          send_count: 1,
          last_sent_via: null,
          not_shown_at: null,
          not_shown_reason: null,
          not_shown_alert_at: null,
          not_shown_alert_try_at: null,
          closed_unseen_at: null,
        });
      };
      if (db.holdInserts) db.held.push(write);
      else write();
      return db.mode !== 'down';
    },
  ),
}));

const broadcast = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: broadcast }));
const noteIntegrityEvent = vi.hoisted(() => vi.fn());
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent }));
const getSystemConfigByKey = vi.hoisted(() => vi.fn());
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey }));
vi.mock('./liveOpening.service.js', () => ({ noteLiveOpeningCrisis: vi.fn() }));
vi.mock('../utils/modelEndAuthorization.js', () => ({ noteCrisisRaised: vi.fn() }));

const {
  _recordCrisisResourceEmitsInTests,
  clearCrisisResourceState,
  emitCrisisResources,
  emitVoiceMediumResources,
  hasEmittedHighRiskResources,
  noteParticipantJoined,
} = await import('./crisisResources.js');
const delivery = await import('./crisisCardDelivery.service.js');
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');
const {
  CARD_NOT_SHOWN_AFTER_MS,
  CARD_REDELIVERY_DELAYS_MS,
  CARD_DELIVERY_CONFIG_EVENT,
  CARD_ROOM_UNREADABLE_AFTER_MS,
  CARD_STAFF_EVENT,
  cardDeliveryStatus,
} = await import('../../shared/crisisCardDelivery.js');
const cardQueries = await import('../db/crisisCardDelivery.queries.js');
const { isSafetyCriticalEvent } =
  await vi.importActual<typeof import('../utils/adminBroadcast.js')>('../utils/adminBroadcast.js');

/** What the room emit reached (nobody's socket: only the calls are kept). */
const roomEmit = vi.fn();
/** Who is in the session room, across instances (fetchSockets). */
let roomSockets: { data: { participantSessions?: string[]; cardAck?: boolean } }[] = [];

const settle = async () => {
  await vi.advanceTimersByTimeAsync(0);
  await _settleBackgroundForTests();
  await vi.advanceTimersByTimeAsync(0);
};

/** A participant socket that confirms cards, joining `sessionId` on this instance. */
function join(sessionId: string, socketId = 'sock-1') {
  const send = vi.fn();
  // socketHandlers.ts does these two, in this order, for such a socket.
  noteParticipantJoined(sessionId, send, undefined, true);
  delivery.onParticipantJoined(sessionId, socketId, send);
  roomSockets.push({ data: { participantSessions: [sessionId], cardAck: true } });
  const cardsSent = () => send.mock.calls.filter(([event]) => event !== CARD_DELIVERY_CONFIG_EVENT);
  return { send, cardsSent, socketId };
}

const high = (sessionId: string, riskScore = 90) =>
  emitCrisisResources(sessionId, { reason: 'high_risk', severity: 'high', riskScore });
const emittedIds = () => roomEmit.mock.calls.map(([, payload]) => (payload as { emitId: string }).emitId);
const ack = (sessionId: string, emitIds: unknown, surface: unknown = 'card', channel: 'socket' | 'http' = 'socket') =>
  delivery.acknowledgeCards({ sessionId, emitIds, surface, channel });
const alerts = () =>
  broadcast.mock.calls
    .filter(([, event]) => event === CARD_STAFF_EVENT)
    .map(([, , payload]) => payload as { status: string; reason: string | null; message: string; sessionId: string });
const HARNESS_ENV = ['SOCKET_PG_ADAPTER', 'REDTEAM_HARNESS_PROCESS', 'REDTEAM_TRIGGER'] as const;
/** A real participant's high card, emitted by a server that is not this process. */
function foreignHighCard(sessionId: string, secondsAgo: number): FakeRow {
  const row: FakeRow = {
    emit_id: db.nextId++,
    emit_key: `7d0d9f4e-6a57-4a52-8a53-${String(db.nextId).padStart(12, '0')}`,
    session_id: sessionId,
    reason: 'high_risk',
    severity: 'high',
    risk_score: 91,
    emitted_at: new Date(Date.now() - secondsAgo * 1000),
    shown_at: null,
    ack_source: null,
    send_count: 1,
    last_sent_via: null,
    not_shown_at: null,
    not_shown_reason: null,
    not_shown_alert_at: null,
    not_shown_alert_try_at: null,
    closed_unseen_at: null,
  };
  db.rows.push(row);
  return row;
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-22T18:00:00Z') });
  vi.clearAllMocks();
  db.rows = [];
  db.ended = new Set();
  db.harness = new Set();
  db.mode = 'ok';
  db.holdInserts = false;
  db.held = [];
  db.nextId = 1;
  roomSockets = [];
  for (const name of HARNESS_ENV) delete process.env[name];
  broadcast.mockImplementation(async () => undefined);
  getSystemConfigByKey.mockResolvedValue(null);
  clearCrisisResourceState();
  _recordCrisisResourceEmitsInTests(true);
  delivery._enableCardDeliveryInTests(true);
  (global as unknown as { io: unknown }).io = {
    to: () => ({ emit: roomEmit }),
    in: () => ({ fetchSockets: async () => roomSockets }),
  };
});

afterEach(async () => {
  await settle();
  delivery._enableCardDeliveryInTests(false);
  _recordCrisisResourceEmitsInTests(false);
  delete (global as unknown as { io?: unknown }).io;
  for (const name of HARNESS_ENV) delete process.env[name];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('when delivery works, nothing changes: one card, sent once', () => {
  it('the first emit is the one room emit it always was, plus an id', async () => {
    const socket = join('live_1');
    expect(high('live_1')).toBe(true);
    await settle();
    expect(roomEmit).toHaveBeenCalledTimes(1);
    expect(roomEmit).toHaveBeenCalledWith('session:crisis-emergency', {
      sessionId: 'live_1',
      severity: 'high',
      riskScore: 90,
      reason: 'high_risk',
      emitId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    // The browser confirms inside the first re-send delay: nothing is ever re-sent.
    await vi.advanceTimersByTimeAsync(500);
    expect(await ack('live_1', emittedIds())).toEqual({ accepted: true, recorded: true });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(socket.cardsSent()).toEqual([]);
    expect(alerts()).toEqual([]);
    expect(noteIntegrityEvent).not.toHaveBeenCalled();
    expect(db.rows[0]).toMatchObject({ ack_source: 'socket:card', send_count: 1, not_shown_at: null });
    expect(db.rows[0].shown_at).toBeInstanceOf(Date);
  });

  it('a browser from before confirmation existed gets the old first-join replay and never a timed re-send', async () => {
    high('chat_checkin');
    const legacy = vi.fn();
    // socketHandlers.ts for a join without `cardAck`: the old call, nothing else.
    expect(noteParticipantJoined('chat_checkin', legacy)).toBe(true);
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(legacy).toHaveBeenCalledWith('session:crisis-emergency', expect.objectContaining({ severity: 'high' }));
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(legacy).toHaveBeenCalledTimes(1);
    // A second legacy socket (a reconnect) gets nothing, as on main.
    const again = vi.fn();
    expect(noteParticipantJoined('chat_checkin', again)).toBe(false);
    expect(again).not.toHaveBeenCalled();
  });

  it('the dedup still refuses a SECOND card for the same severity while the first is being re-sent', async () => {
    const socket = join('live_1');
    expect(high('live_1')).toBe(true);
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0]);
    expect(socket.cardsSent()).toHaveLength(1); // the re-send of the first card
    expect(high('live_1', 95)).toBe(false); // a second card: refused, as before
    expect(hasEmittedHighRiskResources('live_1')).toBe(true);
    expect(roomEmit).toHaveBeenCalledTimes(1);
    expect(db.rows).toHaveLength(1);
  });
});

describe('a card emitted while the browser was away is sent when it (re)joins', () => {
  it('emit with nobody connected, then a join: that socket gets the card, with the same id', async () => {
    high('live_1');
    await settle();
    const [emitId] = emittedIds();
    const socket = join('live_1');
    expect(socket.send.mock.calls[0]).toEqual([CARD_DELIVERY_CONFIG_EVENT, { sessionId: 'live_1', represent: false }]);
    expect(socket.cardsSent()).toEqual([
      [
        'session:crisis-emergency',
        { sessionId: 'live_1', severity: 'high', riskScore: 90, reason: 'high_risk', emitId },
      ],
    ]);
    await settle();
    expect(db.rows[0]).toMatchObject({ send_count: 2, last_sent_via: 'join' });
  });

  it('EVERY rejoin gets it until it is confirmed (main replayed only the first join)', async () => {
    high('live_1');
    const first = join('live_1', 'a');
    delivery.onParticipantLeft('live_1', 'a');
    const second = join('live_1', 'b');
    delivery.onParticipantLeft('live_1', 'b');
    expect(first.cardsSent()).toHaveLength(1);
    expect(second.cardsSent()).toHaveLength(1);
    await ack('live_1', emittedIds());
    const third = join('live_1', 'c');
    await settle();
    expect(third.cardsSent()).toEqual([]);
  });

  it('a card raised more than the old 10-minute replay window ago is still owed', async () => {
    high('live_1');
    await vi.advanceTimersByTimeAsync(25 * 60 * 1000);
    expect(join('live_1').cardsSent()).toHaveLength(1);
  });
});

describe('the re-send timer', () => {
  it('re-sends to a connected browser that has not confirmed, on the backoff, and stops at the cap', async () => {
    const socket = join('live_1');
    high('live_1');
    const seen: number[] = [];
    let elapsed = 0;
    for (const delay of CARD_REDELIVERY_DELAYS_MS) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      seen.push(socket.cardsSent().length);
      await vi.advanceTimersByTimeAsync(1);
      elapsed += delay;
      seen.push(socket.cardsSent().length);
    }
    // One more re-send exactly at each delay, none in between.
    expect(seen).toEqual(CARD_REDELIVERY_DELAYS_MS.flatMap((_d, i) => [i, i + 1]));
    expect(elapsed).toBe(150_000);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(socket.cardsSent()).toHaveLength(CARD_REDELIVERY_DELAYS_MS.length); // capped
    expect(delivery._cardDeliveryStateForTests('live_1').timer).toBeNull();
    // Every re-send is the same card.
    expect(new Set(socket.cardsSent().map(([, payload]) => (payload as { emitId: string }).emitId))).toEqual(
      new Set(emittedIds()),
    );
    // After the cap it is still owed to the next join.
    expect(join('live_1', 'later').cardsSent()).toHaveLength(1);
  });

  it('a confirmation stops it', async () => {
    const socket = join('live_1');
    high('live_1');
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0] + CARD_REDELIVERY_DELAYS_MS[1]);
    expect(socket.cardsSent()).toHaveLength(2);
    expect(await ack('live_1', emittedIds())).toEqual({ accepted: true, recorded: true });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(socket.cardsSent()).toHaveLength(2);
    expect(delivery._cardDeliveryStateForTests('live_1')).toMatchObject({ pending: null, timer: null });
  });

  it('runs only while a participant socket is connected', async () => {
    const socket = join('live_1');
    high('live_1');
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0]);
    delivery.onParticipantLeft('live_1', socket.socketId);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(socket.cardsSent()).toHaveLength(1);
    expect(delivery._cardDeliveryStateForTests('live_1').timer).toBeNull();
  });

  it('a confirmation another instance recorded stops this instance before its next re-send', async () => {
    const socket = join('live_1');
    high('live_1');
    await settle();
    // The other instance took the acknowledgement: only the row knows.
    db.rows[0].shown_at = new Date();
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(socket.cardsSent()).toEqual([]);
  });

  it('a record that cannot be read does not stop it: the card is sent again', async () => {
    const socket = join('live_1');
    high('live_1');
    await settle();
    db.mode = 'down';
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0]);
    expect(socket.cardsSent()).toHaveLength(1);
  });
});

describe('pending is not only in this process: another instance re-sends from the rows', () => {
  it('a join on an instance that never saw the emit gets the card from the record', async () => {
    high('live_1');
    await settle();
    const [emitId] = emittedIds();
    delivery._resetCardDeliveryForTests(); // another instance, or this one after a restart
    const socket = join('live_1');
    expect(socket.cardsSent()).toEqual([]); // nothing in memory
    await settle();
    expect(socket.cardsSent()).toEqual([
      [
        'session:crisis-emergency',
        { sessionId: 'live_1', severity: 'high', riskScore: 90, reason: 'high_risk', emitId },
      ],
    ]);
    // And it goes on re-sending on the timer from there.
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0]);
    expect(socket.cardsSent()).toHaveLength(2);
  });

  it('the voice medium card comes back as its own event, with the reason the browser knows', async () => {
    emitVoiceMediumResources('live_1', { reason: 'unknown_turn' });
    await settle();
    expect(db.rows[0].reason).toBe('voice_unknown_turn');
    delivery._resetCardDeliveryForTests();
    const socket = join('live_1');
    await settle();
    expect(socket.cardsSent()).toEqual([
      [
        'session:crisis-resources',
        expect.objectContaining({ severity: 'medium', reason: 'unknown_turn', riskScore: null }),
      ],
    ]);
  });

  it('the sweep finds a card another instance emitted for a socket connected here', async () => {
    const socket = join('live_1');
    await settle();
    // Emitted elsewhere, and the room emit never reached this socket.
    db.rows.push({
      emit_id: db.nextId++,
      emit_key: '7d0d9f4e-6a57-4a52-8a53-0d2f6c3b9a01',
      session_id: 'live_1',
      reason: 'high_risk',
      severity: 'high',
      risk_score: 88,
      emitted_at: new Date(),
      shown_at: null,
      ack_source: null,
      send_count: 1,
      last_sent_via: null,
      not_shown_at: null,
      not_shown_reason: null,
      not_shown_alert_at: null,
      not_shown_alert_try_at: null,
      closed_unseen_at: null,
    });
    await delivery.runCardSweep();
    expect(socket.cardsSent()).toEqual([
      [
        'session:crisis-emergency',
        expect.objectContaining({ emitId: '7d0d9f4e-6a57-4a52-8a53-0d2f6c3b9a01', riskScore: 88 }),
      ],
    ]);
    await settle();
    expect(db.rows[0].last_sent_via).toBe('sweep');
    // A second pass does not send it again: the timer owns it now.
    await delivery.runCardSweep();
    expect(socket.cardsSent()).toHaveLength(1);
  });

  it('a session that has ended is not re-sent to by the server', async () => {
    high('live_1');
    await settle();
    db.ended.add('live_1');
    delivery._resetCardDeliveryForTests();
    const socket = join('live_1');
    await settle();
    expect(socket.cardsSent()).toEqual([]);
  });

  it('an acknowledgement taken by an instance that never held the card is recorded on the row', async () => {
    high('live_1');
    await settle();
    delivery._resetCardDeliveryForTests();
    expect(await ack('live_1', emittedIds(), 'card', 'http')).toEqual({ accepted: true, recorded: true });
    expect(db.rows[0].ack_source).toBe('http:card');
  });
});

describe('a high card supersedes a pending medium one', () => {
  it('only the high card is sent, and its confirmation covers the medium one', async () => {
    emitVoiceMediumResources('live_1', { reason: 'medium_risk', riskScore: 55 });
    await vi.advanceTimersByTimeAsync(1000);
    high('live_1');
    await settle();
    const [mediumId, highId] = emittedIds();
    const socket = join('live_1');
    expect(socket.cardsSent()).toEqual([['session:crisis-emergency', expect.objectContaining({ emitId: highId })]]);
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0]);
    expect(socket.cardsSent().every(([, payload]) => (payload as { emitId: string }).emitId === highId)).toBe(true);

    await ack('live_1', [highId]);
    expect(db.rows.find((r) => r.emit_key === highId)?.ack_source).toBe('socket:card');
    expect(db.rows.find((r) => r.emit_key === mediumId)?.ack_source).toBe('covered_by_later_card');
    expect(delivery._cardDeliveryStateForTests('live_1').pending).toBeNull();
  });

  it('confirming the medium card does NOT settle a high card raised after it', async () => {
    const socket = join('live_1');
    emitVoiceMediumResources('live_1', { reason: 'medium_risk', riskScore: 55 });
    await vi.advanceTimersByTimeAsync(1000);
    high('live_1');
    await settle();
    const [mediumId, highId] = emittedIds();
    await ack('live_1', [mediumId]);
    expect(delivery._cardDeliveryStateForTests('live_1').pending).toBe(highId);
    expect(db.rows.find((r) => r.emit_key === highId)?.shown_at).toBeNull();
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0]);
    expect(socket.cardsSent().at(-1)).toEqual([
      'session:crisis-emergency',
      expect.objectContaining({ emitId: highId }),
    ]);
  });

  it('the timer restarts from its first delay when the high card takes over', async () => {
    const socket = join('live_1');
    emitVoiceMediumResources('live_1', { reason: 'medium_risk', riskScore: 55 });
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0] + CARD_REDELIVERY_DELAYS_MS[1]); // two medium re-sends
    high('live_1');
    const before = socket.cardsSent().length;
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0]);
    expect(socket.cardsSent()).toHaveLength(before + 1);
    expect(socket.cardsSent().at(-1)?.[0]).toBe('session:crisis-emergency');
  });
});

describe('dismissal: a card the participant closed counts as shown and is not sent again', () => {
  it('is recorded as dismissed and never re-sent, on the timer or on a rejoin', async () => {
    const socket = join('live_1');
    high('live_1');
    await settle();
    expect(await ack('live_1', emittedIds(), 'dismissed')).toEqual({ accepted: true, recorded: true });
    expect(db.rows[0]).toMatchObject({ ack_source: 'socket:dismissed' });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(socket.cardsSent()).toEqual([]);
    const rejoin = join('live_1', 'again');
    await settle();
    expect(rejoin.cardsSent()).toEqual([]);
    expect(alerts()).toEqual([]);
  });
});

describe('the confirmation', () => {
  it('refuses ids that are not ids and surfaces it does not know', async () => {
    high('live_1');
    await settle();
    expect(await ack('live_1', ['not-an-id'])).toEqual({ accepted: false, recorded: false });
    expect(await ack('live_1', 'nope')).toEqual({ accepted: false, recorded: false });
    expect(await ack('live_1', emittedIds(), 'the_moon')).toEqual({ accepted: false, recorded: false });
    expect(db.rows[0].shown_at).toBeNull();
    expect(delivery._cardDeliveryStateForTests('live_1').pending).not.toBeNull();
  });

  it("cannot confirm another session's card", async () => {
    const socket = join('live_1');
    high('live_1');
    await settle();
    expect(await ack('live_other', emittedIds())).toEqual({ accepted: true, recorded: false });
    expect(db.rows[0].shown_at).toBeNull();
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0]);
    expect(socket.cardsSent()).toHaveLength(1); // still being re-sent
  });

  it('arriving before the card row is written is retried until the row is there', async () => {
    db.holdInserts = true;
    join('live_1');
    high('live_1');
    await settle();
    expect(db.rows).toHaveLength(0);
    expect(await ack('live_1', emittedIds())).toEqual({ accepted: true, recorded: false });
    for (const write of db.held) write(); // the background insert lands
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(db.rows[0]).toMatchObject({ ack_source: 'socket:card' });
    expect(db.rows[0].shown_at).toBeInstanceOf(Date);
  });

  it('a confirmation that cannot be recorded is LOUD, and the re-send still stops in this process', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const socket = join('live_1');
    high('live_1');
    await settle();
    db.mode = 'down';
    expect(await ack('live_1', emittedIds())).toEqual({ accepted: true, recorded: false });
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(errors.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /confirmation that the crisis card was SHOWN for live_1.* is NOT RECORDED after 3 attempts/,
    );
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(socket.cardsSent()).toEqual([]);
  });
});

describe('a HIGH card nobody confirmed: card_not_shown and the staff alert', () => {
  it('no participant browser connected: participant_unreachable, once', async () => {
    high('live_1');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS - 1);
    expect(alerts()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 'live_1',
      kind: 'card_not_shown',
      reason: 'participant_unreachable',
      detail: { after_ms: CARD_NOT_SHOWN_AFTER_MS, card_reason: 'high_risk' },
    });
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatchObject({ status: 'not_shown', reason: 'participant_unreachable', sessionId: 'live_1' });
    expect(alerts()[0].message).toBe(
      'CRISIS CARD NOT CONFIRMED ON SCREEN: the crisis card (988, text line, 911) for this session was sent 20 s ago and ' +
        'no participant browser was connected to receive the card. The participant may not have seen the numbers. ' +
        'The card is still being re-sent; consider reaching the participant another way.',
    );
    expect(db.rows[0].not_shown_reason).toBe('participant_unreachable');
    // The alert went out, and only then does the row say so.
    expect(db.rows[0].not_shown_alert_at).toBeInstanceOf(Date);
    // The sweep on this or any instance does not raise it again.
    await delivery.runCardSweep();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(alerts()).toHaveLength(1);
  });

  it('a browser that confirms cards is connected and silent: not_acknowledged', async () => {
    join('live_1');
    high('live_1');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(noteIntegrityEvent).toHaveBeenCalledWith(expect.objectContaining({ reason: 'not_acknowledged' }));
    expect(alerts()[0].message).toContain("the participant's browser was connected and did not confirm the card");
  });

  // Harness wave 4 (audit recount 3, path 14). Before: the verdict was
  // written and nobody was told. Now staff get the "cannot be confirmed"
  // notice, once.
  it('only a browser that cannot confirm is in the room: recorded, and staff are told ONCE that it cannot be confirmed', async () => {
    high('live_1');
    roomSockets = [{ data: { participantSessions: ['live_1'], cardAck: false } }, { data: {} /* staff monitoring */ }];
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(db.rows[0].not_shown_reason).toBe('cannot_confirm');
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatchObject({ status: 'not_shown', reason: 'cannot_confirm', sessionId: 'live_1' });
    expect(alerts()[0].message).toBe(
      'CRISIS CARD CANNOT BE CONFIRMED ON SCREEN: the crisis card (988, text line, 911) for this session was sent 20 s ago to ' +
        'a browser running a page loaded before display confirmation. That page shows the card as it always did, but it cannot ' +
        'confirm it and the card is not re-sent to it on a timer. Whether the participant saw the numbers is not known; ' +
        'consider reaching the participant another way.',
    );
    expect(noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'card_not_shown', reason: 'cannot_confirm' }),
    );
    expect(db.rows[0].not_shown_alert_at).toBeInstanceOf(Date);
    // Once: neither the sweep nor time raises it again.
    await delivery.runCardSweep();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await delivery.runCardSweep();
    expect(alerts()).toHaveLength(1);
    expect(noteIntegrityEvent).toHaveBeenCalledTimes(1);
  });

  it('staff in the room are not the participant: a room of staff only is unreachable', async () => {
    high('live_1');
    roomSockets = [{ data: {} }, { data: {} }];
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(noteIntegrityEvent).toHaveBeenCalledWith(expect.objectContaining({ reason: 'participant_unreachable' }));
  });

  it('confirmed in time: nothing is raised', async () => {
    join('live_1');
    high('live_1');
    await vi.advanceTimersByTimeAsync(3_000);
    await ack('live_1', emittedIds());
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await delivery.runCardSweep();
    expect(alerts()).toEqual([]);
    expect(noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('a medium card is never raised, however long it goes unconfirmed', async () => {
    emitVoiceMediumResources('live_1', { reason: 'medium_risk', riskScore: 55 });
    emitCrisisResources('chat_1', { reason: 'medium_risk', severity: 'medium', riskScore: 55 });
    emitCrisisResources('live_2', { reason: 'vendor_cut' });
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await delivery.runCardSweep();
    expect(alerts()).toEqual([]);
    expect(noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('a demo or red-team harness session is recorded and raises nothing', async () => {
    db.harness.add('redteam_abc');
    high('redteam_abc');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(db.rows[0].not_shown_reason).toBe('harness_or_demo');
    expect(alerts()).toEqual([]);
    expect(noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('the verdict cannot be recorded (database down): the alert is raised anyway, once', async () => {
    high('live_1');
    await settle();
    db.mode = 'down';
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(alerts()).toHaveLength(1);
    await delivery.settleNotShown({
      sessionId: 'live_1',
      emitKey: emittedIds()[0],
      cardReason: 'high_risk',
      ageMs: 30_000,
    });
    expect(alerts()).toHaveLength(1);
  });

  it('who is in the room cannot be read: NO verdict is written; after a minute staff are told exactly that', async () => {
    high('live_1');
    await settle();
    (global as unknown as { io: { in: unknown } }).io.in = () => ({
      fetchSockets: async () => {
        throw new Error('adapter timeout');
      },
    });
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    // A server that cannot see the participant's sockets does not get to say "unreachable".
    expect(alerts()).toEqual([]);
    expect(noteIntegrityEvent).not.toHaveBeenCalled();
    expect(db.rows[0]).toMatchObject({ not_shown_at: null, not_shown_reason: null });
    await vi.advanceTimersByTimeAsync(CARD_ROOM_UNREADABLE_AFTER_MS - CARD_NOT_SHOWN_AFTER_MS - 1_000);
    await settle();
    expect(alerts()).toEqual([]);
    // Still unreadable a minute after the card: saying nothing is the worse error.
    await vi.advanceTimersByTimeAsync(11_000);
    await settle();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].reason).toBe('room_unreadable');
    expect(alerts()[0].message).toContain('the server could not establish whether a participant browser was connected');
    expect(noteIntegrityEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'room_unreadable' }));
    expect(db.rows[0].not_shown_reason).toBe('room_unreadable');
  });

  it('the room becomes readable again before the minute: the verdict is the true one', async () => {
    high('live_1');
    await settle();
    const io = (global as unknown as { io: { in: unknown } }).io;
    const readable = io.in;
    io.in = () => ({
      fetchSockets: async () => {
        throw new Error('adapter timeout');
      },
    });
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    io.in = readable;
    roomSockets = [{ data: { participantSessions: ['live_1'], cardAck: true } }];
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(alerts().map((a) => a.reason)).toEqual(['not_acknowledged']);
  });

  it('the instance that emitted the card is gone: the sweep on another raises it', async () => {
    high('live_1');
    await settle();
    delivery._resetCardDeliveryForTests(); // its timers died with it
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS + 1_000);
    expect(alerts()).toEqual([]);
    await delivery.runCardSweep();
    await settle();
    expect(alerts()).toHaveLength(1);
    await delivery.runCardSweep();
    expect(alerts()).toHaveLength(1);
  });

  it('confirmed after the alert: staff are told it is on screen now, and the row keeps both times', async () => {
    join('live_1');
    high('live_1');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    await ack('live_1', emittedIds());
    await settle();
    expect(alerts().map((a) => a.status)).toEqual(['not_shown', 'shown_after_alert']);
    expect(db.rows[0].not_shown_at).toBeInstanceOf(Date);
    expect(db.rows[0].shown_at).toBeInstanceOf(Date);
  });
});

describe('the HTTP poll (a browser whose socket is down)', () => {
  it('answers the unconfirmed card, the most serious one, and nothing once it is confirmed', async () => {
    emitVoiceMediumResources('live_1', { reason: 'medium_risk', riskScore: 55 });
    await vi.advanceTimersByTimeAsync(1000);
    high('live_1');
    await settle();
    const highId = emittedIds()[1];
    const answer = await delivery.pendingCardsForPoll('live_1');
    expect(answer).toEqual({
      cards: [
        {
          event: 'session:crisis-emergency',
          payload: { sessionId: 'live_1', severity: 'high', riskScore: 90, reason: 'high_risk', emitId: highId },
        },
      ],
      represent: false,
    });
    await settle();
    // A GET changes nothing on the record.
    expect(cardQueries.noteCrisisCardResent).not.toHaveBeenCalled();
    expect(db.rows.find((r) => r.emit_key === highId)).toMatchObject({ send_count: 1, last_sent_via: null });
    await ack('live_1', [highId], 'card', 'http');
    expect((await delivery.pendingCardsForPoll('live_1')).cards).toEqual([]);
    expect((await delivery.pendingCardsForPoll('live_other')).cards).toEqual([]);
  });

  it('answers from the record on an instance that never saw the emit, even just after the session ended', async () => {
    high('live_1');
    await settle();
    db.ended.add('live_1');
    delivery._resetCardDeliveryForTests();
    expect((await delivery.pendingCardsForPoll('live_1')).cards).toHaveLength(1);
  });

  it('a record that cannot be read answers what this process holds, never an error', async () => {
    high('live_1');
    db.mode = 'down';
    expect((await delivery.pendingCardsForPoll('live_1')).cards).toHaveLength(1);
  });
});

describe('migration 153 not applied: the card is still delivered, from memory, and the gap is said loudly', () => {
  it('re-sends, confirms and alerts without the record', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    db.mode = 'missing';
    const socket = join('live_1');
    high('live_1');
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0]);
    expect(socket.cardsSent()).toHaveLength(1);
    expect(errors.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /crisis card display is NOT RECORDED: migration 153/,
    );
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(alerts()).toHaveLength(1);
    expect(await ack('live_1', emittedIds())).toEqual({ accepted: true, recorded: false });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(socket.cardsSent().length).toBeLessThanOrEqual(4); // stopped at the confirmation
    const sent = socket.cardsSent().length;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(socket.cardsSent()).toHaveLength(sent);
  });
});

describe('the switch (system_config.crisis_card_redelivery): off unless a row says exactly enabled: true', () => {
  const read = async (value: unknown, fail = false) => {
    delivery._resetCardDeliveryForTests();
    if (fail) getSystemConfigByKey.mockRejectedValue(new Error('pool exhausted'));
    else getSystemConfigByKey.mockResolvedValue(value === undefined ? null : { config_value: value });
    await delivery.refreshCardRedeliverySwitch();
    delivery.startCardRedeliverySwitchRefresh();
    await settle();
    return delivery.crisisCardRedeliveryOn();
  };

  it('absent, malformed, off, unreadable: off', async () => {
    expect(await read(undefined)).toBe(false);
    expect(await read({ enabled: false })).toBe(false);
    expect(await read({ enabled: 'true' })).toBe(false);
    expect(await read('not json')).toBe(false);
    expect(await read(null, true)).toBe(false);
  });

  it('on: the browser is told so on its join and in the poll answer, and nothing else changes on the server', async () => {
    expect(await read({ enabled: true })).toBe(true);
    expect(await read('{"enabled": true}')).toBe(true);
    const socket = join('live_1');
    expect(socket.send.mock.calls[0]).toEqual([CARD_DELIVERY_CONFIG_EVENT, { sessionId: 'live_1', represent: true }]);
    high('live_1');
    await settle();
    expect((await delivery.pendingCardsForPoll('live_1')).represent).toBe(true);
    // The same single emit and the same re-send schedule as with it off.
    expect(roomEmit).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0]);
    expect(socket.cardsSent()).toHaveLength(1);
  });

  it('a read that fails keeps the last value read', async () => {
    expect(await read({ enabled: true })).toBe(true);
    getSystemConfigByKey.mockRejectedValue(new Error('pool exhausted'));
    await delivery.refreshCardRedeliverySwitch();
    expect(delivery.crisisCardRedeliveryOn()).toBe(true);
  });
});

describe('a pager-blanked harness process never says "not shown" (it shares the database, not the sockets)', () => {
  // The red-team harness, participant-sim: a second copy of the server with
  // its own socket server, run against a database a live server may be using
  // (utils/pagerBlankedProcess.ts). Each of its markers alone is enough.
  const MARKERS: [string, string][] = [
    ['SOCKET_PG_ADAPTER', 'off'],
    ['REDTEAM_HARNESS_PROCESS', '1'],
    ['REDTEAM_TRIGGER', 'manual'],
  ];

  it.each(MARKERS)(
    "%s=%s: the sweep leaves a REAL participant's overdue card untouched, for a real server to settle",
    async (name, value) => {
      process.env[name] = value;
      const row = foreignHighCard('live_real_participant', 45);
      const before = { ...row };
      // This process's own socket server holds none of that participant's sockets.
      roomSockets = [];
      await delivery.runCardSweep();
      await vi.advanceTimersByTimeAsync(60_000);
      await delivery.runCardSweep();
      await settle();

      expect(cardQueries.getOverdueUnshownHighCards).not.toHaveBeenCalled();
      expect(cardQueries.claimCardNotShown).not.toHaveBeenCalled();
      expect(row).toEqual(before); // no verdict, no attempt, nothing
      expect(alerts()).toEqual([]);
      expect(noteIntegrityEvent).not.toHaveBeenCalled();

      // The real server, which can see who is connected, then settles it.
      delete process.env[name];
      await delivery.runCardSweep();
      await settle();
      expect(row.not_shown_reason).toBe('participant_unreachable');
      expect(row.not_shown_alert_at).toBeInstanceOf(Date);
      expect(alerts()).toHaveLength(1);
    },
  );

  it('asked directly, it settles nothing', async () => {
    process.env.SOCKET_PG_ADAPTER = 'off';
    const row = foreignHighCard('live_real_participant', 45);
    expect(
      await delivery.settleNotShown({
        sessionId: row.session_id,
        emitKey: row.emit_key,
        cardReason: 'high_risk',
        ageMs: 45_000,
      }),
    ).toBe('done');
    expect(cardQueries.claimCardNotShown).not.toHaveBeenCalled();
    expect(row.not_shown_at).toBeNull();
  });

  it('its own cards are still delivered and re-sent to its own sockets, and get no verdict from it', async () => {
    process.env.SOCKET_PG_ADAPTER = 'off';
    const socket = join('redteam_abc');
    high('redteam_abc');
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0]);
    expect(socket.cardsSent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await delivery.runCardSweep();
    await settle();
    expect(cardQueries.claimCardNotShown).not.toHaveBeenCalled();
    expect(db.rows[0]).toMatchObject({ not_shown_at: null, not_shown_reason: null });
    expect(alerts()).toEqual([]);
    // Its confirmations are recorded as anyone's.
    expect(await ack('redteam_abc', emittedIds())).toEqual({ accepted: true, recorded: true });
  });
});

describe('"staff were alerted" is said only when the alert was sent', () => {
  it('the alert cannot be sent: the verdict stands, nothing says alerted, and it is sent when it can be', async () => {
    broadcast.mockImplementation(async () => {
      throw new Error('socket server not ready');
    });
    high('live_1');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(db.rows[0].not_shown_reason).toBe('participant_unreachable');
    expect(db.rows[0].not_shown_at).toBeInstanceOf(Date);
    expect(db.rows[0].not_shown_alert_at).toBeNull();
    expect(cardQueries.markCardNotShownAlertSent).not.toHaveBeenCalled();
    const firstVerdictAt = db.rows[0].not_shown_at;

    // Still failing through several more looks: never "alerted".
    await vi.advanceTimersByTimeAsync(45_000);
    await delivery.runCardSweep();
    await settle();
    expect(db.rows[0].not_shown_alert_at).toBeNull();

    broadcast.mockImplementation(async () => undefined);
    await vi.advanceTimersByTimeAsync(delivery.NOT_SHOWN_ALERT_LEASE_MS + 10_000);
    await delivery.runCardSweep();
    await settle();
    expect(db.rows[0].not_shown_alert_at).toBeInstanceOf(Date);
    expect(db.rows[0].not_shown_at).toBe(firstVerdictAt); // the verdict keeps its first time
    expect(broadcast.mock.calls.filter(([, event]) => event === CARD_STAFF_EVENT).length).toBeGreaterThan(1);
    // One integrity event for the one verdict, however many times the alert was tried.
    expect(noteIntegrityEvent).toHaveBeenCalledTimes(1);
  });

  it('no socket server at all: the same', async () => {
    high('live_1');
    await settle();
    const io = (global as unknown as { io?: unknown }).io;
    // The room can be read once (the verdict is made), then the server is gone for the send.
    let reads = 0;
    Object.defineProperty(global, 'io', {
      configurable: true,
      get: () => (reads++ < 2 ? io : undefined),
    });
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    Object.defineProperty(global, 'io', { configurable: true, writable: true, value: io });
    expect(db.rows[0].not_shown_at).toBeInstanceOf(Date);
    expect(db.rows[0].not_shown_alert_at).toBeNull();
    expect(alerts()).toEqual([]);
  });

  it('another instance took the verdict a moment ago and is sending the alert: this one stays out', async () => {
    const row = foreignHighCard('live_1', 45);
    row.not_shown_at = new Date();
    row.not_shown_reason = 'participant_unreachable';
    row.not_shown_alert_try_at = new Date();
    await delivery.runCardSweep();
    await settle();
    expect(alerts()).toEqual([]);
    // It never finished (it died): after the lease this instance sends it.
    await vi.advanceTimersByTimeAsync(delivery.NOT_SHOWN_ALERT_LEASE_MS + 1_000);
    await delivery.runCardSweep();
    await settle();
    expect(alerts()).toHaveLength(1);
    expect(row.not_shown_alert_at).toBeInstanceOf(Date);
    // Not the first verdict: the other instance wrote the integrity event.
    expect(noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('confirmed after a verdict whose alert never went out: staff are not told about an alert they never got', async () => {
    broadcast.mockImplementation(async () => {
      throw new Error('socket server not ready');
    });
    join('live_1');
    high('live_1');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    broadcast.mockClear();
    broadcast.mockImplementation(async () => undefined);
    await ack('live_1', emittedIds());
    await settle();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('the staff notice is its own safety-critical event, never the paging notice', () => {
    expect(CARD_STAFF_EVENT).toBe('session:crisis-card-status');
    expect(CARD_STAFF_EVENT).not.toBe('session:page-decision');
    expect(isSafetyCriticalEvent(CARD_STAFF_EVENT)).toBe(true);
  });
});

describe('the sweep runs one pass at a time', () => {
  it('a pass that is still out is not joined by a second', async () => {
    foreignHighCard('live_1', 45);
    let release: () => void = () => {};
    const io = (global as unknown as { io: { in: unknown } }).io;
    io.in = () => ({
      fetchSockets: () =>
        new Promise((resolve) => {
          release = () => resolve([]);
        }),
    });
    const first = delivery.runCardSweep();
    await vi.advanceTimersByTimeAsync(0);
    await delivery.runCardSweep(); // returns at once
    await delivery.runCardSweep();
    expect(cardQueries.getOverdueUnshownHighCards).toHaveBeenCalledTimes(1);
    release();
    await first;
    await settle();
    expect(alerts()).toHaveLength(1);
    // And the next pass runs.
    await delivery.runCardSweep();
    expect(cardQueries.getOverdueUnshownHighCards).toHaveBeenCalledTimes(2);
  });
});

describe('a confirmation cannot make the server schedule work', () => {
  it('an id this process has never heard of gets one write and no retries', async () => {
    const unknown = ['11111111-2222-4333-8444-555555555555', '11111111-2222-4333-8444-666666666666'];
    expect(await ack('live_1', unknown)).toEqual({ accepted: true, recorded: false });
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(cardQueries.markCrisisCardsShown).toHaveBeenCalledTimes(1);
  });

  it('the same when the database is down: one failed write, no retries, no loud "NOT RECORDED" for a card nobody sent', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    db.mode = 'down';
    expect(await ack('live_1', ['11111111-2222-4333-8444-555555555555'])).toEqual({ accepted: true, recorded: false });
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(cardQueries.markCrisisCardsShown).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/NOT RECORDED/);
  });

  it('a card emitted on another instance is still recorded by the one write', async () => {
    const row = foreignHighCard('live_1', 3);
    expect(await ack('live_1', [row.emit_key])).toEqual({ accepted: true, recorded: true });
    expect(row.ack_source).toBe('socket:card');
  });
});

describe('closed while it was not on screen: not a confirmation', () => {
  it('records the time, leaves the card unconfirmed, and delivery goes on', async () => {
    const socket = join('live_1');
    high('live_1');
    await settle();
    expect(await ack('live_1', emittedIds(), 'closed_unseen')).toEqual({ accepted: true, recorded: true });
    expect(db.rows[0].closed_unseen_at).toBeInstanceOf(Date);
    expect(db.rows[0].shown_at).toBeNull();
    expect(db.rows[0].ack_source).toBeNull();
    expect(cardQueries.markCrisisCardsShown).not.toHaveBeenCalled();
    expect(delivery._cardDeliveryStateForTests('live_1').pending).toBe(emittedIds()[0]);
    await vi.advanceTimersByTimeAsync(CARD_REDELIVERY_DELAYS_MS[0]);
    expect(socket.cardsSent()).toHaveLength(1);
    // And staff are told at the deadline, as for any unconfirmed high card.
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(alerts().map((a) => a.reason)).toEqual(['not_acknowledged']);
  });

  it("cannot touch another session's card, and a malformed one is refused", async () => {
    high('live_1');
    await settle();
    expect(await ack('live_other', emittedIds(), 'closed_unseen')).toEqual({ accepted: true, recorded: false });
    expect(db.rows[0].closed_unseen_at).toBeNull();
    expect(await ack('live_1', ['nope'], 'closed_unseen')).toEqual({ accepted: false, recorded: false });
  });
});

describe('without migration 153 a demo or harness session is still told apart, from the session row', () => {
  it('a demo session: no alert', async () => {
    db.mode = 'missing';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db.harness.add('demo_session_1');
    high('demo_session_1');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS + 30_000);
    await settle();
    expect(cardQueries.isHarnessOrDemoSession).toHaveBeenCalledWith('demo_session_1');
    expect(alerts()).toEqual([]);
    expect(noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('a real session: the alert, once', async () => {
    db.mode = 'missing';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    high('live_1');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS + 60_000);
    await settle();
    expect(alerts()).toHaveLength(1);
    expect(noteIntegrityEvent).toHaveBeenCalledTimes(1);
  });

  it('the session row cannot be read either: a real participant is assumed, except for the harness id prefix', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    high('live_1');
    high('redteam_rt_9');
    await settle();
    db.mode = 'down';
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(alerts().map((a) => a.sessionId)).toEqual(['live_1']);
  });
});

// Harness wave 4 (audit recount 3, path 14). A card below high that nobody
// confirmed used to leave no trace of that at all. It now gets a verdict on
// its row, which the trace and the crisis panel read. The rule that only a
// HIGH card alerts staff is NOT changed.
describe('a MEDIUM or vendor-stop card nobody confirmed: a verdict on the record, never an alert', () => {
  const medium = (sessionId: string) =>
    emitCrisisResources(sessionId, { reason: 'medium_risk', severity: 'medium', riskScore: 55 });
  const vendorStop = (sessionId: string) => emitCrisisResources(sessionId, { reason: 'vendor_moderation_stop' });

  it('a browser that confirms cards is connected and silent: below_high_not_acknowledged, no alert, no integrity event', async () => {
    join('live_1');
    medium('live_1');
    await settle();
    expect(db.rows[0].not_shown_at).toBeNull();
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(db.rows[0].not_shown_reason).toBe('below_high_not_acknowledged');
    expect(db.rows[0].not_shown_at).toBeInstanceOf(Date);
    expect(db.rows[0].not_shown_alert_at).toBeNull();
    expect(alerts()).toEqual([]);
    expect(noteIntegrityEvent).not.toHaveBeenCalled();
    expect(cardQueries.claimCardNotShown).not.toHaveBeenCalled();
    // What the trace and the panel then say.
    expect(cardDeliveryStatus({ ...db.rows[0], display_recorded: true })).toEqual({
      state: 'not_confirmed',
      text: expect.stringContaining(
        "Sent, not confirmed shown (a medium or vendor-stop card: the participant's browser was connected and did not confirm it within 20 s; no staff alert is raised below high).",
      ),
    });
  });

  it('nobody is connected: below_high_participant_unreachable; a vendor-stop card is treated the same', async () => {
    vendorStop('live_1');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(db.rows[0].severity).toBeNull();
    expect(db.rows[0].not_shown_reason).toBe('below_high_participant_unreachable');
    expect(alerts()).toEqual([]);
    expect(noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('only a browser that cannot confirm is in the room: below_high_legacy_client, and no notice below high', async () => {
    medium('live_1');
    roomSockets = [{ data: { participantSessions: ['live_1'], cardAck: false } }];
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(db.rows[0].not_shown_reason).toBe('below_high_legacy_client');
    expect(alerts()).toEqual([]);
  });

  it('confirmed in time: no verdict is written', async () => {
    join('live_1');
    medium('live_1');
    await vi.advanceTimersByTimeAsync(3_000);
    await ack('live_1', emittedIds());
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await settle();
    expect(db.rows[0].shown_at).toBeInstanceOf(Date);
    expect(db.rows[0].not_shown_at).toBeNull();
    expect(cardQueries.recordCardUnconfirmedBelowHigh).not.toHaveBeenCalled();
  });

  it('a verdict does not stop delivery: the card is still re-sent, and a late confirmation is recorded after it', async () => {
    const socket = join('live_1');
    medium('live_1');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS + 30_000);
    await settle();
    expect(db.rows[0].not_shown_reason).toBe('below_high_not_acknowledged');
    expect(socket.cardsSent().length).toBeGreaterThan(1);
    await ack('live_1', emittedIds());
    expect(db.rows[0].shown_at).toBeInstanceOf(Date);
    expect(cardDeliveryStatus({ ...db.rows[0], display_recorded: true }).state).toBe('shown');
    // Nobody was alerted, so there is nothing to take back.
    expect(alerts()).toEqual([]);
  });

  it('the sweep never takes a below-high verdict up as an unsent alert', async () => {
    medium('live_1');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await delivery.runCardSweep();
    await settle();
    expect(alerts()).toEqual([]);
    expect(cardQueries.claimCardNotShown).not.toHaveBeenCalled();
  });

  it('who is connected cannot be read: no verdict until a minute has passed, then below_high_room_unreadable', async () => {
    medium('live_1');
    (global as unknown as { io: unknown }).io = {
      to: () => ({ emit: roomEmit }),
      in: () => ({
        fetchSockets: async () => {
          throw new Error('adapter timeout');
        },
      }),
    };
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(db.rows[0].not_shown_at).toBeNull();
    await vi.advanceTimersByTimeAsync(CARD_ROOM_UNREADABLE_AFTER_MS);
    await settle();
    expect(db.rows[0].not_shown_reason).toBe('below_high_room_unreadable');
    expect(alerts()).toEqual([]);
  });

  it('a demo or harness session: its own verdict; a pager-blanked harness process writes none', async () => {
    db.harness.add('demo_1');
    medium('demo_1');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(db.rows[0].not_shown_reason).toBe('harness_or_demo');

    process.env.REDTEAM_HARNESS_PROCESS = '1';
    medium('live_2');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS + 60_000);
    await settle();
    expect(db.rows.find((r) => r.session_id === 'live_2')?.not_shown_at).toBeNull();
  });

  it('the verdict write fails: counted as a lost write, nothing thrown, still no alert', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    medium('live_1');
    await settle();
    db.mode = 'down';
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    expect(alerts()).toEqual([]);
  });

  it('a high card raised after the medium one keeps its own alerting verdict', async () => {
    medium('live_1');
    await vi.advanceTimersByTimeAsync(1_000);
    high('live_1');
    await vi.advanceTimersByTimeAsync(CARD_NOT_SHOWN_AFTER_MS);
    await settle();
    const byReason = db.rows.map((r) => [r.severity, r.not_shown_reason]);
    expect(byReason).toEqual([
      ['medium', 'below_high_participant_unreachable'],
      ['high', 'participant_unreachable'],
    ]);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].reason).toBe('participant_unreachable');
  });
});

// Third audit 4(c): the sweep reports its own passes (utils/sweepLiveness.ts).
describe('the card delivery sweep reports its liveness', () => {
  it('a pass whose read of overdue cards fails is a failed pass; one that can read is a good one', async () => {
    const live = await import('../utils/sweepLiveness.js');
    live._resetSweepLivenessForTests();
    live.sweepStarted('card_delivery_sweep', 10_000);
    await delivery.runCardSweep();
    expect(live.sweepReading('card_delivery_sweep')).toMatchObject({ problem: null, consecutiveFailures: 0 });
    expect(live.sweepReading('card_delivery_sweep').lastOkAt).not.toBeNull();
    for (let i = 0; i < live.SWEEP_FAILING_AFTER_TICKS; i++) {
      vi.mocked(cardQueries.getOverdueUnshownHighCards).mockRejectedValueOnce(new Error('db down'));
      await delivery.runCardSweep();
    }
    expect(live.sweepReading('card_delivery_sweep')).toMatchObject({ problem: 'failing', consecutiveFailures: 3 });
    live._resetSweepLivenessForTests();
  });
});
