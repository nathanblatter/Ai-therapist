// The browser's side of crisis card delivery (harness PRD wave 3, audit rows
// 1 and 2; protocol in src/shared/crisisCardDelivery.ts).
//
// The server sends the crisis card as a socket event and, since this change,
// keeps sending it until this page says the crisis numbers are on the
// participant's screen. This module is what says so, and what asks for the
// card over plain HTTP when the socket cannot bring it.
//
// THE RULES
//
// 1. A card is confirmed when it is SHOWN, not when its event arrives: the
//    tab is visible and an element that carries the crisis numbers is on
//    screen and not covered (crisisNumbersOnScreen, which asks the browser
//    what is actually drawn on top). The card itself is the usual surface;
//    the safety plan, the lines pinned above a hand-off chat, the recovery
//    screen after a cut and an end screen that shows the lines count too,
//    and the confirmation says which.
// 2. Closing the card counts as shown: a dismissed card is confirmed (surface
//    `dismissed`) and is never opened again by a re-send.
// 3. A re-send of a card this page has ALREADY SHOWN changes nothing on
//    screen; the confirmation is sent again (the first one may have been
//    lost).
// 4. A re-send of a card this page received but has NOT shown yet (the tab is
//    in the background, another screen is over it) also changes nothing on
//    screen, unless the server says `represent`
//    (system_config.crisis_card_redelivery, off by default): then the card is
//    opened again.
// 5. A card this page has never received is opened exactly as its first
//    event would have opened it, whichever way it arrives: a socket re-send
//    after a reconnect, or the answer to a poll.
//
// With a connection that works, rules 3 to 5 never fire and the participant
// sees what they saw before this change: one card. Rule 4's switch covers
// the one case where a working connection could show something different.
import {
  CARD_POLL_MS,
  CARD_POLL_SLOW_AFTER_MS,
  CARD_POLL_SLOW_MS,
  CRISIS_NUMBERS_ATTR,
  isCardSurface,
  isEmitId,
  type CardSurface,
} from '../../../shared/crisisCardDelivery';

export interface PendingCardAnswer {
  cards: { event: string; payload: Record<string, unknown> }[];
  represent: boolean;
}

/** What the page does with a card event. */
export type CardVerdict =
  /** Never received before (or it carries no id: an older server): handle it in full. */
  | 'first'
  /** Received before, never shown, and the server asked for re-presentation:
   *  open the card and do nothing else. */
  | 'reopen'
  /** Already shown, or received and waiting: change nothing on screen. */
  | 'skip';

export interface CardDeliveryDeps {
  /** Confirm over the socket. True only when the server answered ok. */
  socketAck: (sessionId: string, emitIds: string[], surface: CardSurface) => Promise<boolean>;
  /** Confirm over HTTP. True only on a 2xx. */
  httpAck: (sessionId: string, emitIds: string[], surface: CardSurface) => Promise<boolean>;
  /** Ask for the unconfirmed card. Null when the request failed. */
  fetchPending: (sessionId: string) => Promise<PendingCardAnswer | null>;
  /** The surface carrying the crisis numbers that is on screen now, if any. */
  surfaceOnScreen: () => CardSurface | null;
  /** Is the session socket connected right now? */
  socketConnected: () => boolean;
  /** Told when the server's `represent` answer changes. */
  onRepresentChange?: (represent: boolean) => void;
  now?: () => number;
}

/** Handles a card that arrived by a poll, as its socket event would have been
 *  handled: `verdict` is what receive() said about it. */
export type PresentCard = (event: string, payload: Record<string, unknown>, verdict: 'first' | 'reopen') => void;

interface Entry {
  sessionId: string;
  receivedAt: number;
  shown: CardSurface | null;
}

interface Unsent {
  sessionId: string;
  emitIds: string[];
  surface: CardSurface;
  attempts: number;
}

/** A confirmation that reached nobody is retried on this many later ticks. */
const MAX_ACK_ATTEMPTS = 30;
/** Cards are forgotten this long after they were received. */
const FORGET_AFTER_MS = 2 * 60 * 60 * 1000;

export interface CardDelivery {
  /** A card event arrived (socket or poll). What should the page do with it? */
  receive: (sessionId: string | null | undefined, emitId: unknown) => CardVerdict;
  /** Look at the screen now and confirm what is on it. Cheap; call it after a
   *  render that may have put the card up, and on every tick. */
  check: () => void;
  /** The participant closed the card. */
  dismissed: () => void;
  /** A session started: poll for it while its socket is down. */
  watch: (sessionId: string, present: PresentCard) => void;
  /** The session ended (with an id: only if that is the session being
   *  watched). One last look for a card this page never received, so a
   *  recovery or end screen that carries the numbers can confirm it. */
  endWatch: (sessionId?: string | null) => void;
  /** Watch again a session that was watched before (a voice return that
   *  failed leaves the participant in the chat it came from). */
  resume: (sessionId: string) => void;
  /** The tab became visible again: look, and ask the server. */
  onVisible: () => void;
  /** Once a second. Confirms, retries lost confirmations, polls when due. */
  tick: () => void;
  setRepresent: (on: unknown) => void;
  represent: () => boolean;
  /** Test access. */
  state: () => { awaiting: string[]; shown: string[]; unsent: number; watching: string | null };
}

