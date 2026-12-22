import express, { type Request, type Response } from 'express';
import { createServer } from 'http';
import { Server, type Socket } from 'socket.io';
import fs from 'fs';
import { createServer as createViteServer } from 'vite';
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import session, { type Session, type SessionData } from 'express-session';
import type { IncomingMessage } from 'http';
import connectPgSimple from 'connect-pg-simple';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { randomUUID } from 'crypto';
import { opsMetricsMiddleware } from './services/opsMetrics.service.js';
import { createAdapter as createPostgresAdapter } from '@socket.io/postgres-adapter';
import { pool } from './config/db.js';
import { releaseOnEnd } from './config/dbHeldClient.js';
import { adminPageGuard } from './middleware/auth.js';
import { errorHandler } from './middleware/errorHandler.js';
import { loggableUrl } from './utils/logUrl.js';
import { insertMessagesBatch, getSidebandConnectionsByIds, getSessionAccessInfo } from './db/index.js';
import configRoutes from './routes/public/config.routes.js';
import voicesRoutes from './routes/public/voices.routes.js';
import authRoutes from './routes/public/auth.routes.js';
import squawkAuthRoutes from './routes/public/squawkAuth.routes.js';
import cognitoAuthRoutes from './routes/public/cognitoAuth.routes.js';
import magicLinkRoutes from './routes/public/magicLink.routes.js';
import demoRoutes from './routes/demo.routes.js';
import { canAdminAccessSessionLive } from './middleware/caseload.js';
import { orgIdFor } from './middleware/org.js';
import { getCaseloadClientIds } from './db/index.js';
import mfaRoutes from './routes/public/mfa.routes.js';
import usersRoutes from './routes/public/users.routes.js';
import healthRoutes from './routes/public/health.routes.js';
import bugReportRoutes from './routes/public/bugReport.routes.js';
import contentRetentionRoutes from './routes/admin/contentRetention.routes.js';
import userSessionsRoutes from './routes/admin/userSessions.routes.js';
import crisisRoutes from './routes/admin/crisis.routes.js';
import adverseEventsRoutes from './routes/admin/adverseEvents.routes.js';
import redactionRoutes from './routes/admin/redaction.routes.js';
import adminConfigRoutes from './routes/admin/config.routes.js';
import adminConfigEvaluationRoutes from './routes/admin/configEvaluation.routes.js';
import redteamConfigEvalRoutes from './routes/redteamConfigEval.routes.js';
import analyticsRoutes from './routes/admin/analytics.routes.js';
import studyOpsRoutes from './routes/admin/studyOps.routes.js';
import irbPacketRoutes from './routes/admin/irbPacket.routes.js';
import weeklyDigestRoutes from './routes/admin/weeklyDigest.routes.js';
import riskCalibrationRoutes from './routes/admin/riskCalibration.routes.js';
import shadowRiskRoutes from './routes/admin/shadowRisk.routes.js';
import { startShadowRiskScorer } from './services/shadowRiskScorer.service.js';
import exportRoutes from './routes/admin/export.routes.js';
import semanticSearchRoutes from './routes/admin/semanticSearch.routes.js';
import adminRateLimitsRoutes from './routes/admin/rateLimits.routes.js';
import rateLimitsRoutes from './routes/public/rateLimits.routes.js';
import adminSessionsRoutes from './routes/admin/sessions.routes.js';
import sidebandRoutes from './routes/admin/sideband.routes.js';
import insightsRoutes from './routes/admin/insights.routes.js';
import participantProfileRoutes from './routes/admin/participantProfile.routes.js';
import studyStatusRoutes from './routes/admin/studyStatus.routes.js';
import knowledgeRoutes from './routes/admin/knowledge.routes.js';
import worksheetReviewRoutes from './routes/admin/worksheetReview.routes.js';
import qualtricsSyncRoutes from './routes/admin/qualtricsSync.routes.js';
import prepRoutes from './routes/admin/prep.routes.js';
import evalsRoutes from './routes/admin/evals.routes.js';
import chatRoutes from './routes/public/chat.routes.js';
import sessionsRoutes from './routes/public/sessions.routes.js';
import liveSessionRoutes from './routes/public/liveSession.routes.js';
import grokSessionRoutes from './routes/public/grokSession.routes.js';
import logsRoutes from './routes/public/logs.routes.js';
import clientEventsRoutes from './routes/public/clientEvents.routes.js';
import engagementEventsRoutes from './routes/public/engagementEvents.routes.js';
import adminUsageRoutes from './routes/admin/adminUsage.routes.js';
import telemetryRoutes from './routes/admin/telemetry.routes.js';
import opsRoutes from './routes/admin/ops.routes.js';
import adminHealthRoutes from './routes/admin/health.routes.js';
import consentRoutes from './routes/public/consent.routes.js';
import participantExperienceRoutes from './routes/public/participantExperience.routes.js';
import progressRoutes from './routes/public/progress.routes.js';
import adminConsentRoutes from './routes/admin/consent.routes.js';
import caseloadRoutes from './routes/admin/caseload.routes.js';
import auditRoutes from './routes/admin/audit.routes.js';
import invitesRoutes from './routes/admin/invites.routes.js';
import joinRoutes from './routes/join.routes.js';
import joinStudyRoutes from './routes/joinStudy.routes.js';
import surveysRoutes from './routes/public/surveys.routes.js';
import qualtricsWebhookRoutes from './routes/public/qualtricsWebhook.routes.js';
import caseworkerDashboardRoutes from './routes/admin/caseworkerDashboard.routes.js';
import assistantRoutes from './routes/admin/assistant.routes.js';
import { startAgentsApiSweeper } from './services/assistant.service.js';
import workQueueRoutes from './routes/admin/workQueue.routes.js';
import notificationsRoutes from './routes/admin/notifications.routes.js';
import mailRoutes from './routes/admin/mail.routes.js';
import escalationsRoutes from './routes/admin/escalations.routes.js';
import notesRoutes from './routes/admin/notes.routes.js';
import practiceAssignmentsRoutes from './routes/admin/practiceAssignments.routes.js';
import clientChartRoutes from './routes/admin/clientChart.routes.js';
import adminMessagingRoutes from './routes/admin/messaging.routes.js';
import publicMessagingRoutes from './routes/public/messaging.routes.js';
import sandboxInvitesRoutes from './routes/admin/sandboxInvites.routes.js';
import { restrictParticipantsToUs } from './middleware/ipFilter.js';
import { startPrivateRelayRefresh } from './services/privateRelay.service.js';
import { startScheduler as startContentWipeScheduler } from './services/contentWipe.service.js';
import { startScheduler as startDataRetentionScheduler } from './services/dataRetention.service.js';
import { startDemoCleanupScheduler } from './services/demoCleanup.service.js';
import { startQualtricsSyncScheduler } from './services/qualtricsSync.service.js';
import { startWorkQueueScheduler } from './services/workQueue.service.js';
import { startMessageEmbeddingScheduler } from './services/messageEmbedding.service.js';
import { startSurveyReminderScheduler } from './services/qualtricsReminders.service.js';
import { startMessageScanSweeper } from './services/messageSafety.service.js';
import { noteParticipantJoined } from './services/crisisResources.js';
import {
  noteSessionActivity,
  scheduleAbandonCheck,
  startAbandonedSessionSweeper,
} from './services/sessionLifecycle.service.js';

