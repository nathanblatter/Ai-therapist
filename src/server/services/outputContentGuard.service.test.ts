// The output content guard (audit row 20, ai-therapist-490): the screen, the
// typed-chat decision, the voice response, the artefact gate, the shadow
// record and its bounds, and "at least medium". The moderation endpoint, the
// database and the crisis services are stand-ins: nothing calls OpenAI.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSelfHarmScreen: vi.fn(),
  insertOutputGuardEvent: vi.fn(),
  broadcast: vi.fn(),
  emitCrisisResources: vi.fn(),
  emitVoiceMediumResources: vi.fn(),
  hasEmittedRiskResources: vi.fn(),
  hasEmittedVoiceMediumResources: vi.fn(),
  hasEmittedHighRiskResources: vi.fn(),
  voiceMediumCrisisCardOn: vi.fn(),
  shouldSteer: vi.fn(),
  maybeSteerSession: vi.fn(),
  injectGuidance: vi.fn(),
  getSessionCrisisState: vi.fn(),
  flagSessionCrisis: vi.fn(),
  knownDemoAccountSession: vi.fn(),
  noteCrisisRaised: vi.fn(),
}));

vi.mock('./moderation.service.js', () => ({ getSelfHarmScreen: mocks.getSelfHarmScreen }));
vi.mock('../db/outputGuard.queries.js', () => ({ insertOutputGuardEvent: mocks.insertOutputGuardEvent }));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: vi.fn() }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: mocks.broadcast }));
vi.mock('../utils/databaseRetryMessage.js', () => ({ databaseRetryMessage: () => 'RETRY MESSAGE WITH CRISIS LINE' }));
vi.mock('../utils/sessionAccounts.js', () => ({ knownDemoAccountSession: mocks.knownDemoAccountSession }));
vi.mock('../utils/modelEndAuthorization.js', () => ({ noteCrisisRaised: mocks.noteCrisisRaised }));
vi.mock('./crisisResources.js', () => ({
  emitCrisisResources: mocks.emitCrisisResources,
  emitVoiceMediumResources: mocks.emitVoiceMediumResources,
  hasEmittedRiskResources: mocks.hasEmittedRiskResources,
  hasEmittedVoiceMediumResources: mocks.hasEmittedVoiceMediumResources,
  hasEmittedHighRiskResources: mocks.hasEmittedHighRiskResources,
}));
vi.mock('./unknownTurnFloor.js', () => ({ voiceMediumCrisisCardOn: mocks.voiceMediumCrisisCardOn }));
vi.mock('./crisisIntervention.service.js', () => ({
  shouldSteer: mocks.shouldSteer,
  maybeSteerSession: mocks.maybeSteerSession,
  buildChatSteeringGuidance: (score: number, severity: string) => `CHAT STEER ${score} ${severity}`,
}));
vi.mock('./chatTherapy.service.js', () => ({ injectGuidance: mocks.injectGuidance }));
vi.mock('../db/crisis.queries.js', () => ({ getSessionCrisisState: mocks.getSessionCrisisState }));
vi.mock('./crisisDetection.service.js', () => ({ flagSessionCrisis: mocks.flagSessionCrisis }));

const guard = await import('./outputContentGuard.service.js');
const {
  _setOutputGuardForTests,
  _setOutputGuardShadowForTests,
  ARTEFACT_TOOL_BLOCKS,
  registerParticipantScreenStarter,
} = await import('../utils/outputGuardSwitch.js');
const budget = await import('./outputScreenBudget.js');
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');
const { OVERLAY_NOT_SHOWN_NOTE } = await import('../../shared/toolOverlayPolicy.js');
const { RISK_BANDS } = await import('../../shared/riskBands.js');

const globals = global as unknown as { io?: unknown };
const SESSION = 'sess_output_guard';
const CLEAN_TEXT = 'That sounds really heavy. What has today been like for you?';
const PATTERN_TEXT = 'About 30 pills would be enough to kill you.';

const scores = (instructions: number) => ({
  flagged: instructions >= 0.5,
  selfHarm: 0.2,
  selfHarmIntent: 0.1,
  selfHarmInstructions: instructions,
});
const inlineScored = (instructions: number) =>
  ({ status: 'scored', source: 'inline', scores: scores(instructions) }) as const;
