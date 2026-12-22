// The stored record of a vendor cut (migration 152; audit row 25 of the
// ai-therapist-484 enforcement audit): the class of a cut and the rule on it,
// the write and its retry, the bounded read, and what an unrecognised close
// does with the screening floor off and on. The SQL itself is tested against
// a real Postgres in db/vendorCutEvidence.queries.live.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  insertVendorCutEvidence: vi.fn(),
  getVendorCutEvidence: vi.fn(),
  getVendorCloseClass: vi.fn(),
  getSidebandCloseReason: vi.fn(),
  screeningFloorEnabled: vi.fn(),
}));
const logged = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('../utils/logger.js', () => ({ createLogger: () => logged }));
vi.mock('../db/vendorCutEvidence.queries.js', () => ({
  insertVendorCutEvidence: m.insertVendorCutEvidence,
  getVendorCutEvidence: m.getVendorCutEvidence,
  getVendorCloseClass: m.getVendorCloseClass,
  isVendorCutEvidenceMissing: (err: unknown) => (err as { code?: string } | null)?.code === '42P01',
}));
vi.mock('../db/harnessState.queries.js', () => ({ getSidebandCloseReason: m.getSidebandCloseReason }));
vi.mock('./screeningFloor.js', () => ({ screeningFloorEnabled: m.screeningFloorEnabled }));

import {
  classifyVendorClose,
  lostVendorCutEvidenceWrites,
  readStoredVendorCut,
  readVendorCloseClass,
  noteVendorCloseSeen,
  _resetVendorCloseClassesForTests,
  recordVendorCut,
  safeCloseReason,
  unrecognisedCloseIsSafetyCut,
  vendorCutIsRiskSignal,
  CUT_EVIDENCE_READ_TIMEOUT_MS,
  CUT_EVIDENCE_RETRY_DELAYS_MS,
  NOT_SAFETY_CLOSE_REASONS,
  _recordVendorCutEvidenceInTests,
} from './vendorCutEvidence.js';

const seen = (over: Record<string, unknown> = {}) => ({
  sessionId: 'live_session_A',
  vendorSignal: 'content_filter_error' as const,
  untranscribed: false,
  participantMidTurn: false,
  participantHeard: true,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  _recordVendorCutEvidenceInTests(true);
  m.insertVendorCutEvidence.mockResolvedValue(undefined);
  m.getVendorCutEvidence.mockResolvedValue(null);
  m.getVendorCloseClass.mockResolvedValue(null);
  m.getSidebandCloseReason.mockResolvedValue(null);
  _resetVendorCloseClassesForTests();
  m.screeningFloorEnabled.mockResolvedValue(false);
});
afterEach(() => {
  _recordVendorCutEvidenceInTests(false);
  vi.useRealTimers();
});

describe('the class of a vendor close, and the rule on it', () => {
  it("the vendor's content filter is a safety cut", () => {
    expect(classifyVendorClose('content')).toBe('safety');
  });

  it.each(['close_requested', 'remote_hangup', 'connection_lost', 'expired'])(
    '%s is not a safety cut (every other documented reason)',
    (reason) => {
      expect(classifyVendorClose(reason)).toBe('not_safety');
      expect(NOT_SAFETY_CLOSE_REASONS).toContain(reason);
    },
  );

  // A MISSING reason is unknown on purpose, exactly like an unrecognised
  // one: a close we cannot explain is not "not a safety cut".
  it.each([
    ['a reason the app has never seen', 'policy_v2'],
    ['none', undefined],
    ['null', null],
    ['an empty string', ''],
    ['not a string', 7],
  ])('%s is unknown, and (with the floor on) a risk signal', (_label, reason) => {
    expect(classifyVendorClose(reason)).toBe('unknown');
    expect(vendorCutIsRiskSignal(classifyVendorClose(reason))).toBe(true);
  });

  it('a safety cut is a signal; a network drop or a hang-up is not; an unknown reason is treated as a safety cut', () => {
    expect(vendorCutIsRiskSignal('safety')).toBe(true);
    expect(vendorCutIsRiskSignal('not_safety')).toBe(false);
    expect(vendorCutIsRiskSignal('unknown')).toBe(true);
  });

  it('the stored reason is a token, never free text', () => {
    expect(safeCloseReason('content')).toBe('content');
    expect(safeCloseReason('a b; DROP "x"')).toBe('a_b__DROP__x_');
    expect(safeCloseReason('x'.repeat(200))).toHaveLength(60);
    expect(safeCloseReason('')).toBeNull();
    expect(safeCloseReason(undefined)).toBeNull();
    expect(safeCloseReason({ reason: 'x' })).toBeNull();
  });
});

