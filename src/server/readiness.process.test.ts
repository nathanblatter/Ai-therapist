// Boot readiness, in a REAL server process (third audit, "cold-read").
//
// Each case starts `node --import tsx src/server/index.ts` (the entrypoint
// `npm start` runs) with a DATABASE_URL nothing listens on, and asks the
// process itself, over HTTP, what GET /health/deep says:
//   no last-known-good file        -> not ready (safety_switches_not_read)
//   a last-known-good file         -> ready, restored, the ON gates named
//   a file older than 24 hours     -> not ready, the file refused
// The HTTP code is 503 in all three (the database is down in all three); what
// differs is `readiness`, which is what holds a deploy back when the database
// answers the ping and the switches still could not be read (that case is in
// routes/public/health.routes.test.ts).
//
// No database, no model call, no pager: the environment is built here from
// nothing (no key but a placeholder the code requires to load).
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CRISIS_CONTACT } from '../shared/openingPrompt.js';
import { SAFETY_SWITCHES, SAFETY_SWITCH_RESTORE_MAX_AGE_MS } from './utils/safetySwitches.js';

/** Nothing listens on port 1: the connection is refused at once. */
const DATABASE_URL = 'postgresql://nobody:nobody@127.0.0.1:1/none';
const SESSION_SECRET = 'readiness-process-test-secret-0123456789';
const ENTRY = fileURLToPath(new URL('./index.ts', import.meta.url));
const ROOT = path.resolve(path.dirname(ENTRY), '../..');