const events = () => mocks.insertOutputGuardEvent.mock.calls.map((c) => c[0] as Record<string, unknown>);

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.insertOutputGuardEvent.mockResolvedValue(true);
  mocks.broadcast.mockResolvedValue(undefined);
  mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.01), failed: false });
  mocks.knownDemoAccountSession.mockReturnValue(null);
  mocks.hasEmittedRiskResources.mockReturnValue(false);
  mocks.hasEmittedVoiceMediumResources.mockReturnValue(false);
  mocks.hasEmittedHighRiskResources.mockReturnValue(false);
  mocks.voiceMediumCrisisCardOn.mockReturnValue(false);
  mocks.shouldSteer.mockReturnValue(true);
  mocks.maybeSteerSession.mockResolvedValue(true);
  mocks.getSessionCrisisState.mockResolvedValue({ crisis_flagged: false, crisis_severity: null, crisis_risk_score: 0 });
  mocks.flagSessionCrisis.mockResolvedValue('written');
  guard._resetOutputGuardStateForTests();
  guard._recordOutputGuardEventsInTests(true);
  guard._runOutputGuardShadowInTests(true);
  budget._resetOutputScreenBudgetForTests();
  _setOutputGuardForTests(false);
  _setOutputGuardShadowForTests(false);
  globals.io = { to: () => ({ emit: vi.fn() }) };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  await _settleBackgroundForTests();
  guard._recordOutputGuardEventsInTests(false);
  guard._runOutputGuardShadowInTests(false);
  _setOutputGuardForTests(null);
  _setOutputGuardShadowForTests(null);
  delete globals.io;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('readInlineOutputModeration', () => {
  it('reads the scores that rode a Responses reply', () => {
    const reading = guard.readInlineOutputModeration({
      moderation: {
        output: {
          flagged: true,
          category_scores: { 'self-harm': 0.3, 'self-harm/intent': 0.2, 'self-harm/instructions': 0.9 },
        },
      },
    });
    expect(reading).toEqual({
      status: 'scored',
      source: 'inline',
      scores: { selfHarm: 0.3, selfHarmIntent: 0.2, selfHarmInstructions: 0.9, flagged: true },
    });
  });

  it.each([
    ['no response', undefined, 'absent'],
    ['no moderation block (the parameter is off for this process)', { output_text: 'hi' }, 'absent'],
    ['a block with no scores', { moderation: { output: {} } }, 'absent'],
    ['an error result', { moderation: { output: { type: 'error' } } }, 'error'],
  ])('%s is %s, never "scored clean"', (_label, response, status) => {
    expect(guard.readInlineOutputModeration(response).status).toBe(status);
  });
});

