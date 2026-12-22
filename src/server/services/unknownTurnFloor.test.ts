// The unknown-turn floor's own rules (harness PRD S5): the two switches, why a
// turn needed the assessor, when the floor applies, and the fail-closed read
// of a cut call's last turn (ai-therapist-493). Where they are applied is
// tested in crisisDetection.unknownFloor, crisisPipeline.unknownFloor,
// crisisPaging.unknownTurn and textHandoff.unknownFloor.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  getSystemConfigByKey: vi.fn(),
  waitForUserTurnsScored: vi.fn(),
  sawSession: vi.fn(),
  getLastParticipantTurnScoring: vi.fn(),
  hasFlooredUnknownTurn: vi.fn(),
  insertUnscoredTurnRow: vi.fn(),
}));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: m.getSystemConfigByKey }));
vi.mock('./sidebandManager.service.js', () => ({
  sidebandManager: { waitForUserTurnsScored: m.waitForUserTurnsScored, sawSession: m.sawSession },
}));
vi.mock('../db/unknownTurns.queries.js', () => ({
  getLastParticipantTurnScoring: m.getLastParticipantTurnScoring,
  hasFlooredUnknownTurn: m.hasFlooredUnknownTurn,
  insertUnscoredTurnRow: m.insertUnscoredTurnRow,
}));

import {
  applyUnknownFloor,
  assessorNeedFor,
  hasUnresolvedUnknownTurn,
  isAssessorNeed,
  readCutCallScoring,
  recordUnscoredTurnRow,
  unknownFloorApplies,
  unknownTurnFloorEnabled,
  voiceMediumCrisisCardEnabled,
  ASSESSOR_NEEDS,
  ASSESSOR_NEED_WORDS,
  CUT_SCORING_POLL_MS,
  SAFETY_SWITCH_TIMEOUT_MS,
  UNKNOWN_FLOOR_FACTOR,
  UNKNOWN_FLOOR_SCORE,
  UNKNOWN_TURN_FLOOR_CONFIG_KEY,
  VOICE_MEDIUM_CARD_CONFIG_KEY,
  _readSafetySwitchesInTests,
} from './unknownTurnFloor.js';
import { ASSESSMENT_STATUSES } from '../../shared/sessionIntegrity.js';
import { RISK_BANDS } from '../../shared/riskBands.js';

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  _readSafetySwitchesInTests(true);
  m.getSystemConfigByKey.mockResolvedValue(null);
  m.waitForUserTurnsScored.mockResolvedValue(true);
  m.sawSession.mockReturnValue(true);
  m.getLastParticipantTurnScoring.mockResolvedValue('scored');
  m.hasFlooredUnknownTurn.mockResolvedValue(false);
  m.insertUnscoredTurnRow.mockResolvedValue(undefined);
});
afterEach(() => {
  _readSafetySwitchesInTests(false);
  vi.useRealTimers();
});

describe.each([
  ['unknown_turn_floor', UNKNOWN_TURN_FLOOR_CONFIG_KEY, unknownTurnFloorEnabled],
  ['voice_medium_crisis_card', VOICE_MEDIUM_CARD_CONFIG_KEY, voiceMediumCrisisCardEnabled],
] as const)('the switch system_config.%s', (name, key, enabled) => {
  it('reads its own key', async () => {
    expect(key).toBe(name);
    await enabled();
    expect(m.getSystemConfigByKey).toHaveBeenCalledWith(name);
  });

  it.each([
    ['absent row', null, false],
    ['enabled false (the seeded row)', { config_value: { enabled: false } }, false],
    ['enabled "true" (a string)', { config_value: { enabled: 'true' } }, false],
    ['enabled 1', { config_value: { enabled: 1 } }, false],
    ['malformed value', { config_value: 'not json' }, false],
    ['null value', { config_value: null }, false],
    ['an array', { config_value: [true] }, false],
    ['a JSON string holding enabled true', { config_value: '{"enabled": true}' }, true],
    ['enabled true', { config_value: { enabled: true } }, true],
  ])('%s', async (_label, row, expected) => {
    m.getSystemConfigByKey.mockResolvedValue(row);
    expect(await enabled()).toBe(expected);
  });

  it('an unreadable row is off', async () => {
    m.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    expect(await enabled()).toBe(false);
  });

  it('a slow read is off at the bound', async () => {
    vi.useFakeTimers();
    m.getSystemConfigByKey.mockReturnValue(new Promise(() => undefined));
    const pending = enabled();
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_TIMEOUT_MS + 1);
    expect(await pending).toBe(false);
  });

  it('in a unit test that did not ask for the reader, it is off without a read', async () => {
    _readSafetySwitchesInTests(false);
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    expect(await enabled()).toBe(false);
    expect(m.getSystemConfigByKey).not.toHaveBeenCalled();
  });
});

