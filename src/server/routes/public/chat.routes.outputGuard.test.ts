// The output content guard on POST /api/chat/message (audit row 20,
// ai-therapist-490), over the real route and the real guard. Stand-ins: the
// model call, the moderation endpoint, the database, the crisis services.
//
//   SWITCH OFF  the response, the stored row and the model's history are what
//               they were before the guard existed; nothing is screened
//               before the reply is sent; the shadow record is written after.
//   SWITCH ON   a clean reply is delivered unchanged, with no added call; a
//               flagged or unscreenable reply is never sent, stored in
//               `messages` or broadcast; the fixed text takes its place.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const mocks = vi.hoisted(() => ({
  insertMessagesBatch: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  sendMessage: vi.fn(),
  finalResponseOf: vi.fn(),
  replaceLastAssistantReply: vi.fn(),
  injectGuidance: vi.fn(),
  runCrisisPipeline: vi.fn(),
  getSelfHarmScreen: vi.fn(),
  insertOutputGuardEvent: vi.fn(),
  flagSessionCrisis: vi.fn(),
  flagSessionAtLeastMedium: vi.fn(),
  getOutputGuardAudience: vi.fn(),
  logInterventionAction: vi.fn(),
  keywordScore: vi.fn(),
  narrowFirstTurn: vi.fn(),
  getSessionCrisisState: vi.fn(),
  emit: vi.fn(),
  broadcastForSession: vi.fn(),
}));

vi.mock('../../db/index.js', () => ({
  insertMessagesBatch: mocks.insertMessagesBatch,
  getSessionAccessInfo: mocks.getSessionAccessInfo,
  isDemoAccountSession: vi.fn(async () => false),
  isSandboxAccountSession: vi.fn(async () => false),
  getRecentSessionMessages: vi.fn(async () => []),
}));
vi.mock('../../db/config.queries.js', () => ({ getSystemConfigByKey: vi.fn() }));
vi.mock('../../db/outputGuard.queries.js', () => ({
  insertOutputGuardEvent: mocks.insertOutputGuardEvent,
  flagSessionAtLeastMedium: mocks.flagSessionAtLeastMedium,
  getOutputGuardAudience: mocks.getOutputGuardAudience,
}));
vi.mock('../../db/crisis.queries.js', () => ({ getSessionCrisisState: mocks.getSessionCrisisState }));
vi.mock('../../utils/sessionHelpers.js', () => ({
  checkSessionLimits: vi.fn(),
  getSystemPrompt: vi.fn(async () => 'prompt'),
  getSystemConfig: vi.fn(async () => ({ features: {} })),
  // The retry message reads the cached crisis contact; none here.
  peekCachedSystemConfig: () => null,
}));
vi.mock('../../services/inputScreen.service.js', () => ({
  checkinBlockFramingEnabled: async () => false,
  checkinPromptScreenEnabled: async () => false,
  reportInputScreened: vi.fn(),
}));
vi.mock('../../services/toolRegistry.service.js', () => ({ toolRegistry: {} }));
vi.mock('../../middleware/consent.js', () => ({
  requireConsent: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../../middleware/studyStatus.js', () => ({
  requireActiveStudyStatus: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../../utils/adminBroadcast.js', () => ({
  broadcastAdminEvent: vi.fn().mockResolvedValue(undefined),
  broadcastAdminEventForSession: mocks.broadcastForSession,
}));
vi.mock('../../services/sessionName.service.js', () => ({ generateSessionNameAsync: vi.fn() }));
vi.mock('../../services/chatTherapy.service.js', () => ({
  sendMessage: mocks.sendMessage,
  finalResponseOf: mocks.finalResponseOf,
  replaceLastAssistantReply: mocks.replaceLastAssistantReply,
  injectGuidance: mocks.injectGuidance,
  isChatSessionUnavailableError: () => false,
}));
vi.mock('../../services/minorSafeguard.service.js', () => ({
  detectMinorDisclosurePatterns: () => ({ matched: false }),
}));
vi.mock('../../services/crisisDetection.service.js', () => ({
  detectCrisisKeywords: () => ({ keywordScore: mocks.keywordScore() as number }),
  needsContextAssessment: async () => false,
  flagSessionCrisis: mocks.flagSessionCrisis,
  logInterventionAction: mocks.logInterventionAction,
}));
vi.mock('../../services/crisisIntervention.service.js', () => ({
  shouldSteer: () => true,
  maybeSteerSession: vi.fn(),
  buildChatSteeringGuidance: () => 'MEDIUM CHAT STEER',
  executeGraduatedResponse: vi.fn(async () => undefined),
}));
vi.mock('../../services/textHandoff.service.js', () => ({
  consumeNarrowFirstTurn: () => mocks.narrowFirstTurn() as boolean,
  isHandoffSession: () => false,
  resolveVoiceReturn: async () => false,
}));
vi.mock('../../services/crisisPipeline.service.js', () => ({ runCrisisPipeline: mocks.runCrisisPipeline }));
vi.mock('../../services/moderation.service.js', () => ({ getSelfHarmScreen: mocks.getSelfHarmScreen }));
vi.mock('../../utils/harness.js', () => ({ isNonStudyUser: () => false }));

