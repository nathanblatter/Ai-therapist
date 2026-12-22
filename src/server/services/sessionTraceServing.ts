// What a staff viewer of the session trace is served from each record: the
// ONE place the trace decides content per viewer. Each function does exactly
// what the admin route for that record does today, and names it, so a change
// to who may read a field is made here once and reaches the trace.
//
//   serveTranscript           GET /admin/api/sessions/:sessionId
//                             (utils/transcriptView.ts + getAdminSessionMessages)
//   serveRiskRows             GET /admin/api/sessions/:sessionId/risk-history
//   serveCrisisEvents         GET /admin/api/crisis/events?sessionId=
//   serveInterventionActions  GET /admin/api/crisis/all (interventionActions)
//   serveRiskCheckSteps       GET /admin/api/sessions/:sessionId/risk-check
//
// The trace route itself admits only the full-content tier (therapist,
// researcher), like the transcript route. The summary-tier projections are
// applied here all the same (the crisis routes' own allowlists), so a caller
// that ever reaches these functions at the summary tier gets no free text.
//
// The researcher redaction gate (harness PRD R3, default off) is that kind of
// per-session rule, and it is applied here. With the switch on, a researcher
// gets each session of the story on the ground the transcript route would
// serve it on (services/researcherRedactionGate.service.ts): as before when it
// is crisis-flagged, at recent high risk, or active with duty declared;
// otherwise verified redacted text only, and the raw-derived records as their
// structured part plus a `redaction_withheld` marker
// (utils/researcherGateScrub.ts). A story can span several sessions, and each
// is decided on its own: an ended, unflagged session of the story stays gated
// while the flagged one beside it is open. With the switch off, and for a
// therapist, nothing below is different from what it was.
import { getAdminSessionMessages, type MessageContentColumn } from '../db/adminSessions.queries.js';
import { transcriptContentColumn } from '../utils/transcriptView.js';
import {
  CRISIS_EVENT_SUMMARY_FIELDS,
  INTERVENTION_SUMMARY_FIELDS,
  projectRows,
  RISK_CHECK_STEP_SUMMARY_FIELDS,
  RISK_HISTORY_SUMMARY_FIELDS,
} from '../utils/tierScrub.js';
import {
  gateCrisisEvent,
  gateInterventionAction,
  gateRiskCheckStep,
  gateRiskHistoryRow,
} from '../utils/researcherGateScrub.js';
import {
  gatedSessionPredicate,
  loadGateContext,
  researcherViewOfSession,
  type GateContext,
} from './researcherRedactionGate.service.js';
import { dataTierFor } from '../../shared/roles.js';
import type { ResearcherViewBasis } from '../../shared/researcherRedactionGate.js';
import type { TraceMessageRow } from '../utils/sessionTraceAssemble.js';

export interface TraceViewer {
  role: string | undefined;
  userId: number | undefined;
}

type Row = Record<string, unknown>;

const isSummaryTier = (viewer: TraceViewer): boolean => dataTierFor(viewer.role) !== 'full';

/**
 * The gate's answer for the sessions of one trace, decided once so the
 * transcript and the records of a session are served on the same ground.
 * `applies` false: the switch is off or the viewer is not a researcher, and
 * nothing is gated.
 */
export interface TraceGate {
  applies: boolean;
  isGated: (sessionId: string | null | undefined) => boolean;
  /** The ground a session was decided on; undefined when the gate does not
   *  apply or the session is not one of the trace's. */
  basisOf: (sessionId: string) => ResearcherViewBasis | undefined;
}

const NO_GATE: TraceGate = { applies: false, isGated: () => false, basisOf: () => undefined };

/** Decide every session of a trace for this viewer. Never throws: the gate
 *  service answers a failed read itself (see its header). */
export async function loadTraceGate(
  viewer: TraceViewer,
  sessions: Array<{ session_id: string; status: string | null; crisis_flagged?: boolean | null }>,
): Promise<TraceGate> {
  const ctx: GateContext = await loadGateContext(viewer);
  if (!ctx.applies) return NO_GATE;
  const basis = new Map<string, ResearcherViewBasis>();
  for (const s of sessions) {
    const view = await researcherViewOfSession(viewer, s.session_id, {
      status: s.status,
      ...(typeof s.crisis_flagged === 'boolean' ? { crisisFlagged: s.crisis_flagged } : {}),
    });
    basis.set(s.session_id, view.basis);
  }
  return {
    applies: true,
    // A session the trace did not name is gated: unknown is not open.
    isGated: (sessionId) =>
      typeof sessionId === 'string' && sessionId !== '' && (basis.get(sessionId) ?? 'gated') === 'gated',
    basisOf: (sessionId) => basis.get(sessionId),
  };
}