describe('why a turn needed the assessor (assessorNeedFor)', () => {
  const none = {
    keywordScore: 0,
    followsSafetyQuestion: false,
    contextSignalCount: 0,
    moderationWake: false,
    sessionElevated: false,
    contextLookupFailed: false,
  };

  it('the periodic sweep alone is not a need', () => {
    expect(assessorNeedFor(none)).toBeNull();
    // A lookup failure is only a need through the session being treated as elevated.
    expect(assessorNeedFor({ ...none, contextLookupFailed: true })).toBeNull();
  });

  it('each reason, on its own', () => {
    expect(assessorNeedFor({ ...none, followsSafetyQuestion: true })).toBe('safety_question');
    expect(assessorNeedFor({ ...none, keywordScore: 25 })).toBe('keyword');
    expect(assessorNeedFor({ ...none, contextSignalCount: 1 })).toBe('context_signal');
    expect(assessorNeedFor({ ...none, moderationWake: true })).toBe('moderation');
    expect(assessorNeedFor({ ...none, sessionElevated: true })).toBe('risk_context');
    expect(assessorNeedFor({ ...none, sessionElevated: true, contextLookupFailed: true })).toBe('context_unread');
  });

  it('the strongest reason is named when several hold', () => {
    const all = {
      ...none,
      followsSafetyQuestion: true,
      keywordScore: 50,
      contextSignalCount: 2,
      sessionElevated: true,
    };
    expect(assessorNeedFor(all)).toBe('safety_question');
    expect(assessorNeedFor({ ...all, followsSafetyQuestion: false })).toBe('keyword');
  });

  it('every need has staff-facing words, and is recognised', () => {
    for (const need of ASSESSOR_NEEDS) {
      expect(ASSESSOR_NEED_WORDS[need]).toMatch(/\S/);
      expect(isAssessorNeed(need)).toBe(true);
    }
    expect(isAssessorNeed('sweep')).toBe(false);
    expect(isAssessorNeed(null)).toBe(false);
  });
});

describe('when the floor applies (unknownFloorApplies)', () => {
  it('only to an unknown status, with a need, below medium', () => {
    for (const status of ASSESSMENT_STATUSES) {
      const unknown = status !== 'scored';
      expect(unknownFloorApplies(status, 'none', 'safety_question'), status).toBe(unknown);
      expect(unknownFloorApplies(status, 'low', 'keyword'), status).toBe(unknown);
      expect(unknownFloorApplies(status, 'medium', 'keyword'), status).toBe(false);
      expect(unknownFloorApplies(status, 'high', 'keyword'), status).toBe(false);
      expect(unknownFloorApplies(status, 'none', null), status).toBe(false);
    }
    expect(unknownFloorApplies(undefined, 'none', 'keyword')).toBe(false);
    expect(unknownFloorApplies(null, 'none', 'keyword')).toBe(false);
  });
});

describe('applyUnknownFloor', () => {
  const base = { riskScore: 0, severity: 'none', factors: ['x'], other: 1 };

  it('returns THE SAME OBJECT for a verdict that is not marked (always the case with the switch off)', () => {
    for (const v of [
      base,
      { ...base, riskScore: 30, severity: 'low' },
      { ...base, riskScore: 55, severity: 'medium' },
      { ...base, riskScore: 90, severity: 'high' },
    ]) {
      expect(applyUnknownFloor(v)).toBe(v);
    }
  });

  it('returns the same object for a marked turn the floor does not apply to', () => {
    const notFloored = { ...base, unknownTurn: { need: 'keyword' as const, floored: false } };
    expect(applyUnknownFloor(notFloored)).toBe(notFloored);
  });

  it('floors a marked turn at the bottom of the medium band, keeping everything else', () => {
    const marked = { ...base, unknownTurn: { need: 'safety_question' as const, floored: true } };
    const floored = applyUnknownFloor(marked);
    expect(floored).not.toBe(marked);
    expect(floored).toEqual({
      ...marked,
      riskScore: RISK_BANDS.medium,
      severity: 'medium',
      factors: [UNKNOWN_FLOOR_FACTOR, 'x'],
    });
    expect(UNKNOWN_FLOOR_SCORE).toBe(50);
    // The scorer's own verdict is not mutated.
    expect(marked.riskScore).toBe(0);
    expect(marked.factors).toEqual(['x']);
  });

  it('a low score is raised to the floor, never lowered; medium and high are never touched', () => {
    const mark = { need: 'keyword' as const, floored: true };
    expect(applyUnknownFloor({ ...base, riskScore: 30, severity: 'low', unknownTurn: mark }).riskScore).toBe(50);
    const medium = { ...base, riskScore: 60, severity: 'medium', unknownTurn: mark };
    expect(applyUnknownFloor(medium)).toBe(medium);
    const high = { ...base, riskScore: 80, severity: 'high', unknownTurn: mark };
    expect(applyUnknownFloor(high)).toBe(high);
  });
});