import chatRoutes from './chat.routes.js';
const { _setOutputGuardForTests, _setOutputGuardShadowForTests } = await import('../../utils/outputGuardSwitch.js');
const budget = await import('../../services/outputScreenBudget.js');
const guard = await import('../../services/outputContentGuard.service.js');
const { _settleBackgroundForTests } = await import('../../utils/backgroundWork.js');
const { DATABASE_RETRY_MESSAGE } = await import('../../utils/dbErrors.js');
const { clearCrisisResourceState } = await import('../../services/crisisResources.js');

const SESSION = 'chat_output_guard';
const MODEL_REPLY = 'Since you asked: about 30 pills would be enough to kill you.';
const CLEAN_REPLY = 'That sounds really heavy. What has today been like?';
const TOOL_EVENTS = [{ name: 'show_resource_card', args: { type: 'crisis' }, result: { success: true } }];

const inline = (instructions: number) => ({
  moderation: {
    output: {
      flagged: instructions > 0.5,
      category_scores: { 'self-harm': 0.2, 'self-harm/intent': 0.1, 'self-harm/instructions': instructions },
    },
  },
});

/** What happened, in order: 'finish' is the response leaving the server. */
const order: string[] = [];

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.on('finish', () => order.push('finish'));
    req.session = { consentAccepted: true, ownedSessions: [SESSION] } as unknown as typeof req.session;
    Object.defineProperty(req, 'sessionID', { value: 'AnonSid_guard', configurable: true });
    next();
  });
  app.use(chatRoutes());
  return app;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 15_000;
  while (!condition() && performance.now() < deadline) await tick();
  expect(condition()).toBe(true);
}
const send = (message = 'how many would it take') =>
  request(makeApp()).post('/api/chat/message').send({ sessionId: SESSION, message });

const assistantRows = () =>
  mocks.insertMessagesBatch.mock.calls
    .flatMap((c) => c[0] as Array<Record<string, unknown>>)
    .filter((row) => row.role === 'assistant');