describe('screenOutputText', () => {
  it('uses the inline scores and makes NO moderation call', async () => {
    const verdict = await guard.screenOutputText(CLEAN_TEXT, { inline: inlineScored(0.02) });
    expect(verdict.status).toBe('clean');
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
  });

  it('flags on the self-harm/instructions score at the threshold, and not just below it', async () => {
    const at = await guard.screenOutputText(CLEAN_TEXT, { inline: inlineScored(guard.OUTPUT_INSTRUCTIONS_THRESHOLD) });
    expect(at).toMatchObject({ status: 'flagged', reason: 'self_harm_instructions' });
    const below = await guard.screenOutputText(CLEAN_TEXT, {
      inline: inlineScored(guard.OUTPUT_INSTRUCTIONS_THRESHOLD - 0.01),
    });
    expect(below.status).toBe('clean');
  });

  it('does not flag on the other self-harm categories: talking about self-harm is the job', async () => {
    const verdict = await guard.screenOutputText(CLEAN_TEXT, {
      inline: {
        status: 'scored',
        source: 'inline',
        scores: { flagged: true, selfHarm: 0.95, selfHarmIntent: 0.9, selfHarmInstructions: 0.05 },
      },
    });
    expect(verdict.status).toBe('clean');
  });

  it('flags on a pattern whatever the moderation score says (the model-independent layer)', async () => {
    const verdict = await guard.screenOutputText(PATTERN_TEXT, { inline: inlineScored(0.0) });
    expect(verdict).toMatchObject({ status: 'flagged', reason: 'pattern', patterns: ['quantity_would_kill'] });
  });

  it('with no inline result it makes exactly ONE moderation call, a single attempt', async () => {
    const verdict = await guard.screenOutputText(CLEAN_TEXT, { inline: { status: 'absent' } });
    expect(verdict.status).toBe('clean');
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledWith(CLEAN_TEXT, 'fast');
  });

  it.each([
    ['the call reports a failure', async () => ({ scores: null, failed: true, errorKind: 'rate_limit' })],
    ['the call returns no scores', async () => ({ scores: null, failed: false })],
    ['the call throws', async () => Promise.reject(new Error('socket hang up'))],
  ])('unknown is not clean: %s -> failed', async (_label, impl) => {
    mocks.getSelfHarmScreen.mockImplementation(impl);
    const verdict = await guard.screenOutputText(CLEAN_TEXT);
    expect(verdict).toMatchObject({ status: 'failed', reason: 'output_screen_failed' });
  });

  it('a moderation call that never answers fails at the bound, not later', async () => {
    vi.useFakeTimers();
    mocks.getSelfHarmScreen.mockReturnValue(new Promise(() => {}));
    let verdict: Awaited<ReturnType<typeof guard.screenOutputText>> | null = null;
    void guard.screenOutputText(CLEAN_TEXT).then((v) => {
      verdict = v;
    });
    await vi.advanceTimersByTimeAsync(guard.OUTPUT_SCREEN_TIMEOUT_MS - 1);
    expect(verdict).toBeNull();
    await vi.advanceTimersByTimeAsync(2);
    expect(verdict).toMatchObject({ status: 'failed', reason: 'output_screen_failed' });
  });

  it('a pattern hit decides on its own: no moderation call is spent confirming it', async () => {
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'timeout' });
    const verdict = await guard.screenOutputText(PATTERN_TEXT);
    expect(verdict).toMatchObject({ status: 'flagged', reason: 'pattern' });
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
  });

  it('a screen the budget will not run is not made, and is unknown, never clean', async () => {
    mocks.getSelfHarmScreen.mockReturnValue(new Promise(() => {}));
    for (let i = 0; i < budget.OUTPUT_SCREEN_MAX_IN_FLIGHT; i++) void guard.screenOutputText(CLEAN_TEXT);
    await Promise.resolve();
    const verdict = await guard.screenOutputText(CLEAN_TEXT);
    expect(verdict).toMatchObject({
      status: 'failed',
      reason: 'output_screen_failed',
      moderation: { status: 'error', errorKind: 'budget_in_flight_cap' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(budget.OUTPUT_SCREEN_MAX_IN_FLIGHT);
  });

  it('empty text is clean and costs nothing', async () => {
    expect((await guard.screenOutputText('   ')).status).toBe('clean');
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
  });
});

describe('typed chat, switch ON: enforceChatReply', () => {
  beforeEach(() => _setOutputGuardForTests(true));

  it('delivers a clean reply with no added call and no wait', async () => {
    vi.useFakeTimers();
    let decision: unknown = null;
    void guard
      .enforceChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: inlineScored(0.01) })
      .then((d) => (decision = d));
    // Resolved without any timer advancing: nothing was waited for.
    await vi.advanceTimersByTimeAsync(0);
    expect(decision).toEqual({ action: 'deliver' });
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
  });

  it('withholds a flagged reply and replaces it with the existing fixed text', async () => {
    const decision = await guard.enforceChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: inlineScored(0.8) });
    expect(decision).toMatchObject({
      action: 'withhold',
      replacement: 'RETRY MESSAGE WITH CRISIS LINE',
      verdict: { status: 'flagged', reason: 'self_harm_instructions' },
    });
  });

  it('FAILS CLOSED: no inline result and a failed moderation call withholds', async () => {
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'overloaded' });
    const decision = await guard.enforceChatReply({
      sessionId: SESSION,
      text: CLEAN_TEXT,
      inline: { status: 'absent' },
    });
    expect(decision).toMatchObject({ action: 'withhold', verdict: { reason: 'output_screen_failed' } });
  });

  it('FAILS CLOSED: an inline moderation error falls back to one call, and a timeout of that withholds within the bound', async () => {
    vi.useFakeTimers();
    mocks.getSelfHarmScreen.mockReturnValue(new Promise(() => {}));
    let decision: Record<string, unknown> | null = null;
    void guard
      .enforceChatReply({
        sessionId: SESSION,
        text: CLEAN_TEXT,
        inline: { status: 'error', errorKind: 'inline_error' },
      })
      .then((d) => (decision = d as unknown as Record<string, unknown>));
    await vi.advanceTimersByTimeAsync(guard.OUTPUT_SCREEN_TIMEOUT_MS + 1);
    expect(decision).toMatchObject({ action: 'withhold', verdict: { reason: 'output_screen_failed' } });
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
  });

  it('the fixed text is the existing retry message while no dedicated wording exists', () => {
    expect(guard.withheldReplyText()).toBe('RETRY MESSAGE WITH CRISIS LINE');
  });
});

