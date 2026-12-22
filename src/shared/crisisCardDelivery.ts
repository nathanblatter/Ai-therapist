// The crisis card is confirmed SHOWN, not only sent (harness PRD wave 3,
// audit rows 1 and 2): the vocabulary the server, the participant app and the
// admin app share.
//
// The card (988, the text line, 911) reaches the browser as a socket event.
// Until this change nobody knew whether it arrived: an event emitted while the
// browser was reconnecting was lost, the server's dedup then refused to send
// it again, and crisis_resource_emits recorded it as sent. Now:
//
//   1. Every card event carries an `emitId`. The browser sends it back
//      (CARD_ACK_EVENT, or POST .../crisis-cards/ack when it has no socket)
//      once the crisis numbers are really on the participant's screen: the
//      tab is visible and the surface that carries them is not covered.
//   2. Until that confirmation the server sends the card again: on every
//      (re)join of the session room, on a bounded timer while the
//      participant's socket is connected, and to a browser that asks over
//      plain HTTP because its socket is down.
//   3. A HIGH card nobody confirmed within CARD_NOT_SHOWN_AFTER_MS becomes a
//      `card_not_shown` integrity event and a staff alert
//      (CARD_STAFF_EVENT), from a server that can see who is connected.
//
// WHAT A CONFIRMATION CAN AND CANNOT KNOW. The browser reports what the PAGE
// draws: the tab is visible, the element holding the numbers is inside the
// viewport, is not transparent or hidden, and is the topmost element there.
// It cannot see outside the page. Another application's window over the
// browser, a screen that is off while the page still counts as visible, or a
// participant who is not looking are all confirmed as shown. "Shown" means
// drawn by the page, never read by the person.
//
// Server: services/crisisCardDelivery.service.ts. Browser:
// client/main/lib/crisisCardDelivery.ts. Record: migration 153.

/** Browser to server: these cards are on the participant's screen. */
export const CARD_ACK_EVENT = 'session:crisis-card-shown';

/** Server to a joining browser that can confirm cards: how to present them. */
export const CARD_DELIVERY_CONFIG_EVENT = 'session:crisis-card-config';

/**
 * Server to STAFF dashboards: what is known about a crisis card's display
 * changed in a way a person should see (`status: 'not_shown'`: a high card
 * nobody confirmed; `'shown_after_alert'`: it was confirmed after all). Its
 * own event and its own list on the dashboard: it must never replace a paging
 * notice (`session:page-decision`), which can arrive for the same high turn.
 * The name starts with `session:crisis-`, so the staff fan-out treats it as
 * safety-critical (utils/adminBroadcast.ts isSafetyCriticalEvent). Never sent
 * to a session room.
 */
export const CARD_STAFF_EVENT = 'session:crisis-card-status';
export type CardStaffStatus = 'not_shown' | 'shown_after_alert';
export interface CardStaffNotice {
  sessionId: string;
  status: CardStaffStatus;
  reason: string | null;
  message: string;
  at: string;
}

/**
 * What a browser that can confirm cards adds to `session:join`
 * (`{ sessionId, cardAck: CARD_ACK_CAPABILITY }`). A page loaded before this
 * change does not send it; the server then never re-sends to that socket on
 * a timer (the old page would re-open a card the participant had closed).
 * A HIGH card that only such a browser could have received raises the
 * "cannot be confirmed" staff notice once (verdict `cannot_confirm`).
 */
export const CARD_ACK_CAPABILITY = 1;

/**
 * Where the crisis numbers were when the browser confirmed them. Each is a
 * surface that itself shows 988, the text line and 911 (the browser marks
 * them with `data-crisis-numbers`), except `dismissed`.
 *   card             the crisis resource card
 *   safety_plan      the participant's safety plan (carries the lines itself)
 *   pinned_card      the crisis lines pinned above a text hand-off chat
 *   recovery_screen  the "I'm still here" screen after a vendor cut
 *   end_screen       the end-of-session screen, when it shows the lines
 *   status_screen    a blocking screen that shows them (account signed out,
 *                    study access blocked)
 *   dismissed        the participant closed the card WHILE IT WAS ON SCREEN
 *                    (topmost and visible at that moment). A dismissed card
 *                    counts as shown and is never sent again.
 */
