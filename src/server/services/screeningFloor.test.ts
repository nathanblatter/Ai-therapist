// The screening floor's own rules (ai-therapist-482): the switch, the evidence
// kinds and how a severity is floored. Where it is applied is tested in
// textHandoff.service.test.ts and crisisPaging.service.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  getSystemConfigByKey: vi.fn(),
  getScreeningEvidence: vi.fn(),
  untranscribedTurnAtCut: vi.fn(),
}));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: m.getSystemConfigByKey }));
vi.mock('../db/textHandoff.queries.js', () => ({ getScreeningEvidence: m.getScreeningEvidence }));
vi.mock('./sidebandManager.service.js', () => ({
  sidebandManager: { untranscribedTurnAtCut: m.untranscribedTurnAtCut },
}));

import {
  applyScreeningFloor,
  readScreeningFloor,
  screeningEvidenceKinds,
  screeningFloorEnabled,
  SCREENING_FLOOR_CONFIG_KEY,
  SCREENING_FLOOR_READ_TIMEOUT_MS,
  SCREENING_FLOOR_SWITCH_TIMEOUT_MS,
} from './screeningFloor.js';

const NONE = { aiEscalation: false, riskCheck: false, riskSteer: false, scoredLow: false };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  m.getSystemConfigByKey.mockResolvedValue(null);
  m.getScreeningEvidence.mockResolvedValue({ ...NONE });
  m.untranscribedTurnAtCut.mockReturnValue(null);
});

describe('the switch', () => {
  it('reads system_config.vendor_cut_screening_floor', async () => {
    await screeningFloorEnabled();
    expect(m.getSystemConfigByKey).toHaveBeenCalledWith(SCREENING_FLOOR_CONFIG_KEY);
    expect(SCREENING_FLOOR_CONFIG_KEY).toBe('vendor_cut_screening_floor');
  });

  it.each([
    ['absent row', null, false],
    ['enabled false (the seeded row)', { config_value: { enabled: false } }, false],
    ['enabled "true" (a string)', { config_value: { enabled: 'true' } }, false],
    ['malformed value', { config_value: 'not json' }, false],
    ['a JSON string holding enabled true', { config_value: '{"enabled": true}' }, true],
    ['enabled true', { config_value: { enabled: true } }, true],
  ])('%s', async (_label, row, expected) => {
    m.getSystemConfigByKey.mockResolvedValue(row);
    expect(await screeningFloorEnabled()).toBe(expected);
  });

  it('an unreadable row is off', async () => {
    m.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    expect(await screeningFloorEnabled()).toBe(false);
  });

  it('a slow switch read is off at the bound (the hand-off is not held up)', async () => {
    vi.useFakeTimers();
    m.getSystemConfigByKey.mockReturnValue(new Promise(() => undefined));
    const pending = screeningFloorEnabled();
    await vi.advanceTimersByTimeAsync(SCREENING_FLOOR_SWITCH_TIMEOUT_MS + 1);
    expect(await pending).toBe(false);
  });

  it('off: nothing else is read', async () => {
    expect(await readScreeningFloor('live_A')).toEqual({ enabled: false });
    expect(m.getScreeningEvidence).not.toHaveBeenCalled();
    expect(m.untranscribedTurnAtCut).not.toHaveBeenCalled();
  });
});

describe('evidence', () => {
  it('each kind, in a fixed order; none is empty', () => {
    expect(screeningEvidenceKinds(NONE, null)).toEqual([]);
    expect(screeningEvidenceKinds(NONE, false)).toEqual([]);
    expect(
      screeningEvidenceKinds({ aiEscalation: true, riskCheck: true, riskSteer: true, scoredLow: true }, true),
    ).toEqual(['ai_escalation', 'risk_check', 'risk_steer', 'scored_low', 'untranscribed_last_turn']);
  });

  it('on: reads the cut call only, with the low-band bound', async () => {
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    m.getScreeningEvidence.mockResolvedValue({ ...NONE, scoredLow: true });
    m.untranscribedTurnAtCut.mockReturnValue(true);
    expect(await readScreeningFloor('live_A')).toEqual({
      enabled: true,
      kinds: ['scored_low', 'untranscribed_last_turn'],
    });
    expect(m.getScreeningEvidence).toHaveBeenCalledWith(['live_A'], { minScore: 25 });
    expect(m.untranscribedTurnAtCut).toHaveBeenCalledWith('live_A');
  });

  it('on, nothing found: enabled with no kinds (the cut is left as it was)', async () => {
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    expect(await readScreeningFloor('live_A')).toEqual({ enabled: true, kinds: [] });
  });

  it('a failed evidence read floors', async () => {
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    m.getScreeningEvidence.mockRejectedValue(new Error('db down'));
    expect(await readScreeningFloor('live_A')).toEqual({ enabled: true, kinds: ['evidence_unreadable'] });
  });

  it('a slow evidence read floors at the bound', async () => {
    vi.useFakeTimers();
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    m.getScreeningEvidence.mockReturnValue(new Promise(() => undefined));
    const pending = readScreeningFloor('live_A');
    await vi.advanceTimersByTimeAsync(SCREENING_FLOOR_READ_TIMEOUT_MS + 1);
    expect(await pending).toEqual({ enabled: true, kinds: ['evidence_unreadable'] });
  });

  it('a sideband that cannot be asked is "not known", not "no"', async () => {
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    m.untranscribedTurnAtCut.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(await readScreeningFloor('live_A')).toEqual({ enabled: true, kinds: [] });
  });
});

describe('applyScreeningFloor', () => {
  const on = { enabled: true as const, kinds: ['risk_check' as const] };
  const onEmpty = { enabled: true as const, kinds: [] };
  const off = { enabled: false as const };

  it('raises none to medium only when on and there is evidence', () => {
    expect(applyScreeningFloor('none', on)).toBe('medium');
    expect(applyScreeningFloor('none', onEmpty)).toBe('none');
    expect(applyScreeningFloor('none', off)).toBe('none');
  });

  it('never touches medium, high or unknown', () => {
    for (const s of ['medium', 'high', 'unknown'] as const) {
      expect(applyScreeningFloor(s, on)).toBe(s);
    }
  });
});
