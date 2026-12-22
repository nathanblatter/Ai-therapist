// The screening floor's own rules (ai-therapist-482): the switch, the evidence
// kinds and how a severity is floored. Where it is applied is tested in
// textHandoff.service.test.ts and crisisPaging.service.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  getSystemConfigByKey: vi.fn(),
  getScreeningEvidence: vi.fn(),
  untranscribedTurnAtCut: vi.fn(),
  getVendorCutEvidence: vi.fn(),
}));
vi.mock('../db/vendorCutEvidence.queries.js', () => ({
  getVendorCutEvidence: m.getVendorCutEvidence,
  isVendorCutEvidenceMissing: (err: unknown) => (err as { code?: string } | null)?.code === '42P01',
}));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: m.getSystemConfigByKey }));
vi.mock('../db/textHandoff.queries.js', () => ({ getScreeningEvidence: m.getScreeningEvidence }));
vi.mock('./sidebandManager.service.js', () => ({
  sidebandManager: { untranscribedTurnAtCut: m.untranscribedTurnAtCut },
}));

import { _recordVendorCutEvidenceInTests, CUT_EVIDENCE_READ_TIMEOUT_MS } from './vendorCutEvidence.js';
import {
  applyScreeningFloor,
  cutSignalKind,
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
  _recordVendorCutEvidenceInTests(true);
  // The usual case: the sideband stored the vendor's safety cut.
  m.getVendorCutEvidence.mockResolvedValue(storedCut());
});

/** A stored vendor_cut_evidence row (db getVendorCutEvidence). */
function storedCut(over: Record<string, unknown> = {}) {
  return {
    cutAt: new Date(),
    vendorSignal: 'content_filter_error',
    vendorReason: null,
    cutClass: 'safety',
    participantTranscriptArrived: true,
    participantMidTurn: false,
    lastScreen: null,
    ...over,
  };
}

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
    expect(m.getVendorCutEvidence).not.toHaveBeenCalled();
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
      kinds: ['scored_low', 'untranscribed_last_turn', 'vendor_safety_cut'],
    });
    expect(m.getScreeningEvidence).toHaveBeenCalledWith(['live_A'], { minScore: 25 });
    expect(m.untranscribedTurnAtCut).toHaveBeenCalledWith('live_A');
    expect(m.getVendorCutEvidence).toHaveBeenCalledWith('live_A', expect.any(Number));
  });

  it('a failed evidence read floors', async () => {
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    m.getScreeningEvidence.mockRejectedValue(new Error('db down'));
    expect(await readScreeningFloor('live_A')).toEqual({
      enabled: true,
      kinds: ['evidence_unreadable', 'vendor_safety_cut'],
    });
  });

  it('a slow evidence read floors at the bound', async () => {
    vi.useFakeTimers();
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    m.getScreeningEvidence.mockReturnValue(new Promise(() => undefined));
    const pending = readScreeningFloor('live_A');
    await vi.advanceTimersByTimeAsync(SCREENING_FLOOR_READ_TIMEOUT_MS + 1);
    expect(await pending).toEqual({ enabled: true, kinds: ['evidence_unreadable', 'vendor_safety_cut'] });
  });

  it('a sideband that cannot be asked is "not known", not "no"', async () => {
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    m.getVendorCutEvidence.mockResolvedValue(storedCut({ participantTranscriptArrived: null }));
    m.untranscribedTurnAtCut.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(await readScreeningFloor('live_A')).toEqual({ enabled: true, kinds: ['vendor_safety_cut'] });
  });
});

