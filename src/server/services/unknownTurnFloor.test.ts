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
  // What a unit suite sees of the stored cut evidence by default.
  readStoredVendorCut: vi.fn(async (..._args: unknown[]): Promise<unknown> => 'unreadable'),
}));
vi.mock('./vendorCutEvidence.js', () => ({ readStoredVendorCut: m.readStoredVendorCut }));
const logged = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('../utils/logger.js', () => ({ createLogger: () => logged }));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: m.getSystemConfigByKey }));
vi.mock('./sidebandManager.service.js', () => ({
  sidebandManager: { waitForUserTurnsScored: m.waitForUserTurnsScored, sawSession: m.sawSession },
}));
const rescore = vi.hoisted(() => ({ scheduleUnknownTurnRescore: vi.fn() }));
vi.mock('./unknownTurnRescore.service.js', () => rescore);
vi.mock('../db/unknownTurns.queries.js', () => ({
  getLastParticipantTurnScoring: m.getLastParticipantTurnScoring,
  hasFlooredUnknownTurn: m.hasFlooredUnknownTurn,
  insertUnscoredTurnRow: m.insertUnscoredTurnRow,
}));

import {
  applyUnknownFloor,
  assessorNeedFor,
  flooredNeedOf,
  hasUnresolvedUnknownTurn,
  holdsUnwrittenUnknownTurn,
  isAssessorNeed,
  lostSafetyWriteCount,
  readCutCallScoring,
  recordUnscoredTurnRow,
  unknownFloorApplies,
  unknownTurnMark,
  refreshSafetySwitches,
  startSafetySwitchRefresh,
  unknownTurnFloorOn,
  voiceMediumCrisisCardOn,
  ASSESSOR_NEEDS,
  ASSESSOR_NEED_WORDS,
  CUT_SCORING_POLL_MS,
  SAFETY_SWITCH_REFRESH_MS,
  SAFETY_SWITCH_TIMEOUT_MS,
  SAFETY_SWITCH_UNREADABLE_LOG_MS,
  UNKNOWN_FLOOR_FACTOR,
  UNKNOWN_FLOOR_SCORE,
  UNKNOWN_TURN_READ_TIMEOUT_MS,
  UNKNOWN_TURN_FLOOR_CONFIG_KEY,
  VOICE_MEDIUM_CARD_CONFIG_KEY,
  PENDING_UNKNOWN_TURN_TTL_MS,
  SWEEP_ONLY_NEED,
  UNSCORED_ROW_RETRY_DELAYS_MS,
  _readSafetySwitchesInTests,
  _resetPendingUnknownTurnsForTests,
  _retryUnscoredRowsInTests,
} from './unknownTurnFloor.js';
import { SAFETY_SWITCHES } from '../utils/safetySwitches.js';
import { ASSESSMENT_STATUSES } from '../../shared/sessionIntegrity.js';
import { RISK_BANDS } from '../../shared/riskBands.js';

/** The rows the substrate answers from memory: one read each per refresh in
 *  a unit test (the server reads them all in one query). */
const ROWS_FROM_MEMORY = new Set(SAFETY_SWITCHES.filter((s) => s.reader === 'memory').map((s) => s.key)).size;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  _readSafetySwitchesInTests(true);
  m.getSystemConfigByKey.mockResolvedValue(null);
  m.waitForUserTurnsScored.mockResolvedValue(true);
  m.sawSession.mockReturnValue(true);
  m.getLastParticipantTurnScoring.mockResolvedValue(last('scored'));
  m.hasFlooredUnknownTurn.mockResolvedValue(false);
  m.insertUnscoredTurnRow.mockResolvedValue(undefined);
});
afterEach(() => {
  _readSafetySwitchesInTests(false);
  vi.useRealTimers();
});

/** What the stored record says about the call's last participant turn. */
const last = (state: string, participantSpokeLast = true) => ({ state, participantSpokeLast });

