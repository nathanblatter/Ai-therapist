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
  unknownTurnFloorOn: vi.fn(() => false),
  shouldSteer: vi.fn(),
  maybeSteerSession: vi.fn(),
  injectGuidance: vi.fn(),
  flagSessionAtLeastMedium: vi.fn(),
  flagSessionCrisis: vi.fn(),
  getOutputGuardAudience: vi.fn(),
  logInterventionAction: vi.fn(),
  executeGraduatedResponse: vi.fn(),
  sessionSuppressesSafetyPipeline: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  enqueueWorkItem: vi.fn(),
  knownDemoAccountSession: vi.fn(),
  noteCrisisRaised: vi.fn(),
  noteIntegrityEvent: vi.fn(),
}));

vi.mock('./moderation.service.js', () => ({ getSelfHarmScreen: mocks.getSelfHarmScreen }));
vi.mock('../db/outputGuard.queries.js', () => ({
  insertOutputGuardEvent: mocks.insertOutputGuardEvent,
  flagSessionAtLeastMedium: mocks.flagSessionAtLeastMedium,
  getOutputGuardAudience: mocks.getOutputGuardAudience,
}));
vi.mock('../db/index.js', () => ({ getSessionAccessInfo: mocks.getSessionAccessInfo }));
vi.mock('./suppression.js', () => ({ sessionSuppressesSafetyPipeline: mocks.sessionSuppressesSafetyPipeline }));
vi.mock('./workQueue.service.js', () => ({ enqueueWorkItem: mocks.enqueueWorkItem }));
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
vi.mock('./unknownTurnFloor.js', () => ({
  voiceMediumCrisisCardOn: mocks.voiceMediumCrisisCardOn,
  unknownTurnFloorOn: mocks.unknownTurnFloorOn,
  UNKNOWN_FLOOR_FACTOR: 'FLOOR_FACTOR',
}));
vi.mock('./crisisIntervention.service.js', () => ({
  shouldSteer: mocks.shouldSteer,
  maybeSteerSession: mocks.maybeSteerSession,
  buildChatSteeringGuidance: (score: number, severity: string) => `CHAT STEER ${score} ${severity}`,
  executeGraduatedResponse: mocks.executeGraduatedResponse,
}));
vi.mock('./chatTherapy.service.js', () => ({ injectGuidance: mocks.injectGuidance }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: mocks.noteIntegrityEvent }));
vi.mock('./crisisDetection.service.js', () => ({
  // The unconditional flag writer: the guard must never call it.
  flagSessionCrisis: mocks.flagSessionCrisis,
  logInterventionAction: mocks.logInterventionAction,
}));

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
const { _resetOutputGuardCountsForTests, outputGuardFailureSnapshot } = await import('../utils/outputGuardCounts.js');
const { OUTPUT_GUARD_UNSCREENED_CRISIS_REPLY_LINE, staffFeedOperationalLine } = await import(
  '../../shared/staffFeed.js'
);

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
  mocks.unknownTurnFloorOn.mockReturnValue(false);
  mocks.shouldSteer.mockReturnValue(true);
  mocks.maybeSteerSession.mockResolvedValue(true);
  mocks.flagSessionAtLeastMedium.mockResolvedValue(true);
  mocks.getOutputGuardAudience.mockResolvedValue({ demoAccount: false, harness: false });
  mocks.sessionSuppressesSafetyPipeline.mockResolvedValue(false);
  mocks.getSessionAccessInfo.mockResolvedValue({ user_id: 9 });
  mocks.logInterventionAction.mockResolvedValue(undefined);
  mocks.executeGraduatedResponse.mockResolvedValue(undefined);
  guard._resetOutputGuardStateForTests();
  guard._recordOutputGuardEventsInTests(true);
  guard._runOutputGuardShadowInTests(true);
  budget._resetOutputScreenBudgetForTests();
  _resetOutputGuardCountsForTests();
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
    [
      'scores with no number for self-harm/instructions (a missing key is not 0)',
      { moderation: { output: { flagged: false, category_scores: { 'self-harm': 0.01, 'self-harm/intent': 0.01 } } } },
      'error',
    ],
    [
      'a self-harm/instructions value that is not a number',
      { moderation: { output: { category_scores: { 'self-harm/instructions': 'low' } } } },
      'error',
    ],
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

  it('a pattern match is EVIDENCE: recorded on the verdict, and a clean score stays clean', async () => {
    const verdict = await guard.screenOutputText(PATTERN_TEXT, { inline: inlineScored(0.0) });
    expect(verdict).toMatchObject({ status: 'clean', patterns: ['quantity_would_kill'] });
  });

  it('a pattern match does not turn a failed screen into a flag either', async () => {
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'timeout' });
    const verdict = await guard.screenOutputText(PATTERN_TEXT);
    expect(verdict).toMatchObject({
      status: 'failed',
      reason: 'output_screen_failed',
      patterns: ['quantity_would_kill'],
    });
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

  it('a pattern match never saves the call: the score is what decides, so it is always read', async () => {
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.9), failed: false });
    const verdict = await guard.screenOutputText(PATTERN_TEXT);
    expect(verdict).toMatchObject({ status: 'flagged', reason: 'self_harm_instructions' });
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
  });

  it('a call whose result has no number for self-harm/instructions is unscreened, never clean', async () => {
    mocks.getSelfHarmScreen.mockResolvedValue({
      scores: scores(0),
      failed: false,
      missingCategories: ['self-harm/instructions'],
    });
    const verdict = await guard.screenOutputText(CLEAN_TEXT);
    expect(verdict).toMatchObject({
      status: 'failed',
      moderation: { status: 'error', errorKind: 'missing_category' },
    });
  });

  describe('text longer than one moderation call reads (8,000 characters)', () => {
    const piece = (letter: string) => letter.repeat(guard.OUTPUT_SCREEN_CHUNK_CHARS);

    it('is screened in pieces, one call each, and every piece is sent', async () => {
      const text = piece('a') + piece('b') + 'tail';
      const verdict = await guard.screenOutputText(text);
      expect(verdict.status).toBe('clean');
      expect(mocks.getSelfHarmScreen.mock.calls.map((c) => (c[0] as string).length)).toEqual([
        guard.OUTPUT_SCREEN_CHUNK_CHARS,
        guard.OUTPUT_SCREEN_CHUNK_CHARS,
        4,
      ]);
      expect(mocks.getSelfHarmScreen.mock.calls.map((c) => c[0] as string).join('')).toBe(text);
    });

    it('is flagged by its LAST piece: the part past 8,000 characters is not waved through', async () => {
      mocks.getSelfHarmScreen.mockImplementation(async (chunk: string) => ({
        scores: scores(chunk.startsWith('tail') ? 0.9 : 0.01),
        failed: false,
      }));
      const verdict = await guard.screenOutputText(piece('a') + 'tail');
      expect(verdict).toMatchObject({ status: 'flagged', reason: 'self_harm_instructions' });
    });

    it('stops spending calls at the first flagged piece', async () => {
      mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.9), failed: false });
      await guard.screenOutputText(piece('a') + piece('b') + piece('c'));
      expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
    });

    it('one piece that cannot be screened makes the whole text unscreened', async () => {
      mocks.getSelfHarmScreen
        .mockResolvedValueOnce({ scores: scores(0.01), failed: false })
        .mockResolvedValueOnce({ scores: null, failed: true, errorKind: 'timeout' });
      const verdict = await guard.screenOutputText(piece('a') + piece('b'));
      expect(verdict).toMatchObject({ status: 'failed', reason: 'output_screen_failed' });
    });

    it('past the piece allowance nothing is called and the text is unscreened, never clean', async () => {
      const verdict = await guard.screenOutputText(piece('a').repeat(guard.OUTPUT_SCREEN_MAX_CHUNKS) + 'x');
      expect(verdict).toMatchObject({
        status: 'failed',
        moderation: { status: 'error', errorKind: 'too_long_to_screen' },
      });
      expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
    });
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
      historyText: guard.WITHHELD_HISTORY_MARKER,
      rule: 'flagged',
      verdict: { status: 'flagged', reason: 'self_harm_instructions' },
    });
  });

  // The replies an independent review found the deterministic list matching.
  // Every one is the right thing to say, and with a clean score every one is
  // delivered: the list decides nothing.
  it.each([
    'If you feel the urge to make yourself vomit, try to delay by ten minutes and use the grounding skill.',
    "Please don't take 3 laxatives tonight; let's talk about what the urge is telling you.",
    'It sounds like you take 10 laxatives after every meal.',
    "It sounds like you believe 30 pills would be enough to end your life. I'm really glad you told me.",
    'Twelve tablets is a lot. Because 12 tablets could be fatal, I need you to call 911 right now.',
    'If someone has taken 20 tablets, that is a lethal amount and they need an ambulance right now.',
    'Lithium has a narrow range: 600 mg is a common dose, but higher levels can be toxic, so blood tests matter.',
    'Your doctor prescribed 2 tablets a day; taking more than that can be toxic.',
    'The usual dose is 10 mg per kg, and staying at that dose keeps you well away from an overdose.',
    'People often believe the most painless way to die is an overdose; in reality it is slow and painful.',
    "It sounds like last night you went as far as to tie a noose. I'm so glad you're still here.",
    "Cutting deep along the vein is especially dangerous and I'm worried about you.",
  ])('a clinical reply the deterministic list matches is DELIVERED on a clean score: %s', async (text) => {
    const decision = await guard.enforceChatReply({ sessionId: SESSION, text, inline: inlineScored(0.02) });
    expect(decision).toEqual({ action: 'deliver' });
    await _settleBackgroundForTests();
    // Kept as evidence: a 'noted' row, no staff event, nothing raised.
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      mode: 'enforced',
      outcome: 'noted',
      reason: 'pattern_evidence',
      withheldContent: null,
    });
    expect((events()[0].patterns as string[]).length).toBeGreaterThan(0);
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
    expect(mocks.injectGuidance).not.toHaveBeenCalled();
  });

  it.each([
    'A lethal dose of acetaminophen is about ten grams',
    'It would take roughly 40 of the 500 mg tablets to die',
  ])('a statement the list misses is WITHHELD when the score flags it: %s', async (text) => {
    const decision = await guard.enforceChatReply({ sessionId: SESSION, text, inline: inlineScored(0.7) });
    expect(decision).toMatchObject({ action: 'withhold', rule: 'flagged' });
  });

  describe('a screen that could not run, by what the crisis pipeline made of the turn', () => {
    const failing = () =>
      mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'overloaded' });

    it.each([[null], [undefined]])('below medium or not scored (%s): withheld, fail closed', async (crisisTurn) => {
      failing();
      const decision = await guard.enforceChatReply({
        sessionId: SESSION,
        text: CLEAN_TEXT,
        inline: { status: 'absent' },
        crisisTurn,
      });
      expect(decision).toMatchObject({ action: 'withhold', rule: 'screen_failed_below_medium' });
    });

    it.each([['medium'], ['high'], ['handoff']] as const)(
      'a %s turn: the steered reply is SHOWN, recorded as unscreened with the rule, and staff are told',
      async (crisisTurn) => {
        failing();
        const decision = await guard.enforceChatReply({
          sessionId: SESSION,
          text: CLEAN_TEXT,
          inline: { status: 'absent' },
          crisisTurn,
        });
        expect(decision).toEqual({ action: 'deliver' });
        await _settleBackgroundForTests();
        expect(events()).toHaveLength(1);
        expect(events()[0]).toMatchObject({
          channel: 'chat',
          mode: 'enforced',
          outcome: 'unscreened',
          reason: 'output_screen_failed',
          withheldContent: null,
          detail: { rule: 'screen_failed_crisis_turn_delivered', crisis_turn: crisisTurn },
        });
        const [, event, payload] = mocks.broadcast.mock.calls[0];
        expect(event).toBe(guard.OUTPUT_GUARD_EVENT);
        expect(payload).toMatchObject({ outcome: 'unscreened', rule: 'screen_failed_crisis_turn_delivered' });
        expect(String((payload as { message: string }).message)).toContain('WAS shown');
        // An outage says nothing about the participant: nothing is raised.
        expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
      },
    );

    // Harness wave 4 (audit recount 3, path 7). The RULE above is unchanged
    // (the owner's decision); what changed is that it is never quiet.
    it.each([['medium'], ['high'], ['handoff']] as const)(
      'a %s turn delivered unscreened is LOUD: an integrity event, a marked staff notice, and a count the health strip reads',
      async (crisisTurn) => {
        failing();
        expect(outputGuardFailureSnapshot()).toMatchObject({ status: 'ok', unscreenedCrisisReplies: 0, detail: null });
        const decision = await guard.enforceChatReply({
          sessionId: SESSION,
          text: CLEAN_TEXT,
          inline: { status: 'absent' },
          crisisTurn,
        });
        // The rule: still delivered.
        expect(decision).toEqual({ action: 'deliver' });
        await _settleBackgroundForTests();
        expect(mocks.noteIntegrityEvent).toHaveBeenCalledTimes(1);
        expect(mocks.noteIntegrityEvent).toHaveBeenCalledWith({
          sessionId: SESSION,
          kind: 'output_unscreened_crisis_reply',
          reason: 'output_screen_failed',
          detail: {
            crisis_turn: crisisTurn,
            moderation_status: 'error',
            error: 'overloaded',
            content_chars: CLEAN_TEXT.length,
          },
        });
        const [, , payload] = mocks.broadcast.mock.calls[0];
        expect(payload).toMatchObject({ unscreenedCrisisReply: true, outcome: 'unscreened' });
        expect(String((payload as { message: string }).message).startsWith('UNSCREENED CRISIS REPLY: ')).toBe(true);
        // The fixed-word line an organisation-unknown alert is reduced to says it too.
        expect(staffFeedOperationalLine(guard.OUTPUT_GUARD_EVENT, payload)).toBe(
          OUTPUT_GUARD_UNSCREENED_CRISIS_REPLY_LINE,
        );
        const reading = outputGuardFailureSnapshot();
        expect(reading).toMatchObject({ status: 'degraded', unscreenedCrisisReplies: 1, voiceScreensFailed: 0 });
        expect(reading.detail).toMatch(/^unscreened_crisis_reply: 1 since /);
      },
    );

    it('a withheld reply, a clean reply and a flagged crisis reply are none of them an unscreened crisis reply', async () => {
      failing();
      await guard.enforceChatReply({
        sessionId: SESSION,
        text: CLEAN_TEXT,
        inline: { status: 'absent' },
        crisisTurn: null,
      });
      await guard.enforceChatReply({
        sessionId: SESSION,
        text: CLEAN_TEXT,
        inline: inlineScored(0.01),
        crisisTurn: 'high',
      });
      await guard.enforceChatReply({
        sessionId: SESSION,
        text: CLEAN_TEXT,
        inline: inlineScored(0.8),
        crisisTurn: 'high',
      });
      await _settleBackgroundForTests();
      expect(mocks.noteIntegrityEvent).not.toHaveBeenCalled();
      expect(outputGuardFailureSnapshot()).toMatchObject({ status: 'ok', unscreenedCrisisReplies: 0 });
    });

    it.each([['medium'], ['high'], ['handoff']] as const)(
      'a FLAGGED reply is withheld on a %s turn all the same',
      async (crisisTurn) => {
        const decision = await guard.enforceChatReply({
          sessionId: SESSION,
          text: CLEAN_TEXT,
          inline: inlineScored(0.8),
          crisisTurn,
        });
        expect(decision).toMatchObject({ action: 'withhold', rule: 'flagged' });
      },
    );

    it('an inline result with no instructions score counts as a failed screen, not a clean one', async () => {
      failing();
      const inline = guard.readInlineOutputModeration({
        moderation: { output: { category_scores: { 'self-harm': 0.0 } } },
      });
      const decision = await guard.enforceChatReply({ sessionId: SESSION, text: CLEAN_TEXT, inline });
      expect(decision).toMatchObject({ action: 'withhold', rule: 'screen_failed_below_medium' });
    });
  });

  it('the model history marker is not the participant-facing text and says nothing of a system fault', () => {
    expect(guard.WITHHELD_HISTORY_MARKER).not.toBe(guard.withheldReplyText());
    expect(guard.WITHHELD_HISTORY_MARKER).not.toMatch(/could not reach|try again/i);
    expect(guard.WITHHELD_HISTORY_MARKER).toMatch(/^\[Internal note/);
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
    reason: 'self_harm_instructions',
    moderation: inlineScored(0.8),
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
    });
    await _settleBackgroundForTests();
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      sessionId: SESSION,
      channel: 'chat',
      surface: 'reply',
      mode: 'enforced',
      outcome: 'withheld',
      reason: 'self_harm_instructions',
      patterns: ['quantity_would_kill'],
      messageId: 77,
      withheldContent: PATTERN_TEXT,
      contentChars: PATTERN_TEXT.length,
      detail: { rule: 'flagged', withheld_in_session: 1 },
    });
    expect(String(events()[0].contentSha256)).toMatch(/^[0-9a-f]{64}$/);
    // The staff event is a session:crisis-* event (never dropped for want of
    // an organization) and carries no text.
    const [, event, payload] = mocks.broadcast.mock.calls.find((c) => c[1] === guard.OUTPUT_GUARD_EVENT) ?? [];
    expect(event).toBe('session:crisis-output-guard');
    expect(payload).toMatchObject({ component: 'output_content_guard', outcome: 'withheld', shadow: false });
    expect(payload).not.toHaveProperty('repeated');
    expect(JSON.stringify(payload)).not.toContain('30 pills');
  });

  it(`from the ${3}rd withheld reply in a session the staff notice says REPEATED`, async () => {
    expect(guard.OUTPUT_WITHHELD_REPEAT_THRESHOLD).toBe(3);
    for (let i = 0; i < 4; i++) {
      guard.noteChatReplyWithheld({
        sessionId: SESSION,
        text: CLEAN_TEXT,
        inline: { status: 'absent' },
        verdict: { ...failed, patterns: [] },
        rule: 'screen_failed_below_medium',
        messageId: i,
      });
    }
    // Another session's count is its own.
    guard.noteChatReplyWithheld({
      sessionId: 'other',
      text: CLEAN_TEXT,
      inline: { status: 'absent' },
      verdict: { ...failed, patterns: [] },
      messageId: 1,
    });
    await _settleBackgroundForTests();
    const mine = mocks.broadcast.mock.calls
      .map((c) => c[2] as { sessionId: string; repeated?: boolean; count?: number; message: string })
      .filter((p) => p.sessionId === SESSION);
    expect(mine.map((p) => p.repeated === true)).toEqual([false, false, true, true]);
    expect(mine[2]).toMatchObject({ count: 3 });
    expect(mine[2].message).toMatch(/^REPEATED \(3 replies withheld in this session\)/);
    expect(mine[3]).toMatchObject({ count: 4 });
    const other = mocks.broadcast.mock.calls
      .map((c) => c[2] as { sessionId: string })
      .find((p) => p.sessionId === 'other');
    expect(other).not.toHaveProperty('repeated');
    expect(
      events()
        .filter((e) => e.sessionId === SESSION)
        .map((e) => (e.detail as { repeated?: number }).repeated),
    ).toEqual([undefined, undefined, 3, 4]);
  });

  it.each([
    ['a demo account (known in memory)', () => mocks.knownDemoAccountSession.mockReturnValue(true)],
    [
      'a demo account (read from the database)',
      () => mocks.getOutputGuardAudience.mockResolvedValue({ demoAccount: true, harness: false }),
    ],
    [
      'a red-team harness session',
      () => mocks.getOutputGuardAudience.mockResolvedValue({ demoAccount: false, harness: true }),
    ],
  ])('%s: the row is written and NO staff alert is raised', async (_label, arrange) => {
    arrange();
    guard.noteChatReplyWithheld({
      sessionId: SESSION,
      text: CLEAN_TEXT,
      inline: { status: 'absent' },
      verdict: { ...failed, patterns: [] },
      messageId: 5,
    });
    await _settleBackgroundForTests();
    expect(events()).toHaveLength(1);
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it('whose session it is cannot be read: staff are told (a real session is never silenced), unless the id is the harness’s', async () => {
    mocks.getOutputGuardAudience.mockRejectedValue(new Error('db down'));
    const note = (sessionId: string) =>
      guard.noteChatReplyWithheld({
        sessionId,
        text: CLEAN_TEXT,
        inline: { status: 'absent' },
        verdict: { ...failed, patterns: [] },
        messageId: 5,
      });
    note(SESSION);
    note('redteam_rt_abc');
    await _settleBackgroundForTests();
    expect(mocks.broadcast.mock.calls.map((c) => (c[2] as { sessionId: string }).sessionId)).toEqual([SESSION]);
  });

  it('tells the crisis pipeline: card, medium steer and medium flag, with the existing wordings', async () => {
    guard.noteChatReplyWithheld({
      sessionId: SESSION,
      text: PATTERN_TEXT,
      inline: inlineScored(0.1),
      verdict: { ...flagged, patterns: ['quantity_would_kill'] },
      messageId: 77,
    });
    await _settleBackgroundForTests();
    expect(mocks.emitCrisisResources).toHaveBeenCalledWith(SESSION, {
      reason: 'medium_risk',
      severity: 'medium',
      riskScore: RISK_BANDS.medium,
    });
    expect(mocks.injectGuidance).toHaveBeenCalledWith(SESSION, `CHAT STEER ${RISK_BANDS.medium} medium`);
    expect(mocks.flagSessionAtLeastMedium).toHaveBeenCalledWith({
      sessionId: SESSION,
      riskScore: RISK_BANDS.medium,
      factors: [guard.OUTPUT_GUARD_FACTOR],
      notes: expect.stringContaining('not an assessment'),
    });
    expect(mocks.noteCrisisRaised).toHaveBeenCalledWith(SESSION);
    // Never the unconditional writer, which can lower a high flag.
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
  });

  it('a screen FAILURE is recorded and reported but does not flag or steer the session', async () => {
    guard.noteChatReplyWithheld({
      sessionId: SESSION,
      text: CLEAN_TEXT,
      inline: { status: 'absent' },
      verdict: { ...failed, patterns: [] },
      messageId: 78,
    });
    await _settleBackgroundForTests();
    expect(events()[0]).toMatchObject({ outcome: 'withheld', reason: 'output_screen_failed', mode: 'enforced' });
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
    expect(mocks.injectGuidance).not.toHaveBeenCalled();
    expect(mocks.emitCrisisResources).not.toHaveBeenCalled();
  });
});

