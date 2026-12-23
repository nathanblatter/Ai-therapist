// Session trace (harness PRD S1): load one story's records and hand them to
// the assembler. One call serves one admin request; every table is read once
// for the whole story.
//
// A read that fails does not fail the trace. It becomes an explicit
// "could not be read" line (utils/sessionTraceAssemble.ts), because a trace
// that silently lacks its pages or its scores would read as "there were none".
import { enforcedLadderVerdict } from './riskLadderState.service.js';
import type { LadderVerdict } from '../../shared/ladderVerdict.js';
import {
  getTraceChain,
  getTraceCrisisCards,
  getTraceCrisisEvents,
  getTraceIntegrityEvents,
  getTraceInterventionActions,
  getTraceLiveUsage,
  getTraceRiskCheckSteps,
  getTraceRiskRows,
} from '../db/sessionTrace.queries.js';
import { getSessionIntegrityFlags } from '../db/sessionIntegrity.queries.js';
import { getSessionConfigRecord } from '../db/sessionConfigRecords.queries.js';
import { logDataAccess } from '../db/accessLog.queries.js';
import { getSessionEnding } from './sessionEnding.service.js';
import {
  serveCrisisEvents,
  serveInterventionActions,
  serveRiskCheckSteps,
  serveRiskRows,
  serveTranscript,
  loadTraceGate,
  type TraceViewer,
} from './sessionTraceServing.js';
import {
  assembleSessionTrace,
  type TraceConfigRead,
  type TraceEndingRead,
  type TraceRead,
  type TraceSessionInput,
} from '../utils/sessionTraceAssemble.js';
import { TRACE_DEFAULT_LIMIT, TRACE_MAX_LIMIT, TRACE_ORDERING, type SessionTrace } from '../../shared/sessionTrace.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('sessionTrace');

type Row = Record<string, unknown>;

export interface TraceWindowRequest {
  offset?: number;
  limit?: number;
  /** An event id: the window is placed so that it contains this event. */
  around?: string;
}

async function read(what: string, sessionId: string, load: () => Promise<Row[] | null>): Promise<TraceRead<Row>> {
  try {
    const rows = await load();
    return rows === null ? { ok: false, reason: 'not_recorded' } : { ok: true, rows };
  } catch (err) {
    log.error({ err, sessionId }, `session trace: could not read ${what}`);
    return { ok: false, reason: 'unreadable' };
  }
}

/** Clamp the request to a window of the full list. Exported for tests. */
export function traceWindow(
  total: number,
  request: TraceWindowRequest,
  indexOf: (eventId: string) => number,
): { offset: number; limit: number } {
  const wanted = Number.isFinite(request.limit) ? Math.floor(request.limit as number) : TRACE_DEFAULT_LIMIT;
  const limit = Math.min(TRACE_MAX_LIMIT, Math.max(1, wanted));
  let offset = Number.isFinite(request.offset) ? Math.max(0, Math.floor(request.offset as number)) : 0;
  if (request.around) {
    const at = indexOf(request.around);
    // Whole pages, so a window found by an event lines up with "load more".
    if (at >= 0) offset = Math.floor(at / limit) * limit;
  }
  if (offset >= total) offset = total === 0 ? 0 : Math.floor((total - 1) / limit) * limit;
  return { offset, limit };
}

/**
 * The trace of the story `sessionId` belongs to, as `viewer` may read it.
 * Null when there is no such session. The caller has already checked that the
 * viewer may read `sessionId`; every other session of the story has the same
 * owner (db/sessionTrace.queries getTraceChain).
 */