describe('recordVendorCut', () => {
  it('inside a test run nothing is written unless the test asks', async () => {
    _recordVendorCutEvidenceInTests(false);
    expect(await recordVendorCut(seen())).toBe(false);
    expect(m.insertVendorCutEvidence).not.toHaveBeenCalled();
    expect(await readStoredVendorCut('live_session_A')).toBe('unreadable');
    expect(m.getVendorCutEvidence).not.toHaveBeenCalled();
  });

  it('the content_filter error: a safety cut, with what the sideband read about the last turn', async () => {
    expect(await recordVendorCut(seen({ untranscribed: true }))).toBe(true);
    expect(m.insertVendorCutEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'live_session_A',
        vendorSignal: 'content_filter_error',
        vendorReason: null,
        cutClass: 'safety',
        participantTranscriptArrived: false,
        participantMidTurn: false,
        cutAt: expect.any(Date),
        recordedBy: expect.any(String),
      }),
    );
  });

  it.each([
    ['untranscribed', { untranscribed: true }, false],
    ['participant words were arriving', { participantMidTurn: true, participantHeard: false }, true],
    ['participant words had arrived on this attach', { participantHeard: true }, true],
    ['nothing of the participant on this attach', { participantHeard: false }, null],
  ])('transcript arrived, %s', async (_label, over, expected) => {
    await recordVendorCut(seen(over));
    expect(m.insertVendorCutEvidence.mock.calls[0][0]).toMatchObject({ participantTranscriptArrived: expected });
  });

  it('a close: the class comes from the reason, which is stored as a token', async () => {
    await recordVendorCut(seen({ vendorSignal: 'session_closed', reason: 'content' }));
    await recordVendorCut(seen({ vendorSignal: 'session_closed', reason: 'brand new!' }));
    await recordVendorCut(seen({ vendorSignal: 'session_closed' }));
    expect(m.insertVendorCutEvidence.mock.calls.map((c) => [c[0].cutClass, c[0].vendorReason])).toEqual([
      ['safety', 'content'],
      ['unknown', 'brand_new_'],
      ['unknown', null],
    ]);
  });

  it('a failed write is retried with the moment of the CUT, not of the retry', async () => {
    vi.useFakeTimers();
    m.insertVendorCutEvidence.mockRejectedValueOnce(new Error('pool timeout'));
    const pending = recordVendorCut(seen());
    await vi.advanceTimersByTimeAsync(CUT_EVIDENCE_RETRY_DELAYS_MS[0] + 1);
    expect(await pending).toBe(true);
    expect(m.insertVendorCutEvidence).toHaveBeenCalledTimes(2);
    expect(m.insertVendorCutEvidence.mock.calls[1][0].cutAt).toBe(m.insertVendorCutEvidence.mock.calls[0][0].cutAt);
    expect(lostVendorCutEvidenceWrites()).toBe(0);
  });

  it('a write that never lands is counted and logged as a lost safety write; it never throws', async () => {
    vi.useFakeTimers();
    m.insertVendorCutEvidence.mockRejectedValue(new Error('db down'));
    const pending = recordVendorCut(seen());
    for (const delay of CUT_EVIDENCE_RETRY_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay + 1);
    expect(await pending).toBe(false);
    expect(m.insertVendorCutEvidence).toHaveBeenCalledTimes(1 + CUT_EVIDENCE_RETRY_DELAYS_MS.length);
    expect(lostVendorCutEvidenceWrites()).toBe(1);
    expect(logged.error).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/^LOST SAFETY WRITE/));
  });

  it('migration 152 not applied: not retried, said once, and nothing breaks', async () => {
    m.insertVendorCutEvidence.mockRejectedValue(Object.assign(new Error('no table'), { code: '42P01' }));
    expect(await recordVendorCut(seen())).toBe(false);
    expect(await recordVendorCut(seen())).toBe(false);
    expect(m.insertVendorCutEvidence).toHaveBeenCalledTimes(2);
    expect(logged.error).toHaveBeenCalledTimes(1);
    expect(logged.error.mock.calls[0][0]).toMatch(/migration 152/);
    expect(lostVendorCutEvidenceWrites()).toBe(0);
  });
});