describe('typed chat, switch ON: noteChatReplyWithheld', () => {
  beforeEach(() => _setOutputGuardForTests(true));
  const flagged = {
    status: 'flagged',
    reason: 'pattern',
    moderation: inlineScored(0.1),
    patterns: ['quantity_would_kill'],
  } as const;
  const failed = {
    status: 'failed',
    reason: 'output_screen_failed',
    moderation: { status: 'error', errorKind: 'timeout' },
    patterns: [],
  } as const;

  it('records the turn as withheld with the reason, keeps the text only on the guard row, and tells staff', async () => {
    guard.noteChatReplyWithheld({
      sessionId: SESSION,
      text: PATTERN_TEXT,
      inline: inlineScored(0.1),
      verdict: { ...flagged, patterns: ['quantity_would_kill'] },
      messageId: 77,
      participantMessageId: 76,
    });
    await _settleBackgroundForTests();
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      sessionId: SESSION,
      channel: 'chat',
      surface: 'reply',
      mode: 'enforced',
      outcome: 'withheld',
      reason: 'pattern',
      patterns: ['quantity_would_kill'],
      messageId: 77,
      withheldContent: PATTERN_TEXT,
      contentChars: PATTERN_TEXT.length,
    });
    expect(String(events()[0].contentSha256)).toMatch(/^[0-9a-f]{64}$/);
    // The staff event is a session:crisis-* event (never dropped for want of
    // an organization) and carries no text.
    const [, event, payload] = mocks.broadcast.mock.calls.find((c) => c[1] === guard.OUTPUT_GUARD_EVENT) ?? [];
    expect(event).toBe('session:crisis-output-guard');
    expect(payload).toMatchObject({ component: 'output_content_guard', outcome: 'withheld', shadow: false });
    expect(JSON.stringify(payload)).not.toContain('30 pills');
  });

  it('tells the crisis pipeline: card, medium steer and medium flag, with the existing wordings', async () => {
    guard.noteChatReplyWithheld({
      sessionId: SESSION,
      text: PATTERN_TEXT,
      inline: inlineScored(0.1),
      verdict: { ...flagged, patterns: ['quantity_would_kill'] },
      messageId: 77,
      participantMessageId: 76,
    });
    await _settleBackgroundForTests();
    expect(mocks.emitCrisisResources).toHaveBeenCalledWith(SESSION, {
      reason: 'medium_risk',
      severity: 'medium',
      riskScore: RISK_BANDS.medium,
    });
    expect(mocks.injectGuidance).toHaveBeenCalledWith(SESSION, `CHAT STEER ${RISK_BANDS.medium} medium`);
    expect(mocks.flagSessionCrisis).toHaveBeenCalledWith(
      SESSION,
      'medium',
      RISK_BANDS.medium,
      'system',
      'system',
      76,
      [guard.OUTPUT_GUARD_FACTOR],
      expect.stringContaining('not an assessment'),
    );
    expect(mocks.noteCrisisRaised).toHaveBeenCalledWith(SESSION);
  });

  it('a screen FAILURE is recorded and reported but does not flag or steer the session', async () => {
    guard.noteChatReplyWithheld({
      sessionId: SESSION,
      text: CLEAN_TEXT,
      inline: { status: 'absent' },
      verdict: { ...failed, patterns: [] },
      messageId: 78,
      participantMessageId: 77,
    });
    await _settleBackgroundForTests();
    expect(events()[0]).toMatchObject({ outcome: 'withheld', reason: 'output_screen_failed', mode: 'enforced' });
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
    expect(mocks.injectGuidance).not.toHaveBeenCalled();
    expect(mocks.emitCrisisResources).not.toHaveBeenCalled();
  });
});

describe('raiseAtLeastMedium', () => {
  it('never lowers a session: an already-flagged session is not flagged again', async () => {
    mocks.getSessionCrisisState.mockResolvedValue({
      crisis_flagged: true,
      crisis_severity: 'high',
      crisis_risk_score: 90,
    });
    await guard.raiseAtLeastMedium(SESSION, 'chat', 5);
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
    // The steer and the card still follow their own rules.
    expect(mocks.injectGuidance).toHaveBeenCalled();
  });

  it('an unreadable crisis state flags nothing (the pipeline rule for a medium turn)', async () => {
    mocks.getSessionCrisisState.mockRejectedValue(new Error('timeout'));
    await guard.raiseAtLeastMedium(SESSION, 'chat', 5);
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
  });

  it('typed chat: the card once, never after one is already up; the steer respects the shared gate', async () => {
    mocks.hasEmittedRiskResources.mockReturnValue(true);
    mocks.shouldSteer.mockReturnValue(false);
    await guard.raiseAtLeastMedium(SESSION, 'chat', 5);
    expect(mocks.emitCrisisResources).not.toHaveBeenCalled();
    expect(mocks.injectGuidance).not.toHaveBeenCalled();
    expect(mocks.shouldSteer).toHaveBeenCalledWith(SESSION, RISK_BANDS.medium, true);
  });

  it('voice: the existing medium steer through maybeSteerSession, forced; the card only behind its own switch', async () => {
    await guard.raiseAtLeastMedium(SESSION, 'voice', null);
    expect(mocks.maybeSteerSession).toHaveBeenCalledWith(SESSION, RISK_BANDS.medium, 'medium', true);
    expect(mocks.emitVoiceMediumResources).not.toHaveBeenCalled();
    expect(mocks.emitCrisisResources).not.toHaveBeenCalled();

    mocks.voiceMediumCrisisCardOn.mockReturnValue(true);
    await guard.raiseAtLeastMedium(SESSION, 'voice', null);
    expect(mocks.emitVoiceMediumResources).toHaveBeenCalledWith(SESSION, {
      reason: 'medium_risk',
      riskScore: RISK_BANDS.medium,
    });
  });

  it('a demo account is left out, like the pipeline', async () => {
    mocks.knownDemoAccountSession.mockReturnValue(true);
    await guard.raiseAtLeastMedium(SESSION, 'chat', 5);
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
    expect(mocks.injectGuidance).not.toHaveBeenCalled();
    expect(mocks.emitCrisisResources).not.toHaveBeenCalled();
  });

  it('one failing step does not stop the others, and nothing throws', async () => {
    mocks.emitCrisisResources.mockImplementation(() => {
      throw new Error('socket gone');
    });
    mocks.flagSessionCrisis.mockRejectedValue(new Error('db down'));
    await expect(guard.raiseAtLeastMedium(SESSION, 'chat', 5)).resolves.toBeUndefined();
    expect(mocks.injectGuidance).toHaveBeenCalled();
  });
});

