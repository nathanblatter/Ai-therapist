// What every upgrade request on the shared HTTP server gets, whichever listener
// it is for (Socket.io, the Grok voice proxy, Vite in development) or none:
// its socket errors are handled, and it is closed when nobody answers it.
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Socket } from 'node:net';
import { createLogger } from './logger.js';

const log = createLogger('upgradeSockets');

/** An upgrade that nothing has been written to for this long has no taker.
 *  Longer than the slowest answer a listener gives (a session read, then the
 *  ownership check, each limited by the database pool to about 13 s). */
export const UPGRADE_ANSWER_MS = 30_000;

/** Call before any other 'upgrade' listener is added. It answers nothing itself. */
export function guardUpgradeSockets(httpServer: HttpServer, answerMs: number = UPGRADE_ANSWER_MS): void {
  httpServer.on('upgrade', function guardUpgradeSocket(_req: IncomingMessage, stream) {
    const socket = stream as Socket;
    socket.on('error', (err) => log.debug({ err }, 'upgrade socket error'));
    // A kept-alive connection may have carried answers before.
    const written = socket.bytesWritten;
    const timer = setTimeout(() => {
      if (socket.bytesWritten === written) socket.destroy();
    }, answerMs);
    timer.unref?.();
    socket.once('close', () => clearTimeout(timer));
  });
}
