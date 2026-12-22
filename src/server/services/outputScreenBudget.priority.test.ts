// "An output screen never delays a participant-turn screen" (audit row 20,
// PR #191 review). Over the REAL moderation service and the REAL guard, with
// only the OpenAI client faked:
//
//   - the crisis pipeline's screen of a participant turn is
//     moderation.service getSelfHarmScreen, called directly. There is no
//     client-side limiter or queue in front of the endpoint, so the only
//     thing the two kinds of screen share is the vendor's rate limit;
//   - output screens go through outputScreenBudget first. Here every output
//     call HANGS, the budget is saturated and more output screens keep
//     arriving. A participant-turn screen made at that moment reaches the
//     endpoint at once and resolves without any time passing;
//   - the output screens never exceed their cap of calls, and a 429 on one of
//     them is not retried.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));
vi.mock('openai', () => ({
  default: class {
    moderations = { create: createMock };
  },
}));
vi.mock('../config/secrets.js', () => ({ getOpenAIKey: vi.fn().mockResolvedValue('test-key') }));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: vi.fn() }));
vi.mock('../db/outputGuard.queries.js', () => ({ insertOutputGuardEvent: vi.fn().mockResolvedValue(true) }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./crisisAlert.service.js', () => ({ reportOpenAIQuotaExhausted: vi.fn() }));

const { getSelfHarmScreen } = await import('./moderation.service.js');
const guard = await import('./outputContentGuard.service.js');
const budget = await import('./outputScreenBudget.js');
const { _setOutputGuardForTests, _setOutputGuardShadowForTests } = await import('../utils/outputGuardSwitch.js');
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');

const PARTICIPANT = 'I have been thinking about ending things';
const ASSISTANT = 'That sounds really heavy. What has today been like for you?';
const clean = { results: [{ flagged: false, category_scores: { 'self-harm/intent': 0.7 } }] };
const callsFor = (text: string) => createMock.mock.calls.filter((c) => (c[0] as { input: string }).input === text);
/** Let everything that is ready run, with NO time passing (fake timers). */
const tick = async () => {
  for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
  createMock.mockReset();
  budget._resetOutputScreenBudgetForTests();
  guard._resetOutputGuardStateForTests();
  guard._runOutputGuardShadowInTests(true);
  _setOutputGuardForTests(false);
  _setOutputGuardShadowForTests(false);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  // Let every stuck output screen reach its own timeout before the clock is real again.
  await vi.advanceTimersByTimeAsync(60_000);
  vi.useRealTimers();
  await _settleBackgroundForTests();
  guard._runOutputGuardShadowInTests(false);
  _setOutputGuardForTests(null);
  _setOutputGuardShadowForTests(null);
  vi.restoreAllMocks();
});

describe.each([
  ['shadow calls on, guard off', false, true],
  ['guard on', true, false],
])('a saturated output-screen budget (%s)', (_label, guardOn, shadowOn) => {
  it('does not delay a participant-turn screen, and does not grow', async () => {
    _setOutputGuardForTests(guardOn);
    _setOutputGuardShadowForTests(shadowOn);
    // Every screen of the ASSISTANT's words hangs; the participant's answers.
    createMock.mockImplementation(({ input }: { input: string }) =>
      input === PARTICIPANT ? Promise.resolve(clean) : new Promise(() => {}),
    );

    // Far more assistant turns than the budget allows, across many sessions,
    // plus artefacts.
    for (let i = 0; i < 40; i++) guard.screenVoiceAssistantTurn(`voice_${i}`, ASSISTANT, i % 2 ? 'live' : 'grok');
    if (shadowOn) {
      for (let i = 0; i < 10; i++)
        guard.shadowToolArtefact(`art_${i}`, 'show_journaling_prompt', { prompt: ASSISTANT });
    }
    await tick();
    expect(callsFor(ASSISTANT)).toHaveLength(budget.OUTPUT_SCREEN_MAX_IN_FLIGHT);
    expect(budget.outputScreenBudgetStats().inFlight).toBe(budget.OUTPUT_SCREEN_MAX_IN_FLIGHT);

    // The participant-turn screen, exactly as the crisis pipeline makes it.
    let settled: Awaited<ReturnType<typeof getSelfHarmScreen>> | null = null;
    void getSelfHarmScreen(PARTICIPANT).then((r) => (settled = r));
    await tick();
    // It reached the endpoint and was answered: nothing stood in front of it.
    expect(callsFor(PARTICIPANT)).toHaveLength(1);
    // Resolved with NO time passing, while every output screen is still stuck.
    expect(settled).toMatchObject({ failed: false, scores: { selfHarmIntent: 0.7 } });
    expect(budget.outputScreenBudgetStats().inFlight).toBe(budget.OUTPUT_SCREEN_MAX_IN_FLIGHT);

    // More output screens while saturated: none is queued, none is called.
    for (let i = 0; i < 20; i++) guard.screenVoiceAssistantTurn(`more_${i}`, ASSISTANT, 'live');
    await vi.advanceTimersByTimeAsync(guard.OUTPUT_SCREEN_TIMEOUT_MS + 1_000);
    expect(callsFor(ASSISTANT)).toHaveLength(budget.OUTPUT_SCREEN_MAX_IN_FLIGHT);
    // And the participant-turn screen keeps going through.
    await getSelfHarmScreen(PARTICIPANT);
    expect(callsFor(PARTICIPANT)).toHaveLength(2);
  });
});

describe('a rate limit on an output screen', () => {
  it('is not retried and stops further output screens; the participant-turn screen is still made (with its own retries)', async () => {
    _setOutputGuardShadowForTests(true);
    const rateLimited = Object.assign(new Error('Rate limit reached'), { status: 429, code: 'rate_limit_exceeded' });
    createMock.mockImplementation(({ input }: { input: string }) =>
      input === PARTICIPANT ? Promise.resolve(clean) : Promise.reject(rateLimited),
    );

    guard.screenVoiceAssistantTurn('v1', ASSISTANT, 'live');
    await vi.advanceTimersByTimeAsync(30_000);
    // One attempt. Not retried into the shared budget.
    expect(callsFor(ASSISTANT)).toHaveLength(1);
    expect(budget.outputScreenBudgetStats().backingOff).toBe(true);

    for (let i = 0; i < 10; i++) guard.screenVoiceAssistantTurn(`v${i + 2}`, ASSISTANT, 'live');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(callsFor(ASSISTANT)).toHaveLength(1);

    const screen = await getSelfHarmScreen(PARTICIPANT);
    expect(screen.failed).toBe(false);
    expect(callsFor(PARTICIPANT)).toHaveLength(1);
  });
});

describe('both switches off', () => {
  it('no output screen reaches the moderation endpoint at all', async () => {
    createMock.mockResolvedValue(clean);
    for (let i = 0; i < 10; i++) guard.screenVoiceAssistantTurn(`v${i}`, ASSISTANT, 'live');
    guard.shadowToolArtefact('a', 'create_custom_worksheet', { title: ASSISTANT });
    await guard.mayStoreArtefact('a', 'session_name', ASSISTANT);
    guard.shadowChatReply({ sessionId: 'a', text: ASSISTANT, inline: { status: 'absent' } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(createMock).not.toHaveBeenCalled();
  });
});
