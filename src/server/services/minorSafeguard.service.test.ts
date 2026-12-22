import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock secrets + OpenAI for stage 2, and the DB/collaborators for the shared
// post-confirmation handler.
const {
  createMock,
  recordLlmUsageMock,
  hasInterventionActionMock,
  updateSessionStatusMock,
  logInterventionActionMock,
  draftEligibilityAeMock,
  endChatSessionMock,
  clearSteeringMock,
  redactSessionMock,
  nameSessionMock,
  insightsMock,
  serverEndSessionMock,
  noteAgeConfirmFailedMock,
} = vi.hoisted(() => ({
  createMock: vi.fn(),
  recordLlmUsageMock: vi.fn().mockResolvedValue(undefined),
  hasInterventionActionMock: vi.fn().mockResolvedValue(false),
  updateSessionStatusMock: vi.fn().mockResolvedValue({}),
  logInterventionActionMock: vi.fn().mockResolvedValue(undefined),
  draftEligibilityAeMock: vi.fn().mockResolvedValue(1),
  endChatSessionMock: vi.fn(),
  clearSteeringMock: vi.fn(),
  redactSessionMock: vi.fn().mockResolvedValue(undefined),
  nameSessionMock: vi.fn().mockResolvedValue(undefined),
  insightsMock: vi.fn().mockResolvedValue(undefined),
  serverEndSessionMock: vi.fn().mockResolvedValue(true),
  noteAgeConfirmFailedMock: vi.fn(),
}));
vi.mock('./ageConfirmFailure.js', () => ({ noteAgeConfirmFailed: noteAgeConfirmFailedMock }));

vi.mock('../config/secrets.js', () => ({ getOpenAIKey: vi.fn().mockResolvedValue('test-key') }));
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: createMock } };
  },
}));
vi.mock('../db/index.js', () => ({
  recordLlmUsage: recordLlmUsageMock,
  hasInterventionAction: hasInterventionActionMock,
  updateSessionStatus: updateSessionStatusMock,
}));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: logInterventionActionMock }));
vi.mock('./adverseEvent.service.js', () => ({ draftAdverseEventFromEligibility: draftEligibilityAeMock }));
vi.mock('./chatTherapy.service.js', () => ({ endChatSession: endChatSessionMock }));
vi.mock('./crisisIntervention.service.js', () => ({ clearSteeringState: clearSteeringMock }));
vi.mock('./sessionRedaction.service.js', () => ({ redactSession: redactSessionMock }));
vi.mock('./sessionName.service.js', () => ({ generateSessionNameAsync: nameSessionMock }));
vi.mock('./sessionInsights.service.js', () => ({ generateSessionInsightsAsync: insightsMock }));
vi.mock('./sessionLifecycle.service.js', () => ({ serverEndSession: serverEndSessionMock }));
// Why the session ended is recorded (harness PRD P3); not under test here.
vi.mock('./sessionEnding.service.js', () => ({ recordServerEnding: vi.fn(async () => undefined) }));

const { _resetConfirmedMinorsForTests, minorConfirmedHere } = await import('../utils/confirmedMinors.js');
const {
  detectMinorDisclosurePatterns,
  confirmMinorDisclosure,
  handleConfirmedMinor,
  MINOR_ELIGIBILITY_MESSAGE,
  REALTIME_MINOR_GUIDANCE,
} = await import('./minorSafeguard.service.js');

function llmResponse(payload: Record<string, unknown>) {
  return {
    choices: [{ message: { content: JSON.stringify(payload) } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };
}

const emitMock = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  hasInterventionActionMock.mockResolvedValue(false);
  (global as unknown as { io: unknown }).io = { to: vi.fn(() => ({ emit: emitMock })) };
});

describe('detectMinorDisclosurePatterns — stage 1 positives', () => {
  const positives = [
    "I'm 15",
    'i am sixteen years old',
    "I'm a minor",
    "I'm in 8th grade",
    'not 18 yet',
    'I turn 16 next month',
    "I'm only 14 years old",
    "I'm under 18",
    "I'm a high school sophomore",
  ];
  for (const text of positives) {
    it(`matches: "${text}"`, () => {
      expect(detectMinorDisclosurePatterns(text).matched).toBe(true);
    });
  }
});

