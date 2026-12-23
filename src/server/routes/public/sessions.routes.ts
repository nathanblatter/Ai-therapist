// Public session management API: create/list/view/end a participant's own
// therapy sessions, plus audio ingest and scale/worksheet submission. Session
// owners see their own unredacted content. Mutations reuse
// db/sessions.queries.ts + db/messages.queries.ts.
//
// The register-call endpoint was removed with the GPT-Live migration — the
// session id now comes back in the body of POST /api/live/session, so there is
// nothing for the client to register. See that route for the full rationale.
import { Router, json } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import { appendChunk, isFinalized, trackSampleRate } from '../../services/recorder.service.js';
import { noteEndRequested } from '../../services/sidebandCloseStatus.js';
import { noteSessionActivity } from '../../services/sessionLifecycle.service.js';
import {
  getSession,
  getUserSessions,
  getSessionMessages,
  getSessionConfig,
  updateSessionStatus,
  getSessionAccessInfo,
} from '../../db/index.js';
import { generateSessionNameAsync } from '../../services/sessionName.service.js';
import { isSessionOwner, mayAccessSession } from '../../utils/sessionOwnership.js';
import { getSystemConfig } from '../../utils/sessionHelpers.js';
import { dropIfWithdrawn, refuseIfWithdrawn } from '../../middleware/studyStatus.js';
import { broadcastAdminEventForSession } from '../../utils/adminBroadcast.js';

import { createLogger } from '../../utils/logger.js';

const log = createLogger('sessionsRoutes');

/** Typed-text relay cap (the composer allows 4000; a shared journal entry rides
 *  the same path, so leave headroom). */
const PARTICIPANT_TEXT_MAX_CHARS = 10_000;

/**
 * Sample rates a browser AudioContext captures at (8 to 192 kHz; 176.4 and
 * 192 kHz on pro interfaces and some desktops, where recording must keep
 * working); the audio route refuses others.
 */
export const CAPTURE_SAMPLE_RATES: ReadonlySet<number> = new Set([
  8000, 11025, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000, 176400, 192000,
]);