export const CARD_SURFACES = [
  'card',
  'safety_plan',
  'pinned_card',
  'recovery_screen',
  'end_screen',
  'status_screen',
  'dismissed',
] as const;
export type CardSurface = (typeof CARD_SURFACES)[number];

export function isCardSurface(value: unknown): value is CardSurface {
  return typeof value === 'string' && (CARD_SURFACES as readonly string[]).includes(value);
}

/**
 * Not a surface and not a confirmation: the participant closed the card while
 * it was NOT on screen (Escape with another screen over it, or the tab in the
 * background). The browser says so in the same message (`surface:
 * CARD_CLOSED_UNSEEN`); the server records the time and keeps treating the
 * card as unconfirmed.
 */
export const CARD_CLOSED_UNSEEN = 'closed_unseen';
/** What a confirmation message may carry as its `surface`. */
export type CardAckSurface = CardSurface | typeof CARD_CLOSED_UNSEEN;

/** The attribute the participant app puts on the element that holds the
 *  crisis numbers themselves (not the dialog around them); its value is the
 *  CardSurface. */
export const CRISIS_NUMBERS_ATTR = 'data-crisis-numbers';

/**
 * How long a HIGH card may go unconfirmed before staff are told the
 * participant may not have seen the numbers.
 *
 * 20 seconds. A browser whose connection works confirms within a second (one
 * render and one round trip). A socket that dropped comes back in 1 to 5 s
 * (participantSocket.ts: reconnectionDelay 1 s, at most 5 s), and the card is
 * sent again on that rejoin; a browser whose socket stays down asks over HTTP
 * every CARD_POLL_MS. So by 20 s a reachable browser has been offered the
 * card over two channels at least five times (the emit, re-sends at 2, 6 and
 * 14 s, three polls). Past that, the likeliest truths are the ones a person
 * should know about: the device is offline, the tab is in the background, or
 * the phone is locked with the call still running. It is also short enough
 * to matter: the on-call page for the same high turn goes out within
 * seconds, and this tells whoever picks it up that the numbers are not
 * confirmed on screen. Shorter would alert on an ordinary reconnect.
 */
export const CARD_NOT_SHOWN_AFTER_MS = 20_000;

/**
 * The re-send timer: the pause before each re-send to a connected browser
 * that has not confirmed. Doubling from 2 s, capped at 30 s, and it stops
 * after the last entry (8 re-sends over 2.5 minutes). After that the card is
 * still sent on the next (re)join and still answered to an HTTP poll.
 */
export const CARD_REDELIVERY_DELAYS_MS: readonly number[] = [
  2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000,
];

/** How often a browser whose socket is not connected asks for pending cards. */
export const CARD_POLL_MS = 5_000;
/** After this long without a socket the browser asks less often. */
export const CARD_POLL_SLOW_AFTER_MS = 60_000;
export const CARD_POLL_SLOW_MS = 10_000;

/** A card is no longer re-sent or answered to a poll this long after its emit
 *  (a session lasts 60 minutes at most). */
export const CARD_PENDING_WINDOW_MS = 90 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Is this an emit id the server could have made? */
export function isEmitId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** How serious a card is, for "a high card supersedes a pending medium one":
 *  3 our own high flag, 2 a vendor stop or cut (no severity), 1 medium. */
export function cardRank(severity: unknown): 1 | 2 | 3 {
  return severity === 'high' ? 3 : severity === 'medium' ? 1 : 2;
}

// ---- what staff are told ------------------------------------------------------

/**
 * How long a HIGH card may go unconfirmed while the server CANNOT establish
 * who is connected (the read of the session room keeps failing) before staff
 * are told anyway, as 'room_unreadable'. Until then no verdict is written: a
 * server that cannot see the participant's sockets does not get to say the
 * participant was unreachable. Past it, saying nothing is the worse error.
 */
