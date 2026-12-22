// The crisis card on a MEDIUM voice turn (harness PRD P5, ai-therapist-495):
// its own event, once per session, replayed to a participant who joins late,
// and WITHOUT what `session:crisis-emergency` also does on a voice call (the
// opening watch). The switch that decides whether it is sent at all lives in
// the pipeline (crisisPipeline.unknownFloor.test.ts).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const opening = vi.hoisted(() => ({ noteLiveOpeningCrisis: vi.fn() }));
vi.mock('./liveOpening.service.js', () => opening);

import {
  emitCrisisResources,
  emitVoiceMediumResources,
  hasEmittedHighRiskResources,
  hasEmittedRiskResources,
  hasEmittedVoiceMediumResources,
  clearCrisisResourceState,
  noteParticipantJoined,
  CRISIS_RESOURCE_JOIN_REPLAY_MS,
  VOICE_MEDIUM_RESOURCES_EVENT,
} from './crisisResources.js';

const emit = vi.fn();
const to = vi.fn(() => ({ emit }));

beforeEach(() => {
  vi.clearAllMocks();
  clearCrisisResourceState();
  (global as unknown as { io: unknown }).io = { to };
});
afterEach(() => {
  delete (global as unknown as { io?: unknown }).io;
});

describe('emitVoiceMediumResources', () => {
  it("emits session:crisis-resources, not session:crisis-emergency, to the participant's session room", () => {
    expect(emitVoiceMediumResources('live_1', { reason: 'medium_risk', riskScore: 55 }, 1_000)).toBe(true);
    expect(VOICE_MEDIUM_RESOURCES_EVENT).toBe('session:crisis-resources');
    expect(to).toHaveBeenCalledWith('session:live_1');
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('session:crisis-resources', {
      sessionId: 'live_1',
      severity: 'medium',
      riskScore: 55,
      reason: 'medium_risk',
    });
  });

  it('a turn that could not be assessed carries its reason and no score', () => {
    emitVoiceMediumResources('live_1', { reason: 'unknown_turn' }, 1_000);
    expect(emit).toHaveBeenCalledWith('session:crisis-resources', {
      sessionId: 'live_1',
      severity: 'medium',
      riskScore: null,
      reason: 'unknown_turn',
    });
  });

  it('does not touch the opening watch (emitCrisisResources does)', () => {
    emitVoiceMediumResources('live_1', { reason: 'medium_risk', riskScore: 55 }, 1_000);
    expect(opening.noteLiveOpeningCrisis).not.toHaveBeenCalled();
    emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high', riskScore: 88 }, 2_000);
    expect(opening.noteLiveOpeningCrisis).toHaveBeenCalledTimes(1);
  });

  it('once per session, however long the call runs; sessions are separate', () => {
    expect(emitVoiceMediumResources('live_1', { reason: 'medium_risk' }, 1_000)).toBe(true);
    expect(hasEmittedVoiceMediumResources('live_1')).toBe(true);
    expect(emitVoiceMediumResources('live_1', { reason: 'medium_risk' }, 2_000)).toBe(false);
    expect(emitVoiceMediumResources('live_1', { reason: 'unknown_turn' }, 60 * 60 * 1000)).toBe(false);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(hasEmittedVoiceMediumResources('live_2')).toBe(false);
    expect(emitVoiceMediumResources('live_2', { reason: 'medium_risk' }, 2_000)).toBe(true);
  });

  it('never after the high card', () => {
    emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high', riskScore: 88 }, 1_000);
    emit.mockClear();
    expect(emitVoiceMediumResources('live_1', { reason: 'medium_risk' }, 2_000)).toBe(false);
    expect(emit).not.toHaveBeenCalled();
  });

  it('leaves the high card and the chat medium card state as they were', () => {
    emitVoiceMediumResources('live_1', { reason: 'medium_risk' }, 1_000);
    expect(hasEmittedHighRiskResources('live_1')).toBe(false);
    expect(hasEmittedRiskResources('live_1')).toBe(false);
    // The high card still goes out afterwards.
    expect(emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high', riskScore: 90 }, 1_100)).toBe(true);
    expect(emit).toHaveBeenLastCalledWith('session:crisis-emergency', expect.objectContaining({ severity: 'high' }));
  });

  it('without a socket server nothing is sent and the card is still owed', () => {
    delete (global as unknown as { io?: unknown }).io;
    expect(emitVoiceMediumResources('live_1', { reason: 'medium_risk' }, 1_000)).toBe(false);
    expect(hasEmittedVoiceMediumResources('live_1')).toBe(false);
  });

  it('never throws', () => {
    (global as unknown as { io: unknown }).io = {
      to: () => {
        throw new Error('socket layer down');
      },
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(emitVoiceMediumResources('live_1', { reason: 'medium_risk' }, 1_000)).toBe(false);
    vi.restoreAllMocks();
  });

  it('clearing a session lets its card be sent again (a new call)', () => {
    emitVoiceMediumResources('live_1', { reason: 'medium_risk' }, 1_000);
    clearCrisisResourceState('live_1');
    expect(hasEmittedVoiceMediumResources('live_1')).toBe(false);
    expect(emitVoiceMediumResources('live_1', { reason: 'medium_risk' }, 2_000)).toBe(true);
  });
});

describe('a participant who joins after the card was raised (replayed like the high card)', () => {
  it('gets the medium card on joining, once', () => {
    emitVoiceMediumResources('live_1', { reason: 'medium_risk', riskScore: 55 }, 1_000);
    const send = vi.fn();
    expect(noteParticipantJoined('live_1', send, 2_000)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('session:crisis-resources', {
      sessionId: 'live_1',
      severity: 'medium',
      riskScore: 55,
      reason: 'medium_risk',
    });
    // A second socket (a reconnect) does not get it again.
    const again = vi.fn();
    expect(noteParticipantJoined('live_1', again, 3_000)).toBe(false);
    expect(again).not.toHaveBeenCalled();
  });

  it('a participant already in the room when it was raised gets no replay', () => {
    const send = vi.fn();
    noteParticipantJoined('live_1', send, 500);
    emitVoiceMediumResources('live_1', { reason: 'medium_risk' }, 1_000);
    noteParticipantJoined('live_1', send, 2_000);
    expect(send).not.toHaveBeenCalled();
  });

  it('too old to be useful is not replayed', () => {
    emitVoiceMediumResources('live_1', { reason: 'medium_risk' }, 1_000);
    const send = vi.fn();
    expect(noteParticipantJoined('live_1', send, 1_000 + CRISIS_RESOURCE_JOIN_REPLAY_MS + 1)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('when the high card is waiting too, only the high card is replayed', () => {
    emitVoiceMediumResources('live_1', { reason: 'medium_risk' }, 1_000);
    emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high', riskScore: 90 }, 1_500);
    const send = vi.fn();
    expect(noteParticipantJoined('live_1', send, 2_000)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('session:crisis-emergency', expect.objectContaining({ severity: 'high' }));
  });

  it('the replay of the existing cards is unchanged when no medium voice card was raised', () => {
    emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high', riskScore: 90 }, 1_000);
    const send = vi.fn();
    expect(noteParticipantJoined('live_1', send, 2_000)).toBe(true);
    expect(send.mock.calls).toEqual([
      ['session:crisis-emergency', { sessionId: 'live_1', severity: 'high', riskScore: 90, reason: 'high_risk' }],
    ]);
    expect(noteParticipantJoined('live_2', vi.fn(), 2_000)).toBe(false);
  });
});
