// The GPT-Live sideband's one call into the output content guard (audit row
// 20, ai-therapist-490): every assembled assistant turn is handed to the
// voice screen, in the background, after the turn has been heard. The guard
// itself is covered in outputContentGuard.service.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { queryMock, insertMessagesBatchMock, screenVoiceAssistantTurnMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  insertMessagesBatchMock: vi.fn(),
  screenVoiceAssistantTurnMock: vi.fn(),
}));

const { WS_OPEN, fakeWs } = vi.hoisted(() => {
  const OPEN = 1;
  return {
    WS_OPEN: OPEN,
    fakeWs: () => ({ on: vi.fn(), send: vi.fn(), ping: vi.fn(), close: vi.fn(), readyState: OPEN }),
  };
});

vi.mock('ws', () => {
  const ctor = vi.fn(function () {
    return fakeWs();
  });
  (ctor as unknown as { OPEN: number }).OPEN = WS_OPEN;
  return { default: ctor };
});
vi.mock('../config/db.js', () => ({ pool: { query: queryMock } }));
vi.mock('../db/index.js', () => ({
  insertMessagesBatch: insertMessagesBatchMock,
  insertToolInvocation: vi.fn().mockResolvedValue(undefined),
  recordLlmUsage: vi.fn().mockResolvedValue(undefined),
  insertMessage: vi.fn().mockResolvedValue({}),
  insertClientEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../db/liveUsage.queries.js', () => ({ recordLiveUsage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./crisisPipeline.service.js', () => ({ runCrisisPipeline: vi.fn().mockResolvedValue({ severity: 'none' }) }));
vi.mock('./toolRegistry.service.js', () => ({ toolRegistry: { executeTool: vi.fn() } }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn().mockResolvedValue('sid-test') }));
vi.mock('../utils/sessionHelpers.js', () => ({
  getSystemConfig: vi.fn().mockResolvedValue({ features: {}, session_limits: { enabled: false } }),
  getActiveModality: vi.fn().mockResolvedValue(null),
}));
vi.mock('./outputContentGuard.service.js', () => ({ screenVoiceAssistantTurn: screenVoiceAssistantTurnMock }));

import { sidebandManager } from './sidebandManager.service.js';
import { _setOutputGuardForTests, _setOutputGuardShadowForTests } from '../utils/outputGuardSwitch.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Internal = any;
const sb = sidebandManager as unknown as Internal;
const TURN_GAP_MS = 900;

async function attach(sessionId: string): Promise<void> {
  await sidebandManager.connect(sessionId, `live_${sessionId}`, 'sk-test', {
    model: 'gpt-live-1',
    backendModel: 'gpt-5.6-terra',
  });
}
async function assistantSays(sessionId: string, text: string): Promise<void> {
  await sb.handleMessage(
    sessionId,
    Buffer.from(JSON.stringify({ type: 'session.output_transcript.delta', delta: text, start_ms: 0, end_ms: 2_000 })),
  );
  await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
}
const assistantRows = () =>
  insertMessagesBatchMock.mock.calls
    .flatMap((c: unknown[]) => c[0] as Array<{ role: string; content: string }>)
    .filter((r) => r.role === 'assistant');

beforeEach(() => {
  vi.useFakeTimers();
  sb.sessions.clear();
  sb.endedSessions.clear();
  queryMock.mockReset().mockResolvedValue({ rows: [] });
  insertMessagesBatchMock.mockReset().mockResolvedValue([{ message_id: 42 }]);
  screenVoiceAssistantTurnMock.mockReset();
  (global as Internal).io = { to: () => ({ emit: vi.fn() }) };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  sb.sessions.clear();
  sb.endedSessions.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('GPT-Live assistant turns and the output content guard', () => {
  afterEach(() => {
    _setOutputGuardForTests(null);
    _setOutputGuardShadowForTests(null);
  });

  it('BOTH SWITCHES OFF (the default): the guard is not even reached', async () => {
    await attach('og-live-0');
    await assistantSays('og-live-0', 'That sounds really heavy.');
    expect(screenVoiceAssistantTurnMock).not.toHaveBeenCalled();
    expect(assistantRows()).toHaveLength(1);
  });

  it('shadow calls on, guard off: the turn is handed over (the guard decides what a shadow screen does)', async () => {
    _setOutputGuardShadowForTests(true);
    await attach('og-live-s');
    await assistantSays('og-live-s', 'I hear you.');
    expect(screenVoiceAssistantTurnMock).toHaveBeenCalledTimes(1);
  });

  it('guard ON: hands each assembled assistant turn to the voice screen once, as a GPT-Live turn', async () => {
    _setOutputGuardForTests(true);
    await attach('og-live-1');
    await assistantSays('og-live-1', 'That sounds really heavy.');
    expect(screenVoiceAssistantTurnMock).toHaveBeenCalledTimes(1);
    expect(screenVoiceAssistantTurnMock).toHaveBeenCalledWith('og-live-1', 'That sounds really heavy.', 'live');
    expect(assistantRows()).toHaveLength(1);
  });

  it('a guard that throws costs the turn nothing: the row is still written', async () => {
    _setOutputGuardForTests(true);
    screenVoiceAssistantTurnMock.mockImplementation(() => {
      throw new Error('guard broke');
    });
    await attach('og-live-2');
    await assistantSays('og-live-2', 'I hear you.');
    expect(assistantRows().map((r) => r.content)).toEqual(['I hear you.']);
  });
});
