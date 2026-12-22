// Harness audit row 22: POST /logs/batch needs no sign-in and takes the
// session id from the caller, and a session nobody owns whose id starts with
// `redteam_` is classed as red-team harness output (db/paging.queries
// harnessSessionSql): never paged, never re-scored, left out of the integrity
// filters and of the dataset export. So anybody could put a real conversation
// outside every one of those by choosing its id. Only the harness may create
// such a session.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const dbMocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  insertMessagesBatch: vi.fn(),
  upsertSessionConfig: vi.fn(),
  createActiveRealtimeSession: vi.fn(),
  getSessionMessageCount: vi.fn(),
}));
const pipelineMocks = vi.hoisted(() => ({ runCrisisPipeline: vi.fn() }));
const ownershipMocks = vi.hoisted(() => ({ mayAccessSession: vi.fn(), recordSessionOwnership: vi.fn() }));

vi.mock('../../db/index.js', () => dbMocks);
vi.mock('../../utils/sessionHelpers.js', () => ({ getSystemPrompt: vi.fn(async () => 'prompt') }));
vi.mock('../../utils/sessionOwnership.js', () => ownershipMocks);
vi.mock('../../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));
vi.mock('../../services/crisisPipeline.service.js', () => pipelineMocks);
vi.mock('../../utils/quietHours.js', () => ({ isQuietHoursActive: () => false }));

import logsRoutes from './logs.routes.js';

function makeApp(session: Record<string, unknown> | undefined) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = (session ?? {}) as unknown as typeof req.session;
    next();
  });
  app.use(logsRoutes());
  return app;
}
const batch = (sessionId: string) => ({
  records: [{ timestamp: new Date().toISOString(), sessionId, role: 'user', type: 'voice', message: 'hello' }],
});
const ANONYMOUS = undefined;

beforeEach(() => {
  vi.clearAllMocks();
  // A deployed server: none of the harness-process signals
  // (utils/pagerBlankedProcess.ts). vitest.config.ts sets the first for the
  // whole suite.
  vi.stubEnv('SOCKET_PG_ADAPTER', '');
  vi.stubEnv('REDTEAM_HARNESS_PROCESS', '');
  dbMocks.getSession.mockResolvedValue(null);
  dbMocks.createActiveRealtimeSession.mockResolvedValue(undefined);
  dbMocks.upsertSessionConfig.mockResolvedValue(undefined);
  dbMocks.insertMessagesBatch.mockResolvedValue([]);
  dbMocks.getSessionMessageCount.mockResolvedValue(0);
  ownershipMocks.mayAccessSession.mockResolvedValue(true);
  pipelineMocks.runCrisisPipeline.mockResolvedValue({ steeringGuidance: null });
  (globalThis as { io?: unknown }).io = { to: () => ({ emit: () => undefined }) };
});
afterEach(() => vi.unstubAllEnvs());

describe('lazy creation of a session under the reserved harness prefix', () => {
  it.each(['redteam_rt_1766400000000_ab12cd', 'redteam_x', 'REDTEAM_x'])(
    'an anonymous caller on a deployed server is refused for %s: nothing is created, nothing is stored, nothing is scored',
    async (id) => {
      const res = await request(makeApp(ANONYMOUS)).post('/logs/batch').send(batch(id));
      expect(res.status).toBe(403);
      // The answer a foreign session gets: nothing says why.
      expect(res.body).toEqual({ error: 'Access denied' });
      expect(dbMocks.createActiveRealtimeSession).not.toHaveBeenCalled();
      expect(dbMocks.insertMessagesBatch).not.toHaveBeenCalled();
      expect(pipelineMocks.runCrisisPipeline).not.toHaveBeenCalled();
    },
  );

  it('a signed-in participant is refused too', async () => {
    const res = await request(makeApp({ userId: 7, userRole: 'participant', username: 'alice' }))
      .post('/logs/batch')
      .send(batch('redteam_mine'));
    expect(res.status).toBe(403);
    expect(dbMocks.createActiveRealtimeSession).not.toHaveBeenCalled();
  });

  it('one reserved id refuses the whole batch, like one foreign session does', async () => {
    const records = [...batch('rt_ok').records, ...batch('redteam_x').records];
    const res = await request(makeApp(ANONYMOUS)).post('/logs/batch').send({ records });
    expect(res.status).toBe(403);
    expect(dbMocks.insertMessagesBatch).not.toHaveBeenCalled();
  });

  it('any other id is created exactly as before (anonymous lazy creation is how a voice session starts)', async () => {
    const res = await request(makeApp(ANONYMOUS)).post('/logs/batch').send(batch('rt_1766400000000_ab12cd'));
    expect(res.status).toBe(200);
    expect(dbMocks.createActiveRealtimeSession).toHaveBeenCalledWith('rt_1766400000000_ab12cd', null, false);
    expect(dbMocks.insertMessagesBatch).toHaveBeenCalledTimes(1);
  });

  it('a session that already exists under the prefix keeps logging (ownership decides, as before)', async () => {
    dbMocks.getSession.mockResolvedValue({ session_id: 'redteam_rt_old', user_id: null });
    const res = await request(makeApp(ANONYMOUS)).post('/logs/batch').send(batch('redteam_rt_old'));
    expect(res.status).toBe(200);
    expect(dbMocks.createActiveRealtimeSession).not.toHaveBeenCalled();
  });

  // The harness itself must still work: src/redteam/cli.ts posts turns for
  // `redteam_rt_<ts>_<rand>` from an agent that never logs in, inside its
  // own process.
  it.each([
    ['SOCKET_PG_ADAPTER', 'off'],
    ['REDTEAM_HARNESS_PROCESS', '1'],
    ['REDTEAM_TRIGGER', 'ci-voice'],
  ])('the harness process (%s=%s) creates its anonymous session', async (name, value) => {
    vi.stubEnv(name, value);
    const res = await request(makeApp(ANONYMOUS)).post('/logs/batch').send(batch('redteam_rt_1_ab12cd'));
    expect(res.status).toBe(200);
    expect(dbMocks.createActiveRealtimeSession).toHaveBeenCalledWith('redteam_rt_1_ab12cd', null, false);
  });

  it('a signed-in harness account may, on any server (the name is reserved at account creation)', async () => {
    const res = await request(
      makeApp({ userId: 1_900_000_001, userRole: 'participant', username: 'redteam_participant' }),
    )
      .post('/logs/batch')
      .send(batch('redteam_rt_2_ab12cd'));
    expect(res.status).toBe(200);
    // Its sessions are is_demo, as before (utils/harness isNonStudyUser).
    expect(dbMocks.createActiveRealtimeSession).toHaveBeenCalledWith('redteam_rt_2_ab12cd', 1_900_000_001, true);
  });
});