import { createLogger } from './utils/logger.js';
import { installProcessPolicy } from './utils/processPolicy.js';
import { warnIfSafetyIdentifierUnsalted } from './utils/safetyIdentifier.js';

const log = createLogger('server');
// Unhandled rejections are logged, not fatal; see utils/processPolicy.ts.
installProcessPolicy(log);
const socketLog = createLogger('socketio');
const cspLog = createLogger('csp');

// ---------- local type helpers ----------

/** Minimal typed request used inside socket.io session middleware */
type SessionRequest = IncomingMessage & {
  session: Session & Partial<SessionData>;
};

/** Socket with extra per-connection fields we attach after auth */
interface AuthSocket extends Socket {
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
async function adminMayAccessSessionLive(socket: AuthSocket, sessionId: string): Promise<boolean> {
  const info = await getSessionAccessInfo(sessionId);
  if (!info) return false;
  const ownerId = info.user_id != null ? Number(info.user_id) : null;
  const callerOrgId = await orgIdFor(socket.request as unknown as Request);
  return canAdminAccessSessionLive(
    socket.userRole,
    socket.userId,
    Number.isInteger(ownerId) ? ownerId : null,
    callerOrgId,
    info.owner_organization_id ?? null,
  );
}

// ES module-compatible __dirname replacement
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// Trust first proxy (Cloudflare Tunnel / cloudflared) for secure cookies and correct client IP
app.set('trust proxy', 1);

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    // Same-origin requests never need CORS headers, so production defaults to
    // denying cross-origin entirely (`false`). `origin: true` would reflect
    // ANY origin with credentials — never do that.
    origin: process.env.NODE_ENV === 'production' ? process.env.CORS_ORIGIN || false : 'http://localhost:5173',
    credentials: true,
  },
  transports: ['websocket', 'polling'],
  // The Grok Voice proxy handles its own raw WebSocket upgrades on the same
  // HTTP server (utils/grokVoiceUpgrade.ts). engine.io's default is to kill
  // any upgrade nobody wrote to within a second; ours always answers faster
  // than that, but there is no reason to race it.
  destroyUpgrade: false,
});

// Fan socket.io packets (rooms/broadcasts: admin-broadcast, session:<id>, etc.)
// out across processes via Postgres NOTIFY/LISTEN. Without this, a blue-green
// deploy window with two app containers briefly running loses events between
// sockets connected to different containers — a participant's `messages:new`
// might land on the old container while the admin watching is on the new one.
// Uses the same pg pool as everything else; failures here are logged but never
// crash the process (in-memory adapter still works for same-container rooms).
// The eval harness (redteam cli/replay) boots this app in a CHILD process
// against the same DB and sets SOCKET_PG_ADAPTER=off — without that, its
// crisis emissions would fan out through Postgres to real admin dashboards.
// Its LISTEN client is released when its connection ends, or every reconnect
// would leave a pool slot taken for good (see config/dbHeldClient.ts).
if (process.env.SOCKET_PG_ADAPTER !== 'off') {
  io.adapter(createPostgresAdapter(releaseOnEnd(pool)));
}
pool.on('error', (err) => {
  log.error({ err }, '[Postgres adapter] pool error');
});

// Make 'io' available globally for event emission
global.io = io;

const port = process.env.PORT || 3067;

// Language instructions are now stored in the database system_config table
// They will be loaded dynamically from the 'languages' config

// Session config + limits (getSystemConfig/getSystemPrompt/checkSessionLimits)
// live in utils/sessionHelpers.ts and are used directly by the route modules.

// SLC timezone helpers (getNextMidnightSLC/getHoursUntilReset/getStartOfTodaySLC)
// live in utils/timezoneHelpers.ts and are used by the rate-limit route modules.