export const CARD_ROOM_UNREADABLE_AFTER_MS = 60_000;

/**
 * not_shown_reason values for which a staff alert is owed (HIGH cards only).
 *
 * `cannot_confirm` (harness wave 4): the only participant browser in the room
 * runs a page loaded before display confirmation. That page shows the card as
 * it always did, cannot confirm it and is not re-sent it on a timer, so
 * whether a HIGH card is on screen is not known. Staff are told once (the
 * "cannot be confirmed" notice, cardNotShownMessage).
 *
 * `legacy_client` is the same finding as it was written BEFORE that rule: a
 * final verdict nobody was told about. It is not in this list and no longer
 * written, so the sweep never raises a notice for a row that was settled
 * under the old rule (by an older build, during a blue-green deploy too).
 */
export const CARD_NOT_SHOWN_ALERT_REASONS = [
  'not_acknowledged',
  'participant_unreachable',
  'room_unreadable',
  'cannot_confirm',
] as const;
export type CardNotShownAlertReason = (typeof CARD_NOT_SHOWN_ALERT_REASONS)[number];

export function isCardNotShownAlertReason(value: unknown): value is CardNotShownAlertReason {
  return typeof value === 'string' && (CARD_NOT_SHOWN_ALERT_REASONS as readonly string[]).includes(value);
}

/**
 * The verdict of a card BELOW high (a medium card, a vendor stop or cut card)
 * that no browser confirmed within CARD_NOT_SHOWN_AFTER_MS (harness wave 4,
 * audit recount 3 path 14). Written on the card's row, so the session trace
 * and the crisis panel say what the server saw; NO staff alert and no
 * integrity event: the existing rule alerts on a HIGH card only, and this
 * does not change it. Their own values, so the row never reads as a verdict
 * that owes an alert. (not_shown_reason is 40 characters.)
 */
export const CARD_BELOW_HIGH_VERDICTS = {
  not_acknowledged: 'below_high_not_acknowledged',
  participant_unreachable: 'below_high_participant_unreachable',
  room_unreadable: 'below_high_room_unreadable',
  cannot_confirm: 'below_high_legacy_client',
} as const;
export type CardBelowHighVerdict = (typeof CARD_BELOW_HIGH_VERDICTS)[keyof typeof CARD_BELOW_HIGH_VERDICTS];

export function isCardBelowHighVerdict(value: unknown): value is CardBelowHighVerdict {
  return typeof value === 'string' && (Object.values(CARD_BELOW_HIGH_VERDICTS) as string[]).includes(value);
}

/**
 * What an unconfirmed card means, from who is in the session room. Pure.
 * `room` null: the room could not be read. `high`: the card is our own high
 * flag's (the alerting vocabulary); otherwise the below-high one.
 */
export function cardUnconfirmedReason(room: { participants: number; capable: number } | null, high: boolean): string {
  const base =
    room === null
      ? 'room_unreadable'
      : room.participants > 0 && room.capable === 0
        ? 'cannot_confirm'
        : room.capable > 0
          ? 'not_acknowledged'
          : 'participant_unreachable';
  return high ? base : CARD_BELOW_HIGH_VERDICTS[base];
}

const SURFACE_WORDS: Record<CardSurface, string> = {
  card: 'the crisis card was on screen',
  safety_plan: 'the safety plan, which carries the crisis lines, was on screen',
  pinned_card: 'the crisis lines pinned above the hand-off chat were on screen',
  recovery_screen: 'the recovery screen after the cut, which carries the crisis lines, was on screen',
  end_screen: 'the end-of-session screen, which carried the crisis lines, was on screen',
  status_screen: 'a blocking screen that carries the crisis lines was on screen',
  dismissed: 'the participant closed the card',
};