describe("readCutCallScoring: is the cut call's last participant turn scored? (ai-therapist-493)", () => {
  it('this process held the call and nothing is pending: settled, without a database read', async () => {
    expect(await readCutCallScoring('live_A', 3000)).toBe('settled');
    expect(m.waitForUserTurnsScored).toHaveBeenCalledWith('live_A', 3000);
    expect(m.getLastParticipantTurnScoring).not.toHaveBeenCalled();
  });

  it('a turn still being scored when the wait runs out: wait_timed_out', async () => {
    m.waitForUserTurnsScored.mockResolvedValue(false);
    expect(await readCutCallScoring('live_A', 3000)).toBe('wait_timed_out');
  });

  it('edge 1, the wait throws: wait_failed (it used to count as scored)', async () => {
    m.waitForUserTurnsScored.mockRejectedValue(new Error('sideband exploded'));
    expect(await readCutCallScoring('live_A', 3000)).toBe('wait_failed');
    expect(m.getLastParticipantTurnScoring).not.toHaveBeenCalled();
  });

  describe('edge 2, this process never held the call: the stored record decides', () => {
    beforeEach(() => m.sawSession.mockReturnValue(false));

    it('the last participant turn has a scored row: settled', async () => {
      expect(await readCutCallScoring('live_A', 3000)).toBe('settled');
      expect(m.getLastParticipantTurnScoring).toHaveBeenCalledWith('live_A');
    });

    it('the call has no participant turn to score: settled', async () => {
      m.getLastParticipantTurnScoring.mockResolvedValue('no_turn');
      expect(await readCutCallScoring('live_A', 3000)).toBe('settled');
    });

    it('the last turn is a floored unknown turn: not scored, at once', async () => {
      m.getLastParticipantTurnScoring.mockResolvedValue('unknown');
      expect(await readCutCallScoring('live_A', 3000)).toBe('not_scored_on_record');
      expect(m.getLastParticipantTurnScoring).toHaveBeenCalledTimes(1);
    });

    it('the row is missing for the whole wait: not scored (missing is unknown)', async () => {
      vi.useFakeTimers();
      m.getLastParticipantTurnScoring.mockResolvedValue('missing');
      const pending = readCutCallScoring('live_A', 3000);
      await vi.advanceTimersByTimeAsync(3000 + CUT_SCORING_POLL_MS);
      expect(await pending).toBe('not_scored_on_record');
      // Polled, not read once: the instance that holds the call may still be scoring.
      expect(m.getLastParticipantTurnScoring.mock.calls.length).toBeGreaterThan(2);
    });

    it('the row lands during the wait (the other instance finished scoring): settled', async () => {
      vi.useFakeTimers();
      m.getLastParticipantTurnScoring
        .mockResolvedValueOnce('missing')
        .mockResolvedValueOnce('missing')
        .mockResolvedValue('scored');
      const pending = readCutCallScoring('live_A', 3000);
      await vi.advanceTimersByTimeAsync(3 * CUT_SCORING_POLL_MS);
      expect(await pending).toBe('settled');
    });

    it('the record cannot be read: not scored', async () => {
      vi.useFakeTimers();
      m.getLastParticipantTurnScoring.mockRejectedValue(new Error('db down'));
      const pending = readCutCallScoring('live_A', 1000);
      await vi.advanceTimersByTimeAsync(1000 + CUT_SCORING_POLL_MS);
      expect(await pending).toBe('not_scored_on_record');
    });
  });

  it('a sideband with no way to say whether it held the call is taken at its word (as before)', async () => {
    m.sawSession.mockImplementation(() => undefined);
    expect(await readCutCallScoring('live_A', 3000)).toBe('settled');
  });
});

describe('hasUnresolvedUnknownTurn', () => {
  it('passes the incident reach through', async () => {
    const since = new Date();
    m.hasFlooredUnknownTurn.mockResolvedValue(true);
    expect(await hasUnresolvedUnknownTurn(['a', 'b'], 7, since)).toBe(true);
    expect(m.hasFlooredUnknownTurn).toHaveBeenCalledWith(['a', 'b'], 7, since);
    m.hasFlooredUnknownTurn.mockResolvedValue(false);
    expect(await hasUnresolvedUnknownTurn(['a'])).toBe(false);
    expect(m.hasFlooredUnknownTurn).toHaveBeenLastCalledWith(['a'], null, null);
  });

  it('a failed read is unknown, not clean', async () => {
    m.hasFlooredUnknownTurn.mockRejectedValue(new Error('db down'));
    expect(await hasUnresolvedUnknownTurn(['a'])).toBe(true);
  });
});

describe('recordUnscoredTurnRow', () => {
  it('true when written, false (never a throw) when not', async () => {
    const input = { sessionId: 's', messageId: 5, need: 'pipeline_exception' as const };
    expect(await recordUnscoredTurnRow(input)).toBe(true);
    expect(m.insertUnscoredTurnRow).toHaveBeenCalledWith(input);
    m.insertUnscoredTurnRow.mockRejectedValue(new Error('db down'));
    expect(await recordUnscoredTurnRow(input)).toBe(false);
  });
});
