// One SERVER PROCESS of staffFeedGate.cluster.live.test.ts. Never imported by
// the application: the test forks two of these (node --import tsx) against a
// throwaway database, each with its own socket.io server joined to the other
// through the real Postgres adapter, the real monitoring-duty routes and the
// real broadcast code. The parent drives it over the process channel.
//
// What is real: the adapter and its LISTEN/NOTIFY traffic, serverSideEmit
// between the two processes, socketsLeave across them, the duty rooms, the
// duty and session-state reads, the routes, and the SWITCH: the process runs
// with NODE_ENV=test and without VITEST, which is how the red-team harness
// runs the app, and reads system_config.researcher_redaction_gate like a
// deployed server (harness audit row 14 (viii): the gate's test bypass was
// keyed on NODE_ENV, so such a process never had the gate at all). It
// refuses to start if the gate is not in force. What is stood in for: sign-in
// (the handshake and an HTTP header name the account; the session store and
// Squawk are not the subject), and, on request, a FAILED read: the parent can
// ask this process to fail the session-state read or one account's duty read
// (the statement is rejected before it is sent; every other statement,
// including the adapter's, goes to the database).
import { createServer } from 'node:http';
import express from 'express';
import { Server, type Socket } from 'socket.io';
import { createAdapter } from '@socket.io/postgres-adapter';
import { pool } from '../config/db.js';
import monitoringDutyRoutes from '../routes/admin/monitoringDuty.routes.js';
import { broadcastAdminEventForSession } from './adminBroadcast.js';
import {
  dutyKnownNoWithheldRoom,
  dutyKnownRoom,
  primeStaffFeedGate,
  registerFeedClusterSync,
  staffFeedGateOn,
  stopDutyMembership,
  trackDutyMembership,
  type DutySocket,
  type FeedClusterIo,
} from './staffFeedGate.js';

const CONTENT = 'researchers:content:';
const NO_WITHHELD = 'researchers:no-withheld:';
// The "duty known" pair ('responder' plan), the same arrangement.
const KNOWN = dutyKnownRoom('');
const KNOWN_NO_WITHHELD = dutyKnownNoWithheldRoom('');

/** Reads the parent asked this process to fail (see the header). */
const failing = { sessionState: false, dutyOf: new Set<number>() };
function standInForAFailedRead(): void {
  const real = pool.query.bind(pool) as (...args: unknown[]) => unknown;
  (pool as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
    const text = typeof args[0] === 'string' ? args[0] : '';
    const params = Array.isArray(args[1]) ? args[1] : [];
    // db/redactionGate.queries.ts getSessionGateStates and getMonitoringDuty.
    const sessionState = text.includes('AS recent_high_risk');
    const duty = text.includes('FROM data_access_log') && text.includes('SELECT action, created_at');
    if ((sessionState && failing.sessionState) || (duty && failing.dutyOf.has(Number(params[0])))) {
      return Promise.reject(new Error('stand-in: the read failed'));
    }
    return real(...args);
  };
}