export async function getSessionTrace(
  sessionId: string,
  viewer: TraceViewer,
  windowRequest: TraceWindowRequest = {},
  now: Date = new Date(),
): Promise<SessionTrace | null> {
  const chain = await getTraceChain(sessionId);
  if (!chain || chain.length === 0) return null;
  const ids = chain.map((link) => link.session.session_id);
  // Researcher redaction gate (default off: then this decides nothing). One
  // decision per session of the story, shared by its transcript and records.
  const gate = await loadTraceGate(
    viewer,
    chain.map((link) => link.session),
  );

  const [
    sessions,
    riskRows,
    crisisEvents,
    actions,
    ladderSteps,
    integrityEvents,
    crisisCards,
    outputGuard,
    integrityFlags,
    usage,
  ] = await Promise.all([
    Promise.all(
      chain.map(async (link): Promise<TraceSessionInput> => {
        const sid = link.session.session_id;
        const [transcript, config, ending] = await Promise.all([
          serveTranscript(viewer, link.session, gate).catch((err: unknown) => {
            log.error({ err, sessionId: sid }, 'session trace: could not read the transcript');
            return null;
          }),
          getSessionConfigRecord(sid).then(
            (r): TraceConfigRead =>
              r.state === 'not_recorded'
                ? { state: 'not_recorded', reason: r.reason }
                : { state: r.state, row: r.row as unknown as Row },
            (err: unknown): TraceConfigRead => {
              log.error({ err, sessionId: sid }, 'session trace: could not read the version record');
              return { state: 'unreadable' };
            },
          ),
          getSessionEnding(sid).then(
            (e): TraceEndingRead | null => e,
            (err: unknown) => {
              log.error({ err, sessionId: sid }, 'session trace: could not read the ending');
              return null;
            },
          ),
        ]);
        return {
          session: link.session,
          linkBasis: link.linkBasis,
          linkedFrom: link.linkedFrom,
          contentView: transcript?.contentColumn === 'content' ? 'raw' : 'redacted',
          messages: transcript ? transcript.messages : null,
          config,
          ending,
        };
      }),
    ),
    read('risk scores', sessionId, async () => serveRiskRows(viewer, await getTraceRiskRows(ids), gate)),
    read('crisis events', sessionId, async () => serveCrisisEvents(viewer, await getTraceCrisisEvents(ids), gate)),
    read('intervention actions', sessionId, async () =>
      serveInterventionActions(viewer, await getTraceInterventionActions(ids), gate),
    ),
    read('risk-check steps', sessionId, async () =>
      serveRiskCheckSteps(viewer, await getTraceRiskCheckSteps(ids), gate),
    ),
    read('integrity events', sessionId, () => getTraceIntegrityEvents(ids)),
    read('crisis cards sent', sessionId, () => getTraceCrisisCards(ids)),
    read('output guard events', sessionId, async () =>
      (await import('../db/outputGuard.queries.js')).getOutputGuardEvents(ids),
    ),
    getSessionIntegrityFlags(ids).catch((err: unknown) => {
      log.error({ err, sessionId }, 'session trace: could not read the integrity flags');
      return null;
    }),
    getTraceLiveUsage(ids).catch((err: unknown) => {
      log.warn({ err, sessionId }, 'session trace: could not read live usage');
      return new Map<string, { close_reason: string | null; model: string | null }>();
    }),
  ]);

  for (const input of sessions) input.liveUsage = usage.get(input.session.session_id) ?? null;

  // Only while ladder completion is enforced (services/riskLadderState): the
  // trace must not call a ladder complete that the end guard does not.
  const ladderVerdicts = new Map<string, LadderVerdict>();
  if (ladderSteps.ok) {
    await Promise.all(
      ids.map(async (sid) => {
        const steps = ladderSteps.rows
          .filter((r) => String(r.session_id) === sid)
          .map((r) => ({ step: String(r.step), risk_band: String(r.risk_band) }));
        const verdict = steps.length > 0 ? await enforcedLadderVerdict(sid, steps) : null;
        if (verdict) ladderVerdicts.set(sid, verdict);
      }),
    );
  }

  const assembled = assembleSessionTrace({
    requestedSessionId: sessionId,
    now,
    sessions,
    riskRows,
    crisisEvents,
    actions,
    ladderSteps,
    ladderVerdicts,
    integrityEvents,
    integrityFlags,
    crisisCards,
    outputGuard,
  });

  // Access audit (091, fire-and-forget): the trace shows the conversation, so
  // it is logged as the transcript view it is, once per session of the story.
  for (const input of sessions) {
    void logDataAccess({
      accessedBy: viewer.userId ?? null,
      role: viewer.role ?? null,
      action: 'transcript_view',
      sessionId: input.session.session_id,
      userId: input.session.user_id !== null ? Number(input.session.user_id) : null,
      detail: {
        contentColumn: input.contentView === 'raw' ? 'content' : 'content_redacted',
        via: 'session_trace',
        requestedSessionId: sessionId,
        // Present only while the researcher redaction gate applies to the
        // viewer: the ground this session was served on.
        ...(gate.applies ? { gate: gate.basisOf(input.session.session_id) ?? 'gated' } : {}),
      },
    });
  }

  const total = assembled.events.length;
  const { offset, limit } = traceWindow(total, windowRequest, (id) => assembled.events.findIndex((e) => e.id === id));
  const events = assembled.events.slice(offset, offset + limit);
  return {
    generatedAt: now.toISOString(),
    header: assembled.header,
    why: assembled.why,
    laneCounts: assembled.laneCounts,
    unknownCount: assembled.unknownCount,
    events,
    window: { total, offset, limit, partial: events.length < total },
    ordering: TRACE_ORDERING,
  };
}
