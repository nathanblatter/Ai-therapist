// The browser's side of crisis card delivery (harness PRD wave 3, audit rows
// 1 and 2). The rules are in the header of crisisCardDelivery.ts; each test
// names the one it pins. No DOM here: the screen is a stand-in, and
// crisisNumbersOnScreen is given a fake document (it was also run in a real
// browser, see the PR).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  createCardDelivery,
  crisisNumbersOnScreen,
  fetchPendingCards,
  postCardAck,
  type CardDeliveryDeps,
  type PendingCardAnswer,
} from './crisisCardDelivery';
import {
  CARD_POLL_MS,
  CARD_POLL_SLOW_AFTER_MS,
  CARD_POLL_SLOW_MS,
  type CardSurface,
} from '../../../shared/crisisCardDelivery';

const A = '0b0f2a52-6f0e-4d2a-9d55-3f1f5a8f1c11';
const B = '7d0d9f4e-6a57-4a52-8a53-0d2f6c3b9a01';
const S = 'live_1';

function harness(over: Partial<CardDeliveryDeps> = {}) {
  const world = {
    surface: null as CardSurface | null,
    connected: true,
    socketOk: true,
    httpOk: true,
    pending: { cards: [], represent: false } as PendingCardAnswer | null,
    now: 1_000_000,
  };
  const socketAck = vi.fn(async () => world.socketOk);
  const httpAck = vi.fn(async () => world.httpOk);
  const fetchPending = vi.fn(async () => world.pending);
  const onRepresentChange = vi.fn();
  const delivery = createCardDelivery({
    socketAck,
    httpAck,
    fetchPending,
    surfaceOnScreen: () => world.surface,
    socketConnected: () => world.connected,
    onRepresentChange,
    now: () => world.now,
    ...over,
  });
  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  return { world, delivery, socketAck, httpAck, fetchPending, onRepresentChange, flush };
}

const card = (emitId: string, severity = 'high') => ({
  event: 'session:crisis-emergency',
  payload: { sessionId: S, severity, riskScore: 90, reason: 'high_risk', emitId },
});

describe('rule 1: a card is confirmed when it is SHOWN, not when its event arrives', () => {
  it('the event alone confirms nothing', async () => {
    const h = harness();
    expect(h.delivery.receive(S, A)).toBe('first');
    h.delivery.check();
    h.delivery.tick();
    await h.flush();
    expect(h.socketAck).not.toHaveBeenCalled();
    expect(h.httpAck).not.toHaveBeenCalled();
    expect(h.delivery.state()).toMatchObject({ awaiting: [A], shown: [] });
  });

  it('once the numbers are on screen it is confirmed over the socket, with the id and the surface', async () => {
    const h = harness();
    h.delivery.receive(S, A);
    h.world.surface = 'card';
    h.delivery.check();
    await h.flush();
    expect(h.socketAck).toHaveBeenCalledExactlyOnceWith(S, [A], 'card');
    expect(h.httpAck).not.toHaveBeenCalled();
    expect(h.delivery.state()).toMatchObject({ awaiting: [], shown: [A] });
  });

  it('a tab that was in the background confirms when the screen really shows it (the tick), not before', async () => {
    const h = harness();
    h.delivery.receive(S, A);
    for (let i = 0; i < 30; i++) h.delivery.tick(); // hidden: surfaceOnScreen answers null
    await h.flush();
    expect(h.socketAck).not.toHaveBeenCalled();
    h.world.surface = 'card';
    h.delivery.tick();
    await h.flush();
    expect(h.socketAck).toHaveBeenCalledExactlyOnceWith(S, [A], 'card');
  });

  it('another surface that carries the numbers confirms it, and says which', async () => {
    for (const surface of ['pinned_card', 'recovery_screen', 'safety_plan', 'end_screen'] as const) {
      const h = harness();
      h.delivery.receive(S, A);
      h.world.surface = surface;
      h.delivery.check();
      await h.flush();
      expect(h.socketAck).toHaveBeenCalledExactlyOnceWith(S, [A], surface);
    }
  });

  it('shown again after it left the screen: confirmed again (the first confirmation may have been lost)', async () => {
    const h = harness();
    h.delivery.watch(S, vi.fn());
    h.delivery.receive(S, A);
    h.world.surface = 'card';
    h.delivery.check();
    h.world.surface = null;
    h.delivery.check();
    h.world.surface = 'card';
    h.delivery.check();
    h.delivery.check(); // still up: nothing more
    await h.flush();
    expect(h.socketAck.mock.calls).toEqual([
      [S, [A], 'card'],
      [S, [A], 'card'],
    ]);
  });

  it('a card with no id (a server from before this change) is handled in full and confirms nothing', async () => {
    const h = harness();
    expect(h.delivery.receive(S, undefined)).toBe('first');
    expect(h.delivery.receive(S, undefined)).toBe('first'); // every such event opens, as on main
    expect(h.delivery.receive(S, 'not-an-id')).toBe('first');
    h.world.surface = 'card';
    h.delivery.check();
    await h.flush();
    expect(h.socketAck).not.toHaveBeenCalled();
  });
});

