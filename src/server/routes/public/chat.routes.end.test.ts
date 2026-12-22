// POST /api/chat/end records why the browser ended the chat (harness PRD P3,
// services/sessionEnding.service.ts) and answers exactly what it answered
// before.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const mocks = vi.hoisted(() => ({
  getSessionAccessInfo: vi.fn(),
  updateSessionStatus: vi.fn(),
  recordClientEnding: vi.fn(async () => undefined),
  endChatSession: vi.fn(),
}));

vi.mock('../../db/index.js', () => ({
  getSessionAccessInfo: mocks.getSessionAccessInfo,
  updateSessionStatus: mocks.updateSessionStatus,
}));
vi.mock('../../services/sessionEnding.service.js', () => ({ recordClientEnding: mocks.recordClientEnding }));
vi.mock('../../utils/sessionHelpers.js', () => ({
  checkSessionLimits: vi.fn(),
  getSystemPrompt: vi.fn(async () => 'prompt'),
  getSystemConfig: vi.fn(async () => ({ features: {} })),
  resolveProactiveOffering: vi.fn(async () => true),
  resolvePsychoeducationCue: vi.fn(async () => null),
  resolveLeadConversation: vi.fn(async () => false),
}));
vi.mock('../../utils/promptContext.js', () => ({
  sanitizeCheckin: () => null,
  buildCheckinBlock: () => '',
  buildParticipantContextBlock: async () => '',
  buildToolGuidanceBlock: () => '',
  buildLeadConversationBlock: () => '',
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
  broadcastAdminEventForSession: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../services/sessionName.service.js', () => ({ generateSessionNameAsync: vi.fn() }));
vi.mock('../../services/chatTherapy.service.js', () => ({
  initializeChatSession: vi.fn(),
  seedAssistantOpening: vi.fn(),
  sendMessage: vi.fn(),
  injectGuidance: vi.fn(),
  endChatSession: mocks.endChatSession,
  isChatSessionUnavailableError: () => false,
}));
vi.mock('../../services/minorSafeguard.service.js', () => ({
  detectMinorDisclosurePatterns: () => ({ matched: false }),
  confirmMinorDisclosure: vi.fn(),
  handleConfirmedMinor: vi.fn(),
  MINOR_ELIGIBILITY_MESSAGE: 'GOODBYE',
}));
vi.mock('../../services/crisisDetection.service.js', () => ({
  detectCrisisKeywords: () => ({ keywordScore: 0 }),
  needsContextAssessment: async () => false,
}));
vi.mock('../../services/crisisIntervention.service.js', () => ({ clearSteeringState: vi.fn() }));
vi.mock('../../services/textHandoff.service.js', () => ({
  consumeNarrowFirstTurn: vi.fn(),
  isHandoffSession: () => false,
  resolveVoiceReturn: async () => false,
  clearHandoffState: vi.fn(),
}));
vi.mock('../../services/crisisPipeline.service.js', () => ({
  runCrisisPipeline: vi.fn(),
  runCheckinCrisisScreen: vi.fn(),
}));
vi.mock('../../services/sessionRedaction.service.js', () => ({ redactSession: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../services/sessionInsights.service.js', () => ({
  generateSessionInsightsAsync: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../utils/harness.js', () => ({ isNonStudyUser: () => false }));

import chatRoutes from './chat.routes.js';

const SESSION_ID = 'chat_end_1';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { ownedSessions: [SESSION_ID] } as unknown as typeof req.session;
    next();
  });
  app.use(chatRoutes());
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as { io?: unknown }).io = { to: () => ({ emit: vi.fn() }) };
  mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: null, session_type: 'chat' });
  mocks.updateSessionStatus.mockResolvedValue({ session_id: SESSION_ID, status: 'ended' });
});

describe('POST /api/chat/end', () => {
  it('passes on the cause the browser named and ends the chat as before', async () => {
    const res = await request(makeApp())
      .post('/api/chat/end')
      .send({ sessionId: SESSION_ID, cause: 'duration_limit' })
      .expect(200);
    expect(res.body).toMatchObject({ success: true, message: 'Chat session ended' });
    expect(mocks.updateSessionStatus).toHaveBeenCalledWith(SESSION_ID, 'ended', 'user');
    expect(mocks.endChatSession).toHaveBeenCalledWith(SESSION_ID);
    expect(mocks.recordClientEnding).toHaveBeenCalledExactlyOnceWith(SESSION_ID, 'duration_limit', undefined);
  });

  // Harness wave 4: see sessions.end.routes.test.ts.
  it('passes on that the browser saw the crisis, as sent', async () => {
    await request(makeApp())
      .post('/api/chat/end')
      .send({ sessionId: SESSION_ID, cause: 'participant_ended', crisisActive: true })
      .expect(200);
    expect(mocks.recordClientEnding).toHaveBeenCalledExactlyOnceWith(SESSION_ID, 'participant_ended', true);
  });

  it('a hand-off chat left for a voice call is recorded as a continuation, not an ending', async () => {
    await request(makeApp())
      .post('/api/chat/end')
      .send({ sessionId: SESSION_ID, cause: 'continued_in_voice' })
      .expect(200);
    expect(mocks.recordClientEnding).toHaveBeenCalledExactlyOnceWith(SESSION_ID, 'continued_in_voice', undefined);
  });

  it('an end that names no cause is still recorded (as naming none)', async () => {
    await request(makeApp()).post('/api/chat/end').send({ sessionId: SESSION_ID }).expect(200);
    expect(mocks.recordClientEnding).toHaveBeenCalledExactlyOnceWith(SESSION_ID, undefined, undefined);
  });

  it('an already ended chat keeps the server record and gains the browser cause', async () => {
    mocks.getSessionAccessInfo.mockResolvedValue({ status: 'ended', user_id: null, session_type: 'chat' });
    const res = await request(makeApp())
      .post('/api/chat/end')
      .send({ sessionId: SESSION_ID, cause: 'server_ended' })
      .expect(200);
    expect(res.body.alreadyEnded).toBe(true);
    expect(mocks.updateSessionStatus).not.toHaveBeenCalled();
    expect(mocks.recordClientEnding).toHaveBeenCalledExactlyOnceWith(SESSION_ID, 'server_ended', undefined);
  });

  it('a failing record never fails the end', async () => {
    mocks.recordClientEnding.mockRejectedValueOnce(new Error('db down'));
    await request(makeApp())
      .post('/api/chat/end')
      .send({ sessionId: SESSION_ID, cause: 'participant_ended' })
      .expect(200);
  });

  it('someone else cannot end, or label, a session they do not own', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.session = { ownedSessions: [] } as unknown as typeof req.session;
      next();
    });
    app.use(chatRoutes());
    await request(app).post('/api/chat/end').send({ sessionId: SESSION_ID, cause: 'participant_ended' }).expect(403);
    expect(mocks.recordClientEnding).not.toHaveBeenCalled();
  });
});