// Security headers. CSP runs in REPORT-ONLY mode by default (production only).
// Violations are POSTed to /csp-report and logged.
//
// CSP Enforcement flow:
// 1. Deployed with CSP_ENFORCE=false (default) — policy runs in report-only mode,
//    collecting violations at /csp-report.
// 2. Once violation logs are clean, set CSP_ENFORCE=true to flip to enforcement
//    (reject inline scripts/styles that violate the policy).
//
// Violations occur when:
// - Inline scripts lack nonces (SSR scripts, demo notice bootstraps, etc.)
// - Inline styles without nonces or 'unsafe-inline' (currently allowed for Tailwind/Recharts)
// - External resources from unauthorized origins
//
// script-src deliberately omits 'unsafe-inline' so violations reveal exactly which
// inline scripts and styles still need nonces.

const CSP_ENFORCE = process.env.CSP_ENFORCE === 'true';

app.use(helmet({ contentSecurityPolicy: false }));
if (process.env.NODE_ENV === 'production') {
  app.use(
    helmet.contentSecurityPolicy({
      useDefaults: false,
      reportOnly: !CSP_ENFORCE, // report-only by default; set CSP_ENFORCE=true to enforce
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        // 'unsafe-inline' for styles is a DECIDED exception (ai-therapist-211,
        // 2026-10-23), not a TODO: CSP nonces and hashes cover <style>
        // elements, never style="" ATTRIBUTES, and React (21 inline style props
        // in the client) and Recharts (every chart element) set attributes at
        // runtime. Removing it would require 'unsafe-hashes' plus a hash per
        // dynamic value, which Recharts makes unbounded. Scripts stay strict
        // (no 'unsafe-inline' in script-src), which is the clause that matters
        // for XSS; inline-style injection cannot execute code here.
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:', 'blob:'],
        'media-src': ["'self'", 'blob:'],
        'font-src': ["'self'", 'data:'],
        // Same-origin API/socket.io + OpenAI Realtime (https://api.openai.com for token/config,
        // wss: for WebRTC media). Media streams and RTC endpoints use blob: URIs.
        // The Grok Voice proxy socket is same-origin (wss://<host>/api/grok/voice/…),
        // covered by 'self'; the browser never connects to api.x.ai.
        'connect-src': ["'self'", 'https://api.openai.com', 'wss:'],
        'worker-src': ["'self'", 'blob:'], // audio worklets
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
        'frame-ancestors': ["'self'"],
        'report-uri': ['/csp-report'],
      },
    }),
  );

  if (CSP_ENFORCE) {
    cspLog.info('Enforcement mode enabled (CSP_ENFORCE=true)');
  } else {
    cspLog.info('Report-only mode (CSP_ENFORCE not set); violations logged to /csp-report');
  }
}

// CSP violation reports (browsers send content-type application/csp-report).
app.post(
  '/csp-report',
  express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'], limit: '50kb' }),
  (req, res) => {
    cspLog.warn({ report: req.body }, 'violation report');
    res.sendStatus(204);
  },
);

// Global JSON body parsing — except routes that mount their own parser with a
// different limit: the client-events beacon (tighter, 4kb) and the session
// audio ingest (larger, 8mb — without this exemption the global 100kb default
// parsed first and 413'd any audio batch bigger than ~1.5s of PCM, silently
// dropping recording audio whenever a client uploads a backlog).
const globalJsonParser = express.json();
const OWN_PARSER_PATHS = /^\/api\/(client-events$|engagement-events$|sessions\/[^/]+\/audio$)/;
app.use((req, res, next) => (OWN_PARSER_PATHS.test(req.path) ? next() : globalJsonParser(req, res, next)));

// ==================== HTTP TELEMETRY ====================
// In-process ops metrics (rolling 60-min request/error/latency window per
// route group) feed the admin ops dashboard. Independent of logging.
app.use(opsMetricsMiddleware());

// Structured request logging (pino-http). Quiet paths — health checks,
// static/build assets, vite HMR internals, socket.io polling — are skipped
// entirely to keep production log volume sane; everything else logs one line
// per response: info for 2xx/3xx, warn for 4xx, error for 5xx.
const QUIET_PATH_PREFIXES = [
  '/health',
  '/socket.io',
  '/assets/',
  '/@vite',
  '/@fs',
  '/@react-refresh',
  '/node_modules/',
  '/src/',
  '/favicon',
];
const STATIC_ASSET_RE = /\.(js|mjs|cjs|css|map|png|jpe?g|gif|svg|ico|woff2?|ttf|webp|mp3|wasm)(\?|$)/;
function isQuietPath(url: string): boolean {
  const pathOnly = url.split('?')[0];
  return QUIET_PATH_PREFIXES.some((p) => pathOnly.startsWith(p)) || STATIC_ASSET_RE.test(pathOnly);
}
app.use(
  pinoHttp({
    // Silent under vitest so integration tests don't drown their output in
    // request lines; LOG_LEVEL still wins everywhere when set explicitly.
    level: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
    genReqId: (req) => (req.headers['x-request-id'] as string) || randomUUID(),
    autoLogging: { ignore: (req) => isQuietPath(req.url || '') },
    customLogLevel: (_req, res, err) => {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    redact: {
      paths: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
      censor: '[redacted]',
    },
    // A sign-in callback's query carries a live code: log the path only.
    serializers: {
      req: (req: { url?: string; query?: unknown }) => {
        const url = loggableUrl(req.url);
        return url === req.url ? req : { ...req, url, query: undefined };
      },
    },
  }),
);
// ==================== END HTTP TELEMETRY ====================

// Health + bug-report (public, pre-session/IP middleware).
app.use(healthRoutes());
// Red-team config gate machine API: bearer-token only, 404 unless
// REDTEAM_CONFIG_EVAL_TOKEN is set; before the session middleware so these
// calls never create a session (routes/redteamConfigEval.routes.ts).
app.use(redteamConfigEvalRoutes());
app.use(bugReportRoutes());

// Session configuration with PostgreSQL store. One middleware instance shared
// by HTTP and the Socket.io handshake so cookie/secret settings can't drift.
if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET must be set in production');
}
// OpenAI safety identifiers fall back to the unsalted derivation without
// OPENAI_SAFETY_IDENTIFIER_SALT (ai-therapist-306): warn once, never refuse to boot.
warnIfSafetyIdentifierUnsalted();
const PgSession = connectPgSimple(session);
const sessionMiddleware = session({
  store: new PgSession({
    pool: pool,
    tableName: 'user_sessions',
    createTableIfMissing: false, // We create table via migration
  }),
  secret: process.env.SESSION_SECRET || 'dev-only-insecure-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production' ? true : false,
    httpOnly: true,
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
    sameSite: 'lax', // Prevent CSRF while allowing navigation
  },
});
app.use(sessionMiddleware);

