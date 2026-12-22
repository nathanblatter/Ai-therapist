// Socket.io handlers: handshake authentication and the per-connection
// events (session rooms, the admin live-monitoring controls, abandon
// detection). Registered once from src/server/index.ts, which owns the io
// server itself (CORS, adapter). Moved here from index.ts unchanged
// (ai-therapist-459).
import type { Request, RequestHandler, Response } from 'express';
import type { IncomingMessage } from 'http';
import type { Server, Socket } from 'socket.io';
import type { Session, SessionData } from 'express-session';
import {
  getCaseloadClientIds,
  getSessionAccessInfo,
  getSidebandConnectionsByIds,
  insertMessagesBatch,
  logDataAccess,
} from '../db/index.js';
import { canAdminAccessSessionLive } from '../middleware/caseload.js';
import { orgIdFor } from '../middleware/org.js';
import { joinStaffRooms, type StaffRoomState } from '../utils/staffSocketRooms.js';
import {
  primeStaffFeedGate,
  registerFeedClusterSync,
  stopDutyMembership,
  trackDutyMembership,
  type FeedClusterIo,
} from '../utils/staffFeedGate.js';
import { researcherViewOfSession } from '../services/researcherRedactionGate.service.js';
import { noteParticipantJoined } from '../services/crisisResources.js';
import {
  acknowledgeCards,
  onParticipantJoined as cardDeliveryJoined,
  onParticipantLeft as cardDeliveryLeft,
} from '../services/crisisCardDelivery.service.js';
import { CARD_ACK_CAPABILITY, CARD_ACK_EVENT } from '../../shared/crisisCardDelivery.js';
import { replayVideoGrantBlock } from '../services/videoPrototype.service.js';
import { noteSessionActivity, scheduleAbandonCheck } from '../services/sessionLifecycle.service.js';
import { createLogger } from '../utils/logger.js';

/** Crisis card confirmations one socket may send per window (shared/crisisCardDelivery.ts). */
export const CARD_ACK_SOCKET_LIMIT = 30;
export const CARD_ACK_SOCKET_WINDOW_MS = 60_000;

// Same logger names as src/server/index.ts, where this code lived.
const log = createLogger('server');
const socketLog = createLogger('socketio');

/** Minimal typed request used inside socket.io session middleware */
type SessionRequest = IncomingMessage & {
  session: Session & Partial<SessionData>;
};

/** Socket with extra per-connection fields we attach after auth */
export interface AuthSocket extends Socket {
  userId?: number;
  username?: string;
  userRole?: string;
}

/**
 * Live-monitoring gate for an admin socket (session:join, admin:sendMessage).
 * One getSessionAccessInfo lookup gives the owner and the owner's org; the
 * caller's org comes from the socket's express session via orgIdFor (stamped
 * at login, lazily backfilled, cached on the session object). A missing
 * session is a deny for every role. Throws propagate to the caller's catch
 * (deny) — a failed org lookup must never widen to an all-orgs pass.
 */
export async function adminMayAccessSessionLive(socket: AuthSocket, sessionId: string): Promise<boolean> {
  return (await adminLiveAccess(socket, sessionId)) !== null;
}

/** The same check, answering with the session's status when access is
 *  allowed (null when it is not), so the caller does not look it up again. */
async function adminLiveAccess(socket: AuthSocket, sessionId: string): Promise<{ status: string | null } | null> {
  const info = await getSessionAccessInfo(sessionId);
  if (!info) return null;
  const ownerId = info.user_id != null ? Number(info.user_id) : null;
  const callerOrgId = await orgIdFor(socket.request as unknown as Request);
  const allowed = await canAdminAccessSessionLive(
    socket.userRole,
    socket.userId,
    Number.isInteger(ownerId) ? ownerId : null,
    callerOrgId,
    info.owner_organization_id ?? null,
  );
  if (!allowed) return null;
  return { status: typeof info.status === 'string' ? info.status : null };
}

/**
 * Wire authentication and every connection handler onto the io server.
 * `sessionMiddleware` is the same express-session instance the HTTP app uses,
 * so a socket sees exactly the session its cookie would get over HTTP.
 */
