// Timed guidance and recaps: the parts the sidebandManager tests do not cover.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  config: vi.fn(),
  schedule: vi.fn(),
  create: vi.fn(),
  usage: vi.fn(async () => undefined),
}));

vi.mock('openai', () => ({
  default: vi.fn(function () {
    return { responses: { create: m.create } };
  }),
}));
vi.mock('../../config/secrets.js', () => ({ getOpenAIKey: vi.fn(async () => 'sk-test') }));
vi.mock('../../config/db.js', () => ({
  pool: { query: vi.fn(async () => ({ rows: [{ role: 'user', content: 'hello' }] })) },
}));
vi.mock('../../db/index.js', () => ({ recordLlmUsage: m.usage }));
vi.mock('../../utils/phaseGuidance.js', () => ({ buildPhaseNudgeSchedule: m.schedule }));
vi.mock('../../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn(async () => 'sid') }));
vi.mock('../../utils/sessionHelpers.js', () => ({ getSystemConfig: m.config }));
vi.mock('../regroundingRecap.js', () => ({
  forgetRequestedInSession: vi.fn(async () => false),
  screenRecap: (text: string) => ({ ok: true, text }),
}));

import { SessionGuidance } from './sessionGuidance.js';
import type { LiveSessionState } from './state.js';

let state: { phaseTimers: NodeJS.Timeout[]; regrounding: NodeJS.Timeout | null; backendModel: string };
let connected: boolean;
let guidance: SessionGuidance;
const tryInject = vi.fn(async () => true);
const appendThinking = vi.fn(async () => undefined);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  m.create.mockResolvedValue({ output_text: 'A recap.', usage: { input_tokens: 12, output_tokens: 7 } });
  state = { phaseTimers: [], regrounding: null, backendModel: 'backend-model' };
  connected = true;
  guidance = new SessionGuidance({
    session: () => state as unknown as LiveSessionState,
    isConnected: () => connected,
    tryInject,
    appendThinking,
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it('a scheduled nudge is on the session, so ending the call cancels it', async () => {
  m.schedule.mockResolvedValue([{ at: 0.6, delayMs: 1000, text: 'wind down' }]);
  await guidance.schedulePhaseNudges('s');
  state.phaseTimers.forEach((t) => clearTimeout(t));
  await vi.advanceTimersByTimeAsync(1000);
  expect(tryInject).not.toHaveBeenCalled();
});

describe('recaps on a timer', () => {
  const enabled = (minutes?: number) =>
    m.config.mockResolvedValue({ features: { regrounding_enabled: true, regrounding_interval_minutes: minutes } });

  it.each([
    ['the configured interval', 7, 7],
    ['five minutes when none is set', undefined, 5],
  ])('run at %s', async (_name, configured, minutes) => {
    enabled(configured);
    const run = vi.spyOn(guidance, 'runRegroundingSummary').mockResolvedValue();
    await guidance.scheduleRegrounding('s');
    await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledExactlyOnceWith('s');
  });

  it('are armed once, however often a session is opened', async () => {
    enabled(5);
    await guidance.scheduleRegrounding('s');
    const first = state.regrounding;
    await guidance.scheduleRegrounding('s');
    expect(state.regrounding).toBe(first);
    expect(vi.getTimerCount()).toBe(1);
  });
});

describe('a recap', () => {
  it('is not paid for when the call is not connected', async () => {
    connected = false;
    await guidance.runRegroundingSummary('s');
    expect(m.create).not.toHaveBeenCalled();
  });

  it('asks the vendor not to store the conversation, and its cost is recorded', async () => {
    await guidance.runRegroundingSummary('s');
    expect(m.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ store: false }));
    expect(m.usage).toHaveBeenCalledExactlyOnceWith('s', 'insights', 'backend-model', 12, 7);
    expect(appendThinking).toHaveBeenCalledTimes(1);
  });
});