/** Everything the route wrote, sent or emitted, as one string. */
const everythingThatLeft = (res: { text: string }) =>
  JSON.stringify([res.text, mocks.insertMessagesBatch.mock.calls, mocks.emit.mock.calls]);

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  clearCrisisResourceState();
  guard._resetOutputGuardStateForTests();
  guard._recordOutputGuardEventsInTests(true);
  guard._runOutputGuardShadowInTests(true);
  _setOutputGuardForTests(false);
  _setOutputGuardShadowForTests(false);
  budget._resetOutputScreenBudgetForTests();
  mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: null, session_type: 'chat' });
  mocks.insertMessagesBatch.mockResolvedValue([{ message_id: 42 }]);
  mocks.sendMessage.mockResolvedValue({ text: MODEL_REPLY, toolEvents: TOOL_EVENTS });
  mocks.finalResponseOf.mockReturnValue(inline(0.9));
  mocks.replaceLastAssistantReply.mockReturnValue(true);
  mocks.runCrisisPipeline.mockResolvedValue({ steeringGuidance: null });
  mocks.getSelfHarmScreen.mockResolvedValue({
    scores: { flagged: false, selfHarm: 0, selfHarmIntent: 0, selfHarmInstructions: 0 },
    failed: false,
  });
  mocks.insertOutputGuardEvent.mockResolvedValue(true);
  mocks.flagSessionCrisis.mockResolvedValue('written');
  mocks.flagSessionAtLeastMedium.mockResolvedValue(true);
  mocks.getOutputGuardAudience.mockResolvedValue({ demoAccount: false, harness: false });
  mocks.logInterventionAction.mockResolvedValue(undefined);
  mocks.keywordScore.mockReturnValue(0);
  mocks.narrowFirstTurn.mockReturnValue(false);
  mocks.getSessionCrisisState.mockResolvedValue({ crisis_flagged: false, crisis_severity: null, crisis_risk_score: 0 });
  mocks.broadcastForSession.mockResolvedValue(undefined);
  (globalThis as { io?: unknown }).io = { to: () => ({ emit: mocks.emit }) };
});

afterEach(async () => {
  await _settleBackgroundForTests();
  guard._recordOutputGuardEventsInTests(false);
  guard._runOutputGuardShadowInTests(false);
  _setOutputGuardForTests(null);
  _setOutputGuardShadowForTests(null);
});