describe('the confirmation reaches the server one way or another', () => {
  it('no socket: over HTTP', async () => {
    const h = harness();
    h.world.connected = false;
    h.delivery.receive(S, A);
    h.world.surface = 'card';
    h.delivery.check();
    await h.flush();
    expect(h.socketAck).not.toHaveBeenCalled();
    expect(h.httpAck).toHaveBeenCalledExactlyOnceWith(S, [A], 'card');
  });

  it('the socket does not answer ok (dropped, or it belongs to another session): over HTTP', async () => {
    const h = harness();
    h.world.socketOk = false;
    h.delivery.receive(S, A);
    h.world.surface = 'card';
    h.delivery.check();
    await h.flush();
    expect(h.socketAck).toHaveBeenCalledTimes(1);
    expect(h.httpAck).toHaveBeenCalledExactlyOnceWith(S, [A], 'card');
  });

  it('neither works: kept and retried on later ticks until one does', async () => {
    const h = harness();
    h.world.connected = false;
    h.world.httpOk = false;
    h.delivery.receive(S, A);
    h.world.surface = 'card';
    h.delivery.check();
    await h.flush();
    expect(h.delivery.state().unsent).toBe(1);
    h.delivery.tick();
    await h.flush();
    expect(h.httpAck).toHaveBeenCalledTimes(2);
    h.world.httpOk = true;
    h.delivery.tick();
    await h.flush();
    expect(h.httpAck).toHaveBeenCalledTimes(3);
    expect(h.delivery.state().unsent).toBe(0);
    h.delivery.tick();
    await h.flush();
    expect(h.httpAck).toHaveBeenCalledTimes(3);
  });

  it('a socket that throws is a socket that did not confirm', async () => {
    const h = harness({
      socketAck: vi.fn(async () => {
        throw new Error('timeout');
      }),
    });
    h.delivery.receive(S, A);
    h.world.surface = 'card';
    h.delivery.check();
    await h.flush();
    expect(h.httpAck).toHaveBeenCalledExactlyOnceWith(S, [A], 'card');
  });
});

describe('rule 2: a dismissed card counts as shown and is never opened again', () => {
  it('closing it confirms it as dismissed, and a re-send of it is skipped', async () => {
    const h = harness();
    h.delivery.watch(S, vi.fn());
    h.delivery.receive(S, A);
    h.delivery.dismissed(); // closed before the screen check saw it (Escape under another dialog)
    await h.flush();
    expect(h.socketAck).toHaveBeenCalledExactlyOnceWith(S, [A], 'dismissed');
    h.delivery.setRepresent(true);
    expect(h.delivery.receive(S, A)).toBe('skip'); // even with re-presentation on
  });

  it('a card already confirmed as shown is not re-confirmed as dismissed when it is closed', async () => {
    const h = harness();
    h.delivery.watch(S, vi.fn());
    h.delivery.receive(S, A);
    h.world.surface = 'card';
    h.delivery.check();
    h.world.surface = null;
    h.delivery.dismissed();
    await h.flush();
    expect(h.socketAck.mock.calls).toEqual([[S, [A], 'card']]);
  });

  it('closing a card does not confirm a card of another session', async () => {
    const h = harness();
    h.delivery.watch('chat_2', vi.fn());
    h.delivery.receive(S, A);
    h.delivery.dismissed();
    await h.flush();
    expect(h.socketAck).not.toHaveBeenCalled();
  });
});

describe('rule 3: a re-send of a card already shown changes nothing on screen', () => {
  it('is skipped, and its confirmation is sent again', async () => {
    const h = harness();
    h.delivery.receive(S, A);
    h.world.surface = 'card';
    h.delivery.check();
    h.world.surface = null; // the participant has since closed it
    await h.flush();
    expect(h.delivery.receive(S, A)).toBe('skip');
    h.delivery.setRepresent(true);
    expect(h.delivery.receive(S, A)).toBe('skip');
    await h.flush();
    expect(h.socketAck.mock.calls).toEqual([
      [S, [A], 'card'],
      [S, [A], 'card'],
      [S, [A], 'card'],
    ]);
  });
});