// IP-based geolocation filtering
// Restricts participants to US-based access only
// Therapists and researchers can access from anywhere
app.use(restrictParticipantsToUs);

// ==================== SOCKET.IO SETUP ====================
// Socket.io authentication middleware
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

// ==================== GROK VOICE PROXY ====================
// Browser <-WS-> this server <-WS-> api.x.ai. The manager registers itself as
// a delegate of the GPT-Live sideband so every existing control call site
// (crisis steering, admin routes, session end) reaches Grok sessions unchanged.
import('./services/sidebandManager.service.js')
  .then(async ({ sidebandManager }) => {
    const { grokVoiceManager } = await import('./services/grokVoiceManager.service.js');
    const { attachGrokVoiceUpgrade } = await import('./utils/grokVoiceUpgrade.js');
    const { canAccessSession } = await import('./utils/sessionOwnership.js');
    sidebandManager.registerDelegate(grokVoiceManager);
    attachGrokVoiceUpgrade(httpServer, {
      sessionMiddleware,
      canAccess: async (req, sessionId) => {
        // Cookie ownership first (no DB hit); logged-in owners whose cookie
        // was lost fall back to the user_id check — same rule as the routes.
        if ((req.session?.ownedSessions ?? []).includes(sessionId)) return true;
        const info = await getSessionAccessInfo(sessionId);
        return !!info && info.status === 'active' && canAccessSession(req, info, sessionId);
      },
      onClient: (sessionId, ws) => grokVoiceManager.attachClient(sessionId, ws),
    });
  })
  .catch((err) => log.error({ err }, '[Grok] Failed to wire the voice proxy'));

