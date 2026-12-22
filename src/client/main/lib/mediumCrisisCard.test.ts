import { describe, it, expect, vi } from 'vitest';
import {
  VOICE_MEDIUM_RESOURCES_EVENT,
  isVoiceMediumCard,
  onVoiceMediumResources,
  slotWithMediumCard,
} from './mediumCrisisCard';
import { closeOverlay, emptySlot, presentOverlay, replaceOverlay, type OverlaySlot } from './overlaySlot';
import { crisisEmergencyMarksCrisis } from './crisisRecovery';
import { createSpeakerTimeline } from './speakerMute';

type UI = { kind: string };
const card: UI = { kind: 'resource' };

describe('the medium crisis card on a voice call (harness PRD P5)', () => {
  it('is its own event, not the crisis-emergency event', () => {
    expect(VOICE_MEDIUM_RESOURCES_EVENT).toBe('session:crisis-resources');
    expect(VOICE_MEDIUM_RESOURCES_EVENT).not.toBe('session:crisis-emergency');
  });

  it('opens the card for a medium payload, whatever the reason', () => {
    for (const reason of ['medium_risk', 'unknown_turn']) {
      const openCard = vi.fn();
      expect(onVoiceMediumResources({ severity: 'medium', reason } as { severity: string }, openCard)).toBe(true);
      expect(openCard).toHaveBeenCalledTimes(1);
    }
  });

  it('does nothing for a payload it does not know (no severity, another severity, nothing)', () => {
    for (const payload of [undefined, null, {}, { severity: 'high' }, { severity: 'low' }, { severity: 5 }]) {
      const openCard = vi.fn();
      expect(onVoiceMediumResources(payload, openCard)).toBe(false);
      expect(openCard).not.toHaveBeenCalled();
      expect(isVoiceMediumCard(payload)).toBe(false);
    }
  });

  it('cannot mark the session as in crisis, and is not a speaker crisis signal', () => {
    // What the crisis-emergency handler consults and counts, untouched by a
    // medium card: the handler is given only `openCard`.
    const speaker = createSpeakerTimeline(0, true);
    const openCard = vi.fn();
    onVoiceMediumResources({ severity: 'medium' }, openCard);
    expect(speaker.report(1000).crisisSignalsWhileMuted).toBe(0);
    // And were a medium payload ever sent on the crisis-emergency event, it
    // would still not mark the session (the existing rule, unchanged).
    expect(crisisEmergencyMarksCrisis({ severity: 'medium' })).toBe(false);
  });
});

describe('where the medium card goes in the overlay slot', () => {
  it('opens on an empty screen', () => {
    expect(slotWithMediumCard(emptySlot<UI>(), card)).toEqual({ shown: card, held: null });
  });

  it('replaces an overlay without crisis lines, as the high card does', () => {
    const scale: UI = { kind: 'scale' };
    const slot = presentOverlay(emptySlot<UI>(), scale);
    expect(slotWithMediumCard(slot, card)).toEqual(replaceOverlay(slot, card));
  });

  it('leaves the card alone when it is already up, and keeps what is held behind it', () => {
    const worksheet: UI = { kind: 'custom_worksheet' };
    const slot: OverlaySlot<UI> = presentOverlay(replaceOverlay(emptySlot<UI>(), card), worksheet);
    const after = slotWithMediumCard(slot, { kind: 'resource' });
    expect(after).toBe(slot);
    expect(closeOverlay(after)).toEqual({ shown: worksheet, held: null });
  });

  it('does not take the safety plan off the screen: it carries the crisis lines itself', () => {
    const plan: UI = { kind: 'safety_plan' };
    const slot = presentOverlay(emptySlot<UI>(), plan);
    expect(slotWithMediumCard(slot, card)).toBe(slot);
  });
});
