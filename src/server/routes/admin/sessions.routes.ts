// Admin session browser + message editing API (therapist/researcher): list
// active/all sessions, view a session's transcript, remotely end a session, and
// edit/delete sessions and messages. Read queries live in
// db/adminSessions.queries.ts; mutations reuse the db/ session helpers.
import { Router, type Request, type RequestHandler } from 'express';
import { requireRole, requireFullContent } from '../../middleware/auth.js';
import { broadcastAdminEventForSession } from '../../utils/adminBroadcast.js';
import { requireSessionClientAccess, careTeamScopeId, requireMessageClientAccess } from '../../middleware/caseload.js';
import { orgIdFor } from '../../middleware/org.js';
import { parsePagination } from '../../utils/pagination.js';
import {
  getActiveSessions,
  listSessions,
  countSessions,
  getSessionWithUser,
  getAdminSessionMessages,
  getRedactionStatusBreakdown,
  getSessionIntegrityFlags,
  getSessionIntegrityEvents,
  IntegrityFilterUnavailableError,
  getSession,
  updateSessionStatus,
  deleteSession,
  updateMessage,
  deleteMessage,
  logDataAccess,
  projectSafeMetadata,
  type MessageContentColumn,
} from '../../db/index.js';
import { generateSessionNameAsync } from '../../services/sessionName.service.js';
import { getSessionRecording } from '../../db/recording.queries.js';
import { getParticipantRecordingForSession } from '../../db/acousticFeatures.queries.js';
import { getObjectStream, headObject } from '../../config/objectStorage.js';
import {
  readRecordingSidecar,
  summarizeTrack,
  TRACK_DATA_METADATA_KEY,
  type TrackSummary,
} from '../../services/recordingSidecar.js';

import { parseIntegrityFilter } from '../../../shared/sessionIntegrity.js';
import {
  getPromptVersion,
  getSessionConfigKeys,
  getSessionConfigRecord,
} from '../../db/sessionConfigRecords.queries.js';
import { registrySwitchDescriptions, registrySwitchIds } from '../../utils/sessionConfigRecord.js';
import { RAW_DERIVED_WITHHELD_REASON, type ResearcherGateInfo } from '../../../shared/researcherRedactionGate.js';
import {
  gatedSessionPredicate,
  loadGateContext,
  researcherViewOfSession,
} from '../../services/researcherRedactionGate.service.js';
import { gateSessionFeedback, gateSessionListRow, gateSessionRow } from '../../utils/researcherGateScrub.js';
import { transcriptContentColumn } from '../../utils/transcriptView.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('adminSessionsRoutes');

// Split a comma-separated query param into a non-empty string[] (or null).
function parseList(value: unknown): string[] | null {
  if (!value) return null;
  return String(value).split(',').filter(Boolean);
}

/**
 * The researcher redaction gate's decision for a session's raw audio: the
 * decision the transcript route makes (researcherViewOfSession). `applies` is
 * false with the switch off or for a caller who is not a researcher, and then
 * nothing about the session was read.
 */
async function recordingGate(
  req: Request,
  sessionId: string,
): Promise<{ withheld: boolean; applies: boolean; basis: string }> {
  const view = await researcherViewOfSession({ role: req.session.userRole, userId: req.session.userId }, sessionId);
  const applies = view.basis !== 'gate_off' && view.basis !== 'not_researcher';
  return { withheld: !view.legacy, applies, basis: view.basis };
}

/**
 * Session LIST rows for the caller (harness audit row 14). With the
 * researcher redaction gate on, a researcher gets a session's title only
 * where the transcript route would serve them that session raw now (it
 * carries a crisis flag, or it is live and they are on duty, and so on):
 * every other row has `session_name` withheld with the marker. The title is a
 * model's summary of the conversation and nothing verifies it. Gate off, or
 * any other role: the rows as they are, and nothing is read.
 */
async function gateListedSessionNames<T extends { session_id?: unknown }>(req: Request, rows: T[]): Promise<T[]> {
  if (req.session.userRole !== 'researcher' || rows.length === 0) return rows;
  const gate = await gatedSessionPredicate(
    { role: req.session.userRole, userId: req.session.userId },
    rows.map((r) => (typeof r.session_id === 'string' ? r.session_id : null)),
    // A title is not something a responder needs: when a session's state
    // cannot be read it is withheld, and listing sessions never uses or
    // starts the state_unknown allowance of the transcript view.
    { unknownState: 'gated' },
  );
  if (!gate.applies) return rows;
  return rows.map((r) =>
    typeof r.session_id === 'string' && gate.isGated(r.session_id)
      ? (gateSessionListRow(r as unknown as Record<string, unknown>) as unknown as T)
      : r,
  );
}

