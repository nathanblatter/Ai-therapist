// The whole app (src/server/index.ts, the pool mocked) with the REAL safety
// switch reader behind a loader each test controls: shut while nothing has
// been read, open by itself after the first good read, and never shut again.
// The entrypoint itself (boot order, the Grok upgrade, real WebSocket
// upgrades) is in src/server/readiness.process.test.ts.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import request from 'supertest';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: queryMock, connect: vi.fn(), on: vi.fn() } }));

import {
  _configureSafetySwitchesForTests,
  _resetSafetySwitchesForTests,
  bootSafetySwitches,
  refreshSafetySwitches,
} from '../utils/safetySwitches.js';
import { NOT_READY_PAGE, passesWhileNotReady } from './switchReadinessGate.js';

let server: HttpServer;
let base: string;
const sockets: Socket[] = [];
let databaseUp = false;

beforeAll(async () => {
  queryMock.mockResolvedValue({ rows: [] });
  server = (await import('../index.js')).httpServer;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(() => new Promise<void>((resolve) => void server.close(() => resolve())));

beforeEach(async () => {
  databaseUp = false;
  _configureSafetySwitchesForTests({
    loader: async () => {
      if (!databaseUp) throw new Error('db down');
      return new Map<string, unknown>();
    },
  });
  vi.stubEnv('REFUSE_UNTIL_SWITCHES_READ', 'true');
  await bootSafetySwitches();
});

afterEach(() => {
  for (const s of sockets.splice(0)) s.disconnect();
  vi.unstubAllEnvs();
  _resetSafetySwitchesForTests();
});

const REASON = 'safety_switches_not_read';
const start = () => request(base).post('/api/chat/start').send({});
const turn = () => request(base).post('/api/chat/message').send({ sessionId: 's', message: 'hello' });

function socket(transport: 'polling' | 'websocket'): Socket {
  const s = connect(base, {
    transports: [transport],
    forceNew: true,
    reconnectionDelay: 200,
    reconnectionDelayMax: 200,
  });
  sockets.push(s);
  return s;
}
const once = (s: Socket, event: string): Promise<unknown> =>
  new Promise((resolve) =>
    (s as unknown as { once: (e: string, f: (x: unknown) => void) => void }).once(event, resolve),
  );

describe('REFUSE_UNTIL_SWITCHES_READ=true, nothing read yet', () => {
  it('refuses session creation, a chat turn and other callers; health answers', async () => {
    for (const res of [
      await start(),
      await turn(),
      await request(base).post('/api/qualtrics/webhook').send({}),
      await request(base).get('/api/auth/cognito/callback?code=x'),
      await request(base).get('/admin/api/sessions'),
      await request(base).get('/a-route-nobody-listed'),
    ]) {
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('15');
      expect(res.body).toMatchObject({ error: 'database_unavailable', reason: REASON });
    }
    expect((await request(base).get('/health')).status).toBe(200);
    expect((await request(base).get('/health/deep')).body.readiness).toEqual({ ready: false, reason: REASON });
    expect((await request(base).get('/api/config/crisis')).status).toBe(200);
  });

  it('a page load gets the self-reloading page, with no script', async () => {
    const res = await request(base)
      .get('/')
      .set('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8');
    expect(res.status).toBe(503);
    expect(res.text).toBe(NOT_READY_PAGE);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(NOT_READY_PAGE).toMatch(/http-equiv="refresh" content="15"/);
    expect(NOT_READY_PAGE).not.toMatch(/<script|src=/);
  });

  it.each(['polling', 'websocket'] as const)(
    'a %s socket is refused, keeps trying, and connects by itself after the first good read',
    async (transport) => {
      const s = socket(transport);
      const refusal = (await once(s, 'connect_error')) as { description?: unknown };
      // What client/main/lib/participantSocket.ts reads to keep trying.
      if (transport === 'polling') expect(refusal.description).toBe(503);
      expect(s.connected).toBe(false);
      expect(s.active).toBe(true);
      expect((await start()).status).toBe(503);

      // Nothing here asks for a read: the background refresh finds the database back.
      databaseUp = true;
      await once(s, 'connect');
      expect((await start()).body.reason).toBeUndefined();

      // A later failed read does not shut it again.
      databaseUp = false;
      expect(await refreshSafetySwitches()).toBe(false);
      expect((await start()).body.reason).toBeUndefined();
      expect((await turn()).body.reason).toBeUndefined();
      expect(s.connected).toBe(true);
      await once(socket(transport), 'connect');
    },
  );
});

describe('off (unset, or any other value)', () => {
  it.each([undefined, '', 'false', '1', 'TRUE'])('%s: a not-ready server serves as before', async (value) => {
    vi.stubEnv('REFUSE_UNTIL_SWITCHES_READ', value);
    expect((await request(base).get('/health/deep')).body.readiness.ready).toBe(false);
    expect((await start()).body.reason).toBeUndefined();
    expect((await turn()).body.reason).toBeUndefined();
    await once(socket('polling'), 'connect');
  });
});

describe('what passes while not ready', () => {
  it.each([
    ['GET', '/assets/index-abc.js'],
    ['GET', '/tutorial/'],
    ['GET', '/admin/api/health'],
    ['GET', '/api/config/crisis'],
    ['GET', '/api/sessions/s1/crisis-cards/pending'],
    ['POST', '/api/sessions/s1/crisis-cards/ack'],
  ])('%s %s', (method, path) => expect(passesWhileNotReady(method, path)).toBe(true));

  it.each([
    ['POST', '/assets/x'],
    ['GET', '/admin'],
    ['GET', '/api/sessions/s1'],
    ['POST', '/api/sessions/s1/end'],
    ['GET', '/api/sessions/file.js'],
    ['GET', '/tutorials'],
  ])('not %s %s', (method, path) => expect(passesWhileNotReady(method, path)).toBe(false));
});
