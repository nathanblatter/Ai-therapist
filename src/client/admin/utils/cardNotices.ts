// Staff notices about a crisis card's display (harness PRD wave 3; server
// event CARD_STAFF_EVENT, shared/crisisCardDelivery.ts).
//
// Their own list, never the paging notice: "the crisis card is not confirmed
// on screen" arrives about 20 s after the page decision of the same high
// turn, and must not replace a "page NOT sent" notice; "it is confirmed now"
// is good news and must not replace anything about another session.
//
// One notice per session (the latest thing known about that session's card),
// newest first, each dismissed on its own.
import type { CardStaffNotice, CardStaffStatus } from '../../../shared/crisisCardDelivery';

export interface CardNotice {
  sessionId: string;
  status: CardStaffStatus;
  message: string;
  at: string;
}

/** More than this many sessions at once is not a list anyone reads; the oldest go. */
export const MAX_CARD_NOTICES = 12;

/** A well-formed server notice, or null. */
export function readCardNotice(data: unknown): CardNotice | null {
  const d = (data ?? {}) as Partial<CardStaffNotice>;
  if (typeof d.sessionId !== 'string' || d.sessionId === '' || typeof d.message !== 'string' || d.message === '') {
    return null;
  }
  if (d.status !== 'not_shown' && d.status !== 'shown_after_alert') return null;
  return {
    sessionId: d.sessionId,
    status: d.status,
    message: d.message,
    at: typeof d.at === 'string' ? d.at : new Date().toISOString(),
  };
}

/**
 * The list after a notice arrives. It replaces that session's own notice only
 * and goes to the top; every other session's notice stays. "Confirmed after
 * all" for a session with no notice on screen (it was dismissed, or this
 * dashboard opened later) is still shown: it closes an alert someone may be
 * acting on.
 */
export function addCardNotice(list: readonly CardNotice[], notice: CardNotice): CardNotice[] {
  return [notice, ...list.filter((n) => n.sessionId !== notice.sessionId)].slice(0, MAX_CARD_NOTICES);
}

/** The list after staff dismiss one session's notice. */
export function dismissCardNotice(list: readonly CardNotice[], sessionId: string): CardNotice[] {
  return list.filter((n) => n.sessionId !== sessionId);
}