/** The gate for a call that was not handed one: decided from the rows' own
 *  session ids. */
async function gateForRows(viewer: TraceViewer, rows: Row[], gate?: TraceGate): Promise<TraceGate> {
  if (gate) return gate;
  const found = await gatedSessionPredicate(
    viewer,
    rows.map((r) => (typeof r.session_id === 'string' ? r.session_id : null)),
  );
  return found.applies ? { applies: true, isGated: found.isGated, basisOf: () => undefined } : NO_GATE;
}

const sessionOf = (row: Row): string | null => (typeof row.session_id === 'string' ? row.session_id : null);

/** Summary tier first (its own allowlist); then, for a researcher under the
 *  gate, the rows of gated sessions through the gate's projection. */
async function serveRows(
  viewer: TraceViewer,
  rows: Row[],
  summaryFields: readonly string[],
  scrub: (row: Row) => Row,
  gate?: TraceGate,
): Promise<Row[]> {
  if (isSummaryTier(viewer)) return projectRows(rows, summaryFields);
  const g = await gateForRows(viewer, rows, gate);
  if (!g.applies) return rows;
  return rows.map((row) => (g.isGated(sessionOf(row)) ? scrub(row) : row));
}

export interface ServedTranscript {
  contentColumn: MessageContentColumn;
  messages: TraceMessageRow[];
  /** Present when the researcher redaction gate applies to this viewer: the
   *  ground this session was served on. */
  gateBasis?: ResearcherViewBasis;
}

/** A session's messages as this viewer may read them (the transcript route's decision). */
export async function serveTranscript(
  viewer: TraceViewer,
  session: { session_id: string; status: string | null; crisis_flagged?: boolean | null },
  gate?: TraceGate,
): Promise<ServedTranscript> {
  if (isSummaryTier(viewer)) return { contentColumn: 'content_redacted', messages: [] };
  const g = gate ?? (await loadTraceGate(viewer, [session]));
  if (g.applies && g.isGated(session.session_id)) {
    // Verified redacted text only; every other row carries redaction_hold.
    const messages = (await getAdminSessionMessages(session.session_id, 'content_redacted', {
      verifiedOnly: true,
    })) as unknown as TraceMessageRow[];
    return { contentColumn: 'content_redacted', messages, gateBasis: 'gated' };
  }
  const contentColumn = transcriptContentColumn(viewer.role, session.status);
  const messages = (await getAdminSessionMessages(session.session_id, contentColumn)) as unknown as TraceMessageRow[];
  const basis = g.applies ? g.basisOf(session.session_id) : undefined;
  return basis ? { contentColumn, messages, gateBasis: basis } : { contentColumn, messages };
}

/** risk_score_history rows: score_factors (the assessor's reasoning) is full-tier only. */
export function serveRiskRows(viewer: TraceViewer, rows: Row[], gate?: TraceGate): Promise<Row[]> {
  return serveRows(viewer, rows, RISK_HISTORY_SUMMARY_FIELDS, gateRiskHistoryRow, gate);
}

/** crisis_events rows: risk_factors, intervention_details and notes are full-tier only. */
export function serveCrisisEvents(viewer: TraceViewer, rows: Row[], gate?: TraceGate): Promise<Row[]> {
  return serveRows(viewer, rows, CRISIS_EVENT_SUMMARY_FIELDS, gateCrisisEvent, gate);
}

/** intervention_actions rows: action_details and notes are full-tier only. */
export function serveInterventionActions(viewer: TraceViewer, rows: Row[], gate?: TraceGate): Promise<Row[]> {
  return serveRows(viewer, rows, INTERVENTION_SUMMARY_FIELDS, gateInterventionAction, gate);
}

/** risk_check_steps rows: `answer` (the participant's words) is full-tier only. */
export function serveRiskCheckSteps(viewer: TraceViewer, rows: Row[], gate?: TraceGate): Promise<Row[]> {
  return serveRows(viewer, rows, RISK_CHECK_STEP_SUMMARY_FIELDS, gateRiskCheckStep, gate);
}
