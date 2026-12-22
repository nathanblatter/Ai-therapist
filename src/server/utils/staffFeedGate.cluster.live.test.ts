// The staff feed's duty rooms across TWO SERVER PROCESSES joined by the real
// Postgres socket.io adapter (review findings G2, G4, G5). Skipped unless
// asked for:
//
//   FEED_CLUSTER_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/utils/staffFeedGate.cluster.live.test.ts
//
// The database must be a THROWAWAY one at the current migration head; the
// file refuses any database whose name does not start with `rt_` or contain
// `scratch`. Unlike the other live files this one COMMITS: two processes
// cannot share a transaction. It creates two researcher accounts, one
// participant and one session under names unique to the run, turns
// system_config.researcher_redaction_gate on, and puts all of it back at the
// end. No model call, no pager, no network beyond localhost.
//
// Each process is staffFeedGate.cluster.child.ts (see its header for what is
// real and what is stood in for). What is shown:
//   G2  duty declared through process A reaches a socket held by process B
//       before the request is answered (not at B's 15 s re-check);
//   G4  duty ended through process B takes a socket held by process A out;
//   G5  with events sent from both processes throughout a declare-on-A,
//       end-on-B (inside a second) sequence, no socket is ever in the
//       no-withheld room without the content room, and every socket receives
//       every event at least once.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';

const URL_ = process.env.FEED_CLUSTER_SQL_DATABASE_URL ?? '';
const dbName = (() => {
  try {
    return new URL(URL_).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const LIVE = URL_ !== '' && (dbName.startsWith('rt_') || dbName.includes('scratch'));

const RUN = `feedcluster_${Date.now().toString(36)}`;
const SESSION = `${RUN}_session`;
const ORG_ROOM = 'admin-broadcast';
const GATE_KEY = 'researcher_redaction_gate';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Proc {
  child: ChildProcess;
  port: number;
  ask: (cmd: string, extra?: Record<string, unknown>) => Promise<unknown>;
}

function startProcess(): Promise<Proc> {
  const child = fork(fileURLToPath(new URL('./staffFeedGate.cluster.child.ts', import.meta.url)), [], {
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, DATABASE_URL: URL_, NODE_ENV: 'test', LOG_LEVEL: 'error' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  let next = 1;
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`server process exited early (${code})`)));
    child.on('message', (m: { ready?: boolean; port?: number; id?: number; result?: unknown; error?: string }) => {
      if (m.ready === true && typeof m.port === 'number') {
        resolve({
          child,
          port: m.port,
          ask: (cmd, extra = {}) =>
            new Promise((res, rej) => {
              const id = next++;
              waiting.set(id, { resolve: res, reject: rej });
              child.send({ id, cmd, ...extra });
            }),
        });
      } else if (m.ready === false) reject(new Error(m.error ?? 'server process failed to start'));
      else if (typeof m.id === 'number') {
        const w = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.error) w?.reject(new Error(m.error));
        else w?.resolve(m.result);
      }
    });
  });
}

interface Viewer {
  socket: ClientSocket;
  /** n -> the copies of event n this socket received: true = with its words. */
  copies: Map<number, boolean[]>;
}

function view(proc: Proc, userId: number): Promise<Viewer> {
  return new Promise((resolve) => {
    const socket = connect(`http://127.0.0.1:${proc.port}`, {
      auth: { userId, orgRoom: ORG_ROOM },
      transports: ['websocket'],
    });
    const copies = new Map<number, boolean[]>();
    socket.on('sideband:transcript', (payload: { n: number; delta?: string }) => {
      copies.set(payload.n, [...(copies.get(payload.n) ?? []), typeof payload.delta === 'string']);
    });
    socket.on('connect', () => resolve({ socket, copies }));
  });
}

const duty = (proc: Proc, method: 'POST' | 'DELETE', userId: number) =>
  fetch(`http://127.0.0.1:${proc.port}/admin/api/monitoring-duty`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': String(userId) },
    body: method === 'POST' ? JSON.stringify({ declared: true }) : undefined,
  });