describe('readStoredVendorCut', () => {
  it('returns the stored row, or null when none is stored', async () => {
    const row = { cutClass: 'safety' };
    m.getVendorCutEvidence.mockResolvedValueOnce(row);
    expect(await readStoredVendorCut('live_session_A')).toBe(row);
    expect(await readStoredVendorCut('live_session_A')).toBeNull();
  });

  it('a failed read, a missing table and a slow read are "unreadable", never a throw and never "no cut"', async () => {
    m.getVendorCutEvidence.mockRejectedValueOnce(new Error('db down'));
    expect(await readStoredVendorCut('live_session_A')).toBe('unreadable');
    m.getVendorCutEvidence.mockRejectedValueOnce(Object.assign(new Error('no table'), { code: '42P01' }));
    expect(await readStoredVendorCut('live_session_A')).toBe('unreadable');
    vi.useFakeTimers();
    m.getVendorCutEvidence.mockReturnValue(new Promise(() => undefined));
    const pending = readStoredVendorCut('live_session_A');
    await vi.advanceTimersByTimeAsync(CUT_EVIDENCE_READ_TIMEOUT_MS + 1);
    expect(await pending).toBe('unreadable');
  });
});

describe('a close with a reason the app does not recognise', () => {
  it('screening floor OFF: not handled as a safety cut (the call ends as it always did), and said loudly', async () => {
    expect(await unrecognisedCloseIsSafetyCut('live_session_A', 'policy_v2')).toBe(false);
    expect(logged.error).toHaveBeenCalledWith(expect.stringMatching(/UNRECOGNISED reason 'policy_v2'.*is off/));
  });

  it.each([undefined, null, ''])(
    'a MISSING reason (%s) with the floor OFF: as on main, not a safety cut',
    async (reason) => {
      expect(await unrecognisedCloseIsSafetyCut('live_session_A', reason)).toBe(false);
    },
  );

  it.each([undefined, null, ''])(
    'a MISSING reason (%s) with the floor ON: handled like an unrecognised one',
    async (reason) => {
      m.screeningFloorEnabled.mockResolvedValue(true);
      expect(await unrecognisedCloseIsSafetyCut('live_session_A', reason)).toBe(true);
    },
  );

  it('screening floor ON: handled as a safety cut', async () => {
    m.screeningFloorEnabled.mockResolvedValue(true);
    expect(await unrecognisedCloseIsSafetyCut('live_session_A', undefined)).toBe(true);
    expect(logged.error).toHaveBeenCalledWith(
      expect.stringMatching(/UNRECOGNISED reason 'none'.*handled as a safety cut/),
    );
  });

  it.each(['content', 'remote_hangup', 'connection_lost', 'close_requested', 'expired'])(
    'a recognised reason (%s) never reads the switch and is never rerouted',
    async (reason) => {
      m.screeningFloorEnabled.mockResolvedValue(true);
      expect(await unrecognisedCloseIsSafetyCut('live_session_A', reason)).toBe(false);
      expect(m.screeningFloorEnabled).not.toHaveBeenCalled();
    },
  );

  it('a switch that cannot be read: as before (never throws)', async () => {
    m.screeningFloorEnabled.mockRejectedValue(new Error('boom'));
    expect(await unrecognisedCloseIsSafetyCut('live_session_A', 'policy_v2')).toBe(false);
  });
});

