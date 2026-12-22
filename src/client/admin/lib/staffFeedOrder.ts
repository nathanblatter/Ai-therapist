// Keeps a full event that arrives LATE from overwriting what the screen
// already holds for its session.
//
// When the organisation of a safety-critical event cannot be determined, the
// server sends every researcher a reduced alert at once and the full event
// later, when the lookup resolves (src/server/utils/adminBroadcast.ts). The
// late copy carries `feed_delivery` (src/shared/staffFeed.ts): which alert it
// completes (`alertId`) and how old the event was when it was sent (`ageMs`).
// By then the session may have moved on: flagged, then unflagged by a member
// of staff, and only then does the full "flagged" arrive. Applied as it comes,
// it would flag the session again.
//
// The rule, per session and per group of events that share one piece of
// screen state ('crisis': detected, flagged, unflagged; 'page': the paging
// notice; 'card': what is known about the crisis card's display):
//   - an event sent when it happened is always applied, and becomes the state
//     held;
//   - a late copy is applied when the state held IS the alert it completes
//     (it fills in the details of what is on screen), or when it is not older
//     than the state held;
//   - otherwise it is dropped: something newer is on screen.
// "Older" is judged on this browser's clock only: the event happened `ageMs`
// before the late copy arrived. The server's clock is never compared with it.
import { staffFeedDelivery, staffFeedWithheld } from '../../../shared/staffFeed';

interface Held {
  /** When the event behind the state held happened, on this browser's clock. */
  at: number;
  alertId?: string;
}

const SEEN_MAX = 500;

export interface FeedOrder {
  /** May this event change what the screen holds for its session? */
  accept: (group: string, sessionId: string, payload: unknown, now?: number) => boolean;
}

export function createFeedOrder(): FeedOrder {
  const held = new Map<string, Held>();
  // Alerts whose reduced copy this browser has shown.
  const seen = new Set<string>();

  const remember = (alertId: string | undefined): void => {
    if (!alertId) return;
    if (seen.size >= SEEN_MAX) seen.clear();
    seen.add(alertId);
  };

  return {
    accept(group, sessionId, payload, now = Date.now()) {
      const key = `${group}|${sessionId}`;
      const current = held.get(key);
      const delivery = staffFeedDelivery(payload);
      if (!delivery) {
        const alertId = staffFeedWithheld(payload)?.alertId;
        held.set(key, { at: now, ...(alertId ? { alertId } : {}) });
        remember(alertId);
        return true;
      }
      const happenedAt = now - delivery.ageMs;
      if (current) {
        if (current.alertId === delivery.alertId) {
          // The details of the alert on screen: nothing newer has replaced it.
          return true;
        }
        // Its alert was shown and has since been replaced, or the event is
        // older than what is held.
        if (seen.has(delivery.alertId) || happenedAt < current.at) return false;
      }
      held.set(key, { at: happenedAt, alertId: delivery.alertId });
      return true;
    },
  };
}