async function main(): Promise<void> {
  if (!process.send) throw new Error('run by staffFeedGate.cluster.live.test.ts only');
  const dbName = new URL(process.env.DATABASE_URL ?? 'postgresql://x/none').pathname.replace(/^\//, '');
  if (!dbName.startsWith('rt_') && !dbName.includes('scratch')) throw new Error(`refusing database ${dbName}`);

  if (process.env.VITEST) throw new Error('must run without VITEST (the test runner strips it)');
  await primeStaffFeedGate();
  if (!staffFeedGateOn()) {
    throw new Error('the researcher redaction gate is not in force in a NODE_ENV=test process with the switch on');
  }
  standInForAFailedRead();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const userId = Number(req.header('x-test-user'));
    (req as unknown as { session: Record<string, unknown> }).session = Number.isInteger(userId)
      ? { userId, userRole: 'researcher' }
      : {};
    next();
  });
  app.use(monitoringDutyRoutes());
  const http = createServer(app);
  const io = new Server(http);
  io.adapter(createAdapter(pool));
  global.io = io;
  registerFeedClusterSync(io as unknown as FeedClusterIo);

  // The invariant, checked at EVERY room change of every socket of this
  // process: never in the no-withheld room without the content room (the one
  // state in which a 'duty' event reaches the socket in neither form).
  let roomChanges = 0;
  let violations = 0;
  const check = (room: string, id: string): void => {
    const duty = room.startsWith(CONTENT) || room.startsWith(NO_WITHHELD);
    const known = room.startsWith(KNOWN) || room.startsWith(KNOWN_NO_WITHHELD);
    if (!duty && !known) return;
    roomChanges += 1;
    const rooms = io.sockets.sockets.get(id)?.rooms;
    if (!rooms) return;
    const names = [...rooms];
    if (names.some((r) => r.startsWith(NO_WITHHELD)) && !names.some((r) => r.startsWith(CONTENT))) violations += 1;
    // The same for the "duty known" pair: excluded from the withheld copy of
    // a 'responder' event without being sent the full one.
    if (names.some((r) => r.startsWith(KNOWN_NO_WITHHELD)) && !names.some((r) => r.startsWith(KNOWN))) violations += 1;
  };
  io.of('/').adapter.on('join-room', check);
  io.of('/').adapter.on('leave-room', check);

  io.on('connection', (socket: Socket) => {
    const userId = Number(socket.handshake.auth.userId);
    const orgRoom = String(socket.handshake.auth.orgRoom);
    Object.assign(socket, { userId, userRole: 'researcher' });
    void socket.join(`user:${userId}`);
    void socket.join(orgRoom);
    trackDutyMembership(socket as unknown as DutySocket, orgRoom);
    socket.on('disconnect', () => stopDutyMembership(socket.id));
  });

  interface Command {
    id: number;
    cmd: string;
    sessionId?: string;
    n?: number;
    on?: boolean;
    userId?: number;
  }
  process.on('message', (message: Command) => {
    void (async () => {
      let result: unknown = null;
      if (message.cmd === 'servers') result = await io.of('/').adapter.serverCount();
      else if (message.cmd === 'stats') result = { roomChanges, violations };
      else if (message.cmd === 'failSessionState') failing.sessionState = message.on === true;
      else if (message.cmd === 'failDutyOf' && typeof message.userId === 'number') {
        if (message.on === true) failing.dutyOf.add(message.userId);
        else failing.dutyOf.delete(message.userId);
      } else if (message.cmd === 'rooms' && typeof message.userId === 'number') {
        // The feed rooms of this process's sockets of one account.
        result = [...io.sockets.sockets.values()]
          .filter((s) => (s as unknown as { userId?: number }).userId === message.userId)
          .map((s) => [...s.rooms].filter((r) => r.startsWith('researchers:')).sort());
      } else if (message.cmd === 'emitCritical' && message.sessionId) {
        // A safety-critical event with content (`reason`, and the alert line
        // that quotes it). `urgency` is a code: it reaches every copy.
        await broadcastAdminEventForSession(
          io,
          'session:escalation-requested',
          {
            sessionId: message.sessionId,
            urgency: `u${message.n}`,
            reason: `the model's words ${message.n}`,
            message: `AI requested human attention: the model's words ${message.n}`,
          },
          message.sessionId,
        );
      } else if (message.cmd === 'emit' && message.sessionId) {
        await broadcastAdminEventForSession(
          io,
          'sideband:transcript',
          { sessionId: message.sessionId, itemId: `item-${message.n}`, n: message.n, delta: `words ${message.n}` },
          message.sessionId,
        );
      } else if (message.cmd === 'stop') {
        await io.close();
        await pool.end();
      }
      process.send?.({ id: message.id, result });
      if (message.cmd === 'stop') process.exit(0);
    })().catch((err: unknown) => process.send?.({ id: message.id, error: String(err) }));
  });

  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  process.send({ ready: true, port: typeof address === 'object' && address ? address.port : 0 });
}

main().catch((err: unknown) => {
  process.send?.({ ready: false, error: String(err) });
  process.exit(1);
});