export default function adminSessionsRoutes(): Router {
  const router = Router();

  // Caseworker-led welfare orgs can opt in to caseworker full-transcript access
  // (organization_config.caseworker_transcript_access === 'full'). Clinical
  // therapy orgs (clinical_two_tier) remain fail-closed 403 for caseworkers.
  const requireTranscriptReadAccess: RequestHandler = async (req, res, next) => {
    const role = req.session?.userRole;
    if (role === 'therapist' || role === 'researcher') {
      next();
      return;
    }
    if (role === 'caseworker') {
      try {
        const { caseworkerHasFullTranscriptAccess } = await import('../../utils/orgConfig.js');
        if (await caseworkerHasFullTranscriptAccess(await orgIdFor(req))) {
          next();
          return;
        }
      } catch {
        // Fail closed to 403 if org config cannot be verified
      }
    }
    res.status(403).json({ error: 'Insufficient permissions' });
  };

  // GET /admin/api/sessions/active - all active sessions (crisis-first).
  // Caseworker-allowed: the payload is metadata + crisis signals only (no
  // message content), i.e. summaries tier by construction.
  router.get('/admin/api/sessions/active', requireRole('therapist', 'researcher', 'caseworker'), async (req, res) => {
    try {
      const scope = await careTeamScopeId(req);
      const orgId = scope === null ? await orgIdFor(req) : null;
      const sessions = await gateListedSessionNames(req, await getActiveSessions(scope, orgId));
      res.json({ sessions });
    } catch (err) {
      log.error({ err }, 'Failed to fetch active sessions');
      res.status(500).json({ error: 'Failed to fetch active sessions' });
    }
  });

  // POST /admin/api/sessions/:sessionId/end - remotely terminate a session
  router.post(
    '/admin/api/sessions/:sessionId/end',
    requireFullContent,
    requireSessionClientAccess(),
    async (req, res) => {
      try {
        const { sessionId } = req.params;

        const session = await getSession(sessionId);
        if (!session) {
          return res.status(404).json({ error: 'Session not found' });
        }

        // Idempotent: ending an already-ended session returns the existing data.
        if (session.status === 'ended') {
          log.info(`Admin: Session ${sessionId} already ended, returning existing data (idempotent)`);
          return res.status(200).json({ ...session, alreadyEnded: true, message: 'Session was already ended' });
        }

        const updatedSession = await updateSessionStatus(sessionId, 'ended', req.session.username);

        // Why it ended, for the participant's end screen and for staff
        // (harness PRD P3). Bounded and never throws. Started now and not
        // waited for here, so the teardown below is not held up by a record;
        // awaited before the participant's browser is told.
        const endingRecorded = import('../../services/sessionEnding.service.js')
          .then((m) => m.recordServerEnding(sessionId, 'admin_ended', { endedBy: req.session.username }))
          .catch((e) => log.error({ err: e }, 'could not record how the session ended'));

        // Tear down the sideband observer cleanly on remote end.
        try {
          const { sidebandManager } = await import('../../services/sidebandManager.service.js');
          await sidebandManager.disconnect(sessionId);
        } catch (e) {
          log.error({ err: e }, '[Sideband] cleanup on admin session end failed');
        }

        // Free the in-memory chat transcript (ai-therapist-224): an admin end
        // never went through /api/chat/end, so it stayed resident, unredacted.
        try {
          const { endChatSession } = await import('../../services/chatTherapy.service.js');
          endChatSession(sessionId);
        } catch (e) {
          log.error({ err: e }, '[ChatTherapy] cleanup on admin session end failed');
        }

        // Redact the whole session in one batched job (fire-and-forget), THEN
        // auto-name from the redacted transcript. Naming must run after redaction
        // completes, else content_redacted is null and the namer sees a blank
        // transcript and produces junk (wave1 bug 1).
        import('../../services/sessionRedaction.service.js')
          .then((m) => m.redactSession(sessionId))
          .then(() => generateSessionNameAsync(sessionId))
          .catch((e) => log.error({ err: e }, '[Redaction] session redaction/naming failed'));

        // Finalize the audio recording (wrap buffered PCM → WAV → object storage).
        import('../../services/recorder.service.js')
          .then((m) => m.finalize(sessionId))
          .catch((e) => log.error({ err: e }, '[Recorder] finalize failed'));

        // Post-session insights (ai-therapist-256): an admin/crisis takeover end
        // skipped these, so sessions a researcher ended from the dashboard — the
        // most safety-relevant ones — had no summary in the catch-up view.
        import('../../services/sessionInsights.service.js')
          .then((m) => m.generateSessionInsightsAsync(sessionId))
          .catch((e) => log.error({ err: e }, '[Insights] generation failed'));

        // Quality eval (LLM judge) — no-op unless system_config.evals.auto_run_enabled.
        import('../../services/sessionEval.service.js')
          .then((m) => m.maybeAutoEvalSession(sessionId))
          .catch((e) => log.error({ err: e }, '[Evals] auto-eval failed'));

        // Notify admin dashboards and the participant's own session room.
        await endingRecorded;
        void broadcastAdminEventForSession(
          global.io,
          'session:ended',
          {
            sessionId,
            endedAt: new Date(),
            endedBy: req.session.username,
          },
          sessionId,
          'summary',
        );
        global.io.to(`session:${sessionId}`).emit('session:status', {
          status: 'ended',
          endedBy: req.session.username,
          remoteTermination: true,
        });

        log.info(`Admin ${req.session.username} remotely ended session ${sessionId}`);

        res.json({ ...updatedSession, message: 'Session ended successfully by admin', endedBy: req.session.username });
      } catch (err) {
        log.error({ err }, 'Failed to end session');
        res.status(500).json({ error: 'Failed to end session' });
      }
    },
  );

  // GET /admin/api/sessions - filtered, paginated session list.
  // Caseworker-allowed: rows are per-session metadata/aggregates only.
  // listSessions `search` audit (spec section 2): it matches session_id,
  // session_name, and username only — never message content — so the filter
  // is safe for the summaries tier unmodified.
  router.get('/admin/api/sessions', requireRole('therapist', 'researcher', 'caseworker'), async (req, res) => {
    const {
      search,
      startDate,
      endDate,
      minMessages,
      maxMessages,
      voices,
      languages,
      durations,
      sessionTypes,
      statuses,
      endedBy,
      crisisFlagged,
      crisisSeverity,
      integrity,
      configHash,
    } = req.query;

    try {
      // A malformed ?page/?limit used to produce NaN (offset NaN); fall back
      // to the historical defaults instead.
      const { page: pageNum, limit: limitNum } = parsePagination(req.query, { defaultLimit: 50, maxLimit: 500 });
      const filters = {
        search: search ? String(search) : null,
        startDate: startDate ? String(startDate) : null,
        endDate: endDate ? String(endDate) : null,
        minMessages: minMessages ? parseInt(String(minMessages)) : null,
        maxMessages: maxMessages ? parseInt(String(maxMessages)) : null,
        limit: limitNum,
        offset: (pageNum - 1) * limitNum,
        voices: parseList(voices),
        languages: parseList(languages),
        durations: parseList(durations),
        sessionTypes: parseList(sessionTypes),
        statuses: parseList(statuses),
        endedBy: parseList(endedBy),
        crisisFlagged: crisisFlagged === 'true' ? true : crisisFlagged === 'false' ? false : null,
        crisisSeverity: crisisSeverity ? String(crisisSeverity) : null,
        // Integrity flags (harness PRD R2): clean | any | one flag. An
        // unrecognised value is ignored, like the other list filters.
        integrity: parseIntegrityFilter(integrity),
        // Version-record group key (PRD R1). A malformed value matches nothing.
        configHash: configHash ? String(configHash).trim().toLowerCase() : null,
      };

      const scope = await careTeamScopeId(req);
      const orgId = scope === null ? await orgIdFor(req) : null;
      // Researcher redaction gate: a researcher it applies to is not shown
      // titles of gated sessions (below), so their search does not match
      // titles either. Gate off or another role: today's query.
      const gateApplies = (await loadGateContext({ role: req.session.userRole, userId: req.session.userId })).applies;
      const listFilters = gateApplies ? { ...filters, matchSessionName: false } : filters;
      const [listed, totalCount] = await Promise.all([
        listSessions(listFilters, scope, orgId),
        countSessions(listFilters, scope, orgId),
      ]);
      const sessions = gateApplies ? await gateListedSessionNames(req, listed) : listed;

      // Each row's integrity flags, read from the derived view. Null when the
      // view is not on this database (migration 141): "not recorded", which
      // the UI says in words and never shows as clean. A failed read does not
      // cost the list.
      let flags: Awaited<ReturnType<typeof getSessionIntegrityFlags>> = null;
      try {
        flags = await getSessionIntegrityFlags(sessions.map((s) => String(s.session_id)));
      } catch (err) {
        log.error({ err }, 'Failed to read session integrity flags; the list is returned without them');
      }
      // Each row carries its version-record group key (PRD R1): config_hash,
      // and config_record_status ('recorded' | 'failed' | 'not_recorded'). A
      // session with no record has a null hash, never a guessed one. If the
      // lookup itself fails the list is still served, with the status left
      // out (unknown), not reported as 'not_recorded'.
      let keys: Awaited<ReturnType<typeof getSessionConfigKeys>> | null = null;
      try {
        keys = await getSessionConfigKeys(sessions.map((s) => String(s.session_id)));
      } catch (err) {
        log.error({ err }, 'Failed to read session config records for the session list');
      }
      res.json({
        sessions: sessions.map((s) => ({
          ...s,
          ...(keys ? keys.get(String(s.session_id)) : {}),
          integrity: flags ? (flags.get(String(s.session_id)) ?? null) : null,
        })),
        integrityRecorded: flags !== null,
        pagination: { page: pageNum, limit: limitNum, totalCount },
      });
    } catch (err) {
      if (err instanceof IntegrityFilterUnavailableError) {
        return res.status(409).json({ error: err.message, code: err.code });
      }
      log.error({ err }, 'Failed to fetch sessions');
      res.status(500).json({ error: 'Failed to fetch sessions' });
    }
  });

  // GET /admin/api/sessions/:sessionId/redaction-status - redaction progress:
  // complete/partial/pending/no_content, plus raw counts (ai-therapist-22).
  // Registered before /:sessionId for clarity (paths don't actually overlap).
  router.get(
    '/admin/api/sessions/:sessionId/redaction-status',
    requireFullContent,
    requireSessionClientAccess(),
    async (req, res) => {
      const { sessionId } = req.params;
      try {
        const breakdown = await getRedactionStatusBreakdown(sessionId);
        res.json({
          sessionId,
          ...breakdown,
          // Kept for backward compatibility with any existing caller of this endpoint.
          pendingCount: breakdown.pending,
          allComplete: breakdown.pending === 0,
        });
      } catch (err) {
        log.error({ err }, 'Failed to check redaction status');
        res.status(500).json({ error: 'Failed to check redaction status' });
      }
    },
  );

  // GET /admin/api/sessions/:sessionId/handoff-links - the text hand-off links
  // on this session (ai-therapist-356): which voice call a typed chat
  // continued, which chat a cut voice call went on in, and a voice call
  // started again from a chat. Session ids, enums and times only.
  router.get(
    '/admin/api/sessions/:sessionId/handoff-links',
    requireRole('therapist', 'researcher', 'caseworker'),
    requireTranscriptReadAccess,
    requireSessionClientAccess(),
    async (req, res) => {
      try {
        const { getSessionHandoffLinks } = await import('../../db/textHandoff.queries.js');
        res.json({ links: await getSessionHandoffLinks(req.params.sessionId) });
      } catch (err) {
        log.error({ err }, 'Failed to fetch hand-off links');
        res.status(500).json({ error: 'Failed to fetch hand-off links' });
      }
    },
  );

  // GET /admin/api/sessions/:sessionId/config-record - the version record
  // (PRD R1, session_config_records): models, prompt versions, app commit and
  // every safety switch the session started under. Configuration only: no
  // participant content. `state` is 'recorded', 'failed' (the capture failed
  // at session start) or 'not_recorded' (no row, or migration 140 is not
  // applied); the last two carry no values, and the UI shows "not recorded".
  router.get(
    '/admin/api/sessions/:sessionId/config-record',
    requireFullContent,
    requireSessionClientAccess(),
    async (req, res) => {
      try {
        const read = await getSessionConfigRecord(req.params.sessionId);
        const registry = { switches: registrySwitchIds(), descriptions: registrySwitchDescriptions() };
        if (read.state === 'not_recorded') {
          return res.json({ state: read.state, reason: read.reason, registry });
        }
        if (read.state === 'failed') {
          return res.json({
            state: read.state,
            reason: 'write_failed',
            error: read.row.error,
            recordedAt: read.row.recorded_at,
            registry,
          });
        }
        res.json({ state: read.state, record: read.row, registry });
      } catch (err) {
        log.error({ err }, 'Failed to fetch the session config record');
        res.status(500).json({ error: 'Failed to fetch the session config record' });
      }
    },
  );

  // GET /admin/api/prompt-versions/:hash - the exact wording behind a prompt
  // hash named by a version record (prompt_versions, content-addressed).
  // Configuration text only; 404 for a hash never stored.
  router.get('/admin/api/prompt-versions/:hash', requireRole('therapist', 'researcher'), async (req, res) => {
    const hash = String(req.params.hash).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return res.status(400).json({ error: 'Invalid prompt hash' });
    try {
      const row = await getPromptVersion(hash);
      if (!row) return res.status(404).json({ error: 'Prompt version not found' });
      res.json({
        hash: row.prompt_hash,
        kind: row.kind,
        label: row.label,
        content: row.content,
        charCount: row.char_count,
        firstSeenAt: row.first_seen_at,
        firstSeenCommit: row.first_seen_commit,
      });
    } catch (err) {
      log.error({ err }, 'Failed to fetch a prompt version');
      res.status(500).json({ error: 'Failed to fetch the prompt version' });
    }
  });

  // GET /admin/api/sessions/:sessionId/integrity - what could not be
  // established about this session (harness PRD S2 / R2): its derived
  // integrity flags and its integrity events (a turn that was never scored, a
  // vendor cut, a hand-off decided on an incomplete read, ...). Kinds, reasons
  // from a fixed vocabulary, times and ids only: no message text, so the
  // summaries tier may read it, like the risk history's scores.
  // `recorded: false` means migration 141 is not on this database: nothing is
  // known either way, which is not the same as clean.
  router.get(
    '/admin/api/sessions/:sessionId/integrity',
    requireRole('therapist', 'researcher', 'caseworker'),
    requireSessionClientAccess(),
    async (req, res) => {
      const { sessionId } = req.params;
      try {
        const [flags, events] = await Promise.all([
          getSessionIntegrityFlags([sessionId]),
          getSessionIntegrityEvents(sessionId),
        ]);
        res.json({
          sessionId,
          recorded: flags !== null && events !== null,
          flags: flags ? (flags.get(sessionId) ?? null) : null,
          events: (events ?? []).map((e) => ({
            event_id: e.event_id,
            message_id: e.message_id,
            kind: e.kind,
            reason: e.reason,
            occurred_at: e.occurred_at,
          })),
        });
      } catch (err) {
        log.error({ err }, 'Failed to fetch session integrity');
        res.status(500).json({ error: 'Failed to fetch session integrity' });
      }
    },
  );

  // GET /admin/api/sessions/:sessionId/recording-info - playback availability
  router.get(
    '/admin/api/sessions/:sessionId/recording-info',
    requireFullContent,
    requireSessionClientAccess(),
    async (req, res) => {
      const { sessionId } = req.params;
      try {
        // Researcher redaction gate: raw audio is raw content and has no
        // redacted copy. With the gate on a researcher is told it is withheld
        // unless the transcript route would serve them this session raw now
        // (the stream route below makes the same decision and audits it).
        if ((await recordingGate(req, sessionId)).withheld) {
          return res.json({ available: false, status: 'withheld', reason: RAW_DERIVED_WITHHELD_REASON });
        }
        const rec = await getSessionRecording(sessionId);
        if (!rec || rec.status !== 'ready') {
          return res.json({ available: false, status: rec?.status ?? 'none' });
        }
        // Participant-only track (migration 086): what the acoustic extractor
        // measures. Exposed so a human can listen to it for verification
        // (ai-therapist-206). Best-effort: its absence must not hide the mix.
        let participantTrack: { url: string } | null = null;
        try {
          const pt = await getParticipantRecordingForSession(sessionId);
          if (pt?.objectKey && pt.status === 'ready') {
            participantTrack = { url: `/admin/api/sessions/${sessionId}/recording?track=participant` };
          }
        } catch (err) {
          log.warn({ err }, 'participant track lookup failed');
        }
        // What each WAV contains (ai-therapist-384): inserted silence for lost
        // audio and muted time, from the sidecar stored next to the WAVs.
        // Absent for recordings made before it existed.
        const sidecar = await readRecordingSidecar(sessionId);
        let trackData: {
          url: string;
          mixed: TrackSummary | null;
          participant: TrackSummary | null;
          tracksAligned: boolean;
        } | null = null;
        // Why there is none, when there is none (review of #105): each WAV
        // stored since the sidecar existed says in its object metadata whether
        // the sidecar was stored. 'failed': it was not, so inserted silence
        // cannot be told from a muted mic; 'predates': a recording from before
        // sidecars; 'unknown': the WAV says stored (or cannot be checked) but
        // the sidecar cannot be read now.
        let trackDataStatus: 'stored' | 'failed' | 'predates' | 'unknown' = 'stored';
        if (sidecar) {
          trackData = {
            url: `/admin/api/sessions/${sessionId}/recording-tracks`,
            mixed: sidecar.tracks.mixed ? summarizeTrack(sidecar.tracks.mixed) : null,
            participant: sidecar.tracks.participant ? summarizeTrack(sidecar.tracks.participant) : null,
            tracksAligned: sidecar.tracksAligned,
          };
        } else {
          const meta = await headObject(rec.objectKey);
          const flag = meta?.metadata?.[TRACK_DATA_METADATA_KEY];
          trackDataStatus = !meta ? 'unknown' : flag === 'missing' ? 'failed' : flag ? 'unknown' : 'predates';
        }
        res.json({
          available: true,
          status: rec.status,
          durationMs: rec.durationMs,
          sizeBytes: rec.sizeBytes,
          url: `/admin/api/sessions/${sessionId}/recording`,
          participantTrack,
          trackData,
          trackDataStatus,
        });
      } catch (err) {
        log.error({ err }, 'Failed to fetch recording info');
        res.status(500).json({ error: 'Failed to fetch recording info' });
      }
    },
  );

  // GET /admin/api/sessions/:sessionId/recording-tracks - the recording
  // sidecar (ai-therapist-384, services/recordingSidecar.ts): per track the
  // sample rate, length, inserted-silence ranges and muted ranges, so pause
  // and timing analysis can exclude them. Numbers only. `?download=1` serves
  // it as a file.
  router.get(
    '/admin/api/sessions/:sessionId/recording-tracks',
    requireFullContent,
    requireSessionClientAccess(),
    async (req, res) => {
      const { sessionId } = req.params;
      const sidecar = await readRecordingSidecar(sessionId);
      if (!sidecar) return res.status(404).json({ error: 'No track data for this recording' });
      if (req.query.download === '1' || req.query.download === 'true') {
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="session-${sessionId.replace(/[^A-Za-z0-9_-]/g, '')}-recording-tracks.json"`,
        );
      }
      res.json(sidecar);
    },
  );

  // GET /admin/api/sessions/:sessionId/recording - stream the WAV (Range-aware,
  // proxied from object storage so the browser never talks to MinIO directly).
  router.get(
    '/admin/api/sessions/:sessionId/recording',
    requireFullContent,
    requireSessionClientAccess(),
    async (req, res) => {
      const { sessionId } = req.params;
      try {
        // `?track=participant` streams the participant-only track instead of the
        // mix (ai-therapist-206); same access gate, same audit, track noted.
        const track = req.query.track === 'participant' ? 'participant' : 'mixed';

        // Researcher redaction gate (harness audit row 14; off unless
        // system_config.researcher_redaction_gate is on, and then nothing
        // here runs). Raw audio is raw content with no redacted copy: a
        // researcher gets it only when the transcript route would serve them
        // this session raw now (crisis response, or an active session while
        // on safety-monitoring duty). A refusal is audited, and so is the
        // ground of every stream that is served.
        const gate = await recordingGate(req, sessionId);
        if (gate.withheld) {
          void logDataAccess({
            accessedBy: req.session.userId ?? null,
            role: req.session.userRole ?? null,
            action: 'recording_withheld',
            sessionId,
            detail: { track, gate: gate.basis },
          });
          return res.status(403).json({
            error: 'Recording withheld',
            reason: RAW_DERIVED_WITHHELD_REASON,
            gate: gate.basis,
          });
        }
        let objectKey: string | null = null;
        if (track === 'participant') {
          const pt = await getParticipantRecordingForSession(sessionId);
          objectKey = pt?.status === 'ready' ? pt.objectKey : null;
        } else {
          const rec = await getSessionRecording(sessionId);
          objectKey = rec?.status === 'ready' ? rec.objectKey : null;
        }
        if (!objectKey) {
          return res.status(404).json({ error: 'No recording available' });
        }
        const rec = { objectKey };

        const meta = await headObject(rec.objectKey);
        if (!meta) return res.status(404).json({ error: 'Recording object missing' });

        // `?download=1` serves the whole object as an attachment (ai-therapist-199
        // item 4): the clinician egress path for audio. Distinguished in the
        // audit log from a playback stream because a download leaves the system.
        const isDownload = req.query.download === '1' || req.query.download === 'true';

        // Access audit (091, fire-and-forget): who streamed this recording.
        // Range requests during playback produce multiple rows for one listen;
        // the range detail lets analysis collapse them.
        void logDataAccess({
          accessedBy: req.session.userId ?? null,
          role: req.session.userRole ?? null,
          action: isDownload ? 'recording_download' : 'recording_stream',
          sessionId,
          detail: gate.applies
            ? { range: req.headers.range ?? null, track, gate: gate.basis }
            : { range: req.headers.range ?? null, track },
        });

        const total = meta.contentLength;
        const rangeHeader = isDownload ? undefined : req.headers.range;
        if (isDownload) {
          const ext = meta.contentType === 'audio/wav' || meta.contentType === 'audio/x-wav' ? 'wav' : 'audio';
          const suffix = track === 'participant' ? '-participant' : '';
          res.setHeader(
            'Content-Disposition',
            `attachment; filename="session-${sessionId.replace(/[^A-Za-z0-9_-]/g, '')}${suffix}.${ext}"`,
          );
        }

        if (rangeHeader) {
          const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
          const start = match ? parseInt(match[1], 10) : 0;
          const end = match && match[2] ? parseInt(match[2], 10) : total - 1;
          if (start >= total || end >= total) {
            res.status(416).setHeader('Content-Range', `bytes */${total}`);
            return res.end();
          }
          const { body } = await getObjectStream(rec.objectKey, { start, end });
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Length', end - start + 1);
          res.setHeader('Content-Type', meta.contentType);
          return body.pipe(res);
        }

        const { body } = await getObjectStream(rec.objectKey);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Length', total);
        res.setHeader('Content-Type', meta.contentType);
        body.pipe(res);
      } catch (err) {
        log.error({ err }, 'Failed to stream recording');
        if (!res.headersSent) res.status(500).json({ error: 'Failed to stream recording' });
      }
    },
  );

  // GET /admin/api/sessions/:sessionId - full session transcript
  router.get(
    '/admin/api/sessions/:sessionId',
    requireRole('therapist', 'researcher', 'caseworker'),
    requireTranscriptReadAccess,
    requireSessionClientAccess(),
    async (req, res) => {
      const { sessionId } = req.params;
      try {
        const session = await getSessionWithUser(sessionId);
        if (!session) {
          return res.status(404).json({ error: 'Session not found' });
        }

        // Therapists always see raw content. Researchers see raw content while the
        // session is still active (live monitoring is exempt from redaction by
        // approval) and the redacted column only once the session has ended, when
        // the per-session batch redaction has populated it.
        //
        // Researcher redaction gate (harness PRD R3; off unless
        // system_config.researcher_redaction_gate is on, and then this is the
        // code above, unchanged). With it on, a researcher gets that view only
        // of a session that still carries a crisis flag, or of an active session
        // while they are on declared safety-monitoring duty. Otherwise, active
        // or ended, they get redacted text only where redaction succeeded and
        // was checked, and each other row says why it is withheld
        // (services/researcherRedactionGate.service.ts).
        const view = await researcherViewOfSession(
          { role: req.session.userRole, userId: req.session.userId },
          sessionId,
          {
            status: session.status == null ? null : String(session.status),
            crisisFlagged: session.crisis_flagged === true,
          },
        );
        const gated = !view.legacy;
        // Not gated: raw or redacted per viewer and session state, the one
        // decision shared with the session trace (utils/transcriptView.ts).
        const isCaseworkerFull = req.session.userRole === 'caseworker';
        const contentColumn: MessageContentColumn = gated
          ? 'content_redacted'
          : isCaseworkerFull
            ? transcriptContentColumn(
                req.session.userRole,
                session.status == null ? null : String(session.status),
                true,
              )
            : transcriptContentColumn(req.session.userRole, session.status == null ? null : String(session.status));
        const messages = gated
          ? await getAdminSessionMessages(sessionId, contentColumn, { verifiedOnly: true })
          : await getAdminSessionMessages(sessionId, contentColumn);
        // Present only when the gate applies to this caller (switch on and a
        // researcher), so every other response is what it was.
        const gateApplies = view.basis !== 'gate_off' && view.basis !== 'not_researcher';
        const gateInfo: ResearcherGateInfo | null = gateApplies
          ? {
              basis: view.basis,
              live_requires_duty: gated && session.status === 'active',
              withheld_messages: gated ? messages.filter((m) => m.redaction_hold != null).length : 0,
            }
          : null;

        // Access audit (091, fire-and-forget): who viewed this transcript and
        // whether they saw raw or redacted content.
        void logDataAccess({
          accessedBy: req.session.userId ?? null,
          role: req.session.userRole ?? null,
          action: 'transcript_view',
          sessionId,
          userId: session.user_id != null ? Number(session.user_id) : null,
          detail: gateInfo
            ? { contentColumn, gate: gateInfo.basis, withheldMessages: gateInfo.withheld_messages }
            : { contentColumn },
        });

        // Post-session feedback (ai-therapist-25b) + cost/token summary
        // (ai-therapist-25c) for the Session Detail panel. Best-effort: a
        // failure here shouldn't hide the core transcript.
        const [feedback, cost] = await Promise.all([
          (async () => {
            try {
              const { getSessionFeedback } = await import('../../db/index.js');
              return await getSessionFeedback(sessionId);
            } catch (err) {
              log.error({ err }, 'Failed to fetch session feedback');
              return null;
            }
          })(),
          (async () => {
            try {
              const { getSessionCostSummary } = await import('../../db/index.js');
              return await getSessionCostSummary(sessionId);
            } catch (err) {
              log.error({ err }, 'Failed to fetch session cost summary');
              return null;
            }
          })(),
        ]);

        if (gateInfo) {
          // The participant's free-text feedback comment has no redacted copy:
          // a gated researcher gets the ratings and a marker, not the comment.
          const shownFeedback = gated ? gateSessionFeedback(feedback as Record<string, unknown> | null) : feedback;
          // Nor has the session row's own free text: what the participant typed
          // in the pre-session check-in, the goal and the title a model wrote.
          const shownSession = gated ? gateSessionRow(session as unknown as Record<string, unknown>) : session;
          return res.json({
            session: shownSession,
            messages,
            feedback: shownFeedback,
            cost,
            redaction_gate: gateInfo,
          });
        }
        res.json({ session, messages, feedback, cost });
      } catch (err) {
        log.error({ err }, 'Failed to fetch session details');
        res.status(500).json({ error: 'Failed to fetch session details' });
      }
    },
  );

  // DELETE /admin/api/sessions/:sessionId - delete a session and its data
  router.delete(
    '/admin/api/sessions/:sessionId',
    requireFullContent,
    requireSessionClientAccess(),
    async (req, res) => {
      const { sessionId } = req.params;
      try {
        const deletedSession = await deleteSession(sessionId);
        res.json({
          success: true,
          message: `Session ${deletedSession.session_name || sessionId} deleted successfully`,
        });
      } catch (error: unknown) {
        if (error instanceof Error && error.message === 'Session not found') {
          return res.status(404).json({ error: 'Session not found' });
        }
        log.error({ err: error }, 'Failed to delete session');
        res.status(500).json({ error: 'Failed to delete session' });
      }
    },
  );

  // PUT /admin/api/messages/:messageId - edit a message's content
  router.put('/admin/api/messages/:messageId', requireFullContent, requireMessageClientAccess(), async (req, res) => {
    const { messageId } = req.params;
    const { content } = req.body;

    if (!content || !content.trim()) {
      return res.status(400).json({ error: 'Message content cannot be empty' });
    }

    try {
      // Therapists edit raw content; researchers edit the redacted column.
      const fieldToUpdate: MessageContentColumn = req.session.userRole === 'therapist' ? 'content' : 'content_redacted';
      const editMetadata = {
        edited: true,
        edited_at: new Date().toISOString(),
        edited_by: req.session.username,
      };

      const updatedMessage = await updateMessage(messageId, content, fieldToUpdate, editMetadata);

      // Return the same shape as the GET endpoint (role-appropriate content).
      const formattedMessage = {
        message_id: updatedMessage.message_id,
        session_id: updatedMessage.session_id,
        role: updatedMessage.role,
        message_type: updatedMessage.message_type,
        message: updatedMessage[fieldToUpdate],
        // Same allowlist as the transcript read path (ai-therapist-217): a
        // researcher editing the redacted column must not get raw participant
        // text echoed back in metadata.
        extras:
          fieldToUpdate === 'content_redacted' ? projectSafeMetadata(updatedMessage.metadata) : updatedMessage.metadata,
        created_at: updatedMessage.created_at,
      };

      res.json({ success: true, message: formattedMessage });
    } catch (error: unknown) {
      if (error instanceof Error && error.message === 'Message not found') {
        return res.status(404).json({ error: 'Message not found' });
      }
      log.error({ err: error }, 'Failed to update message');
      res.status(500).json({ error: 'Failed to update message' });
    }
  });

  // DELETE /admin/api/messages/:messageId - delete a message
  router.delete(
    '/admin/api/messages/:messageId',
    requireFullContent,
    requireMessageClientAccess(),
    async (req, res) => {
      const { messageId } = req.params;
      try {
        const deletedMessage = await deleteMessage(messageId);
        res.json({ success: true, message: 'Message deleted successfully', deletedMessage });
      } catch (error: unknown) {
        if (error instanceof Error && error.message === 'Message not found') {
          return res.status(404).json({ error: 'Message not found' });
        }
        if (error instanceof Error && error.message === 'Cannot delete the last message in a session') {
          return res.status(400).json({ error: 'Cannot delete the last message in a session' });
        }
        log.error({ err: error }, 'Failed to delete message');
        res.status(500).json({ error: 'Failed to delete message' });
      }
    },
  );

  return router;
}
