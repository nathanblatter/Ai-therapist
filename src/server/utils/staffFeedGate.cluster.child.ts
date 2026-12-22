// One SERVER PROCESS of staffFeedGate.cluster.live.test.ts. Never imported by
// the application: the test forks two of these (node --import tsx) against a
// throwaway database, each with its own socket.io server joined to the other
// through the real Postgres adapter, the real monitoring-duty routes and the
// real broadcast code. The parent drives it over the process channel.
//
// What is real: the adapter and its LISTEN/NOTIFY traffic, serverSideEmit
// between the two processes, socketsLeave across them, the duty rooms, the
// duty and session-state reads, the routes. What is stood in for: sign-in
// (the handshake and an HTTP header name the account; the session store and
// Squawk are not the subject) and the switch read on the emit path (forced
// on in memory; the route still reads system_config).
import { createServer } from 'node:http';
import express from 'express';
import { Server, type Socket } from 'socket.io';
import { createAdapter } from '@socket.io/postgres-adapter';
import { pool } from '../config/db.js';
import monitoringDutyRoutes from '../routes/admin/monitoringDuty.routes.js';
import { broadcastAdminEventForSession } from './adminBroadcast.js';
import {
  registerFeedClusterSync,
  setStaffFeedGateForTest,
  stopDutyMembership,
  trackDutyMembership,
  type DutySocket,
  type FeedClusterIo,
} from './staffFeedGate.js';

const CONTENT = 'researchers:content:';
const NO_WITHHELD = 'researchers:no-withheld:';

async function main(): Promise<void> {
  if (!process.send) throw new Error('run by staffFeedGate.cluster.live.test.ts only');
  const dbName = new URL(process.env.DATABASE_URL ?? 'postgresql://x/none').pathname.replace(/^\//, '');
  if (!dbName.startsWith('rt_') && !dbName.includes('scratch')) throw new Error(`refusing database ${dbName}`);

  setStaffFeedGateForTest(true);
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
    if (!room.startsWith(CONTENT) && !room.startsWith(NO_WITHHELD)) return;
    roomChanges += 1;
    const rooms = io.sockets.sockets.get(id)?.rooms;
    if (!rooms) return;
    const names = [...rooms];
    if (names.some((r) => r.startsWith(NO_WITHHELD)) && !names.some((r) => r.startsWith(CONTENT))) violations += 1;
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

  process.on('message', (message: { id: number; cmd: string; sessionId?: string; n?: number }) => {
    void (async () => {
      let result: unknown = null;
      if (message.cmd === 'servers') result = await io.of('/').adapter.serverCount();
      else if (message.cmd === 'stats') result = { roomChanges, violations };
      else if (message.cmd === 'emit' && message.sessionId) {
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