export function createCardDelivery(deps: CardDeliveryDeps): CardDelivery {
  const now = deps.now ?? (() => Date.now());
  const entries = new Map<string, Entry>();
  let unsent: Unsent[] = [];
  let represent = false;
  let watching: { sessionId: string; present: PresentCard } | null = null;
  const presenters = new Map<string, PresentCard>();
  let disconnectedSince: number | null = null;
  let lastPollAt = 0;
  let pollInFlight = false;
  let lastSurface: CardSurface | null = null;

  const send = (sessionId: string, emitIds: string[], surface: CardSurface, attempts = 0): void => {
    void (async () => {
      let delivered = false;
      try {
        delivered = deps.socketConnected() && (await deps.socketAck(sessionId, emitIds, surface));
      } catch {
        delivered = false;
      }
      if (!delivered) {
        try {
          delivered = await deps.httpAck(sessionId, emitIds, surface);
        } catch {
          delivered = false;
        }
      }
      if (!delivered && attempts + 1 < MAX_ACK_ATTEMPTS) {
        unsent.push({ sessionId, emitIds, surface, attempts: attempts + 1 });
      } else if (!delivered) {
        console.error('[crisis-card] could not tell the server the crisis card was shown');
      }
    })();
  };

  const confirm = (surface: CardSurface, only?: (entry: Entry) => boolean): void => {
    const bySession = new Map<string, string[]>();
    for (const [emitId, entry] of entries) {
      if (entry.shown !== null || (only && !only(entry))) continue;
      entry.shown = surface;
      bySession.set(entry.sessionId, [...(bySession.get(entry.sessionId) ?? []), emitId]);
    }
    for (const [sessionId, emitIds] of bySession) send(sessionId, emitIds, surface);
  };

  const check = (): void => {
    let surface: CardSurface | null = null;
    try {
      surface = deps.surfaceOnScreen();
    } catch {
      surface = null;
    }
    const appeared = surface !== null && lastSurface === null;
    lastSurface = surface;
    if (surface === null) return;
    const hadAwaiting = [...entries.values()].some((entry) => entry.shown === null);
    confirm(surface);
    // Shown again (the card was closed and has come back, or the tab
    // returned): say so again for the cards of the session on screen. The
    // server keeps the first time; this covers a first confirmation that
    // never arrived.
    if (appeared && !hadAwaiting && watching) {
      const again = [...entries]
        .filter(([, entry]) => entry.sessionId === watching?.sessionId && entry.shown !== null)
        .map(([emitId]) => emitId)
        .slice(-4);
      if (again.length > 0) send(watching.sessionId, again, surface);
    }
  };

  const receive = (sessionId: string | null | undefined, emitId: unknown): CardVerdict => {
    if (!sessionId || !isEmitId(emitId)) return 'first';
    const known = entries.get(emitId);
    if (!known) {
      entries.set(emitId, { sessionId, receivedAt: now(), shown: null });
      if (entries.size > 64) {
        const cutoff = now() - FORGET_AFTER_MS;
        for (const [id, entry] of entries) if (entry.receivedAt < cutoff) entries.delete(id);
      }
      return 'first';
    }
    if (known.shown !== null) {
      send(known.sessionId, [emitId], known.shown);
      return 'skip';
    }
    return represent ? 'reopen' : 'skip';
  };

  const setRepresent = (on: unknown): void => {
    const next = on === true;
    if (next === represent) return;
    represent = next;
    deps.onRepresentChange?.(represent);
  };

  const poll = (sessionId: string, present: PresentCard | null): void => {
    if (pollInFlight) return;
    pollInFlight = true;
    lastPollAt = now();
    void deps
      .fetchPending(sessionId)
      .then((answer) => {
        if (!answer) return;
        setRepresent(answer.represent);
        for (const card of Array.isArray(answer.cards) ? answer.cards : []) {
          const payload = card?.payload;
          if (!payload || typeof card.event !== 'string') continue;
          const verdict = receive(sessionId, payload.emitId);
          // A session that has ended is not handed a card to open: what is
          // on screen then (a recovery or end screen) confirms it, or nobody does.
          if (verdict !== 'skip' && present && watching?.sessionId === sessionId) {
            present(card.event, payload, verdict);
          }
        }
        check();
      })
      .catch(() => undefined)
      .finally(() => {
        pollInFlight = false;
      });
  };

  const tick = (): void => {
    check();
    if (unsent.length > 0) {
      const retry = unsent;
      unsent = [];
      for (const item of retry) send(item.sessionId, item.emitIds, item.surface, item.attempts);
    }
    if (!watching) return;
    if (deps.socketConnected()) {
      disconnectedSince = null;
      return;
    }
    const t = now();
    if (disconnectedSince === null) disconnectedSince = t;
    const every = t - disconnectedSince >= CARD_POLL_SLOW_AFTER_MS ? CARD_POLL_SLOW_MS : CARD_POLL_MS;
    if (t - lastPollAt >= every) poll(watching.sessionId, watching.present);
  };

  return {
    receive,
    check,
    dismissed: () => confirm('dismissed', (entry) => entry.sessionId === watching?.sessionId),
    watch: (sessionId, present) => {
      const previous = watching;
      watching = { sessionId, present };
      presenters.set(sessionId, present);
      if (presenters.size > 8) presenters.delete(presenters.keys().next().value as string);
      disconnectedSince = null;
      lastPollAt = now();
      if (previous && previous.sessionId !== sessionId) poll(previous.sessionId, null);
    },
    endWatch: (sessionId) => {
      const ended = watching;
      if (!ended || (sessionId != null && ended.sessionId !== sessionId)) return;
      watching = null;
      disconnectedSince = null;
      poll(ended.sessionId, null);
    },
    resume: (sessionId) => {
      const present = presenters.get(sessionId);
      if (!present || watching?.sessionId === sessionId) return;
      watching = { sessionId, present };
      disconnectedSince = null;
      lastPollAt = now();
    },
    onVisible: () => {
      check();
      if (watching) poll(watching.sessionId, watching.present);
    },
    tick,
    setRepresent,
    represent: () => represent,
    state: () => ({
      awaiting: [...entries].filter(([, e]) => e.shown === null).map(([id]) => id),
      shown: [...entries].filter(([, e]) => e.shown !== null).map(([id]) => id),
      unsent: unsent.length,
      watching: watching?.sessionId ?? null,
    }),
  };
}