export default function sessionsRoutes(): Router {
  const router = Router();

  // POST /api/sessions/:sessionId/audio - ingest mixed (mic+assistant) PCM16
  // audio over HTTP. The participant browser's Socket.io connection is
  // unreliable through the tunnel, but HTTP works, so audio is uploaded here:
  // each batch is appended to the session recording and relayed live to any
  // admin listening (over the admin socket, which is reliable). Uses its own
  // larger body limit since batches are bigger than the default 100kb.
  // A withdrawn participant's audio is dropped with 204, the answer the
  // uploader already treats as "recording off" (ai-therapist-322).
  router.post('/api/sessions/:sessionId/audio', json({ limit: '8mb' }), dropIfWithdrawn, async (req, res) => {
    const { sessionId } = req.params;
    const { chunks, sampleRate, track, seq, muted, pushed } = req.body as {
      chunks?: string[];
      sampleRate?: number;
      track?: string;
      seq?: unknown;
      muted?: unknown;
      pushed?: unknown;
    };
    if (!sessionId || !Array.isArray(chunks) || typeof sampleRate !== 'number') {
      return res.status(400).json({ error: 'chunks[] and sampleRate required' });
    }
    // The browser sends its AudioContext's rate, always one of the standard
    // capture rates (review of #105): the recorder sizes inserted silence and
    // the WAV header from it, so anything else is refused.
    if (!CAPTURE_SAMPLE_RATES.has(sampleRate)) {
      return res.status(400).json({ error: 'invalid sampleRate' });
    }
    // Optional (ai-therapist-372): `seq` is the per-track index of the batch's
    // first chunk, so the recorder can log gaps and drop stale (duplicate or
    // out-of-order) chunks; `muted` lists the batch positions recorded while
    // the participant's mic was muted. Older clients send neither.
    // `pushed` (ai-therapist-384, optional too): how many chunks the client
    // had captured on this track when it sent the batch, so a tail lost at
    // the end can be filled with silence of the right length.
    if (seq !== undefined && !(Number.isSafeInteger(seq) && (seq as number) >= 0)) {
      return res.status(400).json({ error: 'invalid seq' });
    }
    if (pushed !== undefined && !(Number.isSafeInteger(pushed) && (pushed as number) >= 0)) {
      return res.status(400).json({ error: 'invalid pushed' });
    }
    if (
      muted !== undefined &&
      !(
        Array.isArray(muted) &&
        muted.length <= chunks.length &&
        muted.every((i) => Number.isInteger(i) && i >= 0 && i < chunks.length)
      )
    ) {
      return res.status(400).json({ error: 'invalid muted' });
    }
    const mutedSet = new Set<number>((muted as number[] | undefined) ?? []);
    const firstSeq = seq as number | undefined;
    // Track tag (086): 'participant' = pre-gain mic-only tap for prosody
    // research; untagged/legacy clients and the redteam harness are 'mixed'.
    if (track !== undefined && track !== 'mixed' && track !== 'participant') {
      return res.status(400).json({ error: 'invalid track' });
    }
    const recordingTrack = track === 'participant' ? ('participant' as const) : ('mixed' as const);
    // Only the session's owner may feed audio into its recording. Cookie
    // ownership avoids a DB hit on this hot path; logged-in owners whose
    // cookie was lost fall back to the user_id check.
    if (!(req.session?.ownedSessions ?? []).includes(sessionId)) {
      const access = await getSessionAccessInfo(sessionId);
      if (!access || !(await mayAccessSession(req, access, sessionId))) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }
    // Recording already closed (session ended / auto-terminated): tell the
    // client to stop its uploader instead of silently discarding forever.
    if (isFinalized(sessionId)) return res.sendStatus(410);
    // A track is one rate from its first batch: audio at another rate appended
    // to it would play at the wrong speed and misplace every later chunk.
    const openRate = trackSampleRate(sessionId, recordingTrack);
    if (openRate !== null && openRate !== sampleRate) {
      return res.status(400).json({ error: 'sampleRate differs from this track' });
    }

    // A batch landing at all means the participant is still here — cancels
    // any pending abandon-check scheduled from an earlier socket disconnect.
    noteSessionActivity(sessionId);

    // Defense in depth: the client already gates capture on this flag, but
    // don't persist audio server-side if an admin has since disabled
    // recording (config is cached ~10min, so this can lag a live toggle by
    // that long — acceptable given the client-side gate is the primary control).
    const config = await getSystemConfig();
    const recordingEnabled = (config.features?.session_recording_enabled as boolean | undefined) ?? false;
    if (!recordingEnabled) return res.sendStatus(204);

    // Per-participant consent (migrations 039/086): the session owner's LATEST
    // consent snapshot must allow recording, regardless of the global flag.
    // Applies to BOTH tracks (mixed and participant). Sessions without a
    // linked user (demo/anonymous) keep current behavior. 204, not an error —
    // the client uploader should stop caring, not surface a failure.
    const { isRecordingConsentedForSession } = await import('../../db/index.js');
    if (!(await isRecordingConsentedForSession(sessionId))) return res.sendStatus(204);

    for (const [i, pcm] of chunks.entries()) {
      if (typeof pcm !== 'string' || !pcm) continue;
      try {
        appendChunk(sessionId, pcm, sampleRate, recordingTrack, {
          seq: firstSeq === undefined ? undefined : firstSeq + i,
          muted: mutedSet.has(i),
          batchStart: i === 0,
          ...(pushed === undefined ? {} : { pushed: pushed as number }),
        });
      } catch {
        /* best-effort recording */
      }
      // Live admin relay stays mixed-only: admins already hear the full mix,
      // and relaying the mic tap too would double the participant's audio.
      if (recordingTrack === 'mixed') {
        global.io?.to(`audio:${sessionId}`).emit('audio:chunk', { sessionId, pcm, sampleRate });
      }
    }
    res.sendStatus(204);
  });

  // GET /api/sessions/:sessionId/tool-outcome/:callId - how a voice tool call
  // ended, for its overlay (shared/toolOverlayPolicy.ts). The server pushes the
  // same outcome on the session socket; the browser asks here only when that
  // message has not arrived (the participant socket is unreliable through the
  // tunnel, ai-therapist-18, and is down during a reconnect). Owner-gated.
  // `outcome: null` means none is known yet: the call is still running, or
  // this process never ran it.
  router.get('/api/sessions/:sessionId/tool-outcome/:callId', async (req, res) => {
    const { sessionId, callId } = req.params;
    try {
      const session = await getSessionAccessInfo(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (!(await mayAccessSession(req, session, sessionId))) {
        return res.status(403).json({ error: 'Access denied' });
      }
      const { getVoiceToolOutcome } = await import('../../services/toolOverlays.js');
      res.set('Cache-Control', 'no-store');
      res.json({ outcome: getVoiceToolOutcome(sessionId, callId) });
    } catch (err) {
      log.error({ err }, 'Failed to read tool outcome');
      res.status(500).json({ error: 'Failed to read tool outcome' });
    }
  });

  // POST /api/sessions/:sessionId/scale-response - store a completed screener
  // (PHQ-2/GAD-2) submitted from the administer_scale overlay. Owner-gated.
  // Refused after withdrawal (ai-therapist-322).
  router.post('/api/sessions/:sessionId/scale-response', refuseIfWithdrawn, async (req, res) => {
    const { sessionId } = req.params;
    const { scale, answers } = req.body as { scale?: string; answers?: number[] };

    const { SCALES } = await import('../../utils/scales.js');
    const def = scale ? SCALES[scale] : undefined;
    if (
      !def ||
      !Array.isArray(answers) ||
      answers.length !== def.items.length ||
      !answers.every((a) => Number.isInteger(a) && a >= 0 && a <= 3)
    ) {
      return res.status(400).json({ error: 'valid scale and answers[] required' });
    }

    try {
      const session = await getSessionAccessInfo(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (!(await mayAccessSession(req, session, sessionId))) {
        return res.status(403).json({ error: 'Access denied' });
      }

      // Screeners switched off by the research team (features.disabled_tools,
      // the administer_scale kill switch): the tool refuses to administer one,
      // so no response is stored either. Before 2026-11-19 a form the voice
      // browser opened anyway was stored here as a new administration.
      const features = ((await getSystemConfig()).features ?? {}) as { disabled_tools?: unknown };
      if (Array.isArray(features.disabled_tools) && features.disabled_tools.includes('administer_scale')) {
        return res.status(409).json({ error: 'scale_unavailable', scale: def.id });
      }

      // Weekly cadence gate (IRB consent form: each screener "no more than
      // once per week"). Only enforceable for sessions linked to a user —
      // anonymous/demo sessions have no cross-session identity to window on.
      // The administer_scale tool applies the same rule pre-overlay, so a
      // participant normally never reaches this; it is the hard backstop at
      // persistence. Structured 409 so callers can distinguish it from errors.
      if (typeof session.user_id === 'number') {
        const { getUserLatestScaleScore } = await import('../../db/index.js');
        const { SCALE_MIN_INTERVAL_DAYS, daysSinceScaleAdministered } = await import('../../utils/scales.js');
        const last = await getUserLatestScaleScore(session.user_id, def.id);
        if (last && daysSinceScaleAdministered(last.created_at) < SCALE_MIN_INTERVAL_DAYS) {
          return res.status(409).json({
            error: 'scale_recently_administered',
            scale: def.id,
            last_administered_at: last.created_at,
            message: `This check-in was already completed within the last ${SCALE_MIN_INTERVAL_DAYS} days; it can be taken at most once per week.`,
          });
        }
      }

      const score = answers.reduce((a, b) => a + b, 0);
      const { insertScaleResponse } = await import('../../db/index.js');
      await insertScaleResponse(sessionId, def.id, answers, score);

      if (global.io)
        void broadcastAdminEventForSession(
          global.io,
          'session:scale-completed',
          {
            sessionId,
            scale: def.id,
            score,
            maxScore: def.max_score,
            completedAt: new Date(),
          },
          sessionId,
        );

      // Tell the live model directly over the sideband (ai-therapist-112) —
      // previously the model only learned the score if the participant's
      // browser managed to inject an invisible message over its data channel.
      // The client falls back to that old path only when injected=false.
      const { sidebandManager } = await import('../../services/sidebandManager.service.js');
      const injected = await sidebandManager.tryInject(
        sessionId,
        'system',
        `[${def.name} completed] Score ${score}/${def.max_score}. Item answers: ${answers.join(', ')}. ` +
          `Respond supportively and naturally — do not read the score out as a verdict or diagnosis.`,
        true,
      );

      res.json({ success: true, scale: def.id, score, max_score: def.max_score, injected });
    } catch (err) {
      log.error({ err }, 'Failed to store scale response');
      res.status(500).json({ error: 'Failed to store scale response' });
    }
  });

  // POST /api/sessions/:sessionId/worksheet-response - store the participant's
  // completed answers for a personalized worksheet created by
  // create_custom_worksheet (ai-therapist-73). Owner-gated. The client renders
  // straight from the model's function-call args (same pattern as the other
  // overlay tools) and never sees the server-generated instance_id, so this
  // resolves the most recent draft instance for the session — see
  // getLatestDraftWorksheetInstance. Refused after withdrawal (ai-therapist-322).
  router.post('/api/sessions/:sessionId/worksheet-response', refuseIfWithdrawn, async (req, res) => {
    const { sessionId } = req.params;
    const { responses, summary } = req.body as { responses?: Record<string, string>; summary?: string };

    if (!responses || typeof responses !== 'object') {
      return res.status(400).json({ error: 'responses{} required' });
    }

    try {
      const session = await getSessionAccessInfo(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (!(await mayAccessSession(req, session, sessionId))) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const { getLatestDraftWorksheetInstance, completeWorksheetInstance } = await import('../../db/index.js');
      const draft = await getLatestDraftWorksheetInstance(sessionId);
      if (!draft) return res.status(404).json({ error: 'No open worksheet instance for this session' });

      await completeWorksheetInstance(draft.instance_id, sessionId, responses);

      if (global.io)
        void broadcastAdminEventForSession(
          global.io,
          'session:worksheet-completed',
          {
            sessionId,
            instanceId: draft.instance_id,
            completedAt: new Date(),
          },
          sessionId,
        );

      // Inform the live model server-side (ai-therapist-112). The client
      // composes `summary` with the worksheet's section labels (it renders
      // from the model's own function-call args, which never reach this
      // route); text length is capped and it lands as a system item in the
      // participant's OWN session, same trust level as their data channel.
      let injected = false;
      if (typeof summary === 'string' && summary.trim()) {
        const { sidebandManager } = await import('../../services/sidebandManager.service.js');
        injected = await sidebandManager.tryInject(sessionId, 'system', summary.trim().slice(0, 4000), true);
      }

      res.json({ success: true, instance_id: draft.instance_id, injected });
    } catch (err) {
      log.error({ err }, 'Failed to store worksheet response');
      res.status(500).json({ error: 'Failed to store worksheet response' });
    }
  });

  // POST /api/sessions/:sessionId/tool-event - participant-side tool/overlay
  // outcomes (ai-therapist-112): exercise finished or dismissed, thought
  // record / values sort / fear ladder completed, journal kept private. The
  // server logs the event and informs the LIVE model over the sideband; the
  // client only falls back to its old data-channel invisible message when
  // injected=false (no sideband — e.g. chat sessions). Owner-gated.
  router.post('/api/sessions/:sessionId/tool-event', async (req, res) => {
    const { sessionId } = req.params;
    const { kind, summary } = req.body as { kind?: string; summary?: string };

    const KINDS = new Set([
      'exercise_completed',
      'exercise_dismissed',
      'thought_record',
      'values_sort',
      'fear_ladder',
      'journal_private',
      'scale_result', // chat sessions report screener answers here (ai-therapist-118)
    ]);
    if (!kind || !KINDS.has(kind) || typeof summary !== 'string' || !summary.trim()) {
      return res.status(400).json({ error: 'valid kind and non-empty summary required' });
    }

    try {
      const session = await getSessionAccessInfo(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (!(await mayAccessSession(req, session, sessionId))) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const text = summary.trim().slice(0, 4000);

      // content_redacted is left NULL on purpose. `summary` is verbatim
      // participant-typed text — thought records and fear ladders carry names,
      // places and dates — so writing it into the redacted column would ship
      // raw PHI to every researcher surface that reads content_redacted (the
      // admin session view and the full export both select that column for
      // non-owner roles), and would make the nightly content wipe null the raw
      // `content` on the assumption redaction had already run.
      //
      // NULL keeps it in redactSession's work queue instead; that query now
      // covers these rows (see sessionRedaction.service.ts).
      const { insertMessage } = await import('../../db/index.js');
      await insertMessage(sessionId, 'system', `tool_event_${kind}`, text, null, { source: 'tool-event' });

      const { sidebandManager } = await import('../../services/sidebandManager.service.js');
      let injected = await sidebandManager.tryInject(sessionId, 'system', text, true);

      // Chat sessions have no sideband: append the outcome to the in-memory
      // chat history instead so it rides along with the next turn — same
      // mechanism as crisis steering (ai-therapist-118). The client treats
      // injected=true as "the model will know" and skips its fallback.
      if (!injected && session.session_type === 'chat') {
        const { injectGuidance, getConversationHistory } = await import('../../services/chatTherapy.service.js');
        if (getConversationHistory(sessionId).length > 0) {
          injectGuidance(sessionId, text);
          injected = true;
        }
      }

      if (global.io)
        void broadcastAdminEventForSession(
          global.io,
          'session:tool-event',
          {
            sessionId,
            kind,
            injected,
            at: new Date(),
          },
          sessionId,
        );

      res.json({ success: true, injected });
    } catch (err) {
      log.error({ err }, 'Failed to record tool event');
      res.status(500).json({ error: 'Failed to record tool event' });
    }
  });

  // POST /api/sessions/:sessionId/opening - deliver the server-authored
  // opening of a GPT-Live voice session over the sideband (ai-therapist-214).
  //
  // The browser's data channel is locked against instruction appends, so it
  // can no longer speak the disclosure preamble itself. It calls this once, on
  // `session.started`, which is the earliest moment its audio path is up; the
  // request carries NO text. The opening was authored and registered by
  // POST /api/live/session, and is delivered at most once. Owner-gated.
  router.post('/api/sessions/:sessionId/opening', async (req, res) => {
    const { sessionId } = req.params;
    try {
      const session = await getSessionAccessInfo(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (!(await mayAccessSession(req, session, sessionId))) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const { deliverLiveOpeningViaSideband } = await import('../../services/liveOpening.service.js');
      const result = await deliverLiveOpeningViaSideband(sessionId);

      if (!result.delivered) {
        // Loud: on a locked channel there is no other way for the participant
        // to hear the AI disclosure.
        log.error(`Live opening NOT delivered for ${sessionId} (${result.reason})`);
        return res.json({ delivered: false, reason: result.reason });
      }

      res.json({ delivered: true, already: result.already });
    } catch (err) {
      log.error({ err }, 'Failed to deliver live opening');
      res.status(500).json({ error: 'Failed to deliver opening' });
    }
  });

  // POST /api/sessions/:sessionId/text - a GPT-Live participant's TYPED message
  // (ai-therapist-214). The browser's data channel is locked to session.close,
  // so typed text reaches the delegated backend through the server, always as
  // a user-role message. Persistence and crisis scoring still ride the
  // browser's /logs/batch upload, exactly as before. Owner-gated.
  router.post('/api/sessions/:sessionId/text', async (req, res) => {
    const { sessionId } = req.params;
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'non-empty text required' });
    if (text.length > PARTICIPANT_TEXT_MAX_CHARS) return res.status(413).json({ error: 'text too long' });
    try {
      const session = await getSessionAccessInfo(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (!(await mayAccessSession(req, session, sessionId))) {
        return res.status(403).json({ error: 'Access denied' });
      }
      const { sidebandManager } = await import('../../services/sidebandManager.service.js');
      const sent = sidebandManager.sendParticipantText(sessionId, text);
      if (!sent) return res.status(409).json({ error: 'no_live_backend' });
      res.json({ sent: true });
    } catch (err) {
      log.error({ err }, 'Failed to relay typed text');
      res.status(500).json({ error: 'Failed to send message' });
    }
  });

  // POST /api/sessions/:sessionId/feedback - post-session participant survey
  // (ai-therapist-25b): 2-3 Likert ratings (1-5) + optional free text, shown
  // once on the post-session screen. Upsert so a resubmit just overwrites.
  // Refused after withdrawal (ai-therapist-322).
  router.post('/api/sessions/:sessionId/feedback', refuseIfWithdrawn, async (req, res) => {
    const { sessionId } = req.params;
    const { helpfulness_rating, ease_rating, would_return_rating, comments } = req.body as {
      helpfulness_rating?: number | null;
      ease_rating?: number | null;
      would_return_rating?: number | null;
      comments?: string | null;
    };

    try {
      const session = await getSessionAccessInfo(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (!(await mayAccessSession(req, session, sessionId))) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const { upsertSessionFeedback } = await import('../../db/index.js');
      const feedback = await upsertSessionFeedback(sessionId, {
        helpfulness_rating: helpfulness_rating ?? null,
        ease_rating: ease_rating ?? null,
        would_return_rating: would_return_rating ?? null,
        comments: comments ?? null,
      });
      res.json({ success: true, feedback });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to store feedback';
      // Validation errors from upsertSessionFeedback (bad rating) are the
      // participant's fault, not a server error.
      const isValidationError = /must be an integer 1-5/.test(message);
      log.error({ err }, 'Failed to store session feedback');
      res.status(isValidationError ? 400 : 500).json({ error: message });
    }
  });

  // GET /api/scales/:scaleId - screener definition for the client form
  router.get('/api/scales/:scaleId', async (req, res) => {
    const { SCALES } = await import('../../utils/scales.js');
    const def = SCALES[req.params.scaleId];
    if (!def) return res.status(404).json({ error: 'Unknown scale' });
    res.json(def);
  });

  // POST /api/sessions/:sessionId/register-call was REMOVED in the GPT-Live
  // migration, along with the whole class of bug it existed to work around.
  //
  // Under Realtime the browser POSTed its SDP straight to OpenAI and the server
  // had no way to learn the call id except by having the browser scrape it out
  // of a `Location` response header and hand it back here — which silently
  // failed whenever CORS hid the header, leaving the session with no sideband
  // and therefore no tool execution, no crisis steering and no monitoring.
  //
  // GPT-Live inverts the handshake: POST /api/live/session receives the SDP
  // offer, creates the session server-side, and gets the session id in the JSON
  // response body. The sideband attaches there, before the SDP answer is even
  // returned to the browser. There is nothing left for the client to register.

  // POST /api/sessions/create was REMOVED (ai-therapist-323). It inserted an
  // active therapy_sessions row with no consent check and no session-limit
  // check, so after a consent revision it opened a session the real start
  // routes refuse with 412. Nothing called it: sessions are created by
  // /api/chat/start, /api/live/session and /api/grok/session, which carry the
  // full gate stack (consent, quiet hours, study status, limits).

  // GET /api/sessions - list the authenticated user's sessions
  router.get('/api/sessions', requireAuth, async (req, res) => {
    try {
      const sessions = await getUserSessions(req.session.userId!);
      res.json(sessions);
    } catch (err) {
      log.error({ err }, 'Failed to fetch sessions');
      res.status(500).json({ error: 'Failed to fetch sessions' });
    }
  });

  // GET /api/sessions/:sessionId - full session detail, for the session's own
  // participant ONLY (their history in Profile > UserSessionDetail, the one
  // caller). It returns the raw transcript and unprojected metadata, so it
  // uses isSessionOwner, never mayAccessSession: until harness PRD R3 a
  // researcher in the owner's organization or a therapist with the owner on
  // their caseload also passed, and got raw content of an active or ended
  // session with no audit row. Staff read a session through
  // GET /admin/api/sessions/:sessionId, which applies the role's content
  // tier, redaction and the data-access audit.
  router.get('/api/sessions/:sessionId', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const session = await getSession(sessionId);
      if (!session) {
        return res.status(404).json({ error: 'Session not found' });
      }
      if (!isSessionOwner(req, session, sessionId)) {
        return res.status(403).json({ error: 'Access denied' });
      }

      // Owners see their own unredacted content.
      const messages = await getSessionMessages(sessionId, false);
      const config = await getSessionConfig(sessionId);

      res.json({ session, messages, config });
    } catch (err) {
      log.error({ err }, 'Failed to fetch session details');
      res.status(500).json({ error: 'Failed to fetch session details' });
    }
  });

  // POST /api/sessions/:sessionId/end - end a session (triggers auto-naming)
  router.post('/api/sessions/:sessionId/end', async (req, res) => {
    try {
      const { sessionId } = req.params;
      // Before the database is asked anything: the end may be slow or fail, and
      // the voice sideband may ask meanwhile (sidebandCloseStatus.ts).
      if (req.session?.ownedSessions?.includes(sessionId)) {
        noteEndRequested(sessionId, (req.body as { cause?: unknown } | undefined)?.cause);
      }
      const session = await getSession(sessionId);
      if (!session) {
        return res.status(404).json({ error: 'Session not found' });
      }
      if (!(await mayAccessSession(req, session, sessionId))) {
        return res.status(403).json({ error: 'Access denied' });
      }

      // Why the browser is ending it (harness PRD P3): the cause only it can
      // see (the participant pressed End, its connection died, the vendor
      // closed the call). Stored with the session, also when the server had
      // already ended it (the server's own reason then stands and this is
      // kept beside it). Bounded and never throws.
      const noteEnding = async () => {
        try {
          const { recordClientEnding } = await import('../../services/sessionEnding.service.js');
          const body = req.body as { cause?: unknown; crisisActive?: unknown } | undefined;
          await recordClientEnding(sessionId, body?.cause, body?.crisisActive);
        } catch (e) {
          log.error({ err: e }, 'could not record how the session ended');
        }
      };

      // Idempotent end.
      if (session.status === 'ended') {
        log.info(`Session ${sessionId} already ended, returning existing data (idempotent)`);
        await noteEnding();
        return res.status(200).json({ ...session, alreadyEnded: true, message: 'Session was already ended' });
      }

      const updatedSession = await updateSessionStatus(sessionId, 'ended', 'user');
      // Started now and not waited for here: the teardown below must not be
      // held up by a record. Awaited before the answer, so a browser that then
      // asks how the session ended is answered from the record.
      const endingNoted = noteEnding();

      // The session's duration timers (and any crisis lift) die with it.
      import('../../utils/sessionAutoTerminate.js')
        .then((m) => m.cancelAutoTermination(sessionId))
        .catch(() => undefined);

      // Cleanly tear down the sideband observer so it doesn't 1006 and churn
      // through reconnect attempts after the call ends. Where the voice backend
      // keeps a conversation the note can join (Grok), a closing note goes in
      // first so that conversation records WHY it stops (participant-initiated)
      // instead of just going silent. A GPT-Live session gets none: an append
      // sent just before the close can never be used and comes back as a
      // vendor error on every session (sidebandManager.injectClosingNote).
      try {
        const { sidebandManager } = await import('../../services/sidebandManager.service.js');
        await sidebandManager.injectClosingNote(
          sessionId,
          '[The participant ended the session from their screen. The session is now closing.]',
        );
        await sidebandManager.disconnect(sessionId);
      } catch (e) {
        log.error({ err: e }, '[Sideband] cleanup on session end failed');
      }

      // Redact the whole session in one batched job (fire-and-forget), THEN
      // auto-name from the redacted transcript. Naming must run after redaction
      // completes — before it, content_redacted is null and the namer sees a
      // blank transcript and produces junk (ai-therapist wave1 bug 1).
      import('../../services/sessionRedaction.service.js')
        .then((m) => m.redactSession(sessionId))
        .then(() => generateSessionNameAsync(sessionId))
        .catch((e) => log.error({ err: e }, '[Redaction] session redaction/naming failed'));

      // Finalize the audio recording (wrap buffered PCM → WAV → object
      // storage), then derive acoustic features from the participant track —
      // a flag-gated no-op until Phase 2 telemetry is enabled (migration 095).
      import('../../services/recorder.service.js')
        .then((m) => m.finalize(sessionId))
        .then(() => import('../../services/acousticFeatures.service.js'))
        .then((m) => m.generateAcousticFeaturesAsync(sessionId))
        .catch((e) => log.error({ err: e }, '[Recorder] finalize/acoustic failed'));

      // Memory summary + draft SOAP note (fire-and-forget).
      import('../../services/sessionInsights.service.js')
        .then((m) => m.generateSessionInsightsAsync(sessionId))
        .catch((e) => log.error({ err: e }, '[Insights] generation failed'));

      // Quality eval (LLM judge) — no-op unless system_config.evals.auto_run_enabled.
      import('../../services/sessionEval.service.js')
        .then((m) => m.maybeAutoEvalSession(sessionId))
        .catch((e) => log.error({ err: e }, '[Evals] auto-eval failed'));

      void broadcastAdminEventForSession(
        global.io,
        'session:ended',
        { sessionId, endedAt: new Date(), endedBy: 'user' },
        sessionId,
        'summary',
      );
      global.io.to(`session:${sessionId}`).emit('session:status', { status: 'ended', endedBy: 'user' });

      await endingNoted;
      res.json({ ...updatedSession, message: 'Session ended successfully' });
    } catch (err) {
      log.error({ err }, 'Failed to end session');
      res.status(500).json({ error: 'Failed to end session' });
    }
  });

  return router;
}
