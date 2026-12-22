// /api/chat/start writes the session's version record (PRD R1): once, in the
// background, with the chat model it resolved and the prompt it assembled
// WITHOUT the participant's memory or check-in. Harness as
// chat.routes.checkin.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const dbMocks = vi.hoisted(() => ({
  createSession: vi.fn(),
  insertMessagesBatch: vi.fn(),
  updateSessionStatus: vi.fn(),
  getActiveSessionForUser: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  getUserPreferredLanguage: vi.fn(),
  setUserPreferredLanguage: vi.fn(),
  recordConsent: vi.fn(),
  setSessionCheckin: vi.fn(),
  upsertSessionConfig: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  runCheckinCrisisScreen: vi.fn(),
  injectGuidance: vi.fn(),
  order: [] as string[],
}));

const recordMock = vi.hoisted(() => vi.fn());
vi.mock('../../services/sessionConfigRecord.service.js', () => ({ recordSessionConfigInBackground: recordMock }));
vi.mock('../../db/index.js', () => dbMocks);
vi.mock('../../utils/sessionHelpers.js', () => ({
  checkSessionLimits: vi.fn(async () => ({ allowed: true })),
  getSystemPrompt: vi.fn(async () => 'CONFIGURED PROMPT'),
  getSystemConfig: vi.fn(async () => ({ features: {} })),
  resolveProactiveOffering: vi.fn(async () => true),
  resolvePsychoeducationCue: vi.fn(async () => null),
  resolveLeadConversation: vi.fn(async () => false),
})); // The check-in switches (system_config reads) and the staff event.
vi.mock('../../services/inputScreen.service.js', () => ({
  checkinBlockFramingEnabled: async () => false,
  checkinPromptScreenEnabled: async () => false,
  reportInputScreened: vi.fn(),
}));

vi.mock('../../utils/promptContext.js', () => ({
  // The real sanitizer's contract: text fields kept, empty input is null.
  sanitizeCheckin: (raw: unknown) => {
    const input = (raw ?? {}) as { mood?: number; topic?: string; goal?: string };
    const out: { mood?: number; topic?: string; goal?: string } = {};
    if (typeof input.mood === 'number') out.mood = input.mood;
    if (typeof input.topic === 'string' && input.topic.trim()) out.topic = input.topic.trim();
    if (typeof input.goal === 'string' && input.goal.trim()) out.goal = input.goal.trim();
    return Object.keys(out).length > 0 ? out : null;
  },
  buildCheckinBlock: () => ' [CHECKIN: private words]',
  applyCheckinScreen: (checkin: unknown) => ({ forPrompt: checkin, dropped: [], shadow: true }),
  withPromptScreenRecord: (checkin: unknown) => checkin,
  // The participant's own context: memory, then the check-in block.
  assembleContextAndCheckin: (context: string) => `${context} [CHECKIN: private words]`,
  buildMemoryBlock: async () => '',
  buildParticipantContextBlock: async () => ' [MEMORY: private history]',
  buildToolGuidanceBlock: () => '',
  buildLeadConversationBlock: () => ' [LEAD]',
}));
vi.mock('../../services/toolRegistry.service.js', () => ({ toolRegistry: { getEnabledToolDefinitions: vi.fn() } }));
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
  injectGuidance: mocks.injectGuidance,
  endChatSession: vi.fn(),
  getConversationHistory: vi.fn().mockReturnValue([]),
  isChatSessionUnavailableError: () => false,
}));
vi.mock('../../services/minorSafeguard.service.js', () => ({
  detectMinorDisclosurePatterns: () => ({ matched: false }),
}));
vi.mock('../../services/crisisDetection.service.js', () => ({
  detectCrisisKeywords: () => ({ keywordScore: 0 }),
  needsContextAssessment: async () => false,
}));
vi.mock('../../services/crisisPipeline.service.js', () => ({
  runCrisisPipeline: vi.fn().mockResolvedValue({ steeringGuidance: null }),
  runCheckinCrisisScreen: mocks.runCheckinCrisisScreen,
}));
vi.mock('../../utils/harness.js', () => ({ isNonStudyUser: () => false }));

import chatRoutes from './chat.routes.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { consentAccepted: true, consentVersion: 'v-test' } as unknown as typeof req.session;
    Object.defineProperty(req, 'sessionID', { value: 'AnonSid_checkin', configurable: true });
    next();
  });
  app.use(chatRoutes());
  return app;
}

const NONE = { riskScore: 0, severity: 'none', factors: [], flagged: false, steeringGuidance: null };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.order.length = 0;
  dbMocks.getActiveSessionForUser.mockResolvedValue(null);
  dbMocks.createSession.mockResolvedValue({ session_id: 'chat_1_a' });
  dbMocks.recordConsent.mockResolvedValue(undefined);
  dbMocks.upsertSessionConfig.mockResolvedValue({});
  dbMocks.insertMessagesBatch.mockResolvedValue([{ message_id: 1 }]);
  dbMocks.setSessionCheckin.mockImplementation(async () => {
    mocks.order.push('stored');
  });
  mocks.runCheckinCrisisScreen.mockImplementation(async () => {
    mocks.order.push('screened');
    return NONE;
  });
  (globalThis as { io?: unknown }).io = { to: () => ({ emit: () => {} }) };
});

describe('POST /api/chat/start version record', () => {
  beforeEach(() => {
    recordMock.mockReset();
  });

  it('records the chat model and the configured prompt, without participant context', async () => {
    const res = await request(makeApp())
      .post('/api/chat/start')
      .send({ checkin: { mood: 3, topic: 'private words' } });

    expect(res.status).toBe(200);
    expect(recordMock).toHaveBeenCalledTimes(1);
    const input = recordMock.mock.calls[0][0];
    expect(input).toMatchObject({ sessionId: res.body.sessionId, channel: 'chat', variant: 'standard' });
    expect(typeof input.chatModel).toBe('string');
    expect(input.chatModel).not.toBe('');
    expect(input.sessionPrompt).toBe('CONFIGURED PROMPT [LEAD]');
    expect(input.sessionPrompt).not.toContain('MEMORY');
    expect(input.sessionPrompt).not.toContain('CHECKIN');
    // The session itself still gets the full prompt.
    const stored = dbMocks.upsertSessionConfig.mock.calls[0][1];
    expect(stored.instructions).toContain('[MEMORY: private history]');
    expect(stored.instructions).toContain('[CHECKIN: private words]');
    expect(stored.ai_model).toBe(input.chatModel);
  });

  it('is written after the session row exists', async () => {
    const order: string[] = [];
    dbMocks.createSession.mockImplementation(async () => {
      order.push('session');
      return { session_id: 'chat_1_a' };
    });
    recordMock.mockImplementation(() => {
      order.push('record');
    });
    await request(makeApp()).post('/api/chat/start').send({}).expect(200);
    expect(order).toEqual(['session', 'record']);
  });

  it('a session that could not be created records nothing', async () => {
    dbMocks.createSession.mockRejectedValue(new Error('db down'));
    const res = await request(makeApp()).post('/api/chat/start').send({});
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(recordMock).not.toHaveBeenCalled();
  });
});