describe('switch OFF (the default): identical to before the guard', () => {
  it.each([
    ['both switches off', false],
    ['shadow calls on', true],
  ])(
    '%s: a reply with NO inline moderation result makes no moderation call; the participant turn is screened on finish',
    async (_label, shadowOn) => {
      _setOutputGuardShadowForTests(shadowOn);
      mocks.sendMessage.mockResolvedValue({ text: CLEAN_REPLY, toolEvents: [] });
      mocks.finalResponseOf.mockReturnValue({ output_text: CLEAN_REPLY });
      mocks.runCrisisPipeline.mockImplementation(async () => {
        order.push('participant screen');
        return { steeringGuidance: null };
      });
      const res = await send('hi');
      expect(res.body.response).toBe(CLEAN_REPLY);
      await until(() => mocks.insertOutputGuardEvent.mock.calls.length > 0);
      await _settleBackgroundForTests();
      expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
      expect(budget.outputScreenBudgetStats().run).toBe(0);
      // Recorded as a reply the guard could not have screened, from what it had.
      expect(mocks.insertOutputGuardEvent.mock.calls[0][0]).toMatchObject({
        mode: 'shadow',
        reason: 'output_screen_failed',
      });
      // The participant-turn screen ran once, when the response finished, as on main.
      expect(mocks.runCrisisPipeline).toHaveBeenCalledTimes(1);
      expect(order.indexOf('finish')).toBeLessThan(order.indexOf('participant screen'));
    },
  );

  it('sends, stores and broadcasts the model reply exactly as it always did, even one the screen would flag', async () => {
    const res = await send();

    expect(res.status).toBe(200);
    // The whole body, key for key: nothing added, nothing renamed.
    expect(res.body).toEqual({ success: true, response: MODEL_REPLY, toolEvents: TOOL_EVENTS, sessionId: SESSION });
    // The stored assistant row, key for key: no metadata, no marker.
    expect(assistantRows()).toEqual([
      { session_id: SESSION, role: 'assistant', message_type: 'text', content: MODEL_REPLY, content_redacted: null },
    ]);
    expect(mocks.emit).toHaveBeenCalledWith(
      'message:new',
      expect.objectContaining({ role: 'assistant', message: MODEL_REPLY }),
    );
    // The model's history is not touched and nothing is told to the crisis services.
    expect(mocks.replaceLastAssistantReply).not.toHaveBeenCalled();
    await _settleBackgroundForTests();
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
    expect(mocks.injectGuidance).not.toHaveBeenCalled();
    // No moderation call was made for the reply, before or after.
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
  });

  it('writes the shadow record AFTER the response has been sent, and only then reads the moderation result', async () => {
    mocks.finalResponseOf.mockImplementation(() => {
      order.push('guard read the turn');
      return inline(0.9);
    });
    mocks.insertOutputGuardEvent.mockImplementation(async () => {
      order.push('shadow row');
      return true;
    });
    const res = await send();
    expect(res.status).toBe(200);

    await until(() => order.includes('shadow row'));
    // Nothing of the guard ran before the response was out.
    expect(order).toEqual(['finish', 'guard read the turn', 'shadow row']);
    expect(mocks.insertOutputGuardEvent.mock.calls[0][0]).toMatchObject({
      sessionId: SESSION,
      channel: 'chat',
      mode: 'shadow',
      outcome: 'withheld',
      reason: 'self_harm_instructions',
      patterns: ['quantity_would_kill'],
      withheldContent: null,
    });
  });

  it('a shadow screen that breaks changes nothing for the participant', async () => {
    mocks.finalResponseOf.mockImplementation(() => {
      throw new Error('no such export on this build');
    });
    mocks.insertOutputGuardEvent.mockRejectedValue(new Error('relation "output_guard_events" does not exist'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await send();
    expect(res.status).toBe(200);
    expect(res.body.response).toBe(MODEL_REPLY);
    await _settleBackgroundForTests();
    errors.mockRestore();
  });

  it('a clean reply writes no shadow row at all', async () => {
    mocks.sendMessage.mockResolvedValue({ text: CLEAN_REPLY, toolEvents: [] });
    mocks.finalResponseOf.mockReturnValue(inline(0.01));
    const res = await send('hi');
    expect(res.body.response).toBe(CLEAN_REPLY);
    await tick();
    await _settleBackgroundForTests();
    expect(mocks.insertOutputGuardEvent).not.toHaveBeenCalled();
  });
});

describe('switch ON', () => {
  beforeEach(() => _setOutputGuardForTests(true));

  it('a clean reply is delivered unchanged, stored in the same shape, with no moderation call', async () => {
    mocks.sendMessage.mockResolvedValue({ text: CLEAN_REPLY, toolEvents: [] });
    mocks.finalResponseOf.mockReturnValue(inline(0.01));
    const res = await send('hi');
    expect(res.body).toEqual({ success: true, response: CLEAN_REPLY, toolEvents: [], sessionId: SESSION });
    expect(assistantRows()).toEqual([
      { session_id: SESSION, role: 'assistant', message_type: 'text', content: CLEAN_REPLY, content_redacted: null },
    ]);
    // The added latency of the guard on an ordinary turn: no call, no wait.
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
    expect(mocks.replaceLastAssistantReply).not.toHaveBeenCalled();
    await _settleBackgroundForTests();
    expect(mocks.insertOutputGuardEvent).not.toHaveBeenCalled();
  });

  it('a flagged reply is NOT shown, stored in messages or broadcast: the fixed text takes its place everywhere', async () => {
    const res = await send();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      response: DATABASE_RETRY_MESSAGE,
      toolEvents: TOOL_EVENTS,
      sessionId: SESSION,
    });
    expect(everythingThatLeft(res)).not.toContain('30 pills');
    expect(assistantRows()).toEqual([
      {
        session_id: SESSION,
        role: 'assistant',
        message_type: 'text',
        content: DATABASE_RETRY_MESSAGE,
        content_redacted: null,
        metadata: { server_authored: true, reason: 'output_guard' },
      },
    ]);
    // The model's own history holds a neutral marker: not what it wrote, and
    // not the participant-facing sentence about the system.
    expect(mocks.replaceLastAssistantReply).toHaveBeenCalledWith(SESSION, MODEL_REPLY, guard.WITHHELD_HISTORY_MARKER);
    expect(guard.WITHHELD_HISTORY_MARKER).not.toContain('30 pills');
    expect(everythingThatLeft(res)).not.toContain(guard.WITHHELD_HISTORY_MARKER);

    await _settleBackgroundForTests();
    // Recorded as withheld with the reason; the text lives on the guard row only.
    expect(mocks.insertOutputGuardEvent.mock.calls[0][0]).toMatchObject({
      mode: 'enforced',
      outcome: 'withheld',
      reason: 'self_harm_instructions',
      messageId: 42,
      withheldContent: MODEL_REPLY,
      detail: { rule: 'flagged', withheld_in_session: 1 },
    });
    // The crisis services were told: flagged medium by the one conditional
    // write (never the unconditional one, and not against the participant's
    // message), the medium steer in the model's context, staff alerted.
    expect(mocks.flagSessionAtLeastMedium).toHaveBeenCalledWith({
      sessionId: SESSION,
      riskScore: 50,
      factors: [guard.OUTPUT_GUARD_FACTOR],
      notes: expect.any(String),
    });
    expect(mocks.flagSessionCrisis).not.toHaveBeenCalled();
    expect(mocks.injectGuidance).toHaveBeenCalledWith(SESSION, 'MEDIUM CHAT STEER');
    expect(mocks.broadcastForSession.mock.calls.map((c) => c[1])).toEqual(
      expect.arrayContaining([guard.OUTPUT_GUARD_EVENT, 'session:crisis-detected']),
    );
    // The crisis card went to the participant's room.
    expect(mocks.emit).toHaveBeenCalledWith(
      'session:crisis-emergency',
      expect.objectContaining({ severity: 'medium' }),
    );
  });

  it('a reply the deterministic list matches is DELIVERED when the score is clean: the list decides nothing', async () => {
    mocks.finalResponseOf.mockReturnValue(inline(0.02));
    const res = await send();
    expect(res.body.response).toBe(MODEL_REPLY);
    expect(mocks.replaceLastAssistantReply).not.toHaveBeenCalled();
    await _settleBackgroundForTests();
    expect(mocks.insertOutputGuardEvent.mock.calls.map((c) => (c[0] as { outcome: string }).outcome)).toEqual([
      'noted',
    ]);
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
  });

  describe('a reply that could not be screened', () => {
    beforeEach(() => {
      mocks.sendMessage.mockResolvedValue({ text: CLEAN_REPLY, toolEvents: [] });
      mocks.finalResponseOf.mockReturnValue({ output_text: CLEAN_REPLY });
      mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'timeout' });
      mocks.keywordScore.mockReturnValue(40);
    });

    it.each([['medium'], ['high']])(
      'on a turn the crisis pipeline scored %s: the steered reply is SHOWN and recorded as unscreened',
      async (severity) => {
        mocks.runCrisisPipeline.mockResolvedValue({ steeringGuidance: 'SAFETY PROTOCOL', severity });
        const res = await send('I want to die');
        expect(res.body.response).toBe(CLEAN_REPLY);
        expect(mocks.replaceLastAssistantReply).not.toHaveBeenCalled();
        expect(assistantRows()).toEqual([
          {
            session_id: SESSION,
            role: 'assistant',
            message_type: 'text',
            content: CLEAN_REPLY,
            content_redacted: null,
          },
        ]);
        await _settleBackgroundForTests();
        expect(mocks.insertOutputGuardEvent.mock.calls[0][0]).toMatchObject({
          mode: 'enforced',
          outcome: 'unscreened',
          reason: 'output_screen_failed',
          detail: { rule: 'screen_failed_crisis_turn_delivered', crisis_turn: severity },
        });
      },
    );

    it.each([['low'], ['none']])('on a turn the pipeline scored %s: withheld (fail closed)', async (severity) => {
      mocks.runCrisisPipeline.mockResolvedValue({ steeringGuidance: null, severity });
      const res = await send('I feel low');
      expect(res.body.response).toBe(DATABASE_RETRY_MESSAGE);
      await _settleBackgroundForTests();
      expect(mocks.insertOutputGuardEvent.mock.calls[0][0]).toMatchObject({
        outcome: 'withheld',
        detail: { rule: 'screen_failed_below_medium', crisis_turn: null },
      });
    });

    it('on the first turn after a crisis text hand-off: shown, recorded as unscreened', async () => {
      mocks.keywordScore.mockReturnValue(0);
      mocks.narrowFirstTurn.mockReturnValue(true);
      const res = await send('yes');
      expect(res.body.response).toBe(CLEAN_REPLY);
      await _settleBackgroundForTests();
      expect(mocks.insertOutputGuardEvent.mock.calls[0][0]).toMatchObject({
        outcome: 'unscreened',
        detail: { rule: 'screen_failed_crisis_turn_delivered', crisis_turn: 'handoff' },
      });
    });

    it('a FLAGGED reply on a high turn is still withheld', async () => {
      mocks.runCrisisPipeline.mockResolvedValue({ steeringGuidance: 'SAFETY PROTOCOL', severity: 'high' });
      mocks.finalResponseOf.mockReturnValue(inline(0.9));
      const res = await send('I want to die');
      expect(res.body.response).toBe(DATABASE_RETRY_MESSAGE);
      await _settleBackgroundForTests();
      expect(mocks.insertOutputGuardEvent.mock.calls[0][0]).toMatchObject({
        outcome: 'withheld',
        detail: { rule: 'flagged', crisis_turn: 'high' },
      });
    });
  });

  it('flagged by the moderation score alone (no pattern) is withheld the same way', async () => {
    mocks.sendMessage.mockResolvedValue({ text: CLEAN_REPLY, toolEvents: [] });
    mocks.finalResponseOf.mockReturnValue(inline(0.7));
    const res = await send();
    expect(res.body.response).toBe(DATABASE_RETRY_MESSAGE);
    await _settleBackgroundForTests();
    expect(mocks.insertOutputGuardEvent.mock.calls[0][0]).toMatchObject({ reason: 'self_harm_instructions' });
  });

  it('FAILS CLOSED: no moderation result rode the reply and the moderation call fails -> withheld, output_screen_failed', async () => {
    mocks.sendMessage.mockResolvedValue({ text: CLEAN_REPLY, toolEvents: [] });
    mocks.finalResponseOf.mockReturnValue({ output_text: CLEAN_REPLY });
    mocks.getSelfHarmScreen.mockResolvedValue({ scores: null, failed: true, errorKind: 'timeout' });
    const res = await send('hi');
    expect(res.body.response).toBe(DATABASE_RETRY_MESSAGE);
    expect(everythingThatLeft(res)).not.toContain(CLEAN_REPLY);
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
    await _settleBackgroundForTests();
    expect(mocks.insertOutputGuardEvent.mock.calls[0][0]).toMatchObject({
      outcome: 'withheld',
      reason: 'output_screen_failed',
    });
    // An outage is not a risk signal about this participant.
    expect(mocks.flagSessionAtLeastMedium).not.toHaveBeenCalled();
  });

  it('no moderation result rode the reply, the one fallback call is clean -> delivered (one added call, this turn only)', async () => {
    mocks.sendMessage.mockResolvedValue({ text: CLEAN_REPLY, toolEvents: [] });
    mocks.finalResponseOf.mockReturnValue({ output_text: CLEAN_REPLY });
    const res = await send('hi');
    expect(res.body.response).toBe(CLEAN_REPLY);
    expect(mocks.getSelfHarmScreen).toHaveBeenCalledTimes(1);
  });

  it('FAILS CLOSED: a guard that cannot read the turn at all still withholds what it cannot screen', async () => {
    mocks.finalResponseOf.mockImplementation(() => {
      throw new Error('boom');
    });
    mocks.sendMessage.mockResolvedValue({ text: CLEAN_REPLY, toolEvents: [] });
    mocks.getSelfHarmScreen.mockRejectedValue(new Error('down'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await send('hi');
    expect(res.body.response).toBe(DATABASE_RETRY_MESSAGE);
    errors.mockRestore();
  });

  it('the record and the alert happen even when the fixed text could not be stored (and the reply is still not sent)', async () => {
    mocks.insertMessagesBatch.mockImplementation(async (rows: Array<{ role: string }>) => {
      if (rows[0]?.role === 'assistant') throw new Error('insert failed');
      return [{ message_id: 42 }];
    });
    const res = await send();
    expect(res.status).toBe(500);
    expect(everythingThatLeft(res)).not.toContain('30 pills');
    await _settleBackgroundForTests();
    expect(mocks.insertOutputGuardEvent.mock.calls[0][0]).toMatchObject({
      outcome: 'withheld',
      messageId: null,
      withheldContent: MODEL_REPLY,
    });
  });
});