// ---- what is really on screen ---------------------------------------------------

/** When several surfaces are up, the one the confirmation names. */
const SURFACE_ORDER: readonly CardSurface[] = [
  'card',
  'safety_plan',
  'recovery_screen',
  'pinned_card',
  'end_screen',
  'status_screen',
];

interface ScreenDoc {
  visibilityState: string;
  querySelectorAll: (selector: string) => ArrayLike<Element>;
  elementFromPoint: (x: number, y: number) => Element | null;
  documentElement: { clientWidth: number; clientHeight: number };
}

/**
 * Which surface carrying the crisis numbers is on the participant's screen
 * right now, or null. Asks the browser, not the app's state: the tab must be
 * visible, the element must have a box inside the viewport, and at least two
 * of three points down its middle must be drawn from that element (so a
 * full-screen overlay above it, whatever it is, means "not shown", while a
 * small toast across one point does not).
 */
export function crisisNumbersOnScreen(doc: ScreenDoc = document): CardSurface | null {
  if (doc.visibilityState !== 'visible') return null;
  const width = doc.documentElement.clientWidth;
  const height = doc.documentElement.clientHeight;
  const found = new Set<CardSurface>();
  const elements = doc.querySelectorAll(`[${CRISIS_NUMBERS_ATTR}]`);
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    const surface = el.getAttribute(CRISIS_NUMBERS_ATTR);
    if (!isCardSurface(surface) || surface === 'dismissed' || found.has(surface)) continue;
    const rect = el.getBoundingClientRect();
    const left = Math.max(rect.left, 0);
    const right = Math.min(rect.right, width);
    const top = Math.max(rect.top, 0);
    const bottom = Math.min(rect.bottom, height);
    if (right - left < 1 || bottom - top < 1) continue;
    const x = (left + right) / 2;
    let hits = 0;
    for (const fraction of [0.25, 0.5, 0.75]) {
      const hit = doc.elementFromPoint(x, top + (bottom - top) * fraction);
      if (hit && el.contains(hit)) hits += 1;
    }
    if (hits >= 2) found.add(surface);
  }
  return SURFACE_ORDER.find((surface) => found.has(surface)) ?? null;
}

// ---- the HTTP channel -------------------------------------------------------------

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** GET .../crisis-cards/pending. Null on any failure: the caller asks again. */
export async function fetchPendingCards(
  sessionId: string,
  fetchImpl: FetchLike = fetch,
): Promise<PendingCardAnswer | null> {
  try {
    const res = await fetchImpl(`/api/sessions/${encodeURIComponent(sessionId)}/crisis-cards/pending`, {
      credentials: 'include',
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { cards?: unknown; represent?: unknown } | null;
    if (!body || !Array.isArray(body.cards)) return null;
    return { cards: body.cards as PendingCardAnswer['cards'], represent: body.represent === true };
  } catch {
    return null;
  }
}

/** POST .../crisis-cards/ack. True only on a 2xx. */
export async function postCardAck(
  sessionId: string,
  emitIds: string[],
  surface: CardSurface,
  fetchImpl: FetchLike = fetch,
): Promise<boolean> {
  try {
    const res = await fetchImpl(`/api/sessions/${encodeURIComponent(sessionId)}/crisis-cards/ack`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emitIds, surface }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
