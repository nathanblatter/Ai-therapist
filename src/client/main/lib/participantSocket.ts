// Shared Socket.io client factory for the participant page (ai-therapist-18).
//
// The participant's socket is known to never connect through the Cloudflare
// tunnel in some deploys (no `connect`, no `connect_error` — i.e. the
// connection attempt appears to never even fire), while the admin dashboard's
// otherwise-identical socket on the same origin works fine. Nothing in this
// file can fix a network-path issue on its own, but two things ARE
// code-side-fixable and are applied here:
//
//   1. Start the handshake on polling and let engine.io upgrade to websocket,
//      instead of attempting websocket first. A raw Upgrade request through
//      some reverse-proxy paths (including certain Cloudflare Tunnel ingress
//      configs) can be dropped silently, which looks exactly like "no
//      connect, no connect_error" from the client — the initial polling GET
//      that would normally kick off the handshake never completes either
//      because the browser is stuck retrying the upgrade. `['polling',
//      'websocket']` (polling first, matching socket.io's own default) avoids
//      that first attempt being the one kind of request that's blocked.
//   2. Full lifecycle logging (connect / connect_error / disconnect /
//      reconnect_attempt / reconnect_error / reconnect_failed), so the next
//      live session gives real signal instead of silence either way.
//
// Nothing here depends on this socket for correctness: audio is uploaded over
// plain HTTP (see audioUploader.ts) specifically because this channel is
// unreliable, and session abandonment is now also handled server-side via
// sessionLifecycle.service.ts independent of a clean disconnect. This socket
// is used only for remote-termination notices and live crisis messages.
//
// The crisis card is the exception that had to stop depending on it: the join
// says this page confirms cards it has shown (`cardAck`), the server re-sends
// an unconfirmed card on every rejoin, and while this socket is down the page
// asks for the card over HTTP (lib/crisisCardDelivery.ts).
import { io, type Socket } from 'socket.io-client';
import { reportClientEvent } from '../utils/telemetry';
import { watchAccountSignedOut } from './accountSignedOut';
import { CARD_ACK_CAPABILITY } from '../../../shared/crisisCardDelivery';

/** How long after giving up on a server that said 503 the socket starts again. */
export const NOT_READY_RECONNECT_MS = 5000;

export function createParticipantSocket(sessionId: string, label: string): Socket {
  const socket = io({
    // Same-origin only; explicit for clarity and to fail fast/loud rather than
    // silently reflecting an unexpected origin if this file is ever reused.
    withCredentials: true,
    transports: ['polling', 'websocket'],
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    reconnectionAttempts: 10,
    timeout: 20000,
  });

  // The study team changed or removed this account: the server says why just
  // before it closes the socket (lib/accountSignedOut.ts).
  watchAccountSignedOut(socket);

  socket.on('connect', () => {
    console.log(`[socket:${label}] connected (${socket.id}); joining session ${sessionId}`);
    socket.emit('session:join', { sessionId, cardAck: CARD_ACK_CAPABILITY });
  });

  // The HTTP status of the last failed attempt (engine.io puts it on
  // `description`), or null when there was no answer at all.
  let lastStatus: unknown = null;
  socket.on('connect_error', (err) => {
    lastStatus = (err as { description?: unknown }).description ?? null;
    console.error(`[socket:${label}] connect_error:`, err.message, err);
    reportClientEvent('socket_connect_error', { label, message: String(err.message ?? err).slice(0, 300) }, sessionId);
  });

  socket.on('disconnect', (reason) => {
    console.warn(`[socket:${label}] disconnected:`, reason);
  });

  socket.io.on('reconnect_attempt', (attempt) => {
    console.log(`[socket:${label}] reconnect_attempt #${attempt}`);
  });

  socket.io.on('reconnect', (attempt) => {
    console.log(`[socket:${label}] reconnected after ${attempt} attempt(s); rejoining session ${sessionId}`);
    socket.emit('session:join', { sessionId, cardAck: CARD_ACK_CAPABILITY });
  });

  socket.io.on('reconnect_error', (err) => {
    console.error(`[socket:${label}] reconnect_error:`, err.message);
  });

  socket.io.on('reconnect_failed', () => {
    // 503 is a server that has just started and is not accepting participants
    // yet (server/middleware/switchReadinessGate.ts). The session goes on, so
    // its socket keeps trying; `active` is false once the page let go of it.
    if (lastStatus === 503) {
      setTimeout(() => {
        if (socket.active && !socket.connected) socket.connect();
      }, NOT_READY_RECONNECT_MS);
      return;
    }
    console.error(`[socket:${label}] reconnect_failed: giving up after max attempts`);
  });

  return socket;
}
