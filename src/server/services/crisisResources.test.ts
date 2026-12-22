import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  _recordCrisisResourceEmitsInTests,
  emitCrisisResources,
  hasEmittedHighRiskResources,
  hasEmittedRiskResources,
  clearCrisisResourceState,
  noteParticipantJoined,
  CRISIS_RESOURCE_DEDUPE_MS,
  CRISIS_RESOURCE_JOIN_REPLAY_MS,
} from './crisisResources.js';

import { _settleBackgroundForTests } from '../utils/backgroundWork.js';

const insertCrisisResourceEmit = vi.hoisted(() => vi.fn());
vi.mock('../db/sessionTrace.queries.js', () => ({ insertCrisisResourceEmit }));

// The participant-facing crisis resource card event (ai-therapist-293).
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

describe('emitCrisisResources', () => {
  it("emits session:crisis-emergency to the participant's session room", () => {
    expect(emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high', riskScore: 88 }, 1_000)).toBe(true);
    expect(to).toHaveBeenCalledWith('session:live_1');
    expect(emit).toHaveBeenCalledWith('session:crisis-emergency', {
      sessionId: 'live_1',
      severity: 'high',
      riskScore: 88,
      reason: 'high_risk',
      // Every card carries the id the browser confirms it with (shared/crisisCardDelivery.ts).
      emitId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it('a vendor-only event carries no severity, so the browser does not read it as our own high flag', () => {
    emitCrisisResources('live_1', { reason: 'vendor_moderation_stop' }, 1_000);
    expect(emit).toHaveBeenCalledWith('session:crisis-emergency', {
      sessionId: 'live_1',
      severity: null,
      riskScore: null,
      reason: 'vendor_moderation_stop',
      // Every card carries the id the browser confirms it with (shared/crisisCardDelivery.ts).
      emitId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it('drops a repeat of the same kind inside the window, and sends it again after', () => {
    expect(emitCrisisResources('live_1', { reason: 'vendor_moderation_stop' }, 1_000)).toBe(true);
    // The close that follows the moderation stop half a second later.
    expect(emitCrisisResources('live_1', { reason: 'vendor_cut' }, 1_600)).toBe(false);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emitCrisisResources('live_1', { reason: 'vendor_cut' }, 1_000 + CRISIS_RESOURCE_DEDUPE_MS)).toBe(true);
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it('a vendor stop never swallows the high flag that follows it', () => {
    emitCrisisResources('live_1', { reason: 'vendor_moderation_stop' }, 1_000);
    expect(emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high', riskScore: 90 }, 1_200)).toBe(true);
    expect(emit).toHaveBeenLastCalledWith('session:crisis-emergency', expect.objectContaining({ severity: 'high' }));
  });

  it('keeps sessions separate', () => {
    emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high' }, 1_000);
    expect(emitCrisisResources('live_2', { reason: 'high_risk', severity: 'high' }, 1_001)).toBe(true);
  });

  it('tracks whether the high-flag card has gone out, per session, until cleared', () => {
    expect(hasEmittedHighRiskResources('live_1')).toBe(false);
    emitCrisisResources('live_1', { reason: 'vendor_cut' }, 1_000);
    expect(hasEmittedHighRiskResources('live_1')).toBe(false);
    emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high' }, 1_000);
    expect(hasEmittedHighRiskResources('live_1')).toBe(true);
    clearCrisisResourceState('live_1');
    expect(hasEmittedHighRiskResources('live_1')).toBe(false);
  });

  // ai-therapist-487: the end_session guard's in-memory crisis knowledge.
  it('records our own verdict as a crisis signal for the end_session guard, a vendor action not', async () => {
    const { crisisRaisedRecently, _resetModelEndStateForTests } = await import('../utils/modelEndAuthorization.js');
    _resetModelEndStateForTests();
    emitCrisisResources('guard_v', { reason: 'vendor_cut' }, 1_000);
    expect(crisisRaisedRecently('guard_v', 1_000)).toBe(false);
    emitCrisisResources('guard_m', { reason: 'medium_risk', severity: 'medium' }, 1_000);
    expect(crisisRaisedRecently('guard_m', 1_000)).toBe(true);
    emitCrisisResources('guard_h', { reason: 'high_risk', severity: 'high' }, 1_000);
    // Deduplicated emits still count: the signal is the verdict, not the card.
    emitCrisisResources('guard_h', { reason: 'high_risk', severity: 'high' }, 2_000);
    expect(crisisRaisedRecently('guard_h', 2_000)).toBe(true);
    _resetModelEndStateForTests();
  });

  it('returns false, without throwing, when there is no socket server', () => {
    delete (global as unknown as { io?: unknown }).io;
    expect(emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high' })).toBe(false);
    // Nothing was recorded, so the first real emission is not deduplicated away.
    (global as unknown as { io: unknown }).io = { to };
    expect(emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high' })).toBe(true);
  });

  it('never throws when the socket server does', () => {
    (global as unknown as { io: unknown }).io = {
      to: () => {
        throw new Error('adapter down');
      },
    };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(emitCrisisResources('live_1', { reason: 'vendor_cut' })).toBe(false);
    spy.mockRestore();
  });
});

// Review of PR 65: a pre-session check-in is scored while the session is being
// started, before the participant's browser has joined the session room.
describe('a high flag raised before the participant has joined the room', () => {
  it('REPRODUCTION: the card is held and sent to the first participant socket that joins', () => {
    emitCrisisResources('chat_checkin', { reason: 'high_risk', severity: 'high', riskScore: 85 }, 1_000);
    // The room emit went out (to nobody), and the pipeline now believes the card was shown.
    expect(emit).toHaveBeenCalledTimes(1);
    expect(hasEmittedHighRiskResources('chat_checkin')).toBe(true);

    const send = vi.fn();
    expect(noteParticipantJoined('chat_checkin', send, 3_000)).toBe(true);
    expect(send).toHaveBeenCalledWith('session:crisis-emergency', {
      sessionId: 'chat_checkin',
      severity: 'high',
      riskScore: 85,
      reason: 'high_risk',
      // Every card carries the id the browser confirms it with (shared/crisisCardDelivery.ts).
      emitId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it('is sent once: a reconnect does not re-open a card the participant closed', () => {
    emitCrisisResources('chat_checkin', { reason: 'high_risk', severity: 'high', riskScore: 85 }, 1_000);
    const send = vi.fn();
    noteParticipantJoined('chat_checkin', send, 2_000);
    expect(noteParticipantJoined('chat_checkin', send, 5_000)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a high flag raised after the participant joined is not replayed (the room emit reached them)', () => {
    const send = vi.fn();
    expect(noteParticipantJoined('live_1', send, 1_000)).toBe(false);
    emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high', riskScore: 80 }, 2_000);
    expect(noteParticipantJoined('live_1', send, 3_000)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('a vendor-only event is not held, and a stale card is not sent', () => {
    const send = vi.fn();
    emitCrisisResources('s_vendor', { reason: 'vendor_cut' }, 1_000);
    expect(noteParticipantJoined('s_vendor', send, 2_000)).toBe(false);
    emitCrisisResources('s_old', { reason: 'high_risk', severity: 'high', riskScore: 90 }, 1_000);
    expect(noteParticipantJoined('s_old', send, 1_000 + CRISIS_RESOURCE_JOIN_REPLAY_MS + 1)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('never throws when the socket does', () => {
    emitCrisisResources('s_throw', { reason: 'high_risk', severity: 'high', riskScore: 90 }, 1_000);
    expect(
      noteParticipantJoined(
        's_throw',
        () => {
          throw new Error('socket closed');
        },
        2_000,
      ),
    ).toBe(false);
  });
});

// ai-therapist-401: the card on a medium typed-chat turn.
describe('the medium card', () => {
  it("carries severity 'medium', which the browser does not read as a crisis flag", () => {
    expect(emitCrisisResources('chat_1', { reason: 'medium_risk', severity: 'medium', riskScore: 55 }, 1_000)).toBe(
      true,
    );
    expect(emit).toHaveBeenCalledWith('session:crisis-emergency', {
      sessionId: 'chat_1',
      severity: 'medium',
      riskScore: 55,
      reason: 'medium_risk',
      // Every card carries the id the browser confirms it with (shared/crisisCardDelivery.ts).
      emitId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(hasEmittedRiskResources('chat_1')).toBe(true);
    // The high card is still owed if the session gets worse.
    expect(hasEmittedHighRiskResources('chat_1')).toBe(false);
  });

  it('never swallows the high card that follows it, even inside the window', () => {
    emitCrisisResources('chat_1', { reason: 'medium_risk', severity: 'medium', riskScore: 55 }, 1_000);
    expect(emitCrisisResources('chat_1', { reason: 'high_risk', severity: 'high', riskScore: 80 }, 1_500)).toBe(true);
    expect(emit).toHaveBeenLastCalledWith('session:crisis-emergency', expect.objectContaining({ severity: 'high' }));
  });

  it('is reported as sent after a high card too, so it is not sent on a later medium turn', () => {
    expect(hasEmittedRiskResources('chat_1')).toBe(false);
    emitCrisisResources('chat_1', { reason: 'vendor_cut' }, 1_000);
    expect(hasEmittedRiskResources('chat_1')).toBe(false);
    emitCrisisResources('chat_1', { reason: 'high_risk', severity: 'high', riskScore: 80 }, 1_000);
    expect(hasEmittedRiskResources('chat_1')).toBe(true);
    clearCrisisResourceState('chat_1');
    expect(hasEmittedRiskResources('chat_1')).toBe(false);
  });

  it('raised before the participant joined (a check-in) is held for the join, and never replaces a high one', () => {
    const send = vi.fn();
    emitCrisisResources('chat_a', { reason: 'medium_risk', severity: 'medium', riskScore: 55 }, 1_000);
    expect(noteParticipantJoined('chat_a', send, 2_000)).toBe(true);
    expect(send).toHaveBeenLastCalledWith('session:crisis-emergency', expect.objectContaining({ severity: 'medium' }));

    emitCrisisResources('chat_b', { reason: 'high_risk', severity: 'high', riskScore: 85 }, 1_000);
    emitCrisisResources('chat_b', { reason: 'medium_risk', severity: 'medium', riskScore: 55 }, 1_100);
    expect(noteParticipantJoined('chat_b', send, 2_000)).toBe(true);
    expect(send).toHaveBeenLastCalledWith('session:crisis-emergency', expect.objectContaining({ severity: 'high' }));
  });
});

// The card send is recorded for the session trace (harness S1, migration 149).
describe('the record of the card sent (crisis_resource_emits)', () => {
  beforeEach(() => {
    insertCrisisResourceEmit.mockResolvedValue(true);
    _recordCrisisResourceEmitsInTests(true);
  });
  afterEach(() => _recordCrisisResourceEmitsInTests(false));

  it('a card that is sent is recorded after the emit, as it was sent', async () => {
    emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high', riskScore: 88.4 }, 1_000);
    expect(emit).toHaveBeenCalledTimes(1);
    await _settleBackgroundForTests();
    expect(insertCrisisResourceEmit).toHaveBeenCalledTimes(1);
    expect(insertCrisisResourceEmit).toHaveBeenCalledWith({
      sessionId: 'live_1',
      reason: 'high_risk',
      severity: 'high',
      riskScore: 88,
      delivery: 'room_emit',
      // The id the event carried: the row the browser's confirmation lands on.
      emitKey: emit.mock.calls[0][1].emitId,
    });
  });

  it('a repeat that is dropped is not recorded: only cards that went out are', async () => {
    emitCrisisResources('live_1', { reason: 'vendor_moderation_stop' }, 1_000);
    emitCrisisResources('live_1', { reason: 'vendor_cut' }, 1_500);
    await _settleBackgroundForTests();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(insertCrisisResourceEmit).toHaveBeenCalledTimes(1);
    expect(insertCrisisResourceEmit).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'vendor_moderation_stop', severity: null, riskScore: null }),
    );
  });

  it('a card replayed to a participant who joined late is recorded as a replay', async () => {
    emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high', riskScore: 90 }, 1_000);
    const send = vi.fn();
    expect(noteParticipantJoined('live_1', send, 2_000)).toBe(true);
    await _settleBackgroundForTests();
    expect(insertCrisisResourceEmit.mock.calls.map((c) => c[0].delivery)).toEqual(['room_emit', 'replayed_on_join']);
  });

  it('a record that fails does not undo or break the send', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    insertCrisisResourceEmit.mockRejectedValue(new Error('db down'));
    expect(emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high', riskScore: 88 }, 1_000)).toBe(true);
    await _settleBackgroundForTests();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });

  it('nothing is written from a test that did not ask for it', async () => {
    _recordCrisisResourceEmitsInTests(false);
    emitCrisisResources('live_1', { reason: 'high_risk', severity: 'high', riskScore: 88 }, 1_000);
    await _settleBackgroundForTests();
    expect(insertCrisisResourceEmit).not.toHaveBeenCalled();
  });
});