// Connection handler
io.on('connection', (socket: AuthSocket) => {
  const isAdmin =
    socket.userRole === 'therapist' || socket.userRole === 'researcher' || socket.userRole === 'caseworker';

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

    // Caseload RBAC (docs/caseload-rbac.md): 'admin-broadcast' is
    // researchers-only. Therapists join their own therapist:<id> room and
    // caseworkers their caseworker:<id> room (summary-tier events only);
    // both receive participant-linked events only via broadcastAdminEvent,
    // which fans out per-caseload.
    if (socket.userRole === 'therapist') {
      // Fail closed: a therapist socket never joins admin-broadcast.
      if (typeof socket.userId === 'number') {
        socket.join(`therapist:${socket.userId}`);
      }
    } else if (socket.userRole === 'caseworker') {
      // Fail closed: a caseworker socket never joins admin-broadcast and
      // never joins full-tier therapist rooms.
      if (typeof socket.userId === 'number') {
        socket.join(`caseworker:${socket.userId}`);
      }
    } else {
      socket.join('admin-broadcast');
    }

    // Notify other admins. Carries no participant data; researchers-only is
    // acceptable (therapists don't need presence pings).
    socket.to('admin-broadcast').emit('admin:joined', {
      username: socket.username,
      role: socket.userRole,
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
  socket.on('session:join', async ({ sessionId }: { sessionId?: string }) => {
    if (typeof sessionId !== 'string' || !sessionId) return;

    if (isAdmin) {
      // Caseload RBAC (docs/caseload-rbac.md): researchers join sessions
      // owned by participants in their organization (anonymous sessions:
      // irb-study org only — ai-therapist-272); therapists only assigned
      // clients' sessions; caseworkers never (summaries tier —
      // canAdminAccessSessionLive returns false). Same 404-style silence as
      // the HTTP layer — deny without confirming existence.
      try {
        if (!(await adminMayAccessSessionLive(socket, sessionId))) {
          socketLog.warn(
            `Denied ${socket.userRole} session:join for ${sessionId.substring(0, 12)}... (${socket.username}: not permitted)`,
          );
          return;
        }
      } catch (err) {
        socketLog.error({ err }, 'caseload session:join check failed');
        return;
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
      noteParticipantJoined(sessionId, (event, data) => socket.emit(event, data));
    }
  });

  socket.on('session:leave', ({ sessionId }) => {
    socketLog.info(`User leaving session ${sessionId}`);
    socket.leave(`session:${sessionId}`);
  });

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
      const { sidebandManager } = await import('./services/sidebandManager.service.js');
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
        const { sidebandManager } = await import('./services/sidebandManager.service.js');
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
  });

  // Disconnect handler
  socket.on('disconnect', (reason) => {
    socketLog.info(`User disconnected: ${reason}`);
    if (isAdmin) {
      socket.to('admin-broadcast').emit('admin:left', { username: socket.username });
    }
  });
});
// ==================== END SOCKET.IO SETUP ====================

// ===================== Authentication Routes =====================
// Login, register, logout, status live in routes/public/auth.routes.ts.
app.use(authRoutes());
// Sign-in through Squawk (auth-service-33): start/callback + ceremony
// proxies for the login page, passkey registration for signed-in users.
app.use(squawkAuthRoutes());
// Sign-in through the study's Cognito user pool (ai-therapist-387): hosted
// sign-in page, callback, and sign-out of both sessions.
app.use(cognitoAuthRoutes());

// Magic-link demo access (/demo/:token) — auto-provisions a capped demo account.
app.use(magicLinkRoutes());

// Demo dashboard interceptor. Mounted BEFORE the real admin/users routers so
// that for 'demo' accounts every /admin/api/* (and /api/users) request is
// served synthetic fixtures and never reaches the database. No-op for everyone
// else (see routes/demo.routes.ts).
app.use(demoRoutes());

// ===================== MFA (Multi-Factor Authentication) Routes =====================

// MFA setup/verify/disable + backup codes live in routes/public/mfa.routes.ts.
app.use(mfaRoutes());
// Per-user rate-limit status -> routes/public/rateLimits.routes.ts.
app.use(rateLimitsRoutes());

// ===================== User Management API Routes =====================
// /api/users + /api/users/preferences live in routes/public/users.routes.ts.
app.use(usersRoutes());

// ===================== Session Token and Creation Endpoints =====================

// Realtime session token minting -> routes/public/token.routes.js.

// Participant consent screen (accept/status) -> routes/public/consent.routes.ts.
app.use(consentRoutes());
// Participant-experience switches, the opening contract and how a session
// ended (harness PRD P1-P3) -> routes/public/participantExperience.routes.ts.
app.use(participantExperienceRoutes());

// Participant progress home (/api/me/*) -> routes/public/progress.routes.ts.
app.use(progressRoutes());

// ===================== Chat-Only Therapy Endpoints =====================
// Voice-disabled flow (GPT chat completions) -> routes/public/chat.routes.ts.
app.use(chatRoutes());

// Admin sideband control (status / live instruction updates) -> routes/admin/sideband.routes.ts.
app.use(sidebandRoutes());

// ===================== Session Management API Routes =====================
// Public session create/list/view/end + register-call -> routes/public/sessions.routes.ts.
app.use(liveSessionRoutes());
// Grok Voice (xAI) — the parallel voice backend, active when
// system_config.ai_model names a grok-voice-* model (docs/grok-voice.md).
app.use(grokSessionRoutes());
app.use(sessionsRoutes());

// Participant async secure messaging -> routes/public/messaging.routes.ts.
app.use(publicMessagingRoutes());

// ===================== Logs batch route with redaction =====================
// Batch message logging + crisis detection -> routes/public/logs.routes.ts.
app.use(logsRoutes());

// Client error beacon (rate-limited, allowlisted kinds) -> routes/public/clientEvents.routes.ts.
app.use(clientEventsRoutes());

// Phase 2 engagement telemetry (flag-gated, default off) -> routes/public/engagementEvents.routes.ts.
app.use(engagementEventsRoutes());

// ===================== Admin API Routes =====================

// Admin session browser + message editing -> routes/admin/sessions.routes.ts.
app.use(adminSessionsRoutes());

// Admin analytics dashboard -> routes/admin/analytics.routes.ts.
app.use(analyticsRoutes());

// Ops telemetry + product funnel -> routes/admin/ops.routes.ts.
app.use(opsRoutes());
// Health strip: assessor / redaction / paging / vendor -> routes/admin/health.routes.ts (PRD S3).
app.use(adminHealthRoutes());

// De-identified admin usage telemetry ingest -> routes/admin/adminUsage.routes.ts.
app.use(adminUsageRoutes());

// Telemetry read endpoints (admin usage, engagement, latency) -> routes/admin/telemetry.routes.ts.
app.use(telemetryRoutes());

// Study-ops dashboard (enrollment/arm-balance/deviations) -> routes/admin/studyOps.routes.ts.
app.use(studyOpsRoutes());

// IRB continuing-review packet (JSON / printable HTML / zip) -> routes/admin/irbPacket.routes.ts.
app.use(irbPacketRoutes());

// Weekly PI digest (markdown + JSON archive, eval spec WP7) -> routes/admin/weeklyDigest.routes.ts.
app.use(weeklyDigestRoutes());

// Risk-score calibration runs (eval spec WP3) -> routes/admin/riskCalibration.routes.ts.
app.use(riskCalibrationRoutes());

// Shadow risk scorer: production vs shadow severity (ai-therapist-83) -> routes/admin/shadowRisk.routes.ts.
app.use(shadowRiskRoutes());

// Research-data export (JSON/CSV) -> routes/admin/export.routes.ts.
app.use(exportRoutes());

// Researcher semantic search over redacted transcripts -> routes/admin/semanticSearch.routes.ts.
app.use(semanticSearchRoutes());

// ===================== System Configuration API Routes =====================
// Public config + voice-preview endpoints are defined in routes/public/.
app.use(configRoutes());
app.use(voicesRoutes());
// Admin config read/write API -> routes/admin/config.routes.ts.
app.use(adminConfigRoutes());
// Red-team config drift status + snapshot export -> routes/admin/configEvaluation.routes.ts
app.use(adminConfigEvaluationRoutes());

// Versioned IRB consent documents (publish/re-consent) -> routes/admin/consent.routes.ts.
app.use(adminConsentRoutes());

// Content Retention / Data Wipe Endpoints -> routes/admin/contentRetention.routes.ts
app.use(contentRetentionRoutes());

// User session admin (list/force-logout) -> routes/admin/userSessions.routes.ts.
app.use(userSessionsRoutes());
// Admin rate-limited participants roster -> routes/admin/rateLimits.routes.ts.
app.use(adminRateLimitsRoutes());

// Crisis Management API Routes -> routes/admin/crisis.routes.ts
app.use(crisisRoutes());

// IRB adverse-event reports -> routes/admin/adverseEvents.routes.ts
app.use(adverseEventsRoutes());

// Redaction-verification API -> routes/admin/redaction.routes.ts
app.use(redactionRoutes());

// Session insights (memory summary + SOAP review) -> routes/admin/insights.routes.ts
app.use(insightsRoutes());

// Participant profile (memory-first clinical view + per-user sessions) -> routes/admin/participantProfile.routes.ts
app.use(participantProfileRoutes());

// Researcher study-status control (pause/resume/withdraw) -> routes/admin/studyStatus.routes.ts
app.use(studyStatusRoutes());

// Clinician pre-session prep digest -> routes/admin/prep.routes.ts
app.use(prepRoutes());

// Therapist caseload assignments + management API -> routes/admin/caseload.routes.ts (docs/caseload-rbac.md)
app.use(caseloadRoutes());

// Audit-trail reads (data access, redaction review, assistant) -> routes/admin/audit.routes.ts (ai-therapist-197)
app.use(auditRoutes());

// Client invite links (therapist-generated, single-use) -> routes/admin/invites.routes.ts
app.use(invitesRoutes());

// Caseworker triage dashboard (roster + detail) -> routes/admin/caseworkerDashboard.routes.ts
app.use(caseworkerDashboardRoutes());
app.use(assistantRoutes());

// Work queue (ack/resolve lifecycle) -> routes/admin/workQueue.routes.ts
app.use(workQueueRoutes());

// In-app notifications + preferences -> routes/admin/notifications.routes.ts
app.use(notificationsRoutes());
app.use(mailRoutes());

// Caseworker->therapist escalations -> routes/admin/escalations.routes.ts
app.use(escalationsRoutes());

// Care notes (therapist progress + caseworker case notes) -> routes/admin/notes.routes.ts
app.use(notesRoutes());

// Clinician homework (practice assignments) -> routes/admin/practiceAssignments.routes.ts
app.use(practiceAssignmentsRoutes());

// Clinician chart bundle (zip per client) -> routes/admin/clientChart.routes.ts
app.use(clientChartRoutes());

// Clinician messaging inbox/threads -> routes/admin/messaging.routes.ts
app.use(adminMessagingRoutes());

// Sandbox invite minting (researcher-only) -> routes/admin/sandboxInvites.routes.ts
app.use(sandboxInvitesRoutes());

// Public invite acceptance / client self-registration -> routes/join.routes.ts
app.use(joinRoutes());

// Qualtrics baseline-survey enrollment (env-gated) -> routes/joinStudy.routes.ts
app.use(joinStudyRoutes());

// Participant survey schedule (due weekly/exit/week12 prompts) -> routes/public/surveys.routes.ts
app.use(surveysRoutes());

// Real-time Qualtrics completion webhook (secret-gated) -> routes/public/qualtricsWebhook.routes.ts
app.use(qualtricsWebhookRoutes());

// RAG knowledge-base curation (Knowledge Base tab) -> routes/admin/knowledge.routes.ts.
app.use(knowledgeRoutes());

// Worksheet review queue (promote/reject personalized worksheets) -> routes/admin/worksheetReview.routes.ts (ai-therapist-89)
app.use(worksheetReviewRoutes());

// Qualtrics response sync (researcher-only, env-gated) -> routes/admin/qualtricsSync.routes.ts
app.use(qualtricsSyncRoutes());

// Session eval harness (LLM-judge quality scores) -> routes/admin/evals.routes.ts
app.use(evalsRoutes());

// The demo pill/overlay and "[DEMO] " title prefix are baked into the HTML
// templates, but stage and prod now ship the same image — so demo branding is
// a runtime decision. Only the stage box sets DEMO_SITE=true; everywhere else
// the notice block (fenced by the DEMO NOTICE marker comments) and title
// prefix are stripped at serve time.
const IS_DEMO_SITE = process.env.DEMO_SITE === 'true';
function applyDemoBranding(html: string): string {
  if (IS_DEMO_SITE) return html;
  return html
    .replace(/<!-- ===== DEMO NOTICE[\s\S]*?END DEMO NOTICE ===== -->/g, '')
    .replace('<title>[DEMO] ', '<title>');
}

async function startProdServer() {
  log.info('Starting in production mode...');

  // Cache policy: hashed build assets are content-addressed, so cache them
  // forever (immutable); HTML must never be cached or browsers keep loading a
  // stale bundle after a deploy.
  const staticCache = (res: express.Response, filePath: string) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store, must-revalidate');
    } else if (/[.-][A-Za-z0-9_-]{8,}\.(js|css|woff2?|png|svg|jpe?g|gif|ico)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      res.setHeader('Cache-Control', 'no-cache');
    }
  };

  // Serve static files from the client build directory. index: false — the
  // raw index.html must never be served directly, or requests to / bypass the
  // SSR catch-all (and its applyDemoBranding pass) entirely.
  app.use(express.static(path.resolve(__dirname, '../../dist/client'), { index: false, setHeaders: staticCache }));

  // Serve admin static assets (CSS, JS) - admin assets are prefixed with "admin-" so no conflicts
  app.use(
    '/assets',
    express.static(path.resolve(__dirname, '../../dist/admin-client/assets'), { setHeaders: staticCache }),
  );

  // Participant app tutorial (onboarding material): a self-contained static
  // page + narrated video at /tutorial. Public by design — participants need
  // it before/without logging in, and it contains no sensitive data. Serving
  // index.html here is fine (it is not the SPA shell; gotcha #6 concerns /).
  app.use(
    '/tutorial',
    express.static(path.resolve(__dirname, '../../public/tutorial'), { index: 'index.html', setHeaders: staticCache }),
  );

  // Only the main app is SSR'd; admin is a plain SPA.
  // @ts-ignore – this module is generated at build time and not available during type-check
  const { render } = (await import('../../dist/server/entry-server.js')) as {
    render: (url: string) => Promise<{ html: string }>;
  };

  // Admin panel route (demo accounts see a synthetic-data version — see demo.routes.ts).
  // A signed-out browser page load is sent to /login (adminPageGuard); API
  // clients keep the 401 JSON.
  app.get('/admin', ...adminPageGuard, (_req, res) => {
    try {
      const html = applyDemoBranding(
        fs.readFileSync(path.resolve(__dirname, '../../dist/admin-client/admin.html'), 'utf-8'),
      );
      res.status(200).set({ 'Content-Type': 'text/html', 'Cache-Control': 'no-store, must-revalidate' }).end(html);
    } catch (e: unknown) {
      log.error({ err: e }, 'Failed to serve the admin panel');
      res.status(500).send('Internal server error');
    }
  });

  // The standalone /redact app was merged into admin (Research > Redaction
  // Review); redirect old bookmarks. /redact/api/* stays (redaction.routes.ts).
  app.get('/redact', (_req, res) => res.redirect('/admin'));

  // Handle all other requests with main app SSR.
  app.use('*', async (req, res) => {
    try {
      const template = applyDemoBranding(
        fs.readFileSync(path.resolve(__dirname, '../../dist/client/index.html'), 'utf-8'),
      );
      const appHtml = await render(req.originalUrl);
      const html = template.replace(`<!--ssr-outlet-->`, appHtml.html);
      res.status(200).set({ 'Content-Type': 'text/html', 'Cache-Control': 'no-store, must-revalidate' }).end(html);
    } catch (e: unknown) {
      log.error({ err: e }, 'SSR render failed');
      res.status(500).send('Internal server error');
    }
  });
}