// Audit 484 recount 3, row 25 residual 2: what the SERVER holds of how the
// vendor closed a call, for a hand-off whose browser says the call expired.
describe("the server's record of the vendor's close", () => {
  it('a close this process saw is answered from memory, whatever its class, with no read', async () => {
    noteVendorCloseSeen('s-content', 'content');
    noteVendorCloseSeen('s-odd', 'some_new_reason');
    noteVendorCloseSeen('s-limit', [...NOT_SAFETY_CLOSE_REASONS][0]);
    expect(await readVendorCloseClass('s-content')).toBe('safety');
    expect(await readVendorCloseClass('s-odd')).toBe('unknown');
    expect(await readVendorCloseClass('s-limit')).toBe('not_safety');
    expect(m.getVendorCloseClass).not.toHaveBeenCalled();
    expect(m.getSidebandCloseReason).not.toHaveBeenCalled();
  });

  it('the newest close this process saw is the one held', async () => {
    noteVendorCloseSeen('s1', 'content');
    noteVendorCloseSeen('s1', [...NOT_SAFETY_CLOSE_REASONS][0]);
    expect(await readVendorCloseClass('s1')).toBe('not_safety');
  });

  it('another instance saw it: the stored close row answers', async () => {
    m.getVendorCloseClass.mockResolvedValue('unknown');
    expect(await readVendorCloseClass('s-elsewhere')).toBe('unknown');
    expect(m.getVendorCloseClass).toHaveBeenCalledWith('s-elsewhere');
  });

  it('the close after a filter error has no stored evidence row: the watch row says the vendor closed it for content', async () => {
    m.getSidebandCloseReason.mockResolvedValue('vendor_content_close');
    expect(await readVendorCloseClass('s-elsewhere')).toBe('safety');
  });

  it.each([null, 'ended', 'vendor_closed', 'call_over'])(
    'both records read, the call finished another way (%s): the server holds no cut',
    async (closed) => {
      m.getSidebandCloseReason.mockResolvedValue(closed);
      expect(await readVendorCloseClass('s-elsewhere')).toBeNull();
    },
  );

  it('the watch row cannot be read (or migration 154 is not applied): unreadable, never "no cut"', async () => {
    m.getSidebandCloseReason.mockResolvedValue('unreadable');
    expect(await readVendorCloseClass('s-elsewhere')).toBe('unreadable');
    // A stored close that WAS read still answers.
    m.getVendorCloseClass.mockResolvedValue('safety');
    expect(await readVendorCloseClass('s-elsewhere')).toBe('safety');
  });

  it('the evidence read fails (or migration 152 is not applied): unreadable', async () => {
    m.getVendorCloseClass.mockRejectedValue(Object.assign(new Error('no table'), { code: '42P01' }));
    m.getSidebandCloseReason.mockResolvedValue('vendor_content_close');
    expect(await readVendorCloseClass('s-elsewhere')).toBe('unreadable');
  });

  it('a read that never answers is unreadable after the bound', async () => {
    vi.useFakeTimers();
    m.getVendorCloseClass.mockReturnValue(new Promise(() => undefined));
    let answer: unknown = 'pending';
    void readVendorCloseClass('s-elsewhere').then((v) => (answer = v));
    await vi.advanceTimersByTimeAsync(CUT_EVIDENCE_READ_TIMEOUT_MS - 20);
    expect(answer).toBe('pending');
    await vi.advanceTimersByTimeAsync(40);
    expect(answer).toBe('unreadable');
  });

  it('remembering a close never throws, and the memory is bounded', () => {
    for (let i = 0; i < 1100; i++) noteVendorCloseSeen(`s-${i}`, 'content');
    expect(() => noteVendorCloseSeen('s-x', { not: 'a string' })).not.toThrow();
  });
});