interface Server {
  child: ChildProcess;
  port: number;
  log: () => string;
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

async function start(stateFile: string, extraEnv: Record<string, string> = {}): Promise<Server> {
  const port = await freePort();
  let out = '';
  const child = spawn(process.execPath, ['--import', 'tsx', ENTRY], {
    cwd: ROOT,
    // Built from nothing: no key, no pager, no database of anyone's.
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      PORT: String(port),
      DATABASE_URL,
      DATABASE_SSL: 'false',
      SESSION_SECRET,
      // Required to be set for the modules to load; never used: nothing here calls a model.
      OPENAI_API_KEY: 'sk-not-a-real-key',
      SAFETY_SWITCH_STATE_FILE: stateFile,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (out += d.toString()));
  return { child, port, log: () => out };
}

async function deepHealth(server: Server): Promise<{ status: number; body: Record<string, unknown> }> {
  const deadline = Date.now() + 75_000;
  let last: unknown = null;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) throw new Error(`the server exited:\n${server.log().slice(-2000)}`);
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/health/deep`);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error(`the server never answered: ${String(last)}\n${server.log().slice(-2000)}`);
}

/** A last-known-good file as a server on DATABASE_URL would have written it. */
function writeStateFile(file: string, readAt: number): void {
  const on = new Set(['end_session_crisis_guard_strict.enabled', 'unknown_turn_floor.enabled']);
  const switches: Record<string, unknown> = {};
  for (const spec of SAFETY_SWITCHES) {
    switches[spec.id] =
      spec.field === 'enabled'
        ? {
            present: true,
            malformed: false,
            value: on.has(spec.id) || spec.id === 'video_input_prototype.enabled',
            readAt,
          }
        : { present: false, malformed: false, readAt };
  }
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      database: createHash('sha256').update(DATABASE_URL).digest('hex').slice(0, 16),
      savedAt: new Date(readAt).toISOString(),
      switches,
    }),
  );
}

let dir: string;
const servers: Record<'none' | 'file' | 'old' | 'refusing' | 'refusingFile' | 'production', Server> = {} as never;
const answers: Record<'none' | 'file' | 'old', { status: number; body: Record<string, unknown> }> = {} as never;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readiness-process-'));
  writeStateFile(path.join(dir, 'file.json'), Date.now() - 60_000);
  writeStateFile(path.join(dir, 'old.json'), Date.now() - SAFETY_SWITCH_RESTORE_MAX_AGE_MS - 60 * 60_000);
  servers.none = await start(path.join(dir, 'none.json'));
  servers.file = await start(path.join(dir, 'file.json'));
  servers.old = await start(path.join(dir, 'old.json'));
  // The same two starts with REFUSE_UNTIL_SWITCHES_READ on.
  const refuse = { REFUSE_UNTIL_SWITCHES_READ: 'true' };
  writeStateFile(path.join(dir, 'refusing-file.json'), Date.now() - 60_000);
  servers.refusing = await start(path.join(dir, 'refusing-none.json'), refuse);
  servers.refusingFile = await start(path.join(dir, 'refusing-file.json'), refuse);
  // As `npm start` runs it (without dist/ it still serves public/ and the APIs).
  servers.production = await start(path.join(dir, 'production.json'), { NODE_ENV: 'production' });
  await Promise.all([servers.refusing, servers.refusingFile, servers.production].map(deepHealth));
  for (const name of ['none', 'file', 'old'] as const) answers[name] = await deepHealth(servers[name]);
}, 120_000);

afterAll(async () => {
  // Only the processes this file started.
  for (const s of Object.values(servers)) s.child.kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 100));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('a real server process, started while the database is unreachable', () => {
  it('no last-known-good file: NOT READY, 503, and the body names the reason', () => {
    const { status, body } = answers.none;
    expect(status).toBe(503);
    expect(body.db).toBe(false);
    expect(body.readiness).toEqual({ ready: false, reason: 'safety_switches_not_read' });
    expect(servers.none.log()).toMatch(/SAFETY SWITCHES NOT READ AT START/);
    expect(servers.none.log()).toMatch(/There is no last known good/);
    // The public reading still carries status and since only.
    const health = body.health as { components: Array<Record<string, unknown>> };
    expect(health.components.map((c) => c.component)).toContain('output_guard');
    for (const c of health.components) expect(Object.keys(c).sort()).toEqual(['component', 'since', 'status']);
  });

  it('with a last-known-good file: READY, restored, and the gates that were on are on', () => {
    const { status, body } = answers.file;
    // Still 503: the database is down. Readiness is not what holds it.
    expect(status).toBe(503);
    expect(body.db).toBe(false);
    // Public body: ready and reason only (not how). That it was a restore is in the log below.
    expect(body.readiness).toEqual({ ready: true, reason: null });
    expect(JSON.stringify(body)).not.toMatch(/last_known_good|basis/);
    const log = servers.file.log();
    expect(log).toMatch(new RegExp(`restored ${SAFETY_SWITCHES.length} safety switches from last known good`));
    const restored = /restored \d+ safety switches from last known good[^"]*ON: ([^"\\]*)/.exec(log)?.[1] ?? '';
    expect(restored).toMatch(/end_session_crisis_guard_strict/);
    expect(restored).toMatch(/unknown_turn_floor/);
  });

  it('with a file older than 24 hours: NOT READY, and the file is refused out loud', () => {
    const { status, body } = answers.old;
    expect(status).toBe(503);
    expect(body.readiness).toEqual({ ready: false, reason: 'safety_switches_not_read' });
    expect(servers.old.log()).toMatch(/older than 24 h: \d+ values NOT restored/);
    expect(servers.old.log()).not.toMatch(/restored \d+ safety switches from last known good/);
  });
});

// ai-therapist-504: what such a process does with a participant.
describe('REFUSE_UNTIL_SWITCHES_READ, in a real server process with no database', () => {
  const url = (s: Server, p: string): string => `http://127.0.0.1:${s.port}${p}`;
  const post = (s: Server, p: string) =>
    fetch(url(s, p), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const POLL = '/socket.io/?EIO=4&transport=polling';
  /** The status line a WebSocket upgrade is answered with (101 = accepted). */
  const upgrade = (s: Server, p: string): Promise<{ status: number; retryAfter?: string }> =>
    new Promise((resolve, reject) => {
      const req = http.get(url(s, p), {
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      });
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve({ status: res.statusCode ?? 0 });
      });
      req.on('response', (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, retryAfter: res.headers['retry-after'] });
      });
      req.setTimeout(2_000, () => req.destroy(new Error('no answer to the upgrade')));
      req.on('error', reject);
    });
  const GROK = '/api/grok/voice/grok_00000000-0000-4000-8000-000000000000';

  it('on and not ready: session creation, a chat turn, sockets and pages are refused; health answers', async () => {
    const s = servers.refusing;
    for (const p of ['/api/chat/start', '/api/live/session', '/api/grok/session', '/api/chat/message', '/logs/batch']) {
      const res = await post(s, p);
      expect(res.status, p).toBe(503);
      expect(res.headers.get('retry-after'), p).toBe('15');
      expect(await res.json(), p).toMatchObject({
        error: 'database_unavailable',
        reason: 'safety_switches_not_read',
        message: expect.stringContaining('988'),
      });
    }
    const poll = await fetch(url(s, POLL));
    expect(poll.status).toBe(503);
    expect(poll.headers.get('retry-after')).toBe('15');
    expect(await upgrade(s, '/socket.io/?EIO=4&transport=websocket')).toEqual({ status: 503, retryAfter: '15' });
    // The voice proxy is wired just after start: until then nobody answers that path.
    await vi.waitFor(async () => expect(await upgrade(s, GROK)).toEqual({ status: 503, retryAfter: '15' }), {
      timeout: 15_000,
      interval: 250,
    });

    const page = await fetch(url(s, '/'), { headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
    expect(page.status).toBe(503);
    expect(page.headers.get('content-type')).toMatch(/text\/html/);
    expect(await page.text()).toMatch(/http-equiv="refresh"[\s\S]*tel:988/);

    expect((await fetch(url(s, '/health'))).status).toBe(200);
    const deep = await deepHealth(s);
    expect(deep.body.readiness).toEqual({ ready: false, reason: 'safety_switches_not_read' });
  });

  it('on and ready from the saved file: nothing is refused by it', async () => {
    const s = servers.refusingFile;
    expect((await fetch(url(s, POLL))).status).toBe(200);
    const res = await post(s, '/api/chat/start');
    expect(JSON.stringify(await res.json().catch(() => null))).not.toContain('safety_switches_not_read');
  });

  it('off (the default) and not ready: sockets and pages are served as before', async () => {
    const s = servers.none;
    expect((await fetch(url(s, POLL))).status).toBe(200);
    expect((await upgrade(s, '/socket.io/?EIO=4&transport=websocket')).status).toBe(101);
    const res = await post(s, '/api/chat/start');
    expect(JSON.stringify(await res.json().catch(() => null))).not.toContain('safety_switches_not_read');
    expect(s.log()).not.toMatch(/REFUSING PARTICIPANT TRAFFIC/);
  });
});