describe('rule 4: a re-send of a card received but not yet shown', () => {
  it('SWITCH OFF (the default): skipped, so the screen is exactly what main would show', () => {
    const h = harness();
    expect(h.delivery.represent()).toBe(false);
    expect(h.delivery.receive(S, A)).toBe('first');
    for (let i = 0; i < 8; i++) expect(h.delivery.receive(S, A)).toBe('skip');
  });

  it('switch on: opened again, and nothing else', () => {
    const h = harness();
    h.delivery.receive(S, A);
    h.delivery.setRepresent(true);
    expect(h.onRepresentChange).toHaveBeenCalledExactlyOnceWith(true);
    expect(h.delivery.receive(S, A)).toBe('reopen');
  });

  it('only a literal true turns it on', () => {
    const h = harness();
    for (const value of [undefined, null, 'true', 1, {}, false]) h.delivery.setRepresent(value);
    expect(h.delivery.represent()).toBe(false);
    expect(h.onRepresentChange).not.toHaveBeenCalled();
  });
});

describe('rule 5 and the poll: a card this page never received arrives over HTTP when the socket cannot bring it', () => {
  it('socket up: never polls', async () => {
    const h = harness();
    h.delivery.watch(S, vi.fn());
    for (let i = 0; i < 120; i++) {
      h.world.now += 1000;
      h.delivery.tick();
    }
    await h.flush();
    expect(h.fetchPending).not.toHaveBeenCalled();
  });

  it('socket down: polls every CARD_POLL_MS, then less often, and stops when it is back', async () => {
    const h = harness();
    h.delivery.watch(S, vi.fn());
    h.world.connected = false;
    const pollsAt: number[] = [];
    const start = h.world.now;
    for (let second = 1; second <= 100; second++) {
      h.world.now = start + second * 1000;
      const before = h.fetchPending.mock.calls.length;
      h.delivery.tick();
      await h.flush();
      if (h.fetchPending.mock.calls.length > before) pollsAt.push(second);
    }
    const fast = pollsAt.filter((s) => s <= CARD_POLL_SLOW_AFTER_MS / 1000);
    const slow = pollsAt.filter((s) => s > CARD_POLL_SLOW_AFTER_MS / 1000 + 10);
    expect(fast.slice(1).map((s, i) => s - fast[i])).toEqual(fast.slice(1).map(() => CARD_POLL_MS / 1000));
    expect(slow.slice(1).map((s, i) => s - slow[i])).toEqual(slow.slice(1).map(() => CARD_POLL_SLOW_MS / 1000));
    expect(fast.length).toBeGreaterThanOrEqual(11);
    h.world.connected = true;
    const calls = h.fetchPending.mock.calls.length;
    for (let i = 0; i < 30; i++) {
      h.world.now += 1000;
      h.delivery.tick();
    }
    expect(h.fetchPending).toHaveBeenCalledTimes(calls);
  });

  it('a card the poll brings is handled as its event would have been, then confirmed over HTTP once shown', async () => {
    const h = harness();
    const present = vi.fn(() => {
      h.world.surface = 'card'; // the page opens the card
    });
    h.delivery.watch(S, present);
    h.world.connected = false;
    h.world.pending = { cards: [card(A)], represent: false };
    h.world.now += CARD_POLL_MS;
    h.delivery.tick();
    await h.flush();
    expect(present).toHaveBeenCalledExactlyOnceWith('session:crisis-emergency', card(A).payload, 'first');
    expect(h.httpAck).toHaveBeenCalledExactlyOnceWith(S, [A], 'card');
    // The next poll finds the same card still listed (the confirmation raced
    // it): it is not opened again.
    h.world.surface = null;
    h.world.now += CARD_POLL_MS;
    h.delivery.tick();
    await h.flush();
    expect(present).toHaveBeenCalledTimes(1);
  });

  it('a card the socket already delivered is not opened again by a poll (switch off)', async () => {
    const h = harness();
    const present = vi.fn();
    h.delivery.watch(S, present);
    h.delivery.receive(S, A);
    h.world.pending = { cards: [card(A)], represent: false };
    h.delivery.onVisible();
    await h.flush();
    expect(h.fetchPending).toHaveBeenCalledExactlyOnceWith(S);
    expect(present).not.toHaveBeenCalled();
  });

  it('regaining visibility asks the server even with the socket up, and takes the switch from its answer', async () => {
    const h = harness();
    const present = vi.fn();
    h.delivery.watch(S, present);
    h.delivery.receive(S, A);
    h.world.pending = { cards: [card(A)], represent: true };
    h.delivery.onVisible();
    await h.flush();
    expect(h.delivery.represent()).toBe(true);
    expect(present).toHaveBeenCalledExactlyOnceWith('session:crisis-emergency', card(A).payload, 'reopen');
  });

  it('a failed poll is not "no card": nothing changes and it asks again', async () => {
    const h = harness();
    const present = vi.fn();
    h.delivery.watch(S, present);
    h.world.connected = false;
    h.world.pending = null;
    h.world.now += CARD_POLL_MS;
    h.delivery.tick();
    await h.flush();
    h.world.pending = { cards: [card(A)], represent: false };
    h.world.now += CARD_POLL_MS;
    h.delivery.tick();
    await h.flush();
    expect(h.fetchPending).toHaveBeenCalledTimes(2);
    expect(present).toHaveBeenCalledTimes(1);
  });

  it('nothing is polled when no session is watched, or after its watch ended', async () => {
    const h = harness();
    h.world.connected = false;
    for (let i = 0; i < 20; i++) {
      h.world.now += 1000;
      h.delivery.tick();
    }
    expect(h.fetchPending).not.toHaveBeenCalled();
    h.delivery.watch(S, vi.fn());
    h.delivery.endWatch(S);
    await h.flush();
    const calls = h.fetchPending.mock.calls.length; // the one last look
    expect(calls).toBe(1);
    for (let i = 0; i < 20; i++) {
      h.world.now += 1000;
      h.delivery.tick();
    }
    expect(h.fetchPending).toHaveBeenCalledTimes(calls);
  });
});