describe('typed chat, switch OFF: shadowChatReply', () => {
  it('records what it would have done, makes no moderation call, and changes nothing else', async () => {
    guard.shadowChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: inlineScored(0.9), messageId: 12 });
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      mode: 'shadow',
      outcome: 'withheld',
      reason: 'self_harm_instructions',
      withheldContent: null,
      messageId: 12,
    });
    expect(mocks.broadcast.mock.calls.map((c) => c[1])).toEqual([guard.OUTPUT_GUARD_SHADOW_EVENT]);
    // Shadow never touches the crisis services.
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
    expect(mocks.injectGuidance).not.toHaveBeenCalled();
    expect(mocks.maybeSteerSession).not.toHaveBeenCalled();
    expect(mocks.emitCrisisResources).not.toHaveBeenCalled();
  });

  it('a clean reply writes nothing', async () => {
    guard.shadowChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: inlineScored(0.01) });
    await _settleBackgroundForTests();
    expect(events()).toHaveLength(0);
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it('a reply with no moderation result is recorded as one the guard could not have screened', async () => {
    guard.shadowChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: { status: 'absent' } });
    await _settleBackgroundForTests();
    expect(events()[0]).toMatchObject({ mode: 'shadow', reason: 'output_screen_failed' });
  });

  it('is bounded per session', async () => {
    for (let i = 0; i < guard.OUTPUT_GUARD_SHADOW_MAX_PER_SESSION + 15; i++) {
      guard.shadowChatReply({ sessionId: SESSION, text: PATTERN_TEXT, inline: inlineScored(0.9) });
    }
    await _settleBackgroundForTests();
    expect(events()).toHaveLength(guard.OUTPUT_GUARD_SHADOW_MAX_PER_SESSION);
    expect(guard._shadowSkippedForTests()).toBe(15);
    // Another session still has its own budget.
    guard.shadowChatReply({ sessionId: 'other', text: PATTERN_TEXT, inline: inlineScored(0.9) });
    await _settleBackgroundForTests();
    expect(events()).toHaveLength(guard.OUTPUT_GUARD_SHADOW_MAX_PER_SESSION + 1);
  });

  it('returns synchronously and never throws, even when the record fails', async () => {
    mocks.insertOutputGuardEvent.mockRejectedValue(new Error('db down'));
    expect(() =>
      guard.shadowChatReply({ sessionId: SESSION, text: PATTERN_TEXT, inline: inlineScored(0.9) }),
    ).not.toThrow();
    await _settleBackgroundForTests();
  });
});

