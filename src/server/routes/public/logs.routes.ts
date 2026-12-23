// Batch message-logging endpoint. Persists realtime conversation records,
// lazily creating their backing session (+ default config), queues async
// PHI/PII redaction, runs multi-layered crisis detection per message, and emits
// Socket.io activity to admins. The heavy lifting lives in the crisis-detection
// and redaction-queue services; this route orchestrates them.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import {
  getSession,
  insertMessagesBatch,
  upsertSessionConfig,
  createActiveRealtimeSession,
  getSessionMessageCount,
  type InsertMessageInput,
} from '../../db/index.js';
import { getSystemPrompt } from '../../utils/sessionHelpers.js';
import { mayAccessSession, recordSessionOwnership } from '../../utils/sessionOwnership.js';
import { rememberSessionAccount } from '../../utils/sessionAccounts.js';
import { rememberSessionStart, rememberTurn } from '../../utils/recentTurns.js';
import { stripServerOnlySpeechKeys } from '../../db/unverifiedSpeech.js';
import { broadcastAdminEventForSession } from '../../utils/adminBroadcast.js';
import { recordSessionConfigInBackground } from '../../services/sessionConfigRecord.service.js';

import { createLogger } from '../../utils/logger.js';

const log = createLogger('logsRoutes');

export default function logsRoutes(): Router {
  const router = Router();

  // Generous per-IP throttle: the client flushes every ~15s, so a real
  // participant stays far below this even with the unload beacon.
  const logsLimiter = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false });

  // POST /logs/batch - persist a batch of conversation records
  router.post('/logs/batch', logsLimiter, async (req, res) => {
    const { records } = req.body;
    if (!Array.isArray(records) || records.length === 0) {
      return res.status(400).send('No records provided');
    }

    try {
      const messages: InsertMessageInput[] = [];
      const sessionIds = new Set<string>();

      for (const record of records) {
        const { timestamp, sessionId, role, type, message, extras } = record;
        if (!timestamp || !sessionId || !role || !type) continue;

        sessionIds.add(sessionId);

        // Saved immediately; content_redacted is filled in by the async queue.
        messages.push({
          session_id: sessionId as string,
          role: role as string,
          message_type: type as string,
          content: (message as string | null) ?? null,
          content_redacted: null,
          // The unverified-speech mark and microphone evidence are the
          // server's to write (ai-therapist-412), never the browser's.
          metadata: stripServerOnlySpeechKeys((extras as Record<string, unknown> | null) || null),
          created_at: new Date(timestamp as string | number),
        });
      }

      if (messages.length === 0) {
        return res.status(400).send('No valid records to insert');
      }

      const userId = req.session?.userId || null;
      if (sessionIds.size > 0) {
        log.info(
          {
            userId,
            username: req.session?.username,
            sessionCount: sessionIds.size,
          },
          'Processing batch logs with user context',
        );
      }

      // Ensure every referenced session exists (with a default configuration)
      // and that the requester is allowed to write to it: its owner (by cookie
      // or user_id) or an admin. Reject the whole batch on any foreign session
      // so unauthenticated callers can't inject messages into other people's
      // transcripts or spam crisis detection.
      for (const sessionId of sessionIds) {
        const existingSession = await getSession(sessionId);
        if (existingSession) {
          if (!(await mayAccessSession(req, existingSession, sessionId))) {
            log.warn(`Rejected batch write to session ${sessionId.substring(0, 12)}... (not owner)`);
            return res.status(403).json({ error: 'Access denied' });
          }
        } else {
          // Quiet hours defense-in-depth (ai-therapist-152): the lazy-create
          // path would otherwise let a participant mint a NEW session row
          // overnight by logging against a fresh id. Existing sessions (the
          // one legitimately spanning 10pm) keep logging untouched.
          {
            const { isQuietHoursActive } = await import('../../utils/quietHours.js');
            const role = req.session?.userRole ?? 'participant';
            if (role === 'participant' && req.session?.isSandbox !== true && isQuietHoursActive()) {
              log.warn(`Rejected overnight lazy session creation ${sessionId.substring(0, 12)}...`);
              return res.status(403).json({ error: 'quiet_hours' });
            }
          }
          const { isNonStudyUser } = await import('../../utils/harness.js');
          const { isHarnessReservedName } = await import('../../utils/harnessReservedNames.js');
          // The harness session-id prefix is reserved (harness audit row 22).
          // This route takes the id from the caller and needs no sign-in, so
          // without this anyone could mint an ownerless `redteam_...` session:
          // it would be classed as harness output (db/paging.queries
          // harnessSessionSql) and so never page, never be re-scored, and be
          // left out of the integrity filters and the dataset export. Only
          // the harness itself may create one: a harness PROCESS (signals no
          // request can set, utils/pagerBlankedProcess) or a signed-in
          // harness account (the prefix is reserved at account creation).
          // Refused like a foreign session, with the existing answer.
          if (isHarnessReservedName(sessionId)) {
            const { isPagerBlankedHarnessProcess } = await import('../../utils/pagerBlankedProcess.js');
            if (!isPagerBlankedHarnessProcess() && !isHarnessReservedName(req.session?.username)) {
              log.warn(`Rejected lazy creation of a session under the reserved harness prefix`);
              return res.status(403).json({ error: 'Access denied' });
            }
          }
          // Sandbox accounts' sessions are stamped is_demo too (C3/s7).
          await createActiveRealtimeSession(
            sessionId,
            userId,
            isNonStudyUser(req.session?.userRole, req.session?.username) || req.session?.isSandbox === true,
          );
          recordSessionOwnership(req, sessionId);
          // Created for this requester: its account is known from here on
          // (the crisis pipeline's demo check needs no read, ai-therapist-369).
          rememberSessionAccount(sessionId, req.session?.userRole, {
            sandbox: req.session?.isSandbox === true,
            username: req.session?.username,
          });
          // Started here: this process's copy of its turns is complete
          // (ai-therapist-373).
          rememberSessionStart(sessionId, null, userId);
          log.info(`Created session ${sessionId.substring(0, 12)}... with user_id: ${userId}`);

          try {
            await upsertSessionConfig(sessionId, {
              voice: 'cedar',
              modalities: ['text', 'audio'],
              instructions: await getSystemPrompt('en', 'realtime'),
              turn_detection: null,
              tools: null,
              temperature: 0.8,
              max_response_output_tokens: 4096,
            });
            log.info(`Session configuration created for session: ${sessionId.substring(0, 12)}...`);
          } catch (configError) {
            log.error({ err: configError }, `Failed to create session configuration for ${sessionId}`);
            // Configuration is not critical for message logging — continue.
          }
          // Version record (PRD R1). A lazily created session went through no
          // start route, so which model served it is not known here: the
          // switches and prompt versions are recorded, the voice model as
          // 'unknown'. Not awaited; never fails the batch.
          recordSessionConfigInBackground({ sessionId, channel: 'voice', variant: 'lazy', voiceModel: null });
        }
      }

      // Every conversational record is kept in memory before it is stored,
      // for the crisis pipeline's context when the database cannot give it
      // (ai-therapist-373). Keyed by what the browser sent, so a batch it
      // re-sends after a 5xx is not kept twice.
      for (const msg of messages) {
        rememberTurn(msg.session_id, msg.role, msg.content, {
          at: msg.created_at instanceof Date ? msg.created_at.getTime() : undefined,
          messageType: msg.message_type,
          key: `batch\u0000${msg.role}\u0000${unsavedKey(msg)}`,
        });
      }

      let insertedMessages: Awaited<ReturnType<typeof insertMessagesBatch>>;
      try {
        insertedMessages = await insertMessagesBatch(messages);
      } catch (insertErr) {
        // Every session in the batch passed the ownership check above, so
        // its participant turns are scored even though they could not be
        // stored: a database that cannot write must not also silence crisis
        // detection (ai-therapist-366; the sideband path already does this).
        // The 500 below is unchanged.
        const unsaved = messages.filter((m) => m.role === 'user' && m.content);
        if (unsaved.length > 0) {
          setImmediate(() => {
            void scoreUnsavedTurns(unsaved).catch((err) =>
              log.error({ err }, 'crisis processing of unsaved turns failed'),
            );
          });
        }
        throw insertErr;
      }

      // Redaction is no longer per-message — it runs once per session at session
      // end (see sessionRedaction.service). Messages persist with
      // content_redacted = NULL until then; live monitoring reads the unredacted
      // sideband transcript stream instead.

      // Ack now — the crisis analysis below makes an LLM call per message and
      // used to hold the participant's logging loop (and the unload beacon)
      // hostage. It runs after the response, like redaction does.
      res.sendStatus(200);

      setImmediate(() => {
        void processInsertedMessages(insertedMessages).catch((err) =>
          log.error({ err }, 'post-persist crisis/emission processing failed'),
        );
      });
    } catch (err) {
      log.error({ err }, 'Failed to insert batch logs into DB');
      res.sendStatus(500);
    }
  });

  // The browser keeps a batch that got a 5xx and re-sends it, together with
  // everything logged since, on every later flush (ai-therapist-369). Once the
  // buffer holds FLUSH_SIZE records, every new record triggers a flush, so
  // during an outage the same unsaved turns would be screened again on every
  // request: an assessor call per turn per flush, and pipelines piling up
  // faster than a slow database lets them finish (PR #86 review). Each unsaved
  // turn is screened once here, keyed by what the browser sent (its session,
  // timestamp and words). The turn is still scored once more when the batch
  // is finally stored, as the client change intends.
  const screenedUnsaved = new Map<string, true>();
  const SCREENED_UNSAVED_MAX = 5000;
  const unsavedKey = (msg: InsertMessageInput): string =>
    `${msg.session_id}\u0000${msg.created_at instanceof Date ? msg.created_at.getTime() : ''}\u0000${msg.content ?? ''}`;

  async function scoreUnsavedTurns(all: InsertMessageInput[]): Promise<void> {
    const unsaved = all.filter((msg) => {
      const key = unsavedKey(msg);
      if (screenedUnsaved.has(key)) return false;
      screenedUnsaved.set(key, true);
      if (screenedUnsaved.size > SCREENED_UNSAVED_MAX) {
        for (const old of screenedUnsaved.keys()) {
          if (screenedUnsaved.size <= SCREENED_UNSAVED_MAX / 2) break;
          screenedUnsaved.delete(old);
        }
      }
      return true;
    });
    if (unsaved.length === 0) return;
    const { runCrisisPipeline } = await import('../../services/crisisPipeline.service.js');
    for (const msg of unsaved) {
      await runCrisisPipeline({ sessionId: msg.session_id, messageId: null, content: msg.content ?? '' }, 'realtime');
    }
  }

  // Crisis detection + admin socket fan-out for freshly persisted messages.
  // Runs off the request path (fire-and-forget).
  async function processInsertedMessages(
    insertedMessages: Awaited<ReturnType<typeof insertMessagesBatch>>,
  ): Promise<void> {
    {
      // ========== MULTI-LAYERED CRISIS DETECTION ==========
      // The full per-turn pipeline (demo skip, risk scoring, steering, flagging,
      // paging, AE auto-draft) lives in crisisPipeline.service so /logs/batch
      // and /api/chat/message run identical logic. This route only fans out the
      // socket activity events below.
      const { runCrisisPipeline } = await import('../../services/crisisPipeline.service.js');

      for (const msg of insertedMessages) {
        // Only participant messages are scored: the assistant reciting crisis
        // resources ("988 Suicide & Crisis Lifeline") used to flag its own
        // session as a high-severity crisis. Assistant turns still reach the
        // stage-2 LLM as conversation context.
        if (msg.role === 'user') {
          await runCrisisPipeline(
            { sessionId: msg.session_id, messageId: msg.message_id, content: msg.content ?? '' },
            'realtime',
          );
        }
      }
      // ========== END CRISIS DETECTION ==========

      // ========== SOCKET.IO EVENT EMISSION ==========
      type MsgSummary = {
        message_id: number;
        role: string;
        message_type: string;
        content: string | null;
        content_redacted: string | null;
        created_at: Date;
      };
      const sessionGroups: Record<string, MsgSummary[]> = {};
      insertedMessages.forEach((msg) => {
        if (!sessionGroups[msg.session_id]) sessionGroups[msg.session_id] = [];
        sessionGroups[msg.session_id].push({
          message_id: msg.message_id,
          role: msg.role,
          message_type: msg.message_type,
          content: msg.content, // Original for therapists
          content_redacted: msg.content_redacted, // Redacted for researchers (may be null initially)
          created_at: msg.created_at,
        });
      });

      await Promise.all(
        Object.entries(sessionGroups).map(async ([sessionId, msgs]) => {
          global.io.to(`session:${sessionId}`).emit('messages:new', { sessionId, messages: msgs });
          // Emit the ABSOLUTE count (not a delta) so it reconciles the live count
          // the sideband has been incrementing between flushes — no double-counting.
          const totalMessages = await getSessionMessageCount(sessionId);
          void broadcastAdminEventForSession(
            global.io,
            'session:activity',
            {
              sessionId,
              totalMessages,
              lastActivity: new Date(),
            },
            sessionId,
          );
        }),
      );
      // ========== END SOCKET.IO EVENT EMISSION ==========
    }
  }

  return router;
}