describe('a session that ended', () => {
  it('its last look learns a card it never received, does NOT open it, and a recovery screen confirms it', async () => {
    const h = harness();
    const present = vi.fn();
    h.delivery.watch(S, present);
    h.world.pending = { cards: [card(A)], represent: false };
    h.delivery.endWatch(S);
    await h.flush();
    expect(present).not.toHaveBeenCalled();
    expect(h.delivery.state().awaiting).toEqual([A]);
    h.world.connected = false; // the session's socket went with it
    h.world.surface = 'recovery_screen';
    h.delivery.tick();
    await h.flush();
    expect(h.httpAck).toHaveBeenCalledExactlyOnceWith(S, [A], 'recovery_screen');
  });

  it('ending by id does not end the watch of the session that took over', async () => {
    const h = harness();
    h.delivery.watch(S, vi.fn());
    h.delivery.watch('chat_2', vi.fn()); // the continuation is already watched
    h.delivery.endWatch(S);
    expect(h.delivery.state().watching).toBe('chat_2');
    h.delivery.endWatch();
    expect(h.delivery.state().watching).toBeNull();
  });

  it('a watch that was dropped can be resumed for a session watched before (a failed voice return)', () => {
    const h = harness();
    h.delivery.watch('chat_1', vi.fn());
    h.delivery.watch('voice_2', vi.fn());
    h.delivery.endWatch();
    h.delivery.resume('chat_1');
    expect(h.delivery.state().watching).toBe('chat_1');
    h.delivery.resume('never_watched');
    expect(h.delivery.state().watching).toBe('chat_1');
  });
});

describe('two cards', () => {
  it('both waiting are confirmed together when the card is on screen', async () => {
    const h = harness();
    h.delivery.receive(S, A);
    h.delivery.receive(S, B);
    h.world.surface = 'card';
    h.delivery.check();
    await h.flush();
    expect(h.socketAck).toHaveBeenCalledExactlyOnceWith(S, [A, B], 'card');
  });
});

// ---- the real screen ----------------------------------------------------------

interface FakeEl {
  attr: string | null;
  rect: { left: number; right: number; top: number; bottom: number };
  children?: FakeEl[];
}

function fakeDoc(elements: FakeEl[], topAt: (x: number, y: number) => FakeEl | null, visible = true) {
  const wrap = (el: FakeEl) => ({
    getAttribute: () => el.attr,
    getBoundingClientRect: () => el.rect,
    contains: (other: unknown) => other === el || (el.children ?? []).includes(other as FakeEl),
  });
  const wrapped = elements.map(wrap);
  return {
    visibilityState: visible ? 'visible' : 'hidden',
    documentElement: { clientWidth: 400, clientHeight: 800 },
    querySelectorAll: () => wrapped,
    elementFromPoint: (x: number, y: number) => topAt(x, y),
  } as unknown as Parameters<typeof crisisNumbersOnScreen>[0];
}

