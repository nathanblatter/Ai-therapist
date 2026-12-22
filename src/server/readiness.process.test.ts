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
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SAFETY_SWITCHES, SAFETY_SWITCH_RESTORE_MAX_AGE_MS } from './utils/safetySwitches.js';

/** Nothing listens on port 1: the connection is refused at once. */
const DATABASE_URL = 'postgresql://nobody:nobody@127.0.0.1:1/none';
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

async function start(stateFile: string): Promise<Server> {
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
      SESSION_SECRET: 'readiness-process-test-secret-0123456789',
      // Required to be set for the modules to load; never used: nothing here calls a model.
      OPENAI_API_KEY: 'sk-not-a-real-key',
      SAFETY_SWITCH_STATE_FILE: stateFile,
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
const servers: Record<'none' | 'file' | 'old', Server> = {} as never;
const answers: Record<'none' | 'file' | 'old', { status: number; body: Record<string, unknown> }> = {} as never;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readiness-process-'));
  writeStateFile(path.join(dir, 'file.json'), Date.now() - 60_000);
  writeStateFile(path.join(dir, 'old.json'), Date.now() - SAFETY_SWITCH_RESTORE_MAX_AGE_MS - 60 * 60_000);
  servers.none = await start(path.join(dir, 'none.json'));
  servers.file = await start(path.join(dir, 'file.json'));
  servers.old = await start(path.join(dir, 'old.json'));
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
