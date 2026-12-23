// An outage that ENDS, in a REAL server process on a real Postgres
// (ai-therapist-506). Skipped unless asked for:
//
//   SESSION_DOWN_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/middleware/sessionStoreDown.live.test.ts
//
// The database must be a THROWAWAY one at the migration head; the file refuses
// any whose name does not start with `rt_` or contain `scratch`. It commits
// session rows of its own and removes them.
//
// The server reaches the database through a TCP relay this file can cut, so
// one server sees the database up, down, silent and up again. The sign-in
// service is a local stand-in that counts code exchanges. No model call, no
// pager, no network beyond localhost.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const URL_ = process.env.SESSION_DOWN_SQL_DATABASE_URL ?? '';
const dbName = (() => {
  try {
    return new URL(URL_).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const LIVE = URL_ !== '' && (dbName.startsWith('rt_') || dbName.includes('scratch'));

const SECRET = 'session-store-down-live-test-secret-0123456789';
const ENTRY = fileURLToPath(new URL('../index.ts', import.meta.url));
const RUN = `sessiondown_${Date.now().toString(36)}`;
const cookieFor = (sid: string): string =>
  `connect.sid=${encodeURIComponent(`s:${sid}.${createHmac('sha256', SECRET).update(sid).digest('base64').replace(/=+$/, '')}`)}`;
const listen = (server: net.Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));

let pool: pg.Pool;
let child: ChildProcess;
let port: number;
let dir: string;
let log = '';
let exchanges = 0;

/** up: relayed. down: connections dropped and refused. silent: accepted, never answered. */
let mode: 'up' | 'down' | 'silent' = 'up';
const open = new Set<net.Socket>();
const relay = net.createServer((client) => {
  open.add(client);
  client.on('error', () => undefined).on('close', () => open.delete(client));
  if (mode === 'down') return void client.destroy();
  if (mode === 'silent') return;
  const target = new URL(URL_);
  const upstream = net.connect(Number(target.port || 5432), target.hostname);
  upstream.on('error', () => client.destroy()).on('close', () => client.destroy());
  client.on('close', () => upstream.destroy());
  client.pipe(upstream).pipe(client);
});
const setDatabase = (next: typeof mode): void => {
  mode = next;
  if (next !== 'up') for (const socket of open) socket.destroy();
};

const signIn = http.createServer((_req, res) => {
  exchanges += 1;
  res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"stand_in"}');
});

const get = (p: string, sid: string, accept = 'text/html,*/*;q=0.8') =>
  fetch(`http://127.0.0.1:${port}${p}`, { redirect: 'manual', headers: { cookie: cookieFor(sid), Accept: accept } });

describe.skipIf(!LIVE)('a page load across a database outage, in a real server process', () => {
  const participant = `${RUN}_participant`;
  const signingIn = `${RUN}_signing_in`;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_, max: 2 });
    const cookie = {
      originalMaxAge: 86_400_000,
      expires: new Date(Date.now() + 86_400_000),
      httpOnly: true,
      path: '/',
    };
    const rows: Record<string, object> = {
      [participant]: { cookie, userId: 987654321, username: RUN, userRole: 'participant' },
      [signingIn]: { cookie, squawkAuth: { state: 'state-1', verifier: 'v'.repeat(64), startedAt: Date.now() } },
    };
    for (const [sid, sess] of Object.entries(rows)) {
      await pool.query(`INSERT INTO user_sessions (sid, sess, expire) VALUES ($1, $2, now() + interval '1 day')`, [
        sid,
        sess,
      ]);
    }
    const database = new URL(URL_);
    database.hostname = '127.0.0.1';
    database.port = String(await listen(relay));
    const issuer = `http://127.0.0.1:${await listen(signIn)}`;
    const probe = net.createServer();
    port = await listen(probe);
    await new Promise((resolve) => probe.close(resolve));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-down-'));
    child = spawn(process.execPath, ['--import', 'tsx', ENTRY], {
      cwd: path.resolve(path.dirname(ENTRY), '../..'),
      // Built from nothing: no real key, no pager.
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        PORT: String(port),
        DATABASE_URL: database.toString(),
        DATABASE_SSL: 'false',
        DB_CONNECTION_TIMEOUT_MS: '1000',
        SESSION_SECRET: SECRET,
        OPENAI_API_KEY: 'sk-not-a-real-key',
        SOCKET_PG_ADAPTER: 'off',
        SAFETY_SWITCH_STATE_FILE: path.join(dir, 'switches.json'),
        SQUAWK_ISSUER: issuer,
        SQUAWK_SERVICE_ID: 'x',
        SQUAWK_CREDENTIAL: 'x',
        SQUAWK_CLIENT_ID: 'x',
        SQUAWK_RESOURCE: 'x',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d: Buffer) => (log += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (log += d.toString()));
    const deadline = Date.now() + 75_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`the server exited:\n${log.slice(-2000)}`);
      if (await fetch(`http://127.0.0.1:${port}/health/deep`).then((r) => r.ok, () => false)) break; // prettier-ignore
      if (Date.now() > deadline) throw new Error(`the server never became healthy:\n${log.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }, 120_000);

  afterAll(async () => {
    child?.kill('SIGKILL');
    setDatabase('down');
    relay.close();
    signIn.close();
    await pool?.query('DELETE FROM user_sessions WHERE sid = ANY($1)', [[participant, signingIn]]);
    await pool?.end();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const status = async () => (await get('/api/auth/status', participant, 'application/json')).json();

  it('the same address brings a signed-in participant back to the app, still signed in', async () => {
    const before = await get('/?from=reload', participant);
    expect(before.status).toBe(200);
    const app = await before.text();

    setDatabase('down');
    for (let reload = 0; reload < 3; reload++) {
      const res = await get('/?from=reload', participant);
      expect(res.status).toBe(503);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(await res.text()).toMatch(/http-equiv="refresh"[\s\S]*tel:988/);
    }

    setDatabase('up');
    const after = await get('/?from=reload', participant);
    expect(after.status).toBe(200);
    expect(await after.text()).toBe(app);
    expect(await status()).toMatchObject({ authenticated: true, user: { username: RUN, role: 'participant' } });
  });

  it('a database that accepts and never answers: the page still comes, inside the connection limit', async () => {
    setDatabase('silent');
    const started = performance.now();
    expect((await get('/', participant)).status).toBe(503);
    // 1 s here (DB_CONNECTION_TIMEOUT_MS), 3 s by default: well under the 15 s between reloads.
    expect(performance.now() - started).toBeLessThan(10_000);
    setDatabase('up');
    expect((await get('/', participant)).status).toBe(200);
  });

  it('a sign-in callback: the one-time code is not used during the outage, and once after it', async () => {
    const callback = '/api/auth/squawk/callback?code=one-time&state=state-1';
    setDatabase('down');
    expect((await get(callback, signingIn)).status).toBe(503);
    expect((await get(callback, signingIn)).status).toBe(503);
    expect(exchanges).toBe(0);
    setDatabase('up');
    // The stand-in refuses the code, so this ends on the sign-in page; what counts is that it was asked, once.
    const res = await get(callback, signingIn);
    expect(res.status).toBe(302);
    expect(exchanges).toBe(1);
  });
});