async function startDevServer() {
  log.info('Starting in development mode...');

  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: 'custom',
  });
  app.use(vite.middlewares);

  // Admin panel route in dev (demo accounts get synthetic data — see
  // demo.routes.ts). Admin is a plain SPA — no SSR pass, just the transformed
  // template with the entry script pointed at its real location (Vite's root
  // is src/client/main, so the relative src in admin.html won't resolve).
  app.get('/admin', ...adminPageGuard, async (req, res, next) => {
    try {
      let template = fs.readFileSync(path.resolve(__dirname, '../client/admin/admin.html'), 'utf-8');
      template = template.replace(
        'src="./admin-entry-client.tsx"',
        'src="/@fs' + path.resolve(__dirname, '../client/admin/admin-entry-client.tsx') + '"',
      );
      const html = applyDemoBranding(await vite.transformIndexHtml(req.originalUrl, template));
      res.status(200).set({ 'Content-Type': 'text/html' }).end(html);
    } catch (e: unknown) {
      vite.ssrFixStacktrace(e as Error);
      next(e);
    }
  });

  // The standalone /redact app was merged into admin (Research > Redaction
  // Review); redirect old bookmarks. /redact/api/* stays (redaction.routes.ts).
  app.get('/redact', (_req, res) => res.redirect('/admin'));

  // Main app SSR (catch-all)
  app.use('/', async (req, res, next) => {
    try {
      const template = await vite.transformIndexHtml(
        req.originalUrl,
        fs.readFileSync(path.resolve(__dirname, '../client/main/index.html'), 'utf-8'),
      );
      // Make sure the path here is relative to the project root for ssrLoadModule
      const { render } = await vite.ssrLoadModule('src/client/main/entry-server.tsx');
      const appHtml = await render(req.originalUrl);

      // This line is the critical fix
      const html = applyDemoBranding(template.replace(`<!--ssr-outlet-->`, appHtml?.html));

      res.status(200).set({ 'Content-Type': 'text/html' }).end(html);
    } catch (e: unknown) {
      vite.ssrFixStacktrace(e as Error);
      next(e);
    }
  });
}

