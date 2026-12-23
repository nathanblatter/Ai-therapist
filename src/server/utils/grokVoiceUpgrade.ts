// WebSocket upgrade handling for the Grok Voice proxy (docs/grok-voice.md).
//
// Socket.io and Vite's HMR each attach their own 'upgrade' listener to the
// shared HTTP server and ignore paths that are not theirs; this adds a third
// for /api/grok/voice/<session_id>. Authentication reuses the express-session
// middleware exactly the way the Socket.io handshake does, then applies the
// same ownership rule as every session route (utils/sessionOwnership.ts):
// the cookie's ownedSessions list for anonymous participants, user_id for
// logged-in ones, admins always. Anything else gets an HTTP error on the raw
// socket and no WebSocket.

import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Request, RequestHandler, Response } from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import { GROK_VOICE_WS_PATH } from '../../shared/grokVoiceProtocol.js';

import { createLogger } from './logger.js';

const log = createLogger('grokVoiceUpgrade');

/** Session id from a request URL, or null when the path is not ours. */
export function parseGrokVoicePath(url: string | undefined): string | null {
  if (!url) return null;
  const pathOnly = url.split('?')[0];
  if (!pathOnly.startsWith(GROK_VOICE_WS_PATH)) return null;
  const rest = pathOnly.slice(GROK_VOICE_WS_PATH.length);
  if (!rest || rest.includes('/')) return null;
  try {
    const id = decodeURIComponent(rest);
    return /^grok_[0-9a-f-]{36}$/i.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Answer an upgrade with an HTTP error on the raw socket, and close it. */
export function rejectUpgrade(socket: Duplex, status: number, text: string, retryAfterS?: number): void {
  const retry = retryAfterS === undefined ? '' : `Retry-After: ${retryAfterS}\r\n`;
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\n${retry}Connection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    /* socket already gone */
  }
  socket.destroy();
}

export interface GrokUpgradeDeps {
  /** True while this server must accept no participant (503, and the browser
   *  tries again): middleware/switchReadinessGate.ts. */
  refuse?: () => boolean;
  /** Seconds, for the Retry-After of that 503. */
  retryAfterS?: number;
  sessionMiddleware: RequestHandler;
  /** Ownership check, injected so this module stays free of DB imports. */
  canAccess: (req: Request, sessionId: string) => Promise<boolean>;
  onClient: (sessionId: string, ws: WebSocket) => Promise<void>;
}

/**
 * Attach the upgrade listener. Returns the WebSocketServer so a shutdown can
 * close it. Requests for other paths are ignored (not destroyed) — Socket.io
 * and Vite handle theirs on their own listeners.
 */
export function attachGrokVoiceUpgrade(httpServer: HttpServer, deps: GrokUpgradeDeps): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const sessionId = parseGrokVoicePath(req.url);
    if (!sessionId) return;

    socket.on('error', (err) => log.warn({ err }, 'upgrade socket error'));
    if (deps.refuse?.()) return rejectUpgrade(socket, 503, 'Service Unavailable', deps.retryAfterS);

    // Load the express-session from the cookie. express-session only needs a
    // response object for Set-Cookie on new sessions, which never happens here
    // (saveUninitialized is false), so an empty object suffices — the Socket.io
    // handshake in index.ts does exactly the same.
    deps.sessionMiddleware(req as unknown as Request, {} as Response, (err?: unknown) => {
      if (err) {
        log.error({ err }, 'Session middleware error on upgrade');
        return rejectUpgrade(socket, 500, 'Session error');
      }
      deps
        .canAccess(req as unknown as Request, sessionId)
        .then((ok) => {
          if (!ok) {
            log.warn(`Upgrade denied for ${sessionId.substring(0, 12)}...: not the session owner`);
            return rejectUpgrade(socket, 403, 'Forbidden');
          }
          wss.handleUpgrade(req, socket, head, (ws) => {
            // A socket has an 'error' listener from its first moment, whatever
            // onClient then does with it.
            ws.on('error', (e) => log.warn({ err: e }, `Client socket error for ${sessionId.substring(0, 12)}...`));
            deps.onClient(sessionId, ws).catch((e) => {
              log.error({ err: e }, `Client attach failed for ${sessionId.substring(0, 12)}...`);
              try {
                ws.close(1011, 'attach failed');
              } catch {
                /* ignore */
              }
            });
          });
        })
        .catch((e) => {
          log.error({ err: e }, 'Ownership check failed on upgrade');
          rejectUpgrade(socket, 500, 'Access check failed');
        });
    });
  });

  return wss;
}
