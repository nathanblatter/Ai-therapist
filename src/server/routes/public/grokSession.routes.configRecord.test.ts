// /api/grok/session writes the session's version record (PRD R1): once, in
// the background, with the configured voice model and the prompt it assembled
// WITHOUT the participant's memory or check-in. Harness as
// grokSession.routes.checkin.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const dbMocks = vi.hoisted(() => ({
  getSessionAccessInfo: vi.fn(),
  getActiveSessionForUser: vi.fn(),
  upsertSessionConfig: vi.fn(),
  getAiModel: vi.fn(),
  getUserPreferences: vi.fn(),
  updateUserPreferences: vi.fn(),
  createActiveRealtimeSession: vi.fn(),
  recordConsent: vi.fn(),
  setSessionCheckin: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  checkin: null as Record<string, unknown> | null,
  runCheckinCrisisScreen: vi.fn(),
  registerPending: vi.fn(),
}));

const recordMock = vi.hoisted(() => vi.fn());
vi.mock('../../services/sessionConfigRecord.service.js', () => ({ recordSessionConfigInBackground: recordMock }));
vi.mock('../../db/index.js', () => dbMocks);
vi.mock('../../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock('../../config/secrets.js', () => ({ getXaiKey: async () => 'xai-test', hasXaiKey: () => true }));
vi.mock('../../utils/sessionHelpers.js', () => ({
  checkSessionLimits: async () => ({ allowed: true, limits: null }),
  getSystemPrompt: async () => 'CONFIGURED PROMPT',
  getActiveModality: async () => null,
  getSystemConfig: async () => ({}),
  resolveProactiveOffering: async () => false,
  resolvePsychoeducationCue: async () => null,
  resolveLeadConversation: async () => false,
  getLanguageName: async () => 'English',
})); // The check-in switches (system_config reads) and the staff event.
vi.mock('../../services/inputScreen.service.js', () => ({
  checkinBlockFramingEnabled: async () => false,
  checkinPromptScreenEnabled: async () => false,
  reportInputScreened: vi.fn(),
}));

vi.mock('../../utils/sessionOwnership.js', () => ({ recordSessionOwnership: vi.fn(), canAccessSession: () => true }));
vi.mock('../../utils/promptContext.js', () => ({
  sanitizeCheckin: () => mocks.checkin,
  buildCheckinBlock: () => ' [CHECKIN: private words]',
  applyCheckinScreen: (checkin: unknown) => ({ forPrompt: checkin, dropped: [], shadow: true }),
  withPromptScreenRecord: (checkin: unknown) => checkin,
  // The participant's own context: memory, then the check-in block.
  assembleContextAndCheckin: (context: string) => `${context} [CHECKIN: private words]`,
  buildParticipantContextBlock: async () => ' [MEMORY: private history]',
  buildToolGuidanceBlock: () => ' [TOOLS]',
  buildLeadConversationBlock: () => '',
}));
const pass = (_req: unknown, _res: unknown, next: () => void) => next();
vi.mock('../../middleware/consent.js', () => ({ requireConsent: pass }));
vi.mock('../../middleware/quietHours.js', () => ({ requireOutsideQuietHours: pass }));
vi.mock('../../middleware/studyStatus.js', () => ({ requireActiveStudyStatus: pass }));
vi.mock('../../utils/sessionLimitRefusal.js', () => ({ sessionLimitRefusalFor: async () => ({}) }));
vi.mock('../../utils/adminBroadcast.js', () => ({ broadcastAdminEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../utils/sessionAutoTerminate.js', () => ({ scheduleAutoTermination: vi.fn() }));
vi.mock('../../utils/grokVoiceConfig.js', () => ({
  buildGrokSessionConfig: () => ({ instructions: 'prompt' }),
  buildGrokOpeningPrompt: () => 'opening',
  buildGrokCrisisPhrase: () => '988',
  isGrokVoiceModel: () => true,
  resolveGrokVoice: (v: unknown) => v ?? 'ara',
  resolveGrokTuning: () => ({ reconnect_window_s: 20 }),
}));
vi.mock('../../utils/grokRefusalGuard.js', () => ({
  resolveGrokRefusalGuard: () => ({}),
  buildGrokRefusalRecoveryLine: () => 'recovery',
}));
vi.mock('../../services/grokVoiceManager.service.js', () => ({
  grokVoiceManager: { registerPending: mocks.registerPending, tryInject: vi.fn(), disconnect: vi.fn() },
}));
vi.mock('../../services/toolRegistry.service.js', () => ({
  toolRegistry: { getEnabledToolDefinitions: async () => [] },
}));
vi.mock('../../utils/harness.js', () => ({ isNonStudyUser: () => false }));
vi.mock('../../services/crisisPipeline.service.js', () => ({ runCheckinCrisisScreen: mocks.runCheckinCrisisScreen }));

const { default: grokSessionRoutes } = await import('./grokSession.routes.js');

function makeApp(session: Record<string, unknown> = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = { consentVersion: 'v1', ...session };
    next();
  });
  app.use(grokSessionRoutes());
  return app;
}
const start = (session?: Record<string, unknown>) => request(makeApp(session)).post('/api/grok/session').send({});

beforeEach(() => {
  for (const m of Object.values(dbMocks)) m.mockReset().mockResolvedValue(undefined);
  dbMocks.getAiModel.mockResolvedValue('grok-voice-latest');
  mocks.checkin = null;
  mocks.runCheckinCrisisScreen.mockReset().mockResolvedValue({ riskScore: 0 });
  mocks.registerPending.mockReset();
});

describe('POST /api/grok/session version record', () => {
  beforeEach(() => {
    recordMock.mockReset();
  });

  it('records the voice model and the configured prompt, without participant context', async () => {
    const res = await start().expect(201);
    expect(recordMock).toHaveBeenCalledTimes(1);
    expect(recordMock.mock.calls[0][0]).toEqual({
      sessionId: res.body.session_id,
      channel: 'voice',
      voiceModel: 'grok-voice-latest',
      sessionPrompt: 'CONFIGURED PROMPT [TOOLS]',
    });
  });

  it('a session row that cannot be created fails the start and records nothing', async () => {
    dbMocks.createActiveRealtimeSession.mockRejectedValue(new Error('db down'));
    await start().expect(500);
    expect(recordMock).not.toHaveBeenCalled();
  });
});