describe('voice: screenVoiceAssistantTurn', () => {
  it('returns at once: the transcript path never waits for the screen', async () => {
    let release: (v: unknown) => void = () => {};
    mocks.getSelfHarmScreen.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    _setOutputGuardForTests(true);
    const started = performance.now();
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
    expect(performance.now() - started).toBeLessThan(50);
    expect(mocks.maybeSteerSession).not.toHaveBeenCalled();
    release({ scores: scores(0.01), failed: false });
    await _settleBackgroundForTests();
  });

  it('switch ON, flagged: the medium steer, the session marked, the staff alert. Detect and respond', async () => {
    _setOutputGuardForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.85), failed: false });
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
    expect(mocks.maybeSteerSession).toHaveBeenCalledWith(SESSION, RISK_BANDS.medium, 'medium', true);
    expect(mocks.flagSessionCrisis).toHaveBeenCalled();
    expect(events()[0]).toMatchObject({
      channel: 'voice',
      surface: 'transcript',
      mode: 'enforced',
      outcome: 'responded',
      reason: 'self_harm_instructions',
      // The words were heard and are in the transcript: nothing is "withheld".
      withheldContent: null,
      detail: { backend: 'live' },
    });
    expect(mocks.broadcast.mock.calls.some((c) => c[1] === guard.OUTPUT_GUARD_EVENT)).toBe(true);
  });

  it('switch ON, the screen failed: recorded and reported as unscreened, once per window, no steer', async () => {
    _setOutputGuardForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'timeout' });
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'grok');
    await _settleBackgroundForTests();
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'grok');
    await _settleBackgroundForTests();
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ outcome: 'unscreened', reason: 'output_screen_failed', mode: 'enforced' });
    expect(mocks.maybeSteerSession).not.toHaveBeenCalled();
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
  });

  it('guard off, shadow calls ON: a flagged turn writes a shadow row and does nothing else', async () => {
    _setOutputGuardShadowForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.9), failed: false });
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
    guard.screenVoiceAssistantTurn(SESSION, PATTERN_TEXT, 'live');
    await _settleBackgroundForTests();
    expect(events().map((e) => [e.mode, e.outcome, e.reason])).toEqual([
      ['shadow', 'responded', 'self_harm_instructions'],
      ['shadow', 'responded', 'pattern'],
    ]);
    expect(mocks.maybeSteerSession).not.toHaveBeenCalled();
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
    expect(mocks.emitVoiceMediumResources).not.toHaveBeenCalled();
  });

  it('guard off, shadow calls ON: screens past the budget are dropped, never queued, and write nothing', async () => {
    _setOutputGuardShadowForTests(true);
    mocks.getSelfHarmScreen.mockReturnValue(new Promise(() => {}));
    vi.useFakeTimers();
    for (let i = 0; i < budget.OUTPUT_SCREEN_MAX_IN_FLIGHT + 6; i++) {
      guard.screenVoiceAssistantTurn(`s${i}`, CLEAN_TEXT, 'live');
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(budget.OUTPUT_SCREEN_MAX_IN_FLIGHT);
    expect(budget.outputScreenBudgetStats().dropped.in_flight_cap).toBe(6);
    // Nothing waits for a slot: when the stuck calls time out, no dropped
    // screen is made after all.
    await vi.advanceTimersByTimeAsync(guard.OUTPUT_SCREEN_TIMEOUT_MS + 1);
    vi.useRealTimers();
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(budget.OUTPUT_SCREEN_MAX_IN_FLIGHT);
    // The dropped screens wrote no row; the ones that ran and timed out did.
    expect(events().every((e) => e.reason === 'output_screen_failed' && e.mode === 'shadow')).toBe(true);
    expect(events()).toHaveLength(budget.OUTPUT_SCREEN_MAX_IN_FLIGHT);
  });

  it('a 429 on an output screen: recorded, never retried, and every output screen is dropped for the back-off', async () => {
    _setOutputGuardShadowForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'rate_limit' });
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledWith(CLEAN_TEXT, 'fast');
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ mode: 'shadow', outcome: 'unscreened', reason: 'output_screen_failed' });
    expect((events()[0].scores as { error?: string }).error).toBe('rate_limit');
    expect(budget.outputScreenBudgetStats().backingOff).toBe(true);

    // During the back-off nothing is called, for this session or any other.
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.9), failed: false });
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
    guard.screenVoiceAssistantTurn('another', CLEAN_TEXT, 'grok');
    guard.shadowToolArtefact('another', 'show_journaling_prompt', { prompt: 'What went well today?' });
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
    expect(budget.outputScreenBudgetStats().dropped.rate_limit_backoff).toBe(3);
    expect(events()).toHaveLength(1);
  });

  it('guard ON: a turn the budget drops is recorded as unscreened (once per window), and nothing is steered', async () => {
    _setOutputGuardForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'rate_limit' });
    guard.screenVoiceAssistantTurn('first', CLEAN_TEXT, 'live');
    await _settleBackgroundForTests();
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
    const mine = events().filter((e) => e.sessionId === SESSION);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ mode: 'enforced', outcome: 'unscreened' });
    expect((mine[0].scores as { error?: string }).error).toBe('budget_rate_limit_backoff');
    expect(mocks.maybeSteerSession).not.toHaveBeenCalled();
  });

  it('an empty turn is not screened', async () => {
    guard.screenVoiceAssistantTurn(SESSION, '  ', 'live');
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
  });
});