describe.skipIf(!LIVE)('duty rooms across two server processes, real Postgres adapter', () => {
  let db: pg.Client;
  let A: Proc;
  let B: Proc;
  let onDuty = 0; // the researcher who declares and ends duty
  let never = 0; // a researcher who never declares
  let participant = 0;
  let previousGate: unknown;
  let hadGate = false;
  let n = 0;
  const viewers: Record<string, Viewer> = {};

  /** One numbered transcript event from each process. Returns the two numbers. */
  async function emitFromBoth(): Promise<number[]> {
    const a = ++n;
    const b = ++n;
    await Promise.all([A.ask('emit', { sessionId: SESSION, n: a }), B.ask('emit', { sessionId: SESSION, n: b })]);
    return [a, b];
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString: URL_ });
    await db.connect();
    const org = Number((await db.query(`SELECT org_id FROM organizations WHERE slug = 'irb-study'`)).rows[0].org_id);
    const user = async (name: string, role: string) =>
      Number(
        (
          await db.query(
            `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', $2, $3) RETURNING userid`,
            [`${RUN}_${name}`, role, org],
          )
        ).rows[0].userid,
      );
    onDuty = await user('r1', 'researcher');
    never = await user('r2', 'researcher');
    participant = await user('p', 'participant');
    await db.query(
      `INSERT INTO therapy_sessions (session_id, user_id, status, session_type, is_demo)
       VALUES ($1, $2, 'active', 'realtime', TRUE)`,
      [SESSION, participant],
    );
    const gate = await db.query(`SELECT config_value FROM system_config WHERE config_key = $1`, [GATE_KEY]);
    hadGate = gate.rows.length > 0;
    previousGate = gate.rows[0]?.config_value;
    await db.query(
      `INSERT INTO system_config (config_key, config_value) VALUES ($1, '{"enabled": true}'::jsonb)
       ON CONFLICT (config_key) DO UPDATE SET config_value = EXCLUDED.config_value`,
      [GATE_KEY],
    );

    [A, B] = await Promise.all([startProcess(), startProcess()]);
    // Each process knows of the other (the adapter's heartbeat).
    for (let i = 0; i < 100; i++) {
      if ((await A.ask('servers')) === 2 && (await B.ask('servers')) === 2) break;
      await sleep(100);
    }
    expect(await A.ask('servers')).toBe(2);
    expect(await B.ask('servers')).toBe(2);
    viewers.dutyOnA = await view(A, onDuty);
    viewers.dutyOnB = await view(B, onDuty);
    viewers.neverOnA = await view(A, never);
    viewers.neverOnB = await view(B, never);
    await sleep(300); // each socket's first duty read
  }, 60_000);

  afterAll(async () => {
    for (const v of Object.values(viewers)) v.socket.close();
    for (const proc of [A, B]) {
      if (!proc) continue;
      proc.child.removeAllListeners('exit');
      await Promise.race([proc.ask('stop').catch(() => undefined), sleep(3_000)]);
      proc.child.kill();
    }
    if (db) {
      const ids = [onDuty, never, participant].filter((id) => id > 0);
      await db.query(`DELETE FROM data_access_log WHERE accessed_by = ANY($1::int[])`, [ids]);
      await db.query(`DELETE FROM therapy_sessions WHERE session_id = $1`, [SESSION]);
      await db.query(`DELETE FROM users WHERE userid = ANY($1::int[])`, [ids]);
      if (hadGate) {
        await db.query(`UPDATE system_config SET config_value = $2::jsonb WHERE config_key = $1`, [
          GATE_KEY,
          JSON.stringify(previousGate),
        ]);
      } else await db.query(`DELETE FROM system_config WHERE config_key = $1`, [GATE_KEY]);
      await db.end();
    }
  }, 30_000);

  const copiesOf = (name: string, id: number) => viewers[name].copies.get(id) ?? [];

  it('nobody on duty: an event sent from either process reaches every socket once, without its words', async () => {
    const sent = await emitFromBoth();
    await sleep(400);
    for (const name of Object.keys(viewers)) for (const id of sent) expect(copiesOf(name, id)).toEqual([false]);
  });

  it('G2: declared through process A, the socket on process B has the words before the request is answered', async () => {
    const started = Date.now();
    const res = await duty(A, 'POST', onDuty);
    const answered = Date.now() - started;
    expect(res.status).toBe(200);
    // No waiting for anything: the very next events, from both processes.
    const sent = await emitFromBoth();
    await sleep(400);
    for (const id of sent) {
      expect(copiesOf('dutyOnA', id)).toContain(true);
      expect(copiesOf('dutyOnB', id)).toContain(true); // held by the OTHER process
      expect(copiesOf('neverOnA', id)).toEqual([false]);
      expect(copiesOf('neverOnB', id)).toEqual([false]);
    }
    // Far inside process B's 15 s re-check, which has not run yet.
    expect(answered).toBeLessThan(5_000);
  });

  it('G4: ended through process B, the socket on process A is out when the request is answered', async () => {
    await sleep(700); // the second room step of the declaration
    const res = await duty(B, 'DELETE', onDuty);
    expect(res.status).toBe(200);
    const sent = await emitFromBoth();
    await sleep(400);
    for (const name of Object.keys(viewers)) for (const id of sent) expect(copiesOf(name, id)).toEqual([false]);
  });

  it('G5: declare on A and end on B inside a second, events from both throughout: no socket misses one, none is ever in the no-withheld room alone', async () => {
    const first = n + 1;
    let streaming = true;
    const stream = (async () => {
      while (streaming) {
        await emitFromBoth();
        await sleep(10);
      }
    })();
    await sleep(150);
    for (let round = 0; round < 3; round++) {
      expect((await duty(A, 'POST', onDuty)).status).toBe(200);
      await sleep(round * 300); // 0, 300 and 600 ms: before, during and after the second room step
      expect((await duty(B, 'DELETE', onDuty)).status).toBe(200);
      await sleep(200);
    }
    await sleep(300);
    streaming = false;
    await stream;
    await sleep(800);
    const last = n;
    expect(last - first).toBeGreaterThan(50);

    for (const name of Object.keys(viewers)) {
      const missed: number[] = [];
      for (let id = first; id <= last; id++) if (copiesOf(name, id).length === 0) missed.push(id);
      expect(missed, `${name} missed events`).toEqual([]);
    }
    // The researcher who never declared never saw a word.
    for (const name of ['neverOnA', 'neverOnB']) {
      for (let id = first; id <= last; id++) expect(copiesOf(name, id)).toEqual([false]);
    }
    // The one who did saw words on BOTH processes' sockets at some point.
    for (const name of ['dutyOnA', 'dutyOnB']) {
      let withWords = 0;
      for (let id = first; id <= last; id++) if (copiesOf(name, id).includes(true)) withWords += 1;
      expect(withWords, `${name} events with words`).toBeGreaterThan(0);
    }
    // The invariant, checked by each process at every room change of its sockets.
    for (const proc of [A, B]) {
      const stats = (await proc.ask('stats')) as { roomChanges: number; violations: number };
      expect(stats.roomChanges).toBeGreaterThan(0);
      expect(stats.violations).toBe(0);
    }
    // Duty is over: words are withheld from everyone again.
    const after = await emitFromBoth();
    await sleep(400);
    for (const name of Object.keys(viewers)) for (const id of after) expect(copiesOf(name, id)).toEqual([false]);
  }, 60_000);
});