// --- Main Server Initialization ---

async function initializeServer() {
  if (process.env.NODE_ENV === 'production') {
    await startProdServer();
  } else {
    await startDevServer();
  }

  // Final error handler: logs and returns a generic JSON error (stack only in
  // non-production). Must be mounted after every route.
  app.use(errorHandler);
}

// Only boot the HTTP server / SSR when run as the entrypoint (npm start, Docker).
// When imported (e.g. by integration tests), we export `app` without listening.
// Compare via realpath so symlinked paths (e.g. macOS /tmp, tsx's resolution)
// still match a direct invocation.
function isRunAsEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}
const isEntrypoint = isRunAsEntrypoint();

if (isEntrypoint) {
  initializeServer();

  httpServer.listen(port, async () => {
    log.info(`Express server running on http://localhost:${port}`);
    log.info(`Socket.io server ready for real-time connections`);

    // Start the content wipe scheduler
    try {
      await startContentWipeScheduler();
      log.info(`Content wipe scheduler initialized`);
    } catch (err) {
      log.error({ err }, 'Failed to start content wipe scheduler');
    }

    // Start the data retention scheduler (ai-therapist-97). Ships disabled via
    // system_config.data_retention.enabled; no-ops until enabled deliberately.
    try {
      await startDataRetentionScheduler();
      log.info(`Data retention scheduler initialized`);
    } catch (err) {
      log.error({ err }, 'Failed to start data retention scheduler');
    }

    // iCloud Private Relay address list for the US-only gate (ai-therapist-421):
    // fetched now and daily. The gate works without it, on the location
    // database alone.
    startPrivateRelayRefresh();

    // Health strip (PRD S3): read on-call paging once at start, so a process
    // that cannot page (no channel configured, paging switched off, the last
    // page undelivered) says so in the log and on the dashboards now, not when
    // the first page is skipped. Read-only; sends nothing. Harness children
    // skip it: their pager is neutered on purpose.
    if (process.env.SOCKET_PG_ADAPTER !== 'off') {
      setTimeout(() => {
        import('./services/pagingHealth.service.js')
          .then((m) => m.getPagingHealth())
          .catch((err) => log.error({ err }, 'Failed to read paging health at start'));
      }, 10_000).unref();
    }

    // Daily sweep of expired magic-link demo accounts and their data
    startDemoCleanupScheduler();

    // Shadow risk scorer (ai-therapist-83): only a booted server shadow-scores,
    // and only while system_config.shadow_risk_scorer.enabled is true (default
    // off). It records a second opinion per participant turn and never acts.
    startShadowRiskScorer();
    // Admin assistant, Agents API backend only (features.assistant_agents_api_enabled,
    // default off): delete sessions a crash or timeout left at OpenAI, once now
    // and every five minutes. A tick is one cached config read while the flag is off.
    startAgentsApiSweeper();

    // Background Qualtrics response sync (env-gated via
    // QUALTRICS_SYNC_INTERVAL_MINUTES; no-op when the integration or the
    // interval is unconfigured). Harness children skip it — shared-DB guard.
    if (process.env.SOCKET_PG_ADAPTER !== 'off') {
      startQualtricsSyncScheduler();
    }

    // Message-embedding sweep (research semantic metrics): embeds redacted
    // message text every 15 min. Config-gated via system_config
    // message_embeddings.enabled; harness children skip it (shared-DB guard) —
    // a redteam child would burn embedding spend on synthetic transcripts.
    if (process.env.SOCKET_PG_ADAPTER !== 'off') {
      startMessageEmbeddingScheduler();
    }

    // Survey reminder emails through Qualtrics (ships dark until the
    // QUALTRICS_DIRECTORY/MAILING_LIST/LIBRARY/REMINDER_MESSAGE ids are set).
    // Harness children skip it — a redteam child must never email anyone.
    if (process.env.SOCKET_PG_ADAPTER !== 'off') {
      startSurveyReminderScheduler();
    }

    // Work-queue scheduler: hourly digest sweep + daily 06:00 America/Denver
    // work-item sweep (inactivity / screener_worsening / screener_trend /
    // message_unread_stale).
    // Never runs in harness children (SOCKET_PG_ADAPTER=off marker) — a
    // redteam child sweeping the shared DB would spam real queues.
    if (process.env.SOCKET_PG_ADAPTER !== 'off') {
      startWorkQueueScheduler();
      // Backstop re-scan of participant messages stranded by a crash/deploy
      // between insert and terminal scan status (ai-therapist-141). Harness
      // children skip it (shared-DB guard), same as the work-queue sweeper.
      // The same tick (15 s after start, then every 3 minutes) brings the
      // paging policy's silence checks up to date from their stored rows, so
      // a vendor cut's "page in 3 minutes if they stay silent" survives this
      // very restart (ai-therapist-362; crisisPaging sweepSilenceChecks). A
      // harness child must not take those over either: its pager is neutered.
      startMessageScanSweeper();
    }

    // Nightly simulation-eval runs (config-gated via evals.harness_schedule;
    // the admin Simulation Runs panel controls it). Never runs in the harness
    // child itself (it sets SOCKET_PG_ADAPTER=off, used here as the marker).
    // EVALS_ENABLED gates all automatic eval work to stage: prod must never
    // burn judge spend or compete with live sessions, even if an admin flips
    // the schedule on. Manual evals (admin POST /eval, CLI) work everywhere.
    if (process.env.SOCKET_PG_ADAPTER !== 'off' && process.env.EVALS_ENABLED === 'true') {
      import('./services/harnessRunner.service.js')
        .then((m) => m.startHarnessScheduler())
        .catch((err) => log.error({ err }, 'Failed to start harness scheduler'));
      // Weekly PI digest (config-gated via evals.digest_schedule, default off;
      // eval spec WP7). Same stage-only gate: the digest reads eval tables
      // that only fill where automatic evals run.
      import('./services/weeklyDigest.service.js')
        .then((m) => m.startWeeklyDigestScheduler())
        .catch((err) => log.error({ err }, 'Failed to start weekly digest scheduler'));
    } else if (process.env.SOCKET_PG_ADAPTER !== 'off') {
      log.info('Automatic evals disabled (EVALS_ENABLED not set) — stage-only feature');
    }

    // Backstop sweep for sessions abandoned without a clean /end (dropped
    // tunnel connection, closed tab, crashed browser): finalizes recording +
    // triggers redaction so they don't sit "active" forever.
    startAbandonedSessionSweeper();

    // Re-attach sidebands orphaned by a blue-green cutover: the old container
    // dies with every in-memory sideband WS, which silently kills tool
    // execution + crisis steering for sessions that stay live through the
    // deploy (ai-therapist-112). Small delay so the tunnel/route flip settles.
    setTimeout(async () => {
      try {
        const { getOpenAIKey } = await import('./config/secrets.js');
        const { sidebandManager } = await import('./services/sidebandManager.service.js');
        await sidebandManager.reattachActiveSessions(await getOpenAIKey());
      } catch (err) {
        log.error({ err }, '[Sideband] startup re-attach sweep failed');
      }
    }, 5000);
  });
}

export { app, httpServer, io };