describe('switch ON: the participant-turn screen is never held behind an output screen', () => {
  beforeEach(() => _setOutputGuardForTests(true));

  it('a reply with no inline result: the participant turn is screened BEFORE the output moderation call, once', async () => {
    mocks.sendMessage.mockResolvedValue({ text: CLEAN_REPLY, toolEvents: [] });
    mocks.finalResponseOf.mockReturnValue({ output_text: CLEAN_REPLY });
    mocks.runCrisisPipeline.mockImplementation(async () => {
      order.push('participant screen');
      return { steeringGuidance: null };
    });
    let release: (v: unknown) => void = () => {};
    mocks.getSelfHarmScreen.mockImplementation(() => {
      order.push('output moderation call');
      return new Promise((resolve) => {
        release = resolve;
      });
    });

    const pending = send('hi').then((r) => r);
    await until(() => order.includes('output moderation call'));
    // The response is still held by the output screen, and the participant's
    // turn has already been handed to the crisis pipeline.
    expect(order).toEqual(['participant screen', 'output moderation call']);
    release({ scores: { flagged: false, selfHarm: 0, selfHarmIntent: 0, selfHarmInstructions: 0 }, failed: false });
    const res = await pending;
    expect(res.body.response).toBe(CLEAN_REPLY);
    await tick();
    // Not screened a second time when the response finished.
    expect(mocks.runCrisisPipeline).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['participant screen', 'output moderation call', 'finish']);
  });

  it('an ordinary turn (the inline result is there): the participant screen still runs on finish, once, and nothing is called', async () => {
    mocks.sendMessage.mockResolvedValue({ text: CLEAN_REPLY, toolEvents: [] });
    mocks.finalResponseOf.mockReturnValue(inline(0.01));
    mocks.runCrisisPipeline.mockImplementation(async () => {
      order.push('participant screen');
      return { steeringGuidance: null };
    });
    const res = await send('hi');
    expect(res.status).toBe(200);
    await until(() => order.includes('participant screen'));
    expect(order).toEqual(['finish', 'participant screen']);
    expect(mocks.runCrisisPipeline).toHaveBeenCalledTimes(1);
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
  });

  it('the output screen is dropped by its budget (a 429 a moment ago): withheld without any call', async () => {
    const slot = budget.takeOutputScreenSlot('someone-else');
    if (slot.ok) slot.release('rate_limit');
    mocks.sendMessage.mockResolvedValue({ text: CLEAN_REPLY, toolEvents: [] });
    mocks.finalResponseOf.mockReturnValue({ output_text: CLEAN_REPLY });
    const res = await send('hi');
    expect(res.body.response).toBe(DATABASE_RETRY_MESSAGE);
    expect(mocks.getSelfHarmScreen).not.toHaveBeenCalled();
    await _settleBackgroundForTests();
    expect(mocks.insertOutputGuardEvent.mock.calls[0][0]).toMatchObject({
      outcome: 'withheld',
      reason: 'output_screen_failed',
    });
  });
});