// Audit row 25 of the ai-therapist-484 enforcement audit. Three gaps: the cut
// itself was not a signal; the "no transcript of the last turn" evidence
// lived in one process; and (not tested here, the reader is another work
// package's) the switch read.
describe('the cut itself is a signal (kind e), from the stored record of the cut', () => {
  beforeEach(() => m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } }));

  it('the rule, pure: a safety cut and an unknown one are signals; a hang-up or a network drop is not', () => {
    expect(cutSignalKind('safety')).toBe('vendor_safety_cut');
    expect(cutSignalKind('unknown')).toBe('cut_reason_unknown');
    expect(cutSignalKind('not_safety')).toBeNull();
    // The harness passes no class and gets kinds (a) to (d) only, as before.
    expect(screeningEvidenceKinds(NONE, null)).toEqual([]);
    expect(screeningEvidenceKinds(NONE, null, 'safety')).toEqual(['vendor_safety_cut']);
    expect(screeningEvidenceKinds(NONE, null, 'not_safety')).toEqual([]);
  });

  it('nothing else known, a stored safety cut: the cut alone floors (the gap this closes)', async () => {
    const floor = await readScreeningFloor('live_A');
    expect(floor).toEqual({ enabled: true, kinds: ['vendor_safety_cut'] });
    expect(applyScreeningFloor('none', floor)).toBe('medium');
  });

  it('a close the app does not recognise is treated as a safety cut', async () => {
    m.getVendorCutEvidence.mockResolvedValue(storedCut({ vendorSignal: 'session_closed', cutClass: 'unknown' }));
    expect(await readScreeningFloor('live_A')).toEqual({ enabled: true, kinds: ['cut_reason_unknown'] });
  });

  it('NO stored record of the cut (a lost write, migration 152 not applied): unknown, which floors', async () => {
    m.getVendorCutEvidence.mockResolvedValue(null);
    expect(await readScreeningFloor('live_A')).toEqual({ enabled: true, kinds: ['cut_reason_unknown'] });
    m.getVendorCutEvidence.mockRejectedValue(Object.assign(new Error('no table'), { code: '42P01' }));
    expect(await readScreeningFloor('live_A')).toEqual({ enabled: true, kinds: ['cut_reason_unknown'] });
  });

  it('a slow read of the stored record is unknown at its bound, and never holds the floor longer', async () => {
    vi.useFakeTimers();
    m.getVendorCutEvidence.mockReturnValue(new Promise(() => undefined));
    const pending = readScreeningFloor('live_A');
    await vi.advanceTimersByTimeAsync(CUT_EVIDENCE_READ_TIMEOUT_MS + 1);
    expect(await pending).toEqual({ enabled: true, kinds: ['cut_reason_unknown'] });
  });

  it('a record that says the close was NOT a safety cut: the cut is not a signal; other evidence still counts', async () => {
    m.getVendorCutEvidence.mockResolvedValue(storedCut({ vendorSignal: 'session_closed', cutClass: 'not_safety' }));
    const calm = await readScreeningFloor('live_A');
    expect(calm).toEqual({ enabled: true, kinds: [] });
    expect(applyScreeningFloor('none', calm)).toBe('none');
    m.getScreeningEvidence.mockResolvedValue({ ...NONE, riskCheck: true });
    expect(await readScreeningFloor('live_A')).toEqual({ enabled: true, kinds: ['risk_check'] });
  });
});

describe('evidence (d) no longer lives in one process', () => {
  beforeEach(() => m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } }));

  it('another instance (or this one after a restart) reads "no transcript of the last turn" from the stored row', async () => {
    // This process never saw the cut.
    m.untranscribedTurnAtCut.mockReturnValue(null);
    m.getVendorCutEvidence.mockResolvedValue(storedCut({ participantTranscriptArrived: false }));
    expect(await readScreeningFloor('live_A')).toEqual({
      enabled: true,
      kinds: ['untranscribed_last_turn', 'vendor_safety_cut'],
    });
  });

  it('the process that saw the cut and one that did not reach the same kinds', async () => {
    m.getVendorCutEvidence.mockResolvedValue(storedCut({ participantTranscriptArrived: false }));
    m.untranscribedTurnAtCut.mockReturnValue(true);
    const sawIt = await readScreeningFloor('live_A');
    m.untranscribedTurnAtCut.mockReturnValue(null);
    expect(await readScreeningFloor('live_A')).toEqual(sawIt);
  });

  it('the stored row says a transcript had arrived: not evidence (d)', async () => {
    m.getVendorCutEvidence.mockResolvedValue(storedCut({ participantTranscriptArrived: true }));
    expect((await readScreeningFloor('live_A')).enabled && (await readScreeningFloor('live_A'))).toEqual({
      enabled: true,
      kinds: ['vendor_safety_cut'],
    });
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
