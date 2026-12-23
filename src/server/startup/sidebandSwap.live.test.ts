// A voice call that began on the old container of a deploy AFTER the new one
// had made its start-up look, and was still running when the old one stopped:
// the new one monitors it within ORPHAN_LIMIT_MS, whatever its risk record,
// with sideband_gap_enforcement off. Two real processes
// (sidebandSwap.child.ts), a real Postgres, a local server as the vendor.
// Skipped unless asked for, like harnessState.queries.live.test.ts:
//
//   HARNESS_STATE_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/startup/sidebandSwap.live.test.ts
//
// A THROWAWAY database at the migration head only (name `rt_...` or
// `...scratch...`). It commits: two processes cannot share a transaction. It
// removes its own rows.
import { fork, type ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { WebSocketServer } from 'ws';

const URL_ = process.env.HARNESS_STATE_SQL_DATABASE_URL ?? '';
const dbName = (() => {
  try {
    return new URL(URL_).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const LIVE = URL_ !== '' && (dbName.startsWith('rt_') || dbName.includes('scratch'));

/** 20 s without a beat, a look every 5 s, and the attach. */
const ORPHAN_LIMIT_MS = 27_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const RUN = `live_swap_${Date.now().toString(36)}`;
const id = (name: string) => `${RUN}_${name}`;

describe.skipIf(!LIVE)('a call the old container took after the new one had looked', () => {
  let db: pg.Pool;
  let userId: number;
  const processes: ChildProcess[] = [];
  /** Every attach the vendor accepted, and when it closed. */
  const attaches: Array<{ call: string; at: number; closedAt: number | null }> = [];
  /** Attach requests for calls the vendor no longer knows. */
  const refused: string[] = [];
  const over = new Set<string>();
  const of = (call: string) => attaches.filter((a) => a.call === call);
  const vendor = createServer();
  const wss = new WebSocketServer({ noServer: true });
  vendor.on('upgrade', (req, socket, head) => {
    const call = decodeURIComponent(req.url!.split('/')[4]);
    if (over.has(call)) {
      refused.push(call);
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const attach = { call, at: Date.now(), closedAt: null as number | null };
      attaches.push(attach);
      ws.on('error', () => undefined);
      ws.on('close', () => {
        attach.closedAt = Date.now();
      });
    });
  });

  async function container(): Promise<ChildProcess> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // Not "inside Vitest". The empty paging variables of vitest.config.ts stay:
    // nothing here can page.
    for (const k of Object.keys(env)) if (k.startsWith('VITEST')) delete env[k];
    const child = fork(fileURLToPath(new URL('./sidebandSwap.child.ts', import.meta.url)), [], {
      execArgv: ['--import', 'tsx'],
      env: {
        ...env,
        DATABASE_URL: URL_,
        NODE_ENV: 'test',
        LOG_LEVEL: 'fatal',
        // vitest.config.ts says 'off', which would make it a harness child.
        SOCKET_PG_ADAPTER: '',
        VENDOR_PORT: String((vendor.address() as AddressInfo).port),
      },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    processes.push(child);
    await new Promise<void>((resolve, reject) => {
      child.once('message', () => resolve());
      child.once('exit', (code) => reject(new Error(`server process exited early (${code})`)));
    });
    return child;
  }

  async function call(on: ChildProcess, name: string, opts: { high?: boolean; type?: string } = {}): Promise<string> {
    await db.query(
      `INSERT INTO therapy_sessions
         (session_id, user_id, status, session_type, openai_live_session_id, crisis_flagged, crisis_severity)
       VALUES ($1, $2, 'active', $3, $1, $4, $5)`,
      [id(name), userId, opts.type ?? 'realtime', opts.high === true, opts.high ? 'high' : null],
    );
    await db.query(
      `INSERT INTO session_configurations (session_id, ai_model, live_backend_model) VALUES ($1, 'gpt-live-1.2', 'm')`,
      [id(name)],
    );
    on.send({ start: id(name) });
    await vi.waitFor(() => expect(of(id(name))).toHaveLength(1), { timeout: 5_000 });
    return id(name);
  }

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: URL_ });
    await new Promise<void>((resolve) => vendor.listen(0, '127.0.0.1', resolve));
    userId = (
      await db.query(
        `INSERT INTO users (username, password, role, organization_id)
         VALUES ($1, 'x', 'participant', 1) RETURNING userid`,
        [RUN],
      )
    ).rows[0].userid;
  });
  afterAll(async () => {
    for (const p of processes) p.kill('SIGKILL');
    await db.query('DELETE FROM therapy_sessions WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM users WHERE userid = $1', [userId]);
    await db.end();
    vendor.closeAllConnections();
    vendor.close();
  });

  it('is monitored again by exactly one process, with the gap on record and nobody paged', async () => {
    const old = await container();
    const next = [await container(), await container()];
    // Past the start-up look of both (5 s).
    await sleep(6_000);
    const calls = [await call(old, 'high', { high: true }), await call(old, 'calm')];
    const ended = await call(old, 'ended');
    const gone = await call(old, 'gone');
    const chat = await call(old, 'chat', { type: 'chat' });
    const grok = await call(old, 'grok');
    await db.query('UPDATE therapy_sessions SET openai_live_session_id = NULL WHERE session_id = $1', [grok]);
    // More than one beat: while the old one beats, nobody else attaches.
    await sleep(12_000);
    for (const c of [...calls, ended, gone, chat, grok]) expect(of(c)).toHaveLength(1);
    const stopped = Date.now();
    old.kill('SIGKILL');
    await db.query(`UPDATE therapy_sessions SET status = 'ended' WHERE session_id = $1`, [ended]);
    over.add(gone);

    await vi.waitFor(() => calls.forEach((c) => expect(of(c)).toHaveLength(2)), {
      timeout: ORPHAN_LIMIT_MS + 5_000,
      interval: 100,
    });
    const away = calls.map((c) => of(c)[1].at - stopped);
    console.log(`unmonitored for ${away.join(' and ')} ms`);
    for (const ms of away) expect(ms).toBeLessThan(ORPHAN_LIMIT_MS);

    // Past the declared time (30 s) and another round of looks and beats.
    await sleep(15_000);
    for (const c of calls) {
      expect(of(c)).toHaveLength(2);
      expect(of(c)[1].closedAt).toBeNull();
    }
    for (const c of [ended, chat, grok, gone]) expect(of(c)).toHaveLength(1);
    expect(refused).toEqual([gone]);

    const rows = await db.query(
      `SELECT ts.session_id, ts.status, w.end_paged_at, w.unmonitored_at FROM therapy_sessions ts
         JOIN sideband_watch w USING (session_id) WHERE ts.session_id = ANY($1)`,
      [[...calls, gone]],
    );
    expect(rows.rows).toHaveLength(3);
    for (const r of rows.rows) expect(r).toMatchObject({ status: 'active', end_paged_at: null });
    for (const r of rows.rows) if (r.session_id !== gone) expect(r.unmonitored_at).toBeNull();
    const events = await db.query(
      `SELECT session_id, reason, (detail->>'away_ms')::int AS away FROM session_integrity_events
        WHERE session_id = ANY($1) AND kind = 'sideband_gap' AND reason <> 'reattach'`,
      [calls],
    );
    expect(events.rows.map((e) => [e.session_id, e.reason]).sort()).toEqual(calls.map((c) => [c, 'reconnect']).sort());
    for (const e of events.rows) expect(e.away).toBeGreaterThanOrEqual(20_000);
    expect(next.every((p) => p.exitCode === null)).toBe(true);
  }, 120_000);

  it('a container that was only slow keeps its call: the other one lets go', async () => {
    const [, holder] = processes;
    const c = await call(holder, 'slow');
    await sleep(1_000);
    // Stopped, not ended: its sockets stay open and it does not beat.
    holder.kill('SIGSTOP');
    await vi.waitFor(() => expect(of(c)).toHaveLength(2), { timeout: 40_000, interval: 100 });
    holder.kill('SIGCONT');
    await vi.waitFor(() => expect(of(c)[1].closedAt).not.toBeNull(), { timeout: 25_000, interval: 100 });
    await sleep(12_000);
    expect(of(c)).toHaveLength(2);
    expect(of(c)[0].closedAt).toBeNull();
    const row = await db.query('SELECT status FROM therapy_sessions WHERE session_id = $1', [c]);
    expect(row.rows[0].status).toBe('active');
  }, 120_000);
});
