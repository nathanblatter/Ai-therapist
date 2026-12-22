// /api/live/session writes the session's version record (PRD R1): once, in
// the background, with the voice and backend models it minted with and the
// prompt it assembled WITHOUT the participant's memory or check-in. Harness as
// liveSession.routes.test.ts; every upstream dependency is mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const dbMocks = vi.hoisted(() => ({
  getActiveSessionForUser: vi.fn(),
  upsertSessionConfig: vi.fn(),
  getAiModel: vi.fn(),
  getUserPreferences: vi.fn(),
  updateUserPreferences: vi.fn(),
  createActiveRealtimeSession: vi.fn(),
  recordConsent: vi.fn(),
  setSessionCheckin: vi.fn(),
  updateSessionStatus: vi.fn(),
  setLiveSessionId: vi.fn(),
  markSidebandUnmonitored: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  reportQuota: vi.fn(),
  connectAndWait: vi.fn(),
  upstreamFetch: vi.fn(),
  systemConfig: {} as Record<string, unknown>,
  checkin: null as Record<string, unknown> | null,
  runCheckinCrisisScreen: vi.fn(),
}));

const recordMock = vi.hoisted(() => vi.fn());
vi.mock('../../services/sessionConfigRecord.service.js', () => ({ recordSessionConfigInBackground: recordMock }));
vi.mock('../../db/index.js', () => dbMocks);
vi.mock('../../config/secrets.js', () => ({ getOpenAIKey: async () => 'test-key' }));
vi.mock('../../utils/sessionHelpers.js', () => ({
  checkSessionLimits: async () => ({ allowed: true, limits: null }),
  getSystemPrompt: async () => 'CONFIGURED PROMPT',
  getActiveModality: async () => null,
  getSystemConfig: async () => mocks.systemConfig,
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

vi.mock('../../utils/sessionOwnership.js', () => ({ recordSessionOwnership: vi.fn() }));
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
vi.mock('../../utils/adminBroadcast.js', () => ({ broadcastAdminEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../utils/sessionAutoTerminate.js', () => ({ scheduleAutoTermination: vi.fn() }));
// The REAL session builder and effort resolution, so the tests below see the
// exact body the mint sends to OpenAI.
vi.mock('../../utils/liveSessionConfig.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/liveSessionConfig.js')>()),
  isLiveModel: () => true,
}));
vi.mock('../../services/sidebandManager.service.js', () => ({
  sidebandManager: { connectAndWait: mocks.connectAndWait, tryInject: vi.fn(), disconnect: vi.fn() },
}));
vi.mock('../../services/toolRegistry.service.js', () => ({
  toolRegistry: { getEnabledToolDefinitions: async () => [] },
}));
vi.mock('../../utils/harness.js', () => ({ isNonStudyUser: () => false }));
// The real identifier derivation (ai-therapist-306); only the block detector is stubbed.
vi.mock('../../utils/safetyIdentifier.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/safetyIdentifier.js')>()),
  isIdentifierBlockedError: () => false,
}));
vi.mock('../../services/crisisAlert.service.js', () => ({ reportOpenAIQuotaExhausted: mocks.reportQuota }));
vi.mock('../../services/crisisPipeline.service.js', () => ({ runCheckinCrisisScreen: mocks.runCheckinCrisisScreen }));

const { default: liveSessionRoutes } = await import('./liveSession.routes.js');

function upstream(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
}

function makeApp(session: Record<string, unknown> = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = { consentVersion: 'v1', ...session };
    next();
  });
  app.use(liveSessionRoutes());
  return app;
}

const start = () => request(makeApp()).post('/api/live/session').send({ sdp: 'v=0 offer' });

beforeEach(() => {
  for (const m of Object.values(dbMocks)) m.mockReset().mockResolvedValue(undefined);
  dbMocks.getAiModel.mockResolvedValue('gpt-live-test');
  mocks.reportQuota.mockReset().mockResolvedValue(undefined);
  mocks.connectAndWait.mockReset().mockResolvedValue(undefined);
  mocks.upstreamFetch.mockReset();
  mocks.systemConfig = {};
  mocks.checkin = null;
  mocks.runCheckinCrisisScreen.mockReset().mockResolvedValue({ riskScore: 0 });
  // supertest talks to the app over a real socket; only the upstream fetch is stubbed.
  vi.stubGlobal('fetch', mocks.upstreamFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.LIVE_OPENING_DELIVERY;
});

const healthy = (session: Record<string, unknown> = {}) =>
  upstream(200, { session: { id: 'sess_live_cfg', ...session }, transport: { sdp: 'answer' } });

describe('POST /api/live/session version record', () => {
  beforeEach(() => {
    recordMock.mockReset();
  });

  it('records the voice and backend models and the configured prompt, without participant context', async () => {
    mocks.systemConfig = { live_backend_model: 'gpt-6.1-terra' };
    mocks.upstreamFetch.mockResolvedValue(healthy());
    await start().expect(201);

    expect(recordMock).toHaveBeenCalledTimes(1);
    expect(recordMock.mock.calls[0][0]).toEqual({
      sessionId: 'sess_live_cfg',
      channel: 'voice',
      variant: 'standard',
      voiceModel: 'gpt-live-test',
      voiceBackendModel: 'gpt-6.1-terra',
      voiceModelReported: null,
      sessionPrompt: 'CONFIGURED PROMPT [TOOLS]',
    });
    // The session itself still gets the full prompt.
    const stored = dbMocks.upsertSessionConfig.mock.calls[0][1];
    expect(stored.instructions).toContain('[MEMORY: private history]');
    expect(stored.instructions).toContain('[CHECKIN: private words]');
  });

  it('keeps the model id the vendor named on the mint, when it names one', async () => {
    mocks.upstreamFetch.mockResolvedValue(healthy({ model: 'gpt-live-test-2026-12-01' }));
    await start().expect(201);
    expect(recordMock.mock.calls[0][0]).toMatchObject({
      voiceModel: 'gpt-live-test',
      voiceModelReported: 'gpt-live-test-2026-12-01',
    });
  });

  it('a recovery start is recorded as one: no backend, no clinical prompt', async () => {
    mocks.upstreamFetch.mockResolvedValue(healthy());
    await request(makeApp()).post('/api/live/session').send({ sdp: 'v=0 offer', recovery: true }).expect(201);
    expect(recordMock.mock.calls[0][0]).toMatchObject({
      variant: 'recovery',
      voiceModel: 'gpt-live-test',
      voiceBackendModel: null,
      sessionPrompt: null,
    });
  });

  it('a refused mint records nothing (there is no session)', async () => {
    mocks.upstreamFetch.mockResolvedValue(upstream(503, { error: { code: 'server_is_overloaded' } }));
    await start().expect(503);
    expect(recordMock).not.toHaveBeenCalled();
  });

  it('a session-row failure does not stop the start, and the record is still attempted', async () => {
    // The record's own insert then fails on the missing row and is marked
    // failed by the service; the route's job is only not to depend on it.
    dbMocks.createActiveRealtimeSession.mockRejectedValue(new Error('db down'));
    mocks.upstreamFetch.mockResolvedValue(healthy());
    await start().expect(201);
    expect(recordMock).toHaveBeenCalledTimes(1);
  });
});