/** Staff words for a stored ack_source. Fixed vocabulary only. */
export function describeAckSource(source: string | null | undefined): string {
  if (!source) return 'how it was confirmed is not recorded';
  if (source === 'covered_by_later_card') return 'a later card of the same or higher severity was confirmed on screen';
  const [channel, surface] = source.split(':');
  const where = isCardSurface(surface) ? SURFACE_WORDS[surface] : 'surface not recorded';
  const how = channel === 'http' ? 'confirmed over HTTP, the socket was down' : 'confirmed over the socket';
  return `${where}; ${how}`;
}

/** The stored fields the status is read from (crisis_resource_emits). */
export interface CardDeliveryRow {
  emit_key?: unknown;
  shown_at?: unknown;
  ack_source?: unknown;
  send_count?: unknown;
  last_sent_via?: unknown;
  not_shown_at?: unknown;
  not_shown_reason?: unknown;
  /** When the staff alert for the verdict was actually sent. */
  not_shown_alert_at?: unknown;
  /** The participant closed the card while it was not on screen. */
  closed_unseen_at?: unknown;
  /** False when the display columns are not on this database (migration 153). */
  display_recorded?: unknown;
}

export type CardDeliveryState =
  /** The browser confirmed the numbers were on screen. */
  | 'shown'
  /** A high card nobody confirmed in time, and the staff alert was sent. Still not confirmed. */
  | 'not_shown_alerted'
  /** A high card nobody confirmed in time whose staff alert is NOT recorded
   *  as sent (it is retried). Never to be read as "staff were alerted". */
  | 'not_shown_alert_unsent'
  /** Sent to a browser that cannot confirm (a page from before this change). */
  | 'unconfirmable'
  /** Sent; no confirmation (yet). Never to be read as shown. */
  | 'not_confirmed'
  /** This database does not record display (migration 153 not applied), or
   *  the row was written without an id to confirm. */
  | 'display_not_recorded';

export interface CardDeliveryStatus {
  state: CardDeliveryState;
  /** One staff-facing sentence. Never says "shown" unless the browser said so. */
  text: string;
}