export function registerSocketHandlers(io: Server, sessionMiddleware: RequestHandler): void {
  // The staff live feed reads the researcher redaction gate from memory
  // (utils/staffFeedGate.ts): start its first read now, before any event.
  void primeStaffFeedGate();
  // Duty changes and crisis signals are announced between server processes
  // (the Postgres adapter's serverSideEmit); nothing is sent with one process.
  registerFeedClusterSync(io as unknown as FeedClusterIo);

  // Authentication: load the express session from the handshake cookie.
  io.use((socket: AuthSocket, next) => {
    const req = socket.request as SessionRequest;

    // Reuse the same session middleware as HTTP to load the handshake session.
    sessionMiddleware(req as unknown as Request, {} as Response, (err) => {
      if (err) {
        socketLog.error({ err }, 'Session middleware error');
        return next(new Error('Session error'));
      }

      // Allow both admin users and participants
      if (req.session?.userId) {
        socket.userId = req.session.userId;
        socket.username = req.session.username;
        socket.userRole = req.session.userRole;
        socketLog.info(`Authenticated: ${socket.username} (${socket.userRole || 'participant'})`);
        next();
      } else {
        // Allow anonymous connections for participants (they can still join session rooms)
        socketLog.info('Anonymous participant connected');
        socket.userRole = 'anonymous';
        next();
      }
    });
  });

  // Connection handler
  io.on('connection', (socket: AuthSocket) => {
    const isAdmin =
      socket.userRole === 'therapist' || socket.userRole === 'researcher' || socket.userRole === 'caseworker';
    // Set once joinStaffRooms has placed a staff socket (admin:left below).
    let staffRooms: StaffRoomState | null = null;

    // Every authenticated socket (any role, incl. participants) joins its
    // user:<id> room. The room carries ONLY messaging:* events (spec C7) —
    // correspondence channel, separate from admin monitoring fan-out — and the
    // one account:signed-out notice sent just before the account's sockets are
    // closed (accounts.service endSessions).
    if (typeof socket.userId === 'number') {
      socket.join(`user:${socket.userId}`);
    }

    if (isAdmin) {
      socketLog.info(`Admin connected: ${socket.username} (${socket.id})`);

      // Rooms (docs/caseload-rbac.md, utils/staffSocketRooms.ts): a therapist
      // joins therapist:<id>, a caseworker caseworker:<id>, and a researcher
      // the researcher room of their OWN organization only ('admin-broadcast'
      // is the irb-study organization's). All of them receive participant-linked
      // events only via broadcastAdminEvent, which routes by the participant's
      // organization and caseload.
      void joinStaffRooms(socket, {
        resolveOrgId: () => orgIdFor(socket.request as unknown as Request),
        // Researcher redaction gate: from here the socket's place in its
        // organization's duty rooms follows its declared safety-monitoring
        // duty (joined when on duty, left when it ends or lapses). With the
        // gate off the rooms are not used.
        onResearcherRoom: (room) => {
          trackDutyMembership(socket, room);
        },
      }).then((state) => {
        staffRooms = state;
      });
    } else {
      socketLog.info(`Participant connected (${socket.id})`);
    }

    // Handle session room subscriptions. Session rooms receive live unredacted
    // transcripts (`messages:new`), so joins must be authorized: admins may join
    // anything; participants only sessions they own — via the ownedSessions list
    // in their handshake cookie (set by /api/chat/start, /api/live/session
    // or /api/grok/session before the socket connects) or, for logged-in users,
    // the session row's user_id.
    // The sessions this socket joined AS THEIR PARTICIPANT (never set for
    // staff). Also on socket.data, where every instance can read it
    // (crisisCardDelivery.service participantSockets).
    const participantSessions = new Set<string>();

    socket.on('session:join', async ({ sessionId, cardAck }: { sessionId?: string; cardAck?: unknown } = {}) => {
      if (typeof sessionId !== 'string' || !sessionId) return;

      if (isAdmin) {
        // Caseload RBAC (docs/caseload-rbac.md): researchers join sessions
        // owned by participants in their organization (anonymous sessions:
        // irb-study org only — ai-therapist-272); therapists only assigned
        // clients' sessions; caseworkers never (summaries tier —
        // canAdminAccessSessionLive returns false). Same 404-style silence as
        // the HTTP layer — deny without confirming existence.
        let access: { status: string | null } | null;
        try {
          access = await adminLiveAccess(socket, sessionId);
          if (!access) {
            socketLog.warn(
              `Denied ${socket.userRole} session:join for ${sessionId.substring(0, 12)}... (${socket.username}: not permitted)`,
            );
            return;
          }
        } catch (err) {
          socketLog.error({ err }, 'caseload session:join check failed');
          return;
        }
        // Researcher redaction gate (harness PRD R3; off by default, and then
        // this never denies and writes nothing). The room carries live
        // unredacted transcripts, so with the gate on a researcher joins it
        // only on one of the grounds the transcript route accepts
        // (services/researcherRedactionGate.service.ts): the session is
        // crisis-flagged or at recent high risk, or it is active and they are
        // on declared safety-monitoring duty. Each such join is a row in the
        // data-access audit, with its ground. Therapists are not subject to it.
        if (socket.userRole === 'researcher') {
          const view = await researcherViewOfSession({ role: socket.userRole, userId: socket.userId }, sessionId, {
            status: access.status,
          });
          if (!view.legacy) {
            socketLog.warn(
              `Denied researcher session:join for ${sessionId.substring(0, 12)}... (${socket.username}: not on safety-monitoring duty)`,
            );
            socket.emit('session:join-denied', { sessionId, reason: 'monitoring_duty_required' });
            return;
          }
          if (view.basis !== 'gate_off') {
            void logDataAccess({
              accessedBy: socket.userId ?? null,
              role: socket.userRole,
              action: 'live_monitor_join',
              sessionId,
              detail: { gate: view.basis },
            });
          }
        }
        socket.join(`session:${sessionId}`);
        return;
      }

      const req = socket.request as SessionRequest;
      let allowed = (req.session?.ownedSessions ?? []).includes(sessionId);
      if (!allowed && socket.userId) {
        try {
          const info = await getSessionAccessInfo(sessionId);
          allowed = !!info && info.user_id === socket.userId;
        } catch (err) {
          socketLog.error({ err }, 'session:join ownership lookup failed');
        }
      }

      if (!allowed) {
        socketLog.warn(`Denied session:join for ${sessionId.substring(0, 12)}... from ${socket.id} (not owner)`);
        return;
      }

      socketLog.info(`User joining session ${sessionId}`);
      socket.join(`session:${sessionId}`);
      if (!isAdmin) {
        // A live participant socket in the room is a sign of life: cancel any
        // pending abandon-check from an earlier disconnect/reconnect blip.
        noteSessionActivity(sessionId);
        // A pre-session check-in can be flagged high before this socket is in
        // the room; the crisis resource card emitted then reached nobody.
        // A browser that confirms cards (it says so in the join) is sent
        // every unconfirmed card on this and each later join, and again on a
        // timer until it confirms. A page from before that takes the old
        // first-join replay, unchanged.
        const confirms = cardAck === CARD_ACK_CAPABILITY;
        participantSessions.add(sessionId);
        const data = socket.data as { participantSessions?: string[]; cardAck?: boolean };
        data.participantSessions = [...participantSessions];
        data.cardAck = confirms;
        noteParticipantJoined(sessionId, (event, data) => socket.emit(event, data), undefined, confirms);
        if (confirms) cardDeliveryJoined(sessionId, socket.id, (event, data) => socket.emit(event, data));
        // Video prototype (stage only): a call closed to camera grants says so
        // again to a socket that was away when it was first said. A Map miss,
        // and nothing sent, on every call outside the prototype.
        replayVideoGrantBlock(sessionId, (event, data) => socket.emit(event, data));
      }
    });

    socket.on('session:leave', ({ sessionId }) => {
      socketLog.info(`User leaving session ${sessionId}`);
      socket.leave(`session:${sessionId}`);
      if (typeof sessionId === 'string' && participantSessions.delete(sessionId)) {
        (socket.data as { participantSessions?: string[] }).participantSessions = [...participantSessions];
        cardDeliveryLeft(sessionId, socket.id);
      }
    });

    // The participant's browser confirms that crisis cards are on its screen
    // (shared/crisisCardDelivery.ts). Only for a session this socket joined
    // as its participant: staff in the room cannot confirm for them, and a
    // socket cannot confirm a card of a session it does not own.
    let cardAckWindowStart = 0;
    let cardAckCount = 0;
    socket.on(
      CARD_ACK_EVENT,
      (
        payload: { sessionId?: unknown; emitIds?: unknown; surface?: unknown } | undefined,
        reply?: (answer: { ok: boolean; recorded: boolean }) => void,
      ) => {
        const sessionId = payload?.sessionId;
        const answer = typeof reply === 'function' ? reply : () => {};
        if (typeof sessionId !== 'string' || !participantSessions.has(sessionId)) {
          answer({ ok: false, recorded: false });
          return;
        }
        // Rate limit, per socket: a page sends a handful of these per card.
        // Over the limit the answer is "not ok", which the page retries over
        // HTTP (itself limited) and later.
        const now = Date.now();
        if (now - cardAckWindowStart >= CARD_ACK_SOCKET_WINDOW_MS) {
          cardAckWindowStart = now;
          cardAckCount = 0;
        }
        cardAckCount += 1;
        if (cardAckCount > CARD_ACK_SOCKET_LIMIT) {
          answer({ ok: false, recorded: false });
          return;
        }
        void acknowledgeCards({
          sessionId,
          emitIds: payload?.emitIds,
          surface: payload?.surface,
          channel: 'socket',
        }).then((result) => answer({ ok: result.accepted, recorded: result.recorded }));
      },
    );

    // Handle admin request for sideband connections (admin only)
    socket.on('admin:get-sideband-connections', async () => {
      if (!isAdmin) {
        socketLog.warn(`Unauthorized admin:get-sideband-connections attempt from ${socket.id}`);
        return;
      }

      // Caseworkers never reach live-monitoring surfaces (docs/caseworker-portal.md
      // section 2: sideband routes + live session streams are Blocked for the
      // summaries tier). Mirrors canAdminAccessSessionLive's caseworker deny.
      if (socket.userRole === 'caseworker') {
        socketLog.warn(`Caseworker denied admin:get-sideband-connections (${socket.id})`);
        return;
      }

      try {
        const { sidebandManager } = await import('../services/sidebandManager.service.js');
        const activeSessions = sidebandManager.getActiveConnections();

        // Org-bound researchers see only their organization's sessions (owner
        // in their org, or anonymous and they are the irb-study org), the same
        // resolution adminMayAccessSessionLive and GET /admin/api/sideband/status
        // use: orgIdFor on the socket's express session, throwing (-> catch,
        // empty list) rather than widening to an all-orgs read (ai-therapist-278).
        const orgId = socket.userRole === 'researcher' ? await orgIdFor(socket.request as unknown as Request) : null;
        let rows = await getSidebandConnectionsByIds(activeSessions, orgId);

        // Caseload RBAC: therapists only see their assigned clients' live
        // connections (mirrors the HTTP /admin/api/sideband/status filter).
        if (socket.userRole === 'therapist' && socket.userId != null) {
          const caseload = new Set(await getCaseloadClientIds(socket.userId));
          // user_id rides along on the sideband row itself — no per-row lookups.
          rows = rows.filter(
            (row) => row.user_id !== null && row.user_id !== undefined && caseload.has(Number(row.user_id)),
          );
        }

        const connections = rows.map((session) => ({
          sessionId: session.session_id,
          callId: session.openai_call_id,
          connectedAt: session.sideband_connected_at,
          status: session.sideband_connected ? 'connected' : 'disconnected',
          // 'client' marks a crisis recovery session (no backend, no tools), so
          // the monitor can disable its trigger-tool control (ai-therapist-282).
          delegationMode: sidebandManager.getDelegationMode(String(session.session_id)),
        }));

        socket.emit('admin:sideband-connections', connections);
      } catch (error) {
        socketLog.error({ err: error }, 'Error fetching sideband connections');
        socket.emit('admin:sideband-connections', []);
      }
    });

    // Handle admin messages to participants (admin only)
    socket.on('admin:sendMessage', async ({ sessionId, message, messageType }) => {
      if (!isAdmin) {
        socketLog.warn(`Unauthorized admin:sendMessage attempt from ${socket.id}`);
        return;
      }

      // Caseload RBAC (docs/caseload-rbac.md): researchers may only steer/message
      // sessions owned by their organization's participants (anonymous:
      // irb-study org only); therapists only assigned clients' sessions;
      // caseworkers never (summaries tier). Same silent-deny semantics as
      // session:join.
      try {
        if (!(await adminMayAccessSessionLive(socket, String(sessionId)))) {
          socketLog.warn(
            `Denied ${socket.userRole} admin:sendMessage for ${String(sessionId).substring(0, 12)}... (${socket.username}: not permitted)`,
          );
          return;
        }
      } catch (err) {
        socketLog.error({ err }, 'caseload admin:sendMessage check failed');
        return;
      }

      socketLog.info(`Admin ${socket.username} sending ${messageType} message to session ${sessionId}`);

      // Invisible steers go over the server-side sideband when one is live —
      // the old path (relay to the participant's browser, which re-injects over
      // its WebRTC data channel) silently drops the steer whenever the
      // participant socket is flaky (ai-therapist-18/112). The client relay
      // remains only as the fallback (chat sessions, no sideband).
      let deliveredVia = 'client-relay';
      if (messageType === 'invisible') {
        try {
          const { sidebandManager } = await import('../services/sidebandManager.service.js');
          if (await sidebandManager.tryInject(sessionId, 'system', message, true)) {
            deliveredVia = 'sideband';
          }
        } catch (err) {
          socketLog.error({ err }, 'Sideband inject for admin message failed, falling back to relay');
        }
      }

      // Visible messages are display-only and always go to the participant's
      // screen; invisible ones are relayed only when the sideband couldn't
      // deliver them (otherwise the model would receive the steer twice).
      if (messageType === 'visible' || deliveredVia === 'client-relay') {
        socket.to(`session:${sessionId}`).emit('admin:message', {
          sessionId,
          message,
          messageType, // 'visible' or 'invisible'
          senderName: socket.username,
          timestamp: new Date().toISOString(),
        });
      }

      // Log the admin intervention
      const logData = {
        session_id: sessionId,
        role: 'system',
        message_type: `admin_${messageType}`,
        content: message,
        content_redacted: message,
        metadata: {
          admin_username: socket.username,
          message_type: messageType,
          delivered_via: deliveredVia,
          sent_at: new Date().toISOString(),
        },
        created_at: new Date(),
      };

      // Insert admin message into database
      try {
        await insertMessagesBatch([logData]);
        log.info(`Admin message logged to database`);
      } catch (err) {
        log.error({ err }, 'Failed to log admin message');
      }
    });

    // Abandon detection runs on 'disconnecting', not 'disconnect': Socket.io
    // empties socket.rooms BEFORE 'disconnect' fires, so a room scan there never
    // finds the session room and the fast path silently never ran
    // (ai-therapist-219) — abandoned sessions were only caught by the periodic
    // sweeper. During 'disconnecting' the room set is still intact.
    socket.on('disconnecting', () => {
      if (isAdmin) return;
      // Participant sockets over the tunnel are known to be flaky (reconnect
      // storms, brief drops) — don't end the session on disconnect alone.
      // Instead schedule a grace-window check: if there's no new activity
      // (rejoin, audio chunk) for the session within the window, treat it as
      // abandoned and finalize it. See sessionLifecycle.service.ts.
      for (const room of socket.rooms) {
        if (room.startsWith('session:')) {
          const sessionId = room.slice('session:'.length);
          scheduleAbandonCheck(sessionId);
        }
      }
      // The re-send timer of a crisis card runs only while a participant
      // socket is connected; the card stays pending for the next join.
      for (const sessionId of participantSessions) cardDeliveryLeft(sessionId, socket.id);
    });

    // Disconnect handler
    socket.on('disconnect', (reason) => {
      socketLog.info(`User disconnected: ${reason}`);
      if (isAdmin) stopDutyMembership(socket.id);
      if (isAdmin && staffRooms?.presenceRoom) {
        socket.to(staffRooms.presenceRoom).emit('admin:left', { username: socket.username });
      }
    });
  });
}
