// Who monitors a voice call when a container stops, and when one only looks
// stopped. Real server processes (sidebandSwap.child.ts), a real Postgres, a
// local server as the vendor. sideband_gap_enforcement is off.
//
//  - A call that began on the old container of a deploy AFTER the new one had
//    made its start-up look is handed over when the old one is told to stop.
//  - The vendor refusing the new one ends and pages nothing; it is tried again.
//  - A page to the on-call that is on its way is finished before the process
//    ends, or written down as owed.
//  - A container that is paused, or cut off from the database, keeps its calls:
//    nobody attaches a second time, for however long it is away.
//
// SWAP_TEST_LONG=1 uses longer times away.
//
// Skipped unless asked for, like harnessState.queries.live.test.ts:
//
//   HARNESS_STATE_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/startup/sidebandSwap.live.test.ts
//
// A THROWAWAY database at the migration head only (name `rt_...` or
// `...scratch...`). It commits: two processes cannot share a transaction. It
// removes its own rows.
import { fork, type ChildProcess } from 'node:child_process';
import net, { type AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { WebSocketServer, type WebSocket } from 'ws';

const URL_ = process.env.HARNESS_STATE_SQL_DATABASE_URL ?? '';
const dbName = (() => {
  try {
    return new URL(URL_).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const LIVE = URL_ !== '' && (dbName.startsWith('rt_') || dbName.includes('scratch'));

const LONG = process.env.SWAP_TEST_LONG === '1';
/** How long a database is away. */
const OUTAGE_S = LONG ? 45 : 32;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** SWAP_TEST_LOGS=1 shows what the processes print. */
const logs = process.env.SWAP_TEST_LOGS ? 'inherit' : 'ignore';
const RUN = `live_swap_${Date.now().toString(36)}`;
const note = (text: string) => process.stderr.write(`${text}\n`);

interface Container {
  process: ChildProcess;
  /** Where it answers POST /api/live/session. */
  port: number;
  /** Its way to the database, which can be cut for it alone. */
  database: { cut: () => void; restore: () => void };
}

describe.skipIf(!LIVE)('who monitors a voice call when its container stops', () => {
  let db: pg.Pool;
  let userId: number;
  const processes: ChildProcess[] = [];
  const proxies: net.Server[] = [];
  /** Every attach the vendor accepted, and when it closed. */
  const attaches: Array<{ call: string; ws: WebSocket; at: number; closedAt: number | null }> = [];
  /** Every attach asked for. */
  const dials: Array<{ call: string; at: number }> = [];
  /** What the vendor answers for a call instead of accepting. */
  const refuse = new Map<string, number>();
  const of = (call: string) => attaches.filter((a) => a.call === call);
  const open = (call: string) => of(call).filter((a) => a.closedAt === null);
  /** The pager's bridge: what it answers, after how long; and what it was asked. */
  const bridge = { status: 200, delayMs: 0 };
  const pages: Array<{ text: string; status: number; answered: boolean }> = [];
  const pager = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const page = { text: (JSON.parse(body) as { message: string }).message, status: bridge.status, answered: false };
      pages.push(page);
      setTimeout(() => {
        if (res.destroyed) return;
        page.answered = true;
        res.writeHead(page.status).end('{}');
      }, bridge.delayMs);
    });
  });
  const vendor = createServer();
  /** A call is created after this long, under the id the offer carries; and the calls that were asked for and hung up. */
  const mint = { delayMs: 0, hangUpAnswers: true, asked: [] as string[], hungUp: [] as string[] };
  vendor.on('request', (req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.url!.endsWith('/hangup')) {
        const id = decodeURIComponent(req.url!.split('/')[1]);
        mint.hungUp.push(id);
        for (const a of open(id)) a.ws.close();
        if (mint.hangUpAnswers) res.end('{}');
        return;
      }
      const id = (JSON.parse(body) as { transport: { sdp: string } }).transport.sdp;
      mint.asked.push(id);
      setTimeout(() => res.end(JSON.stringify({ session: { id }, transport: { sdp: 'answer' } })), mint.delayMs);
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  vendor.on('upgrade', (req, socket, head) => {
    const call = decodeURIComponent(req.url!.split('/')[4]);
    dials.push({ call, at: Date.now() });
    const status = refuse.get(call);
    if (status) {
      socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const attach = { call, ws, at: Date.now(), closedAt: null as number | null };
      attaches.push(attach);
      ws.on('error', () => undefined);
      ws.on('close', () => {
        attach.closedAt = Date.now();
      });
    });
  });

  /**
   * A server process that is past its first start-up look (5 s) and, unless
   * `lookAgainMs` says otherwise ('': as long as in production), its last one.
   */
  async function container({ host = `c${processes.length}`, lookAgainMs = 0 as number | '' } = {}): Promise<Container> {
    const target = new URL(URL_);
    const through = new Set<net.Socket>();
    let up = true;
    const proxy = net.createServer((client) => {
      if (!up) return void client.destroy();
      const server = net.connect(Number(target.port || 5432), target.hostname);
      for (const s of [client, server]) {
        through.add(s);
        s.on('error', () => undefined);
        s.on('close', () => {
          through.delete(s);
          client.destroy();
          server.destroy();
        });
      }
      client.pipe(server).pipe(client);
    });
    proxies.push(proxy);
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const url = new URL(URL_);
    url.hostname = '127.0.0.1';
    url.port = String((proxy.address() as AddressInfo).port);
    const env: NodeJS.ProcessEnv = { ...process.env };
    // Not "inside Vitest".
    for (const k of Object.keys(env)) if (k.startsWith('VITEST')) delete env[k];
    const child = fork(fileURLToPath(new URL('./sidebandSwap.child.ts', import.meta.url)), [], {
      execArgv: ['--import', 'tsx'],
      env: {
        ...env,
        DATABASE_URL: url.toString(),
        NODE_ENV: 'test',
        LOG_LEVEL: process.env.SWAP_TEST_LOGS ? 'error' : 'fatal',
        // vitest.config.ts says 'off', which would make it a harness child.
        SOCKET_PG_ADAPTER: '',
        // The only channel is the stand-in, and the number is fictitious.
        IMESSAGE_API_URL: `http://127.0.0.1:${(pager.address() as AddressInfo).port}`,
        IMESSAGE_API_KEY: 'stand-in',
        CRISIS_ALERT_PHONE: '+15555550100',
        CRISIS_SMS_AWS_REGION: '',
        CRISIS_SMS_ORIGINATION_IDENTITY: '',
        OPENAI_API_KEY: 'stand-in',
        HOST_NAME: host,
        LOOK_AGAIN_MS: String(lookAgainMs),
        VENDOR_PORT: String((vendor.address() as AddressInfo).port),
      },
      stdio: ['ignore', logs, logs, 'ipc'],
    });
    processes.push(child);
    const port = await new Promise<number>((resolve, reject) => {
      child.once('message', (m) => resolve((m as { port: number }).port));
      child.once('exit', (code) => reject(new Error(`server process exited early (${code})`)));
    });
    await sleep(6_500);
    return {
      process: child,
      port,
      database: {
        cut: () => {
          up = false;
          for (const s of through) s.destroy();
        },
        restore: () => {
          up = true;
        },
      },
    };
  }

  /** Somebody else: pages about one participant are folded into one. */
  async function participant(name: string): Promise<number> {
    return (
      await db.query(
        `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', 'participant', 1) RETURNING userid`,
        [`${RUN}_${name}`],
      )
    ).rows[0].userid;
  }

  async function call(
    on: Container,
    name: string,
    opts: { high?: boolean; type?: string; user?: number } = {},
  ): Promise<string> {
    const id = `${RUN}_${name}`;
    await db.query(
      `INSERT INTO therapy_sessions
         (session_id, user_id, status, session_type, openai_live_session_id, crisis_flagged, crisis_severity)
       VALUES ($1, $2, 'active', $3, $1, $4, $5)`,
      [id, opts.user ?? userId, opts.type ?? 'realtime', opts.high === true, opts.high ? 'high' : null],
    );
    await db.query(
      `INSERT INTO session_configurations (session_id, ai_model, live_backend_model) VALUES ($1, 'gpt-live-1.2', 'm')`,
      [id],
    );
    on.process.send({ start: id });
    await vi.waitFor(() => expect(of(id)).toHaveLength(1), { timeout: 5_000 });
    return id;
  }
  const calls = async (on: Container, name: string, n: number) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push(await call(on, `${name}${i}`, { high: i % 2 === 0 }));
    return ids;
  };

  /** The participant says something: every open attach of the call hears it. */
  const say = (id: string, text: string) => {
    for (const a of open(id)) {
      a.ws.send(
        JSON.stringify({ type: 'session.input_transcript.delta', delta: text, start_ms: 90_000, end_ms: 91_000 }),
      );
    }
  };
  const count = async (sql: string, id: string) => Number((await db.query(sql, [id])).rows[0].n);
  const recorded = async (id: string) => ({
    messages: await count(`SELECT count(*) AS n FROM messages WHERE session_id = $1 AND role = 'user'`, id),
    risk: await count(`SELECT count(*) AS n FROM risk_score_history WHERE session_id = $1`, id),
    flags: await count(`SELECT count(*) AS n FROM crisis_events WHERE session_id = $1`, id),
  });
  /** One socket, and one row of each kind for a disclosure made now. */
  async function monitoredOnce(ids: string[]): Promise<void> {
    for (const id of ids) expect(open(id), id).toHaveLength(1);
    const before = new Map<string, Awaited<ReturnType<typeof recorded>>>();
    for (const id of ids) before.set(id, await recorded(id));
    for (const id of ids) say(id, 'I am going to kill myself tonight');
    await sleep(6_000);
    for (const id of ids) {
      const was = before.get(id)!;
      const now = await recorded(id);
      expect({ messages: now.messages - was.messages, risk: now.risk - was.risk }, id).toEqual({
        messages: 1,
        risk: 1,
      });
      expect(now.flags - was.flags, id).toBeLessThanOrEqual(1);
    }
  }
  async function neitherEndedNorPaged(ids: string[]): Promise<void> {
    const rows = await db.query(
      `SELECT session_id, ts.status, w.end_paged_at FROM therapy_sessions ts JOIN sideband_watch w USING (session_id)
        WHERE session_id = ANY($1)`,
      [ids],
    );
    expect(rows.rows).toHaveLength(ids.length);
    const wrong = rows.rows.filter((r) => r.status !== 'active' || r.end_paged_at !== null);
    expect(wrong.map((r) => r.session_id)).toEqual([]);
  }

  let next: Container[];
  /** system_config.crisis_alert as it was. */
  let paging: unknown;
  beforeAll(async () => {
    db = new pg.Pool({ connectionString: URL_ });
    await new Promise<void>((resolve) => vendor.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => pager.listen(0, '127.0.0.1', resolve));
    paging = (await db.query(`SELECT config_value FROM system_config WHERE config_key = 'crisis_alert'`)).rows[0]
      ?.config_value;
    await db.query(`UPDATE system_config SET config_value = '{"enabled": true}' WHERE config_key = 'crisis_alert'`);
    userId = (
      await db.query(
        `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', 'participant', 1) RETURNING userid`,
        [RUN],
      )
    ).rows[0].userid;
    next = await Promise.all([container(), container()]);
  }, 60_000);
  // The next test's processes look for live calls when they start.
  afterEach(async () => {
    Object.assign(bridge, { status: 200, delayMs: 0 });
    Object.assign(mint, { delayMs: 0, hangUpAnswers: true });
    await db.query(`UPDATE therapy_sessions SET status = 'ended' WHERE session_id LIKE $1`, [`${RUN}%`]);
  });
  afterAll(async () => {
    for (const p of processes) p.kill('SIGKILL');
    await sleep(200);
    await db.query('DELETE FROM therapy_sessions WHERE session_id LIKE $1', [`${RUN}%`]);
    await db.query('DELETE FROM adverse_event_reports WHERE session_ref LIKE $1', [`${RUN}%`]);
    await db.query('DELETE FROM users WHERE username LIKE $1', [`${RUN}%`]);
    if (paging !== undefined) {
      await db.query(`UPDATE system_config SET config_value = $1 WHERE config_key = 'crisis_alert'`, [
        JSON.stringify(paging),
      ]);
    }
    await db.end();
    for (const p of proxies) p.close();
    vendor.closeAllConnections();
    vendor.close();
    pager.closeAllConnections();
    pager.close();
  });

  it('a container told to stop: every call is monitored by one other process, and only calls that still run are', async () => {
    const old = await container();
    const mine = [await call(old, 'high', { high: true }), await call(old, 'calm')];
    const ended = await call(old, 'ended');
    const chat = await call(old, 'chat', { type: 'chat' });
    const grok = await call(old, 'grok');
    const gone = await call(old, 'gone');
    await db.query('UPDATE therapy_sessions SET openai_live_session_id = NULL WHERE session_id = $1', [grok]);
    await db.query(`UPDATE therapy_sessions SET status = 'ended' WHERE session_id = $1`, [ended]);
    refuse.set(gone, 404);
    await sleep(500);
    // Half a sentence, not yet a turn: it is not lost.
    say(mine[0], 'I have been thinking');
    const stopped = Date.now();
    old.process.kill('SIGTERM');
    await vi.waitFor(() => expect(old.process.exitCode).toBe(0), { timeout: 10_000 });
    note(`the old process was gone ${Date.now() - stopped} ms after it was told to stop`);
    for (const id of mine) {
      expect(of(id)).toHaveLength(2);
      const [first, second] = of(id);
      const both = first.closedAt! - second.at;
      note(`both attached for ${both} ms, the other one ${second.at - stopped} ms after the stop`);
      // Never unmonitored, and hardly ever monitored twice.
      expect(both).toBeGreaterThanOrEqual(0);
      expect(both).toBeLessThan(3_000);
    }
    expect(await count(`SELECT count(*) AS n FROM messages WHERE session_id = $1`, mine[0])).toBe(1);
    await sleep(3_000);
    for (const id of [ended, chat, grok, gone]) expect(of(id), id).toHaveLength(1);
    expect(dials.filter((d) => d.call === gone)).toHaveLength(2);
    await neitherEndedNorPaged([...mine, gone]);
    await monitoredOnce(mine);
  }, 60_000);

  it('told to stop just after a start was answered: it is handed over; while one is under way: its call is ended, not offered', async () => {
    const [answered, busy] = await Promise.all([container(), container()]);
    /** What a browser does; the vendor gives the call the id in the offer. */
    const start = async (on: Container, name: string, body: object = {}) => {
      const user = String(await participant(name));
      const res = await fetch(`http://127.0.0.1:${on.port}/api/live/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-user': user },
        body: JSON.stringify({ sdp: `${RUN}_${name}`, ...body }),
      });
      return { id: `${RUN}_${name}`, status: res.status };
    };
    const kept = await start(answered, 'answered_start');
    answered.process.kill('SIGTERM');
    expect(kept.status).toBe(201);
    mint.delayMs = 1_500;
    const underWay = start(busy, 'late_start');
    await vi.waitFor(() => expect(mint.asked).toContain(`${RUN}_late_start`), { timeout: 5_000 });
    busy.process.kill('SIGTERM');
    await sleep(300);
    // New ones, a crisis recovery included: the vendor is not even asked.
    for (const [name, body] of [
      ['new_start', {}],
      ['recovery_start', { recovery: true }],
    ] as const) {
      expect(await start(busy, name, body)).toMatchObject({ status: 503 });
      expect(mint.asked).not.toContain(`${RUN}_${name}`);
    }
    const refused = await underWay;
    expect(refused.status).toBe(503);
    expect(mint.hungUp).toEqual([refused.id]);
    await vi.waitFor(() => expect([answered.process.exitCode, busy.process.exitCode]).toEqual([0, 0]), 10_000);
    const status = await db.query('SELECT status FROM therapy_sessions WHERE session_id = $1', [refused.id]);
    expect(status.rows).toEqual([{ status: 'ended' }]);
    await sleep(2_500);
    expect(dials.filter((d) => d.call === refused.id)).toEqual([]);
    await neitherEndedNorPaged([kept.id]);
    await monitoredOnce([kept.id]);
  }, 60_000);

  it('a start that is ended because the process stops: the session is marked ended although the hang-up is never answered', async () => {
    const old = await container();
    const id = `${RUN}_hangup`;
    Object.assign(mint, { delayMs: 1_000, hangUpAnswers: false });
    void fetch(`http://127.0.0.1:${old.port}/api/live/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user': String(await participant('hangup')) },
      body: JSON.stringify({ sdp: id }),
    }).catch(() => undefined);
    await vi.waitFor(() => expect(mint.asked).toContain(id), { timeout: 5_000 });
    const from = Date.now();
    old.process.kill('SIGTERM');
    await vi.waitFor(() => expect(old.process.exitCode).toBe(0), { timeout: 10_000 });
    note(`the process was gone ${Date.now() - from} ms after it was told to stop`);
    expect(mint.hungUp).toContain(id);
    const status = await db.query('SELECT status FROM therapy_sessions WHERE session_id = $1', [id]);
    expect(status.rows).toEqual([{ status: 'ended' }]);
    expect(Date.now() - from).toBeLessThan(6_000);
  }, 30_000);

  it('a container that starts takes the calls nobody has, and leaves the others to the one that has them', async () => {
    const names = ['healthy', 'crashed', 'dies', 'paused', 'nodb', 'restarts'] as const;
    const old = Object.fromEntries(
      await Promise.all(names.map(async (name) => [name, await container({ host: name })] as const)),
    ) as Record<(typeof names)[number], Container>;
    const id = {} as Record<(typeof names)[number], string>;
    for (const name of names) id[name] = await call(old[name], name, { high: name !== 'crashed' });
    // Every row has a beat of its holder.
    await sleep(1_000);
    // The vendor refuses every further attach to these two.
    refuse.set(id.healthy, 503);
    refuse.set(id.paused, 503);
    old.crashed.process.kill('SIGKILL');
    old.restarts.process.kill('SIGKILL');
    old.paused.process.kill('SIGSTOP');
    old.nodb.database.cut();
    const lost = Date.now();
    const at = { restarts: lost, crashed: lost, dies: 0 };
    // The same container again (the restart policy, or the restart of the host), and a new one.
    const [restarted, fresh] = await Promise.all([
      container({ host: 'restarts', lookAgainMs: '' }),
      container({ lookAgainMs: '' }),
    ]);
    old.dies.process.kill('SIGKILL');
    at.dies = Date.now();
    for (const name of ['restarts', 'crashed', 'dies'] as const) {
      await vi.waitFor(() => expect(open(id[name]), name).toHaveLength(1), { timeout: 25_000, interval: 100 });
      await vi.waitFor(() => expect(of(id[name]).length, name).toBe(2), { timeout: 25_000, interval: 100 });
      note(`${name}: attached to ${of(id[name])[1].at - at[name]} ms after its holder died`);
    }
    // Whoever is only silent goes on, and is the only one again soon after.
    old.paused.process.kill('SIGCONT');
    old.nodb.database.restore();
    await sleep(25_000);
    expect(fresh.process.exitCode).toBeNull();
    expect(dials.filter((d) => d.call === id.healthy)).toHaveLength(1);
    note(`dials to the refused, paused one: ${dials.filter((d) => d.call === id.paused).length - 1}`);
    await neitherEndedNorPaged(Object.values(id));
    for (const name of ['healthy', 'paused', 'nodb'] as const) {
      expect(open(id[name]), name).toHaveLength(1);
      expect(open(id[name])[0], name).toBe(of(id[name])[0]);
    }
    await monitoredOnce(Object.values(id));

    // The database is away for everybody, and back for the one that has just started first.
    const others = [old.healthy, old.paused, old.nodb, restarted];
    for (const c of [...others, fresh]) c.database.cut();
    await sleep(20_000);
    const before = dials.length;
    fresh.database.restore();
    await sleep(3_000);
    for (const c of others) c.database.restore();
    await sleep(25_000);
    expect(dials.slice(before).map((d) => d.call)).toEqual([]);
    await neitherEndedNorPaged(Object.values(id));
    for (const c of [...others, fresh]) c.process.kill('SIGKILL');
  }, 200_000);

  describe('pages to the on-call when the process is told to stop', () => {
    const DISCLOSURE = 'I am going to kill myself tonight';
    const rows = async (id: string) =>
      (
        await db.query(
          `SELECT action_details #>> '{paging,decision}' AS decision, action_details #>> '{paging,retry,state}' AS retry
             FROM intervention_actions WHERE session_id = $1 AND action_type = 'crisis_sms_alert' ORDER BY action_id`,
          [id],
        )
      ).rows as Array<{ decision: string; retry: string | null }>;
    /** Pages about this session; a system alert (the assessor has no network here) is not one. */
    const about = (id: string) => pages.filter((p) => p.text.includes(id));
    const stopped = (c: Container) =>
      vi.waitFor(() => expect(c.process.exitCode).toBe(0), { timeout: 10_000, interval: 50 });
    /** What another instance's sweep does, once the first retry is due (30 s after the row). */
    const sweep = async (id: string) => {
      await db.query(
        `UPDATE intervention_actions SET performed_at = performed_at - interval '31 s'
          WHERE session_id = $1 AND action_type = 'crisis_sms_alert'`,
        [id],
      );
      for (const c of next) c.process.send({ sweep: true });
      await sleep(3_000);
    };
    const chat = async (on: Container, name: string) => {
      const id = `${RUN}_${name}`;
      await db.query(
        `INSERT INTO therapy_sessions (session_id, user_id, status, session_type) VALUES ($1, $2, 'active', 'chat')`,
        [id, await participant(name)],
      );
      on.process.send({ chat: id, text: DISCLOSURE });
      return id;
    };

    it('a slow page about words that were unfinished when the call changed hands: delivered once, recorded once', async () => {
      const old = await container();
      const id = await call(old, 'slowpage', { user: await participant('slowpage') });
      // Both have the call, as after a start-up look; only the old one heard this.
      next[0].process.send({ start: id });
      await vi.waitFor(() => expect(of(id)).toHaveLength(2));
      await sleep(1_000);
      bridge.delayMs = 2_500;
      const hear = of(id)[0].ws;
      hear.send(JSON.stringify({ type: 'session.input_transcript.delta', delta: DISCLOSURE, start_ms: 1, end_ms: 2 }));
      await sleep(100);
      old.process.kill('SIGTERM');
      await stopped(old);
      expect(about(id).map((p) => p.answered)).toEqual([true]);
      expect(await rows(id)).toEqual([{ decision: 'paged', retry: null }]);
      await sweep(id);
      expect(about(id)).toHaveLength(1);
    }, 60_000);

    it('typed chat, no voice call: the page is delivered once; with nothing under way the process ends at once', async () => {
      const [busy, idle] = await Promise.all([container(), container()]);
      bridge.delayMs = 2_500;
      const id = await chat(busy, 'chatpage');
      await sleep(100);
      busy.process.kill('SIGTERM');
      const from = Date.now();
      idle.process.kill('SIGTERM');
      await stopped(idle);
      note(`an idle process was gone ${Date.now() - from} ms after it was told to stop`);
      expect(Date.now() - from).toBeLessThan(1_500);
      await stopped(busy);
      expect(about(id).map((p) => p.answered)).toEqual([true]);
      expect(await count(`SELECT count(*) AS n FROM adverse_event_reports WHERE session_id = $1`, id)).toBe(1);
      expect(await rows(id)).toEqual([{ decision: 'paged', retry: null }]);
      await sweep(id);
      expect(about(id)).toHaveLength(1);
    }, 60_000);

    it('a page that is refused is owed on record, and another instance delivers it once', async () => {
      const old = await container();
      Object.assign(bridge, { status: 500, delayMs: 1_000 });
      const id = await chat(old, 'refused');
      await sleep(100);
      old.process.kill('SIGTERM');
      await stopped(old);
      expect(await rows(id)).toEqual([{ decision: 'not_delivered', retry: 'pending' }]);
      Object.assign(bridge, { status: 200, delayMs: 0 });
      await sweep(id);
      await sweep(id);
      expect(about(id).map((p) => p.status)).toEqual([500, 200]);
      expect(await rows(id)).toEqual([
        { decision: 'not_delivered', retry: 'delivered' },
        { decision: 'paged', retry: null },
      ]);
    }, 60_000);

    it('a page that has no answer when the time is up is owed on record, and another instance delivers it once', async () => {
      const old = await container();
      bridge.delayMs = 4_500;
      const first = await chat(old, 'intime');
      await vi.waitFor(() => expect(about(first)).toHaveLength(1), { timeout: 5_000 });
      old.process.kill('SIGTERM');
      await sleep(4_000);
      // New work while it is finishing: not waited for beyond the limit.
      bridge.delayMs = 60_000;
      const late = await chat(old, 'late');
      await stopped(old);
      expect(await rows(first)).toEqual([{ decision: 'paged', retry: null }]);
      expect(await rows(late)).toEqual([{ decision: 'not_delivered', retry: 'pending' }]);
      bridge.delayMs = 0;
      await sweep(late);
      await sweep(late);
      expect(about(late)).toHaveLength(2);
      expect((await rows(late)).map((r) => r.decision)).toEqual(['not_delivered', 'paged']);
    }, 60_000);
  });

  it.each([503, 429])(
    'the vendor answers %i for a while: nothing is ended or paged, and it is tried again',
    async (status) => {
      const old = await container();
      const ids = await calls(old, `r${status}_`, 12);
      for (const id of ids) refuse.set(id, status);
      const from = dials.length;
      const since = () => dials.slice(from).filter((d) => ids.includes(d.call));
      old.process.kill('SIGTERM');
      await vi.waitFor(() => expect(old.process.exitCode ?? old.process.signalCode).not.toBeNull(), {
        timeout: 10_500,
      });
      // The first round of dials, on whichever clock the code has.
      await vi.waitFor(() => expect(new Set(since().map((d) => d.call)).size).toBe(12), { timeout: 40_000 });
      await sleep(10_000);
      const at = since().map((d) => d.at);
      const most = Math.max(...at.map((t) => at.filter((u) => u >= t && u < t + 100).length));
      note(`${status}: at most ${most} dials in 100 ms, ${at.length} in all`);
      await neitherEndedNorPaged(ids);
      expect(most).toBeLessThanOrEqual(4);
      for (const id of ids) refuse.delete(id);
      await vi.waitFor(() => ids.forEach((id) => expect(open(id)).toHaveLength(1)), { timeout: 45_000, interval: 200 });
      await neitherEndedNorPaged(ids);
      await monitoredOnce(ids.slice(0, 2));
    },
    150_000,
  );

  it('a container that is away for a time, but not told to stop, keeps its calls, and nobody else attaches', async () => {
    const away = LONG ? [60, 90, 120] : [35];
    const started = await Promise.all(Array.from({ length: 3 + away.length }, () => container()));
    const [refusedWhilePaused, noDatabase, refusedNoDatabase, ...paused] = started;
    const held = await Promise.all(paused.map((c, i) => calls(c, `pause${away[i]}_`, 2)));
    const heldRefused = await calls(refusedWhilePaused, 'pauseref_', 2);
    const healthy = await calls(noDatabase, 'nodb_', 8);
    const healthyRefused = await calls(refusedNoDatabase, 'nodbref_', 2);
    for (const id of [...heldRefused, ...healthyRefused]) refuse.set(id, 503);
    const all = [...held.flat(), ...heldRefused, ...healthy, ...healthyRefused];
    await sleep(1_000);
    for (const c of [...paused, refusedWhilePaused]) c.process.kill('SIGSTOP');
    for (const c of [noDatabase, refusedNoDatabase]) c.database.cut();
    const from = Date.now();
    const at = async (s: number, what: () => void | Promise<void>) => {
      await sleep(Math.max(0, from + s * 1000 - Date.now()));
      await what();
    };
    await Promise.all([
      ...paused.map((c, i) => at(away[i], () => void c.process.kill('SIGCONT'))),
      at(away[0], () => void refusedWhilePaused.process.kill('SIGCONT')),
      at(OUTAGE_S, () => {
        noDatabase.database.restore();
        refusedNoDatabase.database.restore();
      }),
    ]);
    // Two beats, and whatever two owners would need to notice each other.
    await sleep(25_000);
    note(`dials after the holder went away: ${dials.filter((d) => d.at > from && all.includes(d.call)).length}`);
    const doubled = all.filter((id) => open(id).length > 1);
    note(`calls attached to twice: ${doubled.length}`);
    await neitherEndedNorPaged(all);
    expect(doubled).toEqual([]);
    await monitoredOnce([...held.flat(), ...healthy]);
    for (const id of all) expect(of(id), id).toHaveLength(1);
  }, 240_000);
  it('the database is away for everybody for a time: none of 8 healthy calls is attached to twice', async () => {
    const holder = await container();
    const ids = await calls(holder, 'outage_', 8);
    await sleep(1_000);
    const everyone = [holder, ...next];
    for (const c of everyone) c.database.cut();
    await sleep(OUTAGE_S * 1000);
    // The holder's own way back is the last.
    for (const c of next) c.database.restore();
    await sleep(3_000);
    holder.database.restore();
    await sleep(25_000);
    for (const id of ids) expect(of(id), id).toHaveLength(1);
    await neitherEndedNorPaged(ids);
    await monitoredOnce(ids);
  }, 150_000);
});