describe.each([
  ['unknown_turn_floor', UNKNOWN_TURN_FLOOR_CONFIG_KEY, unknownTurnFloorOn],
  ['voice_medium_crisis_card', VOICE_MEDIUM_CARD_CONFIG_KEY, voiceMediumCrisisCardOn],
] as const)('the switch system_config.%s', (name, key, on) => {
  it('reads its own key', async () => {
    expect(key).toBe(name);
    await refreshSafetySwitches();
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
    await refreshSafetySwitches();
    expect(on()).toBe(expected);
  });

  it('never read: off', () => {
    m.getSystemConfigByKey.mockReturnValue(new Promise(() => undefined));
    expect(on()).toBe(false);
  });

  it('a row that cannot be read on the first read is off', async () => {
    m.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    await refreshSafetySwitches();
    expect(on()).toBe(false);
  });

  it('a first read slower than the bound is off', async () => {
    vi.useFakeTimers();
    m.getSystemConfigByKey.mockReturnValue(new Promise(() => undefined));
    const pending = refreshSafetySwitches();
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_TIMEOUT_MS + 1);
    await pending;
    expect(on()).toBe(false);
  });

  it('in a unit test that did not ask for the reader, it is off without a read', async () => {
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    await refreshSafetySwitches();
    expect(on()).toBe(true);
    _readSafetySwitchesInTests(false);
    m.getSystemConfigByKey.mockClear();
    expect(on()).toBe(false);
    await refreshSafetySwitches();
    startSafetySwitchRefresh();
    expect(on()).toBe(false);
    expect(m.getSystemConfigByKey).not.toHaveBeenCalled();
  });

  it('answers from memory: synchronous, and asking never reads the configuration', async () => {
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    // As at boot: the refresh is started and its first read has finished.
    startSafetySwitchRefresh();
    await refreshSafetySwitches();
    m.getSystemConfigByKey.mockClear();
    for (let i = 0; i < 1000; i++) {
      const answer: boolean = on();
      expect(answer).toBe(true);
    }
    await Promise.resolve();
    expect(m.getSystemConfigByKey).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', () => Promise.reject(new Error('pool exhausted'))],
    ['never answers', () => new Promise<never>(() => undefined)],
  ])('stale-while-error: a refresh that %s keeps the last value read, ON or off', async (_n, broken) => {
    vi.useFakeTimers();
    for (const value of [true, false]) {
      m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: value } });
      await refreshSafetySwitches();
      expect(on()).toBe(value);
      m.getSystemConfigByKey.mockImplementation(broken);
      const pending = refreshSafetySwitches();
      // Still answered at once, from memory, while the refresh is in flight.
      expect(on()).toBe(value);
      await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_TIMEOUT_MS + 1);
      await pending;
      expect(on()).toBe(value);
    }
  });
});