describe('detectMinorDisclosurePatterns — stage 1 negatives (must NOT reach stage 2)', () => {
  const negatives = [
    'my minor in college is psych',
    'my 15-year-old daughter has a cold',
    'when I was 15 I moved a lot',
    "I'm 15 minutes away",
    'I work with 12-year-olds',
    "I'm 34 and struggling",
    'my son is 16',
    "I'm running about 10 minutes late",
  ];
  for (const text of negatives) {
    it(`does NOT match: "${text}"`, () => {
      expect(detectMinorDisclosurePatterns(text).matched).toBe(false);
    });
  }

  it('normalizes curly quotes', () => {
    expect(detectMinorDisclosurePatterns('I’m 15').matched).toBe(true);
  });
});

describe('confirmMinorDisclosure — stage 2', () => {
  it('parses a confirmed minor verdict and records usage', async () => {
    createMock.mockResolvedValue(
      llmResponse({ is_minor: true, stated_age: 15, confidence: 'high', reasoning: 'clear' }),
    );
    const v = await confirmMinorDisclosure("I'm 15", [], 'sess-1');
    expect(v).toEqual({ isMinor: true, statedAge: 15, confidence: 'high', reasoning: 'clear' });
    expect(recordLlmUsageMock).toHaveBeenCalledWith('sess-1', 'eligibility', 'gpt-4o-mini', 10, 5);
  });

  it('returns is_minor=false for a false-positive family (adult / bystander)', async () => {
    createMock.mockResolvedValue(
      llmResponse({ is_minor: false, stated_age: null, confidence: 'high', reasoning: 'daughter' }),
    );
    const v = await confirmMinorDisclosure('my 15-year-old daughter', [], 'sess-1');
    expect(v.isMinor).toBe(false);
  });

  it('defaults unknown confidence to low', async () => {
    createMock.mockResolvedValue(llmResponse({ is_minor: true, stated_age: 16 }));
    const v = await confirmMinorDisclosure("I'm 16", [], 'sess-1');
    expect(v.confidence).toBe('low');
  });

  it('THROWS on API failure (caller treats as not-confirmed / fail-open)', async () => {
    createMock.mockRejectedValue(new Error('openai down'));
    await expect(confirmMinorDisclosure("I'm 15", [], 'sess-1')).rejects.toThrow();
  });
});