describe('crisisNumbersOnScreen: what the browser is really drawing', () => {
  const panel: FakeEl = { attr: 'card', rect: { left: 20, right: 380, top: 100, bottom: 700 }, children: [] };
  const link: FakeEl = { attr: null, rect: { left: 0, right: 0, top: 0, bottom: 0 } };
  panel.children = [link];
  const other: FakeEl = { attr: null, rect: { left: 0, right: 400, top: 0, bottom: 800 } };

  it('the card drawn on top in a visible tab: card', () => {
    expect(crisisNumbersOnScreen(fakeDoc([panel], () => link))).toBe('card');
  });

  it('a hidden tab shows nothing', () => {
    expect(crisisNumbersOnScreen(fakeDoc([panel], () => link, false))).toBeNull();
  });

  it('another full-screen overlay drawn over it: not shown', () => {
    expect(crisisNumbersOnScreen(fakeDoc([panel], () => other))).toBeNull();
  });

  it('a toast across one of the three points does not hide it; across two it does', () => {
    let n = 0;
    expect(crisisNumbersOnScreen(fakeDoc([panel], () => (n++ === 0 ? other : link)))).toBe('card');
    n = 0;
    expect(crisisNumbersOnScreen(fakeDoc([panel], () => (n++ < 2 ? other : link)))).toBeNull();
  });

  it('an element with no box, or scrolled out of the viewport, is not on screen', () => {
    const empty: FakeEl = { attr: 'card', rect: { left: 0, right: 0, top: 0, bottom: 0 } };
    const below: FakeEl = { attr: 'safety_plan', rect: { left: 20, right: 380, top: 900, bottom: 1100 } };
    expect(crisisNumbersOnScreen(fakeDoc([empty, below], () => empty))).toBeNull();
  });

  it('a card over the pinned lines names the card; the pinned lines alone name themselves', () => {
    const pinned: FakeEl = { attr: 'pinned_card', rect: { left: 0, right: 400, top: 60, bottom: 140 } };
    expect(crisisNumbersOnScreen(fakeDoc([pinned, panel], (_x, y) => (y < 100 ? pinned : link)))).toBe('card');
    expect(crisisNumbersOnScreen(fakeDoc([pinned], () => pinned))).toBe('pinned_card');
  });

  it('an unknown marker, or "dismissed", is never a surface', () => {
    const odd: FakeEl = { attr: 'something_else', rect: panel.rect };
    const dismissed: FakeEl = { attr: 'dismissed', rect: panel.rect };
    expect(crisisNumbersOnScreen(fakeDoc([odd, dismissed], () => odd))).toBeNull();
  });
});

// ---- the HTTP channel -----------------------------------------------------------

describe('the HTTP channel', () => {
  const respond = (status: number, body: unknown) =>
    vi.fn(async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response);

  beforeEach(() => vi.restoreAllMocks());

  it('reads the pending card and the switch', async () => {
    const fetchImpl = respond(200, { cards: [card(A)], represent: true });
    expect(await fetchPendingCards('live/1', fetchImpl)).toEqual({ cards: [card(A)], represent: true });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('/api/sessions/live%2F1/crisis-cards/pending', {
      credentials: 'include',
    });
  });

  it('anything but a clean answer is null (ask again), and the switch is off unless it is literally true', async () => {
    expect(await fetchPendingCards(S, respond(500, {}))).toBeNull();
    expect(await fetchPendingCards(S, respond(403, { error: 'Access denied' }))).toBeNull();
    expect(await fetchPendingCards(S, respond(200, { nope: 1 }))).toBeNull();
    expect(await fetchPendingCards(S, respond(200, null))).toBeNull();
    expect(
      await fetchPendingCards(
        S,
        vi.fn(async () => {
          throw new Error('offline');
        }),
      ),
    ).toBeNull();
    expect((await fetchPendingCards(S, respond(200, { cards: [], represent: 'true' })))?.represent).toBe(false);
  });

  it('posts the confirmation, and only a 2xx counts as delivered', async () => {
    const ok = respond(200, { ok: true });
    expect(await postCardAck(S, [A], 'card', ok)).toBe(true);
    expect(ok).toHaveBeenCalledExactlyOnceWith(`/api/sessions/${S}/crisis-cards/ack`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emitIds: [A], surface: 'card' }),
    });
    expect(await postCardAck(S, [A], 'card', respond(403, {}))).toBe(false);
    expect(
      await postCardAck(
        S,
        [A],
        'card',
        vi.fn(async () => {
          throw new Error('offline');
        }),
      ),
    ).toBe(false);
  });
});