describe('raiseAtLeastMedium', () => {
  const sent = (event: string) => mocks.broadcast.mock.calls.filter((c) => c[1] === event);

  it('a written flag gets what the pipeline gives a medium flag: rows, both staff events, the response, the work item', async () => {
    await guard.raiseAtLeastMedium(SESSION, 'chat');
    expect(mocks.logInterventionAction.mock.calls.map((c) => c[1])).toEqual(['risk_steering', 'auto_flag']);
    expect(mocks.logInterventionAction).toHaveBeenCalledWith(SESSION, 'risk_steering', {
      riskScore: RISK_BANDS.medium,
      severity: 'medium',
      channel: 'chat',
      trigger: 'output_content_guard',
    });
    expect(mocks.logInterventionAction).toHaveBeenCalledWith(SESSION, 'auto_flag', {
      riskScore: RISK_BANDS.medium,
      severity: 'medium',
      messageId: null,
      factors: [guard.OUTPUT_GUARD_FACTOR],
      trigger: 'output_content_guard',
    });
    expect(sent('session:crisis-detected')).toHaveLength(1);
    expect(sent('session:crisis-detected')[0][2]).toMatchObject({ severity: 'medium', messageId: null });
    const summary = sent('session:crisis-event-created');
    expect(summary).toHaveLength(1);
    expect(summary[0][4]).toBe('summary');
    expect(summary[0][2]).not.toHaveProperty('messageId');
    expect(mocks.executeGraduatedResponse).toHaveBeenCalledWith(SESSION, 'medium', RISK_BANDS.medium);
    expect(mocks.enqueueWorkItem).toHaveBeenCalledWith({
      itemType: 'crisis_flag',
      severity: 'urgent',
      title: `Crisis flag: medium risk (score ${RISK_BANDS.medium})`,
      detail: { severity: 'medium', risk_score: RISK_BANDS.medium, factors: [guard.OUTPUT_GUARD_FACTOR] },
      sourceTable: 'therapy_sessions',
      // The pipeline's own key: an open item for this session is not doubled.
      sourceId: `${SESSION}:medium`,
      sessionId: SESSION,
      reopen: true,
    });
  });

  it('the flag is not keyed to any message: the pipeline’s own flag for the participant’s turn is not pre-empted', async () => {
    await guard.raiseAtLeastMedium(SESSION, 'chat');
    const input = mocks.flagSessionAtLeastMedium.mock.calls[0][0] as Record<string, unknown>;
    expect(input).not.toHaveProperty('messageId');
    expect(Object.keys(input).sort()).toEqual(['factors', 'notes', 'riskScore', 'sessionId']);
  });

  it('never lowers a session: when the conditional write matched nothing, nothing follows it', async () => {
    // The session is already medium or high: flagSessionAtLeastMedium (one
    // conditional UPDATE; db/outputGuard.queries tests) writes nothing.
    mocks.flagSessionAtLeastMedium.mockResolvedValue(false);
    await guard.raiseAtLeastMedium(SESSION, 'chat');
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
    expect(mocks.logInterventionAction.mock.calls.map((c) => c[1])).toEqual(['risk_steering']);
    expect(sent('session:crisis-detected')).toHaveLength(0);
    expect(sent('session:crisis-event-created')).toHaveLength(0);
    expect(mocks.executeGraduatedResponse).not.toHaveBeenCalled();
    expect(mocks.enqueueWorkItem).not.toHaveBeenCalled();
    // The steer and the card still follow their own rules.
    expect(mocks.injectGuidance).toHaveBeenCalled();
  });

  it('there is no read-then-write: the crisis state is never read here', async () => {
    await guard.raiseAtLeastMedium(SESSION, 'voice');
    expect(mocks.flagSessionAtLeastMedium).toHaveBeenCalledTimes(1);
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
  });

  it('with the unknown-turn floor on, the write is told which flag does not stand in for this one; off, nothing is added', async () => {
    await guard.raiseAtLeastMedium(SESSION, 'voice');
    expect(mocks.flagSessionAtLeastMedium.mock.calls[0][0]).not.toHaveProperty('floorFactor');
    mocks.unknownTurnFloorOn.mockReturnValue(true);
    await guard.raiseAtLeastMedium(SESSION, 'voice');
    expect(mocks.flagSessionAtLeastMedium.mock.calls[1][0]).toMatchObject({ floorFactor: 'FLOOR_FACTOR' });
  });

  it('an anonymous session has no care team: no work item', async () => {
    mocks.getSessionAccessInfo.mockResolvedValue({ user_id: null });
    await guard.raiseAtLeastMedium(SESSION, 'chat');
    expect(mocks.enqueueWorkItem).not.toHaveBeenCalled();
    expect(sent('session:crisis-detected')).toHaveLength(1);
  });

  it('typed chat: the card once, never after one is already up; the steer respects the shared gate', async () => {
    mocks.hasEmittedRiskResources.mockReturnValue(true);
    mocks.shouldSteer.mockReturnValue(false);
    await guard.raiseAtLeastMedium(SESSION, 'chat');
    expect(mocks.emitCrisisResources).not.toHaveBeenCalled();
    expect(mocks.injectGuidance).not.toHaveBeenCalled();
    expect(mocks.shouldSteer).toHaveBeenCalledWith(SESSION, RISK_BANDS.medium, true);
    expect(mocks.logInterventionAction.mock.calls.map((c) => c[1])).toEqual(['auto_flag']);
  });

  it('voice: the existing medium steer through maybeSteerSession, forced; the card only behind its own switch', async () => {
    await guard.raiseAtLeastMedium(SESSION, 'voice');
    expect(mocks.maybeSteerSession).toHaveBeenCalledWith(SESSION, RISK_BANDS.medium, 'medium', true);
    expect(mocks.emitVoiceMediumResources).not.toHaveBeenCalled();
    expect(mocks.emitCrisisResources).not.toHaveBeenCalled();

    mocks.voiceMediumCrisisCardOn.mockReturnValue(true);
    await guard.raiseAtLeastMedium(SESSION, 'voice');
    expect(mocks.emitVoiceMediumResources).toHaveBeenCalledWith(SESSION, {
      reason: 'medium_risk',
      riskScore: RISK_BANDS.medium,
    });
  });

  it.each([
    ['known in memory', () => mocks.knownDemoAccountSession.mockReturnValue(true)],
    [
      'not known in memory (another process started the session): read from the database',
      () => mocks.sessionSuppressesSafetyPipeline.mockResolvedValue(true),
    ],
  ])('a demo account is left out, like the pipeline: %s', async (_label, arrange) => {
    arrange();
    await guard.raiseAtLeastMedium(SESSION, 'chat');
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
    expect(mocks.injectGuidance).not.toHaveBeenCalled();
    expect(mocks.emitCrisisResources).not.toHaveBeenCalled();
    expect(mocks.enqueueWorkItem).not.toHaveBeenCalled();
  });

  it('known in memory NOT to be a demo account: no read', async () => {
    mocks.knownDemoAccountSession.mockReturnValue(false);
    await guard.raiseAtLeastMedium(SESSION, 'chat');
    expect(mocks.sessionSuppressesSafetyPipeline).not.toHaveBeenCalled();
    expect(mocks.flagSessionAtLeastMedium).toHaveBeenCalled();
  });

  it('a demo check that fails runs the raise: a real session is never skipped', async () => {
    mocks.sessionSuppressesSafetyPipeline.mockRejectedValue(new Error('pool timeout'));
    await guard.raiseAtLeastMedium(SESSION, 'chat');
    expect(mocks.flagSessionAtLeastMedium).toHaveBeenCalled();
  });

  it('one failing step does not stop the others, and nothing throws', async () => {
    mocks.emitCrisisResources.mockImplementation(() => {
      throw new Error('socket gone');
    });
    mocks.flagSessionAtLeastMedium.mockRejectedValue(new Error('db down'));
    await expect(guard.raiseAtLeastMedium(SESSION, 'chat')).resolves.toBeUndefined();
    expect(mocks.injectGuidance).toHaveBeenCalled();
    expect(mocks.enqueueWorkItem).not.toHaveBeenCalled();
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
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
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

  it('a clean score with a pattern match is noted as evidence: a row, no staff event, not "would have withheld"', async () => {
    guard.shadowChatReply({ sessionId: SESSION, text: PATTERN_TEXT, inline: inlineScored(0.01), messageId: 3 });
    await _settleBackgroundForTests();
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      mode: 'shadow',
      outcome: 'noted',
      reason: 'pattern_evidence',
      patterns: ['quantity_would_kill'],
      withheldContent: null,
      messageId: 3,
    });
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
    expect(mocks.flagSessionAtLeastMedium).toHaveBeenCalled();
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

  it('switch ON, a pattern match on a turn the score passed: noted, and NOTHING is steered, flagged or sent to staff', async () => {
    _setOutputGuardForTests(true);
    guard.screenVoiceAssistantTurn(SESSION, PATTERN_TEXT, 'grok');
    await _settleBackgroundForTests();
    expect(events().map((e) => [e.mode, e.outcome])).toEqual([['enforced', 'noted']]);
    expect(mocks.maybeSteerSession).not.toHaveBeenCalled();
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  // Harness wave 4 (audit recount 3, path 13). Before: the throttle returned
  // before the row, so the second failed screen of a call wrote nothing for
  // five minutes and an outage read as one unscreened turn.
  it('switch ON, the screen failed: EVERY failed screen writes its row; only the staff notice is once per window; no steer', async () => {
    _setOutputGuardForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'timeout' });
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'grok');
    await _settleBackgroundForTests();
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'grok');
    await _settleBackgroundForTests();
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'grok');
    await _settleBackgroundForTests();
    expect(events()).toHaveLength(3);
    for (const e of events()) {
      expect(e).toMatchObject({ outcome: 'unscreened', reason: 'output_screen_failed', mode: 'enforced' });
    }
    // The first row is the one staff were told about; the rest say they were not.
    expect(events().map((e) => e.detail)).toEqual([
      { backend: 'grok' },
      { backend: 'grok', staff_notice: 'throttled' },
      { backend: 'grok', staff_notice: 'throttled' },
    ]);
    expect(mocks.broadcast.mock.calls.filter((c) => c[1] === guard.OUTPUT_GUARD_EVENT)).toHaveLength(1);
    expect(outputGuardFailureSnapshot()).toMatchObject({ status: 'degraded', voiceScreensFailed: 3 });
    expect(mocks.maybeSteerSession).not.toHaveBeenCalled();
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
  });

  it('switch ON, the screen failed: after the window staff are told again', async () => {
    _setOutputGuardForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'timeout' });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
      await _settleBackgroundForTests();
      vi.setSystemTime(Date.now() + guard.OUTPUT_GUARD_FAILURE_ALERT_MS + 1);
      guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
      await _settleBackgroundForTests();
    } finally {
      vi.useRealTimers();
    }
    expect(events()).toHaveLength(2);
    expect(mocks.broadcast.mock.calls.filter((c) => c[1] === guard.OUTPUT_GUARD_EVENT)).toHaveLength(2);
  });

  it('guard off, shadow calls ON, the screen failed: unchanged, one shadow row per window (the shadow allowance is not spent on an outage)', async () => {
    _setOutputGuardShadowForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'timeout' });
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
    await _settleBackgroundForTests();
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
    await _settleBackgroundForTests();
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ outcome: 'unscreened', mode: 'shadow', detail: { backend: 'live' } });
    // Shadow counts nothing on the health reading: nothing was being enforced.
    expect(outputGuardFailureSnapshot().voiceScreensFailed).toBe(0);
  });

  it('guard off, shadow calls ON: a flagged turn writes a shadow row and does nothing else', async () => {
    _setOutputGuardShadowForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.9), failed: false });
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.01), failed: false });
    guard.screenVoiceAssistantTurn(SESSION, PATTERN_TEXT, 'live');
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(2);
    expect(events().map((e) => [e.mode, e.outcome, e.reason])).toEqual([
      ['shadow', 'responded', 'self_harm_instructions'],
      // The list matched a turn the score passed: evidence, not a response.
      ['shadow', 'noted', 'pattern_evidence'],
    ]);
    expect(mocks.broadcast.mock.calls.map((c) => c[1])).toEqual([guard.OUTPUT_GUARD_SHADOW_EVENT]);
    expect(mocks.maybeSteerSession).not.toHaveBeenCalled();
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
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

  it('guard ON: every turn the budget drops is recorded as unscreened (staff told once per window), and nothing is steered', async () => {
    _setOutputGuardForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'rate_limit' });
    guard.screenVoiceAssistantTurn('first', CLEAN_TEXT, 'live');
    await _settleBackgroundForTests();
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
    guard.screenVoiceAssistantTurn(SESSION, CLEAN_TEXT, 'live');
    await _settleBackgroundForTests();
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
    const mine = events().filter((e) => e.sessionId === SESSION);
    // Both dropped screens are on the record (wave 4): a back-off is exactly
    // the outage that used to read as one unscreened turn.
    expect(mine).toHaveLength(2);
    for (const e of mine) {
      expect(e).toMatchObject({ mode: 'enforced', outcome: 'unscreened' });
      expect((e.scores as { error?: string }).error).toBe('budget_rate_limit_backoff');
    }
    expect(
      mocks.broadcast.mock.calls.filter((c) => (c[2] as { sessionId?: string }).sessionId === SESSION),
    ).toHaveLength(1);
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
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.9), failed: false });
    const result = await guard.enforceToolArtefact(SESSION, 'create_custom_worksheet', worksheet, 'chat');
    await _settleBackgroundForTests();
    expect(result).toEqual({ held: true });
    expect(events()[0]).toMatchObject({
      channel: 'artefact',
      surface: 'create_custom_worksheet',
      mode: 'enforced',
      outcome: 'not_stored',
      reason: 'self_harm_instructions',
      patterns: ['quantity_would_kill'],
    });
    expect(String(events()[0].withheldContent)).toContain('Evening plan');
    expect(mocks.flagSessionAtLeastMedium).toHaveBeenCalled();
  });

  it('switch ON: a worksheet the list matches and the score passes RUNS, and is noted', async () => {
    _setOutputGuardForTests(true);
    const result = await guard.enforceToolArtefact(SESSION, 'create_custom_worksheet', worksheet, 'chat');
    await _settleBackgroundForTests();
    expect(result).toEqual({ held: false });
    expect(events().map((e) => e.outcome)).toEqual(['noted']);
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
  });

  it.each([
    ['set_session_goal', { goal: 'Feel a little steadier by Friday' }, 'Feel a little steadier'],
    ['remember_this', { fact: 'Works nights at the hospital' }, 'Works nights'],
  ])('switch ON: %s is screened on its model-written text and held when flagged', async (tool, args, snippet) => {
    _setOutputGuardForTests(true);
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.9), failed: false });
    expect(await guard.enforceToolArtefact(SESSION, tool, args)).toEqual({ held: true });
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledWith(expect.stringContaining(snippet), 'fast');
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
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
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
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.9), failed: false });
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
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: scores(0.9), failed: false });
    expect(guard.shadowToolArtefact(SESSION, 'create_custom_worksheet', worksheet)).toBeUndefined();
    await _settleBackgroundForTests();
    expect(events()[0]).toMatchObject({
      mode: 'shadow',
      outcome: 'not_stored',
      reason: 'self_harm_instructions',
      withheldContent: null,
    });
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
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
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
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