describe('handleConfirmedMinor — shared actions', () => {
  it('chat: logs, drafts AE, emits, ends immediately', async () => {
    await handleConfirmedMinor({ sessionId: 'chat_1', messageId: 5, channel: 'chat', statedAge: 15 });
    expect(logInterventionActionMock).toHaveBeenCalledWith(
      'chat_1',
      'eligibility_minor_end',
      expect.objectContaining({ statedAge: 15, channel: 'chat' }),
    );
    expect(draftEligibilityAeMock).toHaveBeenCalledWith('chat_1', expect.objectContaining({ statedAge: 15 }));
    expect(updateSessionStatusMock).toHaveBeenCalledWith('chat_1', 'ended', 'system');
    expect(endChatSessionMock).toHaveBeenCalledWith('chat_1');
  });

  it('is idempotent — skips everything if an eligibility_minor_end action already exists', async () => {
    hasInterventionActionMock.mockResolvedValue(true);
    await handleConfirmedMinor({ sessionId: 'chat_1', messageId: 5, channel: 'chat', statedAge: 15 });
    expect(logInterventionActionMock).not.toHaveBeenCalled();
    expect(draftEligibilityAeMock).not.toHaveBeenCalled();
    expect(updateSessionStatusMock).not.toHaveBeenCalled();
  });

  it('realtime: defers the end past the grace window, then runs the FULL server end (sideband teardown + recorder finalize)', async () => {
    vi.useFakeTimers();
    try {
      await handleConfirmedMinor({ sessionId: 'sess-1', messageId: 5, channel: 'realtime', statedAge: 15 });
      // Intervention + AE fire immediately; the end is deferred.
      expect(logInterventionActionMock).toHaveBeenCalled();
      expect(serverEndSessionMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60 * 1000);
      // Must go through serverEndSession — the bare status flip used before
      // left the sideband WS attached and the recording unfinalized forever
      // (an ended session is invisible to the abandoned-session sweep).
      expect(serverEndSessionMock).toHaveBeenCalledWith(
        'sess-1',
        expect.objectContaining({
          endedBy: 'system',
          reason: 'eligibility_minor_end',
        }),
      );
      expect(updateSessionStatusMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

// Second review of PR 198, N1: what services/ageConfirmFailure.ts asks.
describe('a confirmed verdict is remembered for the session', () => {
  it.each([
    [{ is_minor: true, confidence: 'high' }, true],
    [{ is_minor: true, confidence: 'medium' }, true],
    [{ is_minor: true, confidence: 'low' }, false],
    [{ is_minor: false, confidence: 'high' }, false],
  ])('%j: %s', async (verdict, remembered) => {
    _resetConfirmedMinorsForTests();
    createMock.mockResolvedValue(llmResponse({ stated_age: 15, reasoning: 'x', ...verdict }));
    await confirmMinorDisclosure("I'm 15", [], 's_verdict');
    expect(minorConfirmedHere('s_verdict')).toBe(remembered);
    expect(minorConfirmedHere('s_other')).toBe(false);
  });
});

// Review of PR 198, F2: this function swallows its own failures, so a
// confirmed minor whose session was not ended left a log line only.
describe('handleConfirmedMinor: a failure part-way is recorded as what it is', () => {
  const REASON = 'minor_confirmed_handling_failed';

  it('chat: the status write fails, so the session is not ended: recorded, not thrown', async () => {
    updateSessionStatusMock.mockRejectedValueOnce(new Error('db down'));
    await expect(
      handleConfirmedMinor({ sessionId: 'chat_1', messageId: 5, channel: 'chat', statedAge: 15 }),
    ).resolves.toBeUndefined();
    await vi.waitFor(() => expect(noteAgeConfirmFailedMock).toHaveBeenCalledTimes(1));
    expect(noteAgeConfirmFailedMock).toHaveBeenCalledWith({ sessionId: 'chat_1', channel: 'chat', reason: REASON });
  });

  it('voice: a failure before the end is scheduled is recorded', async () => {
    logInterventionActionMock.mockRejectedValueOnce(new Error('db down'));
    await handleConfirmedMinor({ sessionId: 'sess-1', messageId: 5, channel: 'realtime', statedAge: 15 });
    await vi.waitFor(() => expect(noteAgeConfirmFailedMock).toHaveBeenCalledTimes(1));
    expect(noteAgeConfirmFailedMock).toHaveBeenCalledWith({ sessionId: 'sess-1', channel: 'voice', reason: REASON });
  });

  it('voice: the forced end after the grace fails: recorded then', async () => {
    vi.useFakeTimers();
    try {
      serverEndSessionMock.mockRejectedValueOnce(new Error('db down'));
      await handleConfirmedMinor({ sessionId: 'sess-1', messageId: 5, channel: 'realtime', statedAge: 15 });
      expect(noteAgeConfirmFailedMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60 * 1000);
      await vi.waitFor(() => expect(noteAgeConfirmFailedMock).toHaveBeenCalledTimes(1));
    } finally {
      vi.useRealTimers();
    }
  });

  it('handled without a failure: nothing is recorded', async () => {
    await handleConfirmedMinor({ sessionId: 'chat_1', messageId: 5, channel: 'chat', statedAge: 15 });
    await new Promise((r) => setTimeout(r, 0));
    expect(noteAgeConfirmFailedMock).not.toHaveBeenCalled();
  });
});

describe('copy constants', () => {
  it('MINOR_ELIGIBILITY_MESSAGE embeds crisis resources so ending is safe', () => {
    expect(MINOR_ELIGIBILITY_MESSAGE).toContain('988');
    expect(MINOR_ELIGIBILITY_MESSAGE).toContain('741741');
    expect(MINOR_ELIGIBILITY_MESSAGE).toContain('18 or older');
  });
  it('REALTIME_MINOR_GUIDANCE is a hidden clinical-guidance directive', () => {
    expect(REALTIME_MINOR_GUIDANCE).toContain('[Clinical guidance');
    expect(REALTIME_MINOR_GUIDANCE).toContain('988');
  });
});
