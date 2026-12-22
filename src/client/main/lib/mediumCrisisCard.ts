// The crisis-resource card on a MEDIUM turn of a voice call (harness PRD P5,
// ai-therapist-495). The server sends `session:crisis-resources` for it, behind
// system_config.voice_medium_crisis_card (server crisisResources.ts
// emitVoiceMediumResources); a server with the switch off never sends it.
//
// It is a different event from `session:crisis-emergency` on purpose. On a
// voice call that event also:
//   - marks the session as in crisis when it carries our own high flag, which
//     turns the vendor's session ceiling into a cut to recover from
//     (lib/crisisRecovery.ts crisisEmergencyMarksCrisis);
//   - tells the opening watch that crisis resources went up, so an opening
//     line that was never spoken is not put on screen over them;
//   - is counted as a crisis signal by the speaker timeline when the voice is
//     muted (lib/speakerMute.ts), a number the study reports.
// A medium turn is none of those. This event opens the card and does nothing
// else: the handler is given the one thing it may do (`openCard`), so it has
// no way to reach the rest, and the call's audio is not touched (the card is
// the same overlay the assistant's own show_resource_card call opens during a
// call; the WebRTC audio keeps playing behind it).

import { replaceOverlay, type OverlaySlot, type SlotOverlay } from './overlaySlot';

export { VOICE_MEDIUM_RESOURCES_EVENT } from '../../../shared/crisisCardEvents';

/** Is this a payload this client knows how to show? Only the medium card. */
export function isVoiceMediumCard(payload: { severity?: unknown } | null | undefined): boolean {
  return payload != null && payload.severity === 'medium';
}

/** Overlays that already show the crisis lines: the card does not replace them. */
const CARRIES_CRISIS_LINES: ReadonlySet<string> = new Set(['resource', 'safety_plan']);

/**
 * The overlay slot after the medium card arrives. The card goes up like the
 * high card does (anything the model asked for and that is held stays held),
 * except that it leaves alone an overlay that already carries the crisis
 * lines: the card itself, or the participant's safety plan. Returns the same
 * slot when nothing changes.
 */
export function slotWithMediumCard<T extends SlotOverlay>(slot: OverlaySlot<T>, card: T): OverlaySlot<T> {
  if (slot.shown && CARRIES_CRISIS_LINES.has(slot.shown.kind)) return slot;
  return replaceOverlay(slot, card);
}

/**
 * Handle one `session:crisis-resources` event on a voice call. `openCard` is
 * the only effect available to it.
 *
 * @returns true when the card was asked for.
 */
export function onVoiceMediumResources(
  payload: { severity?: unknown } | null | undefined,
  openCard: () => void,
): boolean {
  if (!isVoiceMediumCard(payload)) return false;
  openCard();
  return true;
}