function timeOf(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

const utcClock = (d: Date): string => `${d.toISOString().slice(11, 19)} UTC`;

const CANNOT_CONFIRM_WORDS = 'the browser runs a page from before display confirmation and cannot confirm';
const NOT_SHOWN_WORDS: Record<string, string> = {
  not_acknowledged: "the participant's browser was connected and did not confirm the card",
  participant_unreachable: 'no participant browser was connected to receive the card',
  room_unreadable: 'the server could not establish whether a participant browser was connected',
  cannot_confirm: CANNOT_CONFIRM_WORDS,
  legacy_client: CANNOT_CONFIRM_WORDS,
  harness_or_demo: 'a demo or test-harness session: no alert is raised for it',
  // A medium or vendor-stop card: a verdict on the record, never an alert.
  below_high_not_acknowledged:
    "a medium or vendor-stop card: the participant's browser was connected and did not confirm it within 20 s; no staff alert is raised below high",
  below_high_participant_unreachable:
    'a medium or vendor-stop card: no participant browser was connected to receive it at 20 s; no staff alert is raised below high',
  below_high_room_unreadable:
    'a medium or vendor-stop card: the server could not establish whether a participant browser was connected; no staff alert is raised below high',
  below_high_legacy_client:
    'a medium or vendor-stop card: the browser runs a page from before display confirmation and cannot confirm; no staff alert is raised below high',
};

/**
 * What is known about whether the participant saw a card: "sent", "shown at
 * <time>" or "not confirmed shown", in words staff can act on. Pure.
 */
export function cardDeliveryStatus(
  row: CardDeliveryRow,
  formatTime: (d: Date) => string = utcClock,
): CardDeliveryStatus {
  if (row.display_recorded === false || row.emit_key === null || row.emit_key === undefined) {
    return {
      state: 'display_not_recorded',
      text:
        row.display_recorded === false
          ? 'Sent. Whether it was shown is not recorded on this database (migration 153 is not applied).'
          : 'Sent. Whether it was shown is not recorded for this row (written before display confirmation, or as a legacy replay).',
    };
  }
  const sends = Number(row.send_count ?? 1);
  const resent =
    Number.isFinite(sends) && sends > 1
      ? ` Sent ${sends} times (last re-send: ${typeof row.last_sent_via === 'string' ? row.last_sent_via : 'not recorded'}).`
      : '';
  const shownAt = timeOf(row.shown_at);
  const notShownAt = timeOf(row.not_shown_at);
  const alertAt = timeOf(row.not_shown_alert_at);
  const closedUnseenAt = timeOf(row.closed_unseen_at);
  const reason = typeof row.not_shown_reason === 'string' ? row.not_shown_reason : null;
  if (shownAt) {
    const late = alertAt ? ` Staff had been alerted at ${formatTime(alertAt)} that it was not confirmed.` : '';
    return {
      state: 'shown',
      text: `Shown at ${formatTime(shownAt)}: ${describeAckSource(typeof row.ack_source === 'string' ? row.ack_source : null)}.${late}${resent}`,
    };
  }
  const closed = closedUnseenAt
    ? ` The participant closed the card at ${formatTime(closedUnseenAt)} while it was not visible on their screen (covered by another screen, or the tab in the background).`
    : '';
  // A browser that cannot confirm: said as that, never as "not shown". From
  // harness wave 4 a HIGH card with this verdict also raises a staff notice.
  if (notShownAt && (reason === 'cannot_confirm' || reason === 'legacy_client')) {
    const told = alertAt ? ` Staff were told at ${formatTime(alertAt)} that it cannot be confirmed.` : '';
    return {
      state: 'unconfirmable',
      text: `Sent, cannot be confirmed: ${CANNOT_CONFIRM_WORDS}.${told}${closed}${resent}`,
    };
  }
  if (notShownAt && isCardNotShownAlertReason(reason)) {
    if (alertAt) {
      return {
        state: 'not_shown_alerted',
        text: `NOT CONFIRMED SHOWN: ${NOT_SHOWN_WORDS[reason]}. Staff were alerted at ${formatTime(alertAt)}; the participant may not have seen the numbers.${closed}${resent}`,
      };
    }
    return {
      state: 'not_shown_alert_unsent',
      text: `NOT CONFIRMED SHOWN: ${NOT_SHOWN_WORDS[reason]}. The staff alert is NOT recorded as sent (it is retried); the participant may not have seen the numbers.${closed}${resent}`,
    };
  }
  if (notShownAt && reason) {
    return {
      state: 'not_confirmed',
      text: `Sent, not confirmed shown (${NOT_SHOWN_WORDS[reason] ?? reason}).${closed}${resent}`,
    };
  }
  return {
    state: 'not_confirmed',
    text: `Sent, not confirmed shown: the browser has not confirmed it.${closed}${resent}`,
  };
}

/** The staff alert for a high card nobody confirmed. Fixed wording, no participant text. */
export function cardNotShownMessage(reason: CardNotShownAlertReason, afterMs: number): string {
  const seconds = Math.round(afterMs / 1000);
  if (reason === 'cannot_confirm') {
    // Not "not shown": that page draws the card as it always did. What is
    // missing is the confirmation, and the timed re-send.
    return (
      `CRISIS CARD CANNOT BE CONFIRMED ON SCREEN: the crisis card (988, text line, 911) for this session was sent ${seconds} s ago to ` +
      'a browser running a page loaded before display confirmation. That page shows the card as it always did, but it cannot ' +
      'confirm it and the card is not re-sent to it on a timer. Whether the participant saw the numbers is not known; ' +
      'consider reaching the participant another way.'
    );
  }
  return (
    `CRISIS CARD NOT CONFIRMED ON SCREEN: the crisis card (988, text line, 911) for this session was sent ${seconds} s ago and ` +
    `${NOT_SHOWN_WORDS[reason]}. The participant may not have seen the numbers. The card is still being re-sent; ` +
    'consider reaching the participant another way.'
  );
}

/** The follow-up when a card staff were alerted about is confirmed after all. */
export const CARD_SHOWN_AFTER_ALERT_MESSAGE =
  "The crisis card this session was alerted about is now confirmed on the participant's screen.";
