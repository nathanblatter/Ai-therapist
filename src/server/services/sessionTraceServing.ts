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
// A per-session rule for researchers (for example a redaction gate that
// withholds raw-derived text of an ended session) belongs in these five
// functions: `viewer` and the session are passed for that.
import { getAdminSessionMessages, type MessageContentColumn } from '../db/adminSessions.queries.js';
import { transcriptContentColumn } from '../utils/transcriptView.js';
import {
  CRISIS_EVENT_SUMMARY_FIELDS,
  INTERVENTION_SUMMARY_FIELDS,
  projectRows,
  RISK_CHECK_STEP_SUMMARY_FIELDS,
  RISK_HISTORY_SUMMARY_FIELDS,
} from '../utils/tierScrub.js';
import { dataTierFor } from '../../shared/roles.js';
import type { TraceMessageRow } from '../utils/sessionTraceAssemble.js';

export interface TraceViewer {
  role: string | undefined;
  userId: number | undefined;
}

type Row = Record<string, unknown>;

const isSummaryTier = (viewer: TraceViewer): boolean => dataTierFor(viewer.role) !== 'full';

export interface ServedTranscript {
  contentColumn: MessageContentColumn;
  messages: TraceMessageRow[];
}

/** A session's messages as this viewer may read them (the transcript route's decision). */
export async function serveTranscript(
  viewer: TraceViewer,
  session: { session_id: string; status: string | null },
): Promise<ServedTranscript> {
  const contentColumn = transcriptContentColumn(viewer.role, session.status);
  if (isSummaryTier(viewer)) return { contentColumn: 'content_redacted', messages: [] };
  const messages = (await getAdminSessionMessages(session.session_id, contentColumn)) as unknown as TraceMessageRow[];
  return { contentColumn, messages };
}

/** risk_score_history rows: score_factors (the assessor's reasoning) is full-tier only. */
export function serveRiskRows(viewer: TraceViewer, rows: Row[]): Row[] {
  return isSummaryTier(viewer) ? projectRows(rows, RISK_HISTORY_SUMMARY_FIELDS) : rows;
}

/** crisis_events rows: risk_factors, intervention_details and notes are full-tier only. */
export function serveCrisisEvents(viewer: TraceViewer, rows: Row[]): Row[] {
  return isSummaryTier(viewer) ? projectRows(rows, CRISIS_EVENT_SUMMARY_FIELDS) : rows;
}

/** intervention_actions rows: action_details and notes are full-tier only. */
export function serveInterventionActions(viewer: TraceViewer, rows: Row[]): Row[] {
  return isSummaryTier(viewer) ? projectRows(rows, INTERVENTION_SUMMARY_FIELDS) : rows;
}

/** risk_check_steps rows: `answer` (the participant's words) is full-tier only. */
export function serveRiskCheckSteps(viewer: TraceViewer, rows: Row[]): Row[] {
  return isSummaryTier(viewer) ? projectRows(rows, RISK_CHECK_STEP_SUMMARY_FIELDS) : rows;
}