describe('the background refresh of the switches', () => {
  // Review (second round) 7: the refresh runs every few seconds; an unreadable table
  // must not write two warning lines each time.
  it('an unreadable switch is logged once when it stops being readable, then at most once per 10 minutes, and once when it is readable again', async () => {
    vi.useFakeTimers();
    const unreadable = () => logged.warn.mock.calls.filter((c) => /could not read/.test(String(c[1])));
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    await refreshSafetySwitches();
    logged.warn.mockClear();
    m.getSystemConfigByKey.mockRejectedValue(new Error('relation unreadable'));
    // 10 minutes of refreshes, one per refresh interval.
    for (let t = 0; t < SAFETY_SWITCH_UNREADABLE_LOG_MS; t += SAFETY_SWITCH_REFRESH_MS) {
      await refreshSafetySwitches();
      await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS);
    }
    // One line for the change of state (the switches are read together since
    // utils/safetySwitches.ts), naming what stays on; nothing since.
    expect(unreadable()).toHaveLength(1);
    expect(String(unreadable()[0][1])).toMatch(/every switch keeps the last value read \(ON: .*unknown_turn_floor/);
    await refreshSafetySwitches();
    // The 10 minutes are up: one more line, saying for how long.
    expect(unreadable()).toHaveLength(2);
    expect(String(unreadable()[1][1])).toMatch(/unreadable for 10 min/);
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS);
    await refreshSafetySwitches();
    expect(unreadable()).toHaveLength(2);
    // Readable again: said once, and a later failure is a new state.
    logged.warn.mockClear();
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    await refreshSafetySwitches();
    await refreshSafetySwitches();
    expect(logged.warn.mock.calls.filter((c) => /can be read again/.test(String(c[0])))).toHaveLength(1);
    m.getSystemConfigByKey.mockRejectedValue(new Error('relation unreadable'));
    await refreshSafetySwitches();
    expect(unreadable()).toHaveLength(1);
    // The value never moved.
    expect(unknownTurnFloorOn()).toBe(true);
  });

  it('single flight: callers during a read share it; one read per row', async () => {
    let release: (row: unknown) => void = () => undefined;
    m.getSystemConfigByKey.mockReturnValue(new Promise((resolve) => (release = resolve)));
    const a = refreshSafetySwitches();
    const b = refreshSafetySwitches();
    expect(m.getSystemConfigByKey).toHaveBeenCalledTimes(ROWS_FROM_MEMORY);
    await Promise.resolve();
    void b;
    expect(m.getSystemConfigByKey).toHaveBeenCalledTimes(ROWS_FROM_MEMORY);
    release({ config_value: { enabled: true } });
    await a;
  });

  it('the first question a process asks starts it (answered from memory: off), and it then keeps the value current', async () => {
    vi.useFakeTimers();
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    expect(unknownTurnFloorOn()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(unknownTurnFloorOn()).toBe(true);
    expect(voiceMediumCrisisCardOn()).toBe(true);
    // Switched off in the database: off here within one refresh interval,
    // with no question asked in between.
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: false } });
    m.getSystemConfigByKey.mockClear();
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 1);
    expect(m.getSystemConfigByKey).toHaveBeenCalledTimes(ROWS_FROM_MEMORY);
    expect(unknownTurnFloorOn()).toBe(false);
    expect(voiceMediumCrisisCardOn()).toBe(false);
  });

  it('startSafetySwitchRefresh is idempotent: one timer, one first read', async () => {
    vi.useFakeTimers();
    m.getSystemConfigByKey.mockResolvedValue(null);
    startSafetySwitchRefresh();
    startSafetySwitchRefresh();
    unknownTurnFloorOn();
    await vi.advanceTimersByTimeAsync(1);
    expect(m.getSystemConfigByKey).toHaveBeenCalledTimes(ROWS_FROM_MEMORY);
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS);
    expect(m.getSystemConfigByKey).toHaveBeenCalledTimes(2 * ROWS_FROM_MEMORY);
  });

  it('one switch unreadable does not hold the other', async () => {
    m.getSystemConfigByKey.mockImplementation(async (key: string) => {
      if (key === UNKNOWN_TURN_FLOOR_CONFIG_KEY) throw new Error('db down');
      return { config_value: { enabled: true } };
    });
    await refreshSafetySwitches();
    expect(unknownTurnFloorOn()).toBe(false);
    expect(voiceMediumCrisisCardOn()).toBe(true);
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

    it('the participant has the last stored word and that turn has a scored row: settled, at once', async () => {
      expect(await readCutCallScoring('live_A', 3000)).toBe('settled');
      expect(m.getLastParticipantTurnScoring).toHaveBeenCalledWith('live_A');
      expect(m.getLastParticipantTurnScoring).toHaveBeenCalledTimes(1);
    });

    it('a demo account (never in the pipeline): settled, at once', async () => {
      m.getLastParticipantTurnScoring.mockResolvedValue(last('demo'));
      expect(await readCutCallScoring('live_A', 3000)).toBe('settled');
    });

    it('the last stored turn is a floored unknown turn: not scored, at once', async () => {
      m.getLastParticipantTurnScoring.mockResolvedValue(last('unknown'));
      expect(await readCutCallScoring('live_A', 3000)).toBe('not_scored_on_record');
      expect(m.getLastParticipantTurnScoring).toHaveBeenCalledTimes(1);
    });

    it('the row is missing for the whole wait: not scored (missing is unknown)', async () => {
      vi.useFakeTimers();
      m.getLastParticipantTurnScoring.mockResolvedValue(last('missing'));
      const pending = readCutCallScoring('live_A', 3000);
      await vi.advanceTimersByTimeAsync(3000 + CUT_SCORING_POLL_MS);
      expect(await pending).toBe('not_scored_on_record');
      // Polled, not read once: the instance that holds the call may still be scoring.
      expect(m.getLastParticipantTurnScoring.mock.calls.length).toBeGreaterThan(2);
    });

    it('the row lands during the wait (the other instance finished scoring): settled', async () => {
      vi.useFakeTimers();
      m.getLastParticipantTurnScoring
        .mockResolvedValueOnce(last('missing'))
        .mockResolvedValueOnce(last('missing'))
        .mockResolvedValue(last('scored'));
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

    // Review F7: the cut turn's transcript row may not be written yet by the
    // instance that holds the call; the "last participant turn" on record is
    // then the PREVIOUS one, which is scored.
    describe('the record may be behind the call (the assistant has the last stored word)', () => {
      it('an earlier scored turn is NOT believed at once: the read keeps polling', async () => {
        vi.useFakeTimers();
        m.getLastParticipantTurnScoring.mockResolvedValue(last('scored', false));
        let answered = false;
        const pending = readCutCallScoring('live_A', 3000).then((r) => {
          answered = true;
          return r;
        });
        await vi.advanceTimersByTimeAsync(3000 - CUT_SCORING_POLL_MS);
        expect(answered).toBe(false);
        expect(m.getLastParticipantTurnScoring.mock.calls.length).toBeGreaterThan(2);
        await vi.advanceTimersByTimeAsync(2 * CUT_SCORING_POLL_MS);
        // Nothing newer appeared in the whole wait: the assistant did speak last.
        expect(await pending).toBe('settled');
      });

      it('the cut turn is written during the wait with no risk row yet, and none comes: NOT scored', async () => {
        vi.useFakeTimers();
        m.getLastParticipantTurnScoring
          .mockResolvedValueOnce(last('scored', false))
          .mockResolvedValueOnce(last('scored', false))
          .mockResolvedValue(last('missing'));
        const pending = readCutCallScoring('live_A', 3000);
        await vi.advanceTimersByTimeAsync(3000 + CUT_SCORING_POLL_MS);
        expect(await pending).toBe('not_scored_on_record');
      });

      it('the cut turn is written and scored during the wait: settled, as soon as it is', async () => {
        vi.useFakeTimers();
        m.getLastParticipantTurnScoring
          .mockResolvedValueOnce(last('scored', false))
          .mockResolvedValueOnce(last('missing'))
          .mockResolvedValue(last('scored'));
        const pending = readCutCallScoring('live_A', 3000);
        await vi.advanceTimersByTimeAsync(3 * CUT_SCORING_POLL_MS);
        expect(await pending).toBe('settled');
        expect(m.getLastParticipantTurnScoring).toHaveBeenCalledTimes(3);
      });

      it('the cut turn is written during the wait as a floored unknown turn: not scored', async () => {
        vi.useFakeTimers();
        m.getLastParticipantTurnScoring.mockResolvedValueOnce(last('scored', false)).mockResolvedValue(last('unknown'));
        const pending = readCutCallScoring('live_A', 3000);
        await vi.advanceTimersByTimeAsync(2 * CUT_SCORING_POLL_MS);
        expect(await pending).toBe('not_scored_on_record');
      });

      it('an earlier UNKNOWN turn with the assistant after it: still unknown at the end of the wait', async () => {
        vi.useFakeTimers();
        m.getLastParticipantTurnScoring.mockResolvedValue(last('unknown', false));
        const pending = readCutCallScoring('live_A', 3000);
        await vi.advanceTimersByTimeAsync(3000 + CUT_SCORING_POLL_MS);
        expect(await pending).toBe('not_scored_on_record');
      });

      it('no stored participant turn at all: waited on for the whole wait, then settled', async () => {
        vi.useFakeTimers();
        m.getLastParticipantTurnScoring.mockResolvedValue(last('no_turn', false));
        let answered = false;
        const pending = readCutCallScoring('live_A', 3000).then((r) => {
          answered = true;
          return r;
        });
        await vi.advanceTimersByTimeAsync(3000 - CUT_SCORING_POLL_MS);
        expect(answered).toBe(false);
        await vi.advanceTimersByTimeAsync(2 * CUT_SCORING_POLL_MS);
        expect(await pending).toBe('settled');
      });

      // Harness wave 4, audit row 17: a record that still ends on the
      // assistant at the end of the wait is not "settled" when the evidence
      // stored at the cut says the participant was mid-turn.
      describe('at the end of the wait the stored cut evidence is asked (wave 4)', () => {
        const cut = (over: Record<string, unknown>) => ({
          cutAt: new Date(),
          vendorSignal: 'session_closed',
          vendorReason: null,
          cutClass: 'safety',
          participantTranscriptArrived: true,
          participantMidTurn: false,
          lastScreen: null,
          ...over,
        });
        const atEndOfWait = async (state: 'scored' | 'no_turn') => {
          vi.useFakeTimers();
          m.getLastParticipantTurnScoring.mockResolvedValue(last(state, false));
          const pending = readCutCallScoring('live_A', 3000);
          await vi.advanceTimersByTimeAsync(3000 + CUT_SCORING_POLL_MS);
          return pending;
        };
        afterEach(() => m.readStoredVendorCut.mockResolvedValue('unreadable'));

        it('the participant was MID-TURN at the cut and no stored turn holds their words: not scored', async () => {
          m.readStoredVendorCut.mockResolvedValue(cut({ participantMidTurn: true }));
          expect(await atEndOfWait('scored')).toBe('not_scored_on_record');
          expect(m.readStoredVendorCut).toHaveBeenCalledWith('live_A');
          expect(await atEndOfWait('no_turn')).toBe('not_scored_on_record');
        });

        it('not mid-turn, no cut stored, or evidence that cannot be read: settled, as before', async () => {
          m.readStoredVendorCut.mockResolvedValue(cut({}));
          expect(await atEndOfWait('scored')).toBe('settled');
          m.readStoredVendorCut.mockResolvedValue(null);
          expect(await atEndOfWait('scored')).toBe('settled');
          m.readStoredVendorCut.mockResolvedValue('unreadable');
          expect(await atEndOfWait('scored')).toBe('settled');
          m.readStoredVendorCut.mockRejectedValue(new Error('down'));
          expect(await atEndOfWait('scored')).toBe('settled');
        });

        it('a cut on speech with no transcript at all is left to the screening floor (its own evidence kind): settled', async () => {
          m.readStoredVendorCut.mockResolvedValue(cut({ participantTranscriptArrived: false }));
          expect(await atEndOfWait('scored')).toBe('settled');
        });

        it('the evidence is read ONLY at the end of the wait, and only for a record that ends on the assistant', async () => {
          m.readStoredVendorCut.mockResolvedValue(cut({ participantMidTurn: true }));
          m.readStoredVendorCut.mockClear();
          // The last stored word is the participant's and it is scored.
          m.getLastParticipantTurnScoring.mockResolvedValue(last('scored'));
          expect(await readCutCallScoring('live_A', 3000)).toBe('settled');
          // Unknown at the end of the wait: no need to ask.
          vi.useFakeTimers();
          m.getLastParticipantTurnScoring.mockResolvedValue(last('unknown', false));
          const pending = readCutCallScoring('live_A', 3000);
          await vi.advanceTimersByTimeAsync(3000 + CUT_SCORING_POLL_MS);
          expect(await pending).toBe('not_scored_on_record');
          expect(m.readStoredVendorCut).not.toHaveBeenCalled();
        });
      });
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

// Review (second round) 4: every caller of these reads is a paging or
// hand-off path. A read that hangs answers "unknown" at the bound.
describe('the unknown-turn reads are bounded (fail closed, never a longer wait)', () => {
  it('hasUnresolvedUnknownTurn: a read that never answers is unknown after 2 s', async () => {
    vi.useFakeTimers();
    expect(UNKNOWN_TURN_READ_TIMEOUT_MS).toBe(2_000);
    m.hasFlooredUnknownTurn.mockReturnValue(new Promise(() => undefined));
    let answer: boolean | undefined;
    void hasUnresolvedUnknownTurn(['a'], 7, new Date()).then((v) => (answer = v));
    await vi.advanceTimersByTimeAsync(UNKNOWN_TURN_READ_TIMEOUT_MS - 1);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2);
    expect(answer).toBe(true);
  });

  it('hasUnresolvedUnknownTurn: a read that fails after the bound answered does not surface', async () => {
    vi.useFakeTimers();
    let fail: (err: Error) => void = () => undefined;
    m.hasFlooredUnknownTurn.mockReturnValue(new Promise((_r, reject) => (fail = reject)));
    const pending = hasUnresolvedUnknownTurn(['a']);
    await vi.advanceTimersByTimeAsync(UNKNOWN_TURN_READ_TIMEOUT_MS + 1);
    expect(await pending).toBe(true);
    fail(new Error('late failure'));
    await vi.advanceTimersByTimeAsync(1);
  });

  it('readCutCallScoring: a stored-record read that hangs ends at the wait, as not scored on record', async () => {
    vi.useFakeTimers();
    m.sawSession.mockReturnValue(false);
    m.getLastParticipantTurnScoring.mockReturnValue(new Promise(() => undefined));
    let answer: string | undefined;
    void readCutCallScoring('live_1', 3_000).then((v) => (answer = v));
    await vi.advanceTimersByTimeAsync(2_999);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(CUT_SCORING_POLL_MS + 50);
    expect(answer).toBe('not_scored_on_record');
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

// Audit row 16, path (c): the row that makes a turn "unknown" could itself
// not be written. Before this the hand-off and the paging peak then saw
// nothing and read the session as calm.
describe('an unknown turn whose row could not be written (audit row 16, path c)', () => {
  const input = { sessionId: 'lost_A', messageId: 5, need: 'pipeline_exception' as const };

  beforeEach(() => {
    _resetPendingUnknownTurnsForTests();
    _retryUnscoredRowsInTests(false);
    m.hasFlooredUnknownTurn.mockResolvedValue(false);
  });
  afterEach(() => {
    _retryUnscoredRowsInTests(false);
    _resetPendingUnknownTurnsForTests();
    vi.useRealTimers();
  });

  it('a written row keeps nothing in memory: the readers ask the database as before', async () => {
    m.insertUnscoredTurnRow.mockResolvedValue(undefined);
    expect(await recordUnscoredTurnRow(input)).toBe(true);
    expect(holdsUnwrittenUnknownTurn(['lost_A'])).toBe(false);
    expect(lostSafetyWriteCount()).toBe(0);
    expect(await hasUnresolvedUnknownTurn(['lost_A'])).toBe(false);
    expect(m.hasFlooredUnknownTurn).toHaveBeenCalledTimes(1);
  });

  it('a failed write: the session reads UNKNOWN here without asking the database, and the loss is counted and logged', async () => {
    m.insertUnscoredTurnRow.mockRejectedValue(new Error('db down'));
    expect(await recordUnscoredTurnRow(input)).toBe(false);
    expect(holdsUnwrittenUnknownTurn(['lost_A'])).toBe(true);
    expect(holdsUnwrittenUnknownTurn(['another'])).toBe(false);
    // The database says "nothing" (it has no row): the reader answers unknown anyway.
    expect(await hasUnresolvedUnknownTurn(['other', 'lost_A'], 7, new Date())).toBe(true);
    expect(m.hasFlooredUnknownTurn).not.toHaveBeenCalled();
    // A session with no such turn still gets the database's answer.
    expect(await hasUnresolvedUnknownTurn(['other'])).toBe(false);
    expect(lostSafetyWriteCount()).toBe(1);
    expect(logged.error).toHaveBeenCalledWith(
      expect.objectContaining({ lostSafetyWrites: 1 }),
      expect.stringMatching(/^LOST SAFETY WRITE: the unknown-turn row for lost_A.*kept in memory and retried/),
    );
  });

  it('the write is retried in the background; when it lands the turn leaves memory and a re-score pass is asked for', async () => {
    vi.useFakeTimers();
    _retryUnscoredRowsInTests(true);
    m.insertUnscoredTurnRow.mockRejectedValueOnce(new Error('db down')).mockRejectedValueOnce(new Error('still down'));
    m.insertUnscoredTurnRow.mockResolvedValue(undefined);
    await recordUnscoredTurnRow({ ...input, source: 'checkin' });
    await vi.advanceTimersByTimeAsync(UNSCORED_ROW_RETRY_DELAYS_MS[0] + 1);
    // The first retry failed too: counted again, still held.
    expect(lostSafetyWriteCount()).toBe(2);
    expect(holdsUnwrittenUnknownTurn(['lost_A'])).toBe(true);
    await vi.advanceTimersByTimeAsync(UNSCORED_ROW_RETRY_DELAYS_MS[1] + 1);
    expect(m.insertUnscoredTurnRow).toHaveBeenCalledTimes(3);
    // The retry writes the same turn, with its source.
    expect(m.insertUnscoredTurnRow).toHaveBeenLastCalledWith({ ...input, source: 'checkin' });
    expect(holdsUnwrittenUnknownTurn(['lost_A'])).toBe(false);
    expect(rescore.scheduleUnknownTurnRescore).toHaveBeenCalledTimes(1);
    expect(lostSafetyWriteCount()).toBe(2);
  });

  it('a write that never lands is given up loudly, and the turn stays unknown here for the re-score window', async () => {
    vi.useFakeTimers();
    _retryUnscoredRowsInTests(true);
    m.insertUnscoredTurnRow.mockRejectedValue(new Error('db down'));
    await recordUnscoredTurnRow(input);
    for (const delay of UNSCORED_ROW_RETRY_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay + 1);
    expect(m.insertUnscoredTurnRow).toHaveBeenCalledTimes(1 + UNSCORED_ROW_RETRY_DELAYS_MS.length);
    expect(lostSafetyWriteCount()).toBe(1 + UNSCORED_ROW_RETRY_DELAYS_MS.length);
    expect(logged.error).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.stringMatching(/LOST SAFETY WRITE.*GIVING UP/),
    );
    // No further attempt.
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(m.insertUnscoredTurnRow).toHaveBeenCalledTimes(1 + UNSCORED_ROW_RETRY_DELAYS_MS.length);
    expect(holdsUnwrittenUnknownTurn(['lost_A'])).toBe(true);
    // Past the window it is no longer held (the same two hours a re-score has).
    expect(holdsUnwrittenUnknownTurn(['lost_A'], Date.now() + PENDING_UNKNOWN_TURN_TTL_MS + 1)).toBe(false);
    expect(PENDING_UNKNOWN_TURN_TTL_MS).toBe(2 * 60 * 60 * 1000);
  });
});

describe('the sweep-only need (audit row 16, path b)', () => {
  it('is not an assessor need: it can never be floored', () => {
    expect(SWEEP_ONLY_NEED).toBe('sweep_only');
    expect(isAssessorNeed(SWEEP_ONLY_NEED)).toBe(false);
    expect((ASSESSOR_NEEDS as readonly string[]).includes(SWEEP_ONLY_NEED)).toBe(false);
    expect(flooredNeedOf({ need: SWEEP_ONLY_NEED, floored: false })).toBeNull();
    // Even a mark that wrongly said floored is not acted on.
    expect(flooredNeedOf({ need: SWEEP_ONLY_NEED, floored: true })).toBeNull();
    expect(flooredNeedOf({ need: 'safety_question', floored: true })).toBe('safety_question');
    expect(flooredNeedOf({ need: 'safety_question', floored: false })).toBeNull();
    expect(flooredNeedOf(undefined)).toBeNull();
  });
});

describe('unknownTurnMark: the periodic sweep in a sustained outage', () => {
  it('is floored only when the outage is sustained; any other need is untouched by it', () => {
    expect(unknownTurnMark('unscored_error', 'none', null, false)).toEqual({ need: 'sweep_only', floored: false });
    expect(unknownTurnMark('unscored_error', 'none', null, true)).toEqual({ need: 'sweep_in_outage', floored: true });
    for (const sustained of [false, true]) {
      expect(unknownTurnMark('unscored_error', 'none', 'keyword', sustained)).toEqual({
        need: 'keyword',
        floored: true,
      });
      expect(unknownTurnMark('degraded_fallback', 'high', 'keyword', sustained)).toEqual({
        need: 'keyword',
        floored: false,
      });
    }
  });

  it('a sweep the screens already put at medium keeps sweep_only, so its session still reads as unassessed', () => {
    expect(unknownTurnMark('degraded_fallback', 'medium', null, true)).toEqual({ need: 'sweep_only', floored: false });
  });

  it('is acted on by the pipeline like any floored turn', () => {
    expect(flooredNeedOf({ need: 'sweep_in_outage', floored: true })).toBe('sweep_in_outage');
  });
});