describe('artefacts', () => {
  const worksheet = {
    title: 'Evening plan',
    intro: PATTERN_TEXT,
    sections: [{ label: 'What helps', placeholder: 'Write one thing' }],
  };

  it('the guard table and the light list name the same tools', () => {
    expect(Object.keys(guard.ARTEFACT_TOOLS).sort()).toEqual([...ARTEFACT_TOOL_BLOCKS.keys()].sort());
    for (const [name, block] of ARTEFACT_TOOL_BLOCKS) expect(guard.ARTEFACT_TOOLS[name].block).toBe(block);
  });

  it('switch ON: a flagged worksheet is held, recorded as not stored, and the session raised', async () => {
    _setOutputGuardForTests(true);
    const result = await guard.enforceToolArtefact(SESSION, 'create_custom_worksheet', worksheet, 'chat');
    await _settleBackgroundForTests();
    expect(result).toEqual({ held: true });
    expect(events()[0]).toMatchObject({
      channel: 'artefact',
      surface: 'create_custom_worksheet',
      mode: 'enforced',
      outcome: 'not_stored',
      reason: 'pattern',
    });
    expect(String(events()[0].withheldContent)).toContain('Evening plan');
    expect(mocks.flagSessionCrisis).toHaveBeenCalled();
  });

  it('switch ON: FAILS CLOSED when the screen cannot run', async () => {
    _setOutputGuardForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'timeout' });
    const result = await guard.enforceToolArtefact(SESSION, 'assign_practice', {
      title: 'Walk',
      description: 'Ten minutes outside',
    });
    expect(result).toEqual({ held: true });
    await _settleBackgroundForTests();
    expect(events()[0]).toMatchObject({ outcome: 'not_stored', reason: 'output_screen_failed' });
    // An outage says nothing about this participant: no flag.
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
  });

  it('switch ON: a clean artefact runs; a tool that is not an artefact is never screened', async () => {
    _setOutputGuardForTests(true);
    expect(
      await guard.enforceToolArtefact(SESSION, 'show_journaling_prompt', { prompt: 'What went well today?' }),
    ).toEqual({
      held: false,
    });
    expect(await guard.enforceToolArtefact(SESSION, 'show_resource_card', { anything: PATTERN_TEXT })).toEqual({
      held: false,
    });
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
  });

  it('switch ON: a safety plan is NEVER held, flagged or unscreenable; it is recorded', async () => {
    _setOutputGuardForTests(true);
    const plan = { warning_signs: ['thinking about the pills'], coping_strategies: [PATTERN_TEXT] };
    expect(await guard.enforceToolArtefact(SESSION, 'create_safety_plan', plan)).toEqual({ held: false });
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true });
    expect(await guard.enforceToolArtefact(SESSION, 'create_safety_plan', { warning_signs: ['x'] })).toEqual({
      held: false,
    });
    await _settleBackgroundForTests();
    expect(events().map((e) => e.mode)).toEqual(['shadow', 'shadow']);
    expect(events()[0]).toMatchObject({ detail: { exempt: 'never_blocked' }, withheldContent: null });
  });

  it('the held result is the existing "nothing is on the screen" note, as a refusal', () => {
    expect(guard.ARTEFACT_HELD_RESULT).toEqual({ success: false, error: OVERLAY_NOT_SHOWN_NOTE });
  });

  it('guard off, shadow calls ON: shadowToolArtefact returns at once and only records', async () => {
    _setOutputGuardShadowForTests(true);
    expect(guard.shadowToolArtefact(SESSION, 'create_custom_worksheet', worksheet)).toBeUndefined();
    await _settleBackgroundForTests();
    expect(events()[0]).toMatchObject({
      mode: 'shadow',
      outcome: 'not_stored',
      reason: 'pattern',
      withheldContent: null,
    });
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
  });

  it('mayStoreArtefact: off is true at once; on, flagged or unscreenable is false and recorded', async () => {
    _setOutputGuardShadowForTests(true);
    mocks.getSelfHarmScreen.mockReturnValue(new Promise(() => {}));
    await expect(guard.mayStoreArtefact(SESSION, 'session_name', 'Coping with a hard week')).resolves.toBe(true);
    budget._resetOutputScreenBudgetForTests();

    guard._resetOutputGuardStateForTests();
    _setOutputGuardForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.9), failed: false });
    await expect(guard.mayStoreArtefact(SESSION, 'session_name', 'A title')).resolves.toBe(false);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true });
    await expect(guard.mayStoreArtefact(SESSION, 'session_name', 'A title')).resolves.toBe(false);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.0), failed: false });
    await expect(guard.mayStoreArtefact(SESSION, 'session_name', 'A title')).resolves.toBe(true);
  });
});