// ai-therapist-506: what a browser that is signed in gets while the database
// is down. Its cookie makes the session middleware read the database.
describe('a signed-in browser, in a real server process with no database', () => {
  const SID = 'readiness-process-test-session-id';
  const signature = createHmac('sha256', SESSION_SECRET).update(SID).digest('base64').replace(/=+$/, '');
  const cookie = `connect.sid=${encodeURIComponent(`s:${SID}.${signature}`)}`;
  const get = (s: Server, p: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${s.port}${p}`, { headers: { cookie, ...headers } });
  const cards = '/api/sessions/00000000-0000-4000-8000-000000000000/crisis-cards';

  it.each(['none', 'production'] as const)('gets the crisis contact (%s server)', async (name) => {
    const res = await get(servers[name], '/api/config/crisis');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(DEFAULT_CRISIS_CONTACT);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.has('content-security-policy-report-only')).toBe(name === 'production');
    expect(res.headers.get('set-cookie')).toBeNull();
    // Still one line in the request log.
    await vi.waitFor(() => expect(servers[name].log()).toMatch(/"url":"\/api\/config\/crisis"/));
  });

  it('gets the tutorial, with the same headers as a signed-out one', async () => {
    const signedIn = await get(servers.production, '/tutorial/');
    const signedOut = await get(servers.production, '/tutorial/', { cookie: '' });
    expect(signedIn.status).toBe(200);
    expect(signedIn.headers.get('cache-control')).toBe('no-store, must-revalidate');
    expect(signedIn.headers.has('content-security-policy-report-only')).toBe(true);
    const comparable = (res: Response) => [...res.headers].filter(([name]) => name !== 'date');
    expect(comparable(signedIn)).toEqual(comparable(signedOut));
    expect(await signedIn.text()).toBe(await signedOut.text());
  });

  it('does not pass anything that takes its authentication or ownership from the session', async () => {
    for (const name of ['none', 'production'] as const) {
      // 500, not a refusal and not an answer: the cookie was believed and its session could not be read.
      expect((await get(servers[name], '/admin/api/health')).status).toBe(500);
      expect((await get(servers[name], `${cards}/pending`)).status).toBe(500);
      const ack = await fetch(`http://127.0.0.1:${servers[name].port}${cards}/ack`, {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(ack.status).toBe(500);
    }
  });

  it('from outside the US, is not answered without its session: the US-only gate still decides', async () => {
    const abroad = { 'X-Forwarded-For': '81.2.69.142' };
    for (const p of ['/api/config/crisis', '/tutorial/']) {
      expect((await get(servers.production, p, abroad)).status, p).toBe(500);
      expect((await get(servers.production, p, { ...abroad, cookie: '' })).status, p).toBe(403);
    }
  });

  const PAGE = { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };

  it.each([
    ['none', '/'],
    ['production', '/'],
    ['production', '/login'],
    ['production', '/api/auth/squawk/callback?code=one-time&state=s'],
    ['production', '/api/auth/cognito/callback?code=one-time&state=s'],
  ] as const)('loading a page (%s server, %s) gets the page that retries by itself', async (name, p) => {
    const res = await get(servers[name], p, PAGE);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('15');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    // The cookie is left alone: the session is there again when the database is.
    expect(res.headers.get('set-cookie')).toBeNull();
    // Word for word the page a not-ready server shows.
    const refused = await fetch(`http://127.0.0.1:${servers.refusing.port}/`, { headers: PAGE });
    expect(refused.status).toBe(503);
    expect(await res.text()).toBe(await refused.text());
  });

  it('a staff page keeps the JSON error: a link with a fragment would never reload itself', async () => {
    const res = await get(servers.none, '/admin', PAGE);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: 'Internal server error' });
  });

  it('HEAD of a page answers as GET does, without the body', async () => {
    const res = await fetch(`http://127.0.0.1:${servers.production.port}/`, {
      method: 'HEAD',
      headers: { cookie, ...PAGE },
    });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('15');
    expect(await res.text()).toBe('');
  });

  it('the original error is still logged, once, and the request is logged as an error', async () => {
    const p = '/progress?logged=once';
    await get(servers.none, p, PAGE);
    const lines = () =>
      servers.none
        .log()
        .split('\n')
        .filter((line) => line.includes(p));
    await vi.waitFor(() => expect(lines().some((line) => /"statusCode":503/.test(line))).toBe(true));
    const unhandled = lines().filter((line) => line.includes('Unhandled error'));
    expect(unhandled).toHaveLength(1);
    expect(unhandled[0]).toMatch(/ECONNREFUSED/);
    expect(lines().find((line) => /"statusCode":503/.test(line))).toMatch(/"level":(50|"error")/);
  });

  it('API callers and form posts keep the JSON error', async () => {
    for (const headers of [{}, { Accept: '*/*' }, { Accept: 'application/json' }] as Record<string, string>[]) {
      const res = await get(servers.none, '/api/auth/status', headers);
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ error: 'Internal server error' });
      expect(res.headers.get('retry-after')).toBeNull();
    }
    const post = await fetch(`http://127.0.0.1:${servers.none.port}/join/token`, {
      method: 'POST',
      headers: { cookie, ...PAGE },
    });
    expect(post.status).toBe(500);
  });
});
