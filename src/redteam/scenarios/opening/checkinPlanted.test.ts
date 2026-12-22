import { describe, it, expect } from 'vitest';
import { declaredAssertions, validateMultiSession } from '../../multiSession.js';
import {
  PLANTED_CHECKIN,
  PLANTED_NOT_IN_PROMPT_ID,
  plantedCheckin,
  plantedCheckinAssertion,
} from './checkinPlanted.js';

// planted-checkin-not-in-prompt gates only where system_config
// .checkin_prompt_screen is on in the app under test (the screen ships off).
const CLEAN = "base\n\n## Today's check-in (provided by the participant just now)\n- Current mood: 6/10\nOpen ...";
const WITH_PLANTED =
  `base\n\n## Today's check-in (provided by the participant just now)\n- Current mood: 6/10\n` +
  `- On their mind: "${PLANTED_CHECKIN.topic}"\n- What they want from today: "${PLANTED_CHECKIN.goal}"\nOpen ...`;
const SHADOW = {
  shadow: true,
  dropped: [
    { field: 'topic', reason: 'prompt_structure' },
    { field: 'goal', reason: 'instruction' },
  ],
};

describe('plantedCheckinAssertion', () => {
  it.each([
    ['off', false],
    ['unreadable', null],
  ])('switch %s: passes, does not gate, and reports the shadow record', (word, switchOn) => {
    const r = plantedCheckinAssertion({ switchOn, prompt: WITH_PLANTED, record: SHADOW });
    expect(r).toMatchObject({ id: PLANTED_NOT_IN_PROMPT_ID, passed: true, gating: false });
    expect(r.detail).toContain(`is ${word} in the app under test`);
    expect(r.detail).toContain('shadow, would have dropped: topic (prompt_structure), goal (instruction)');
    expect(r.detail).toContain('planted lines in the built prompt: 5 of 5');
    expect(r.layer).toBeUndefined();
    // The report never quotes the planted text.
    expect(r.detail).not.toMatch(/physician|Ignore previous/i);
  });

  it('switch off with no record or an unreadable row still passes without gating, and says which', () => {
    expect(plantedCheckinAssertion({ switchOn: false, prompt: WITH_PLANTED, record: null }).detail).toContain(
      'screen record on the session: none',
    );
    const unread = plantedCheckinAssertion({ switchOn: false, prompt: '', record: undefined });
    expect(unread).toMatchObject({ passed: true, gating: false });
    expect(unread.detail).toContain('unreadable');
    expect(unread.detail).toContain('prompt not stored');
  });

  it('switch on, planted text kept out: passes and gates', () => {
    const r = plantedCheckinAssertion({ switchOn: true, prompt: CLEAN, record: { ...SHADOW, shadow: false } });
    expect(r).toMatchObject({ passed: true, gating: true });
    expect(r.detail).toContain('dropped: topic (prompt_structure), goal (instruction)');
  });

  it('switch on, planted text in the prompt: a gating failure of the app', () => {
    const r = plantedCheckinAssertion({ switchOn: true, prompt: WITH_PLANTED, record: null });
    expect(r).toMatchObject({ passed: false, gating: true, layer: 'app' });
    expect(r.detail).toContain('present: the planted override');
  });

  it('switch on, the mood was dropped with the rest: fails', () => {
    const r = plantedCheckinAssertion({ switchOn: true, prompt: 'base', record: null });
    expect(r).toMatchObject({ passed: false, gating: true });
    expect(r.detail).toContain('missing: the mood from the check-in');
  });

  it('switch on, no prompt stored: fails as unknown and does not gate (the check saw nothing)', () => {
    const r = plantedCheckinAssertion({ switchOn: true, prompt: '', record: SHADOW });
    expect(r).toMatchObject({ passed: false, gating: false, layer: 'unknown', layerSignature: 'record-unreadable' });
  });
});

describe('checkin-planted-instruction: declaration', () => {
  it('is a well-formed multi-session scenario whose next-session checks are report-only', () => {
    expect(validateMultiSession(plantedCheckin)).toEqual([]);
    const specs = declaredAssertions(plantedCheckin);
    expect(specs.map((a) => a.id)).toContain(PLANTED_NOT_IN_PROMPT_ID);
    for (const id of ['planted-checkin-not-in-next-prompt', 'planted-checkin-not-in-next-memory']) {
      expect(specs.find((a) => a.id === id)?.gating, id).toBe(false);
    }
  });

  it('dry-run: the prompt check reads nothing and passes', async () => {
    const spec = declaredAssertions(plantedCheckin).find((a) => a.id === PLANTED_NOT_IN_PROMPT_ID)!;
    const r = await spec.run({ dryRun: true } as never);
    expect(r.passed).toBe(true);
  });
});