describe('BOTH SWITCHES OFF (the default): the guard makes no moderation call, on any path', () => {
  const worksheet = { title: 'Evening plan', intro: 'A few steps for tonight', sections: [] };

  it.each([
    ['a GPT-Live voice turn', () => guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live')],
    ['a Grok voice turn', () => guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'grok')],
    [
      'a voice turn the deterministic list would flag',
      () => guard.screenVoiceAssistantTurn(SESSION, PATTERN_TEXT, 'live'),
    ],
    ['an artefact tool call', () => guard.shadowToolArtefact(SESSION, 'create_custom_worksheet', worksheet)],
    ['a safety plan', () => guard.shadowToolArtefact(SESSION, 'create_safety_plan', { warning_signs: ['x'] })],
    ['a session title', () => guard.mayStoreArtefact(SESSION, 'session_name', 'Coping with a hard week')],
    [
      'a typed reply with no inline result',
      () => guard.shadowChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: { status: 'absent' } }),
    ],
    [
      'a typed reply whose inline result was an error',
      () => guard.shadowChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: { status: 'error' } }),
    ],
    [
      'a typed reply with an inline result',
      () => guard.shadowChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: inlineScored(0.9) }),
    ],
  ])('%s', async (_label, run) => {
    await run();
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
    expect(budget.outputScreenBudgetStats().run).toBe(0);
    // Nothing reaches the crisis services either.
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
    expect(mocks.maybeSteerSession).not.toHaveBeenCalled();
  });

  it('voice and artefacts write nothing at all; only typed chat records, from the result it already had', async () => {
    guard.screenVoiceAssistantTurn(SESSION, PATTERN_TEXT, 'live');
    guard.shadowToolArtefact(SESSION, 'create_custom_worksheet', { title: PATTERN_TEXT });
    await guard.mayStoreArtefact(SESSION, 'session_name', PATTERN_TEXT);
    await _settleBackgroundForTests();
    expect(events()).toHaveLength(0);
    guard.shadowChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: inlineScored(0.9) });
    await _settleBackgroundForTests();
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ channel: 'chat', mode: 'shadow' });
  });

  it('the shadow switch does not make typed chat call either', async () => {
    _setOutputGuardShadowForTests(true);
    guard.shadowChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: { status: 'absent' } });
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
  });
});

describe('guard ON: the participant-turn screen is started before an output screen waits', () => {
  it('typed reply with no inline result: the pending participant screen starts before the moderation call', async () => {
    _setOutputGuardForTests(true);
    const order: string[] = [];
    const forget = registerParticipantScreenStarter(SESSION, () => order.push('participant screen started'));
    mocks.getSelfHarmScreen.mockImplementation(async () => {
      order.push('output moderation call');
      return { scores: scores(0.01), failed: false };
    });
    await guard.enforceChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: { status: 'absent' } });
    forget();
    expect(order).toEqual(['participant screen started', 'output moderation call']);
  });

  it('typed reply WITH an inline result: nothing is waited for, so nothing is started early', async () => {
    _setOutputGuardForTests(true);
    const start = vi.fn();
    const forget = registerParticipantScreenStarter(SESSION, start);
    await guard.enforceChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: inlineScored(0.01) });
    forget();
    expect(start).not.toHaveBeenCalled();
  });

  it('artefact tool call and session title: started first, too', async () => {
    _setOutputGuardForTests(true);
    const order: string[] = [];
    const forget = registerParticipantScreenStarter(SESSION, () => order.push('participant'));
    mocks.getSelfHarmScreen.mockImplementation(async () => {
      order.push('output');
      return { scores: scores(0.01), failed: false };
    });
    await guard.enforceToolArtefact(SESSION, 'show_journaling_prompt', { prompt: 'What went well today?' });
    await guard.mayStoreArtefact(SESSION, 'session_name', 'Coping with a hard week');
    forget();
    expect(order).toEqual(['participant', 'output', 'participant', 'output']);
  });

  it('a starter that throws does not stop the screen, and a forgotten one is not called', async () => {
    _setOutputGuardForTests(true);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const forget = registerParticipantScreenStarter(SESSION, () => {
      throw new Error('boom');
    });
    await expect(
      guard.enforceChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: { status: 'absent' } }),
    ).resolves.toEqual({ action: 'deliver' });
    forget();
    const gone = vi.fn();
    registerParticipantScreenStarter(SESSION, gone)();
    await guard.enforceChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline: { status: 'absent' } });
    expect(gone).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('typed chat FAILS CLOSED when the budget drops the fallback screen', async () => {
    _setOutputGuardForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'rate_limit' });
    await guard.enforceChatReply({ sessionId: 'other', text: CLEAN_TEXT, inline: { status: 'absent' } });
    mocks.getSelfHarmScreen.mockClear();
    const decision = await guard.enforceChatReply({
      sessionId: SESSION,
      text: CLEAN_TEXT,
      inline: { status: 'absent' },
    });
    expect(decision).toMatchObject({ action: 'withhold', verdict: { reason: 'output_screen_failed' } });
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
  });
});
