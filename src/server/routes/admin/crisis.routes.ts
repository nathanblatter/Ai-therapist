// Admin crisis-management routes (therapist/researcher): flag/unflag sessions
// and read crisis dashboards. Heavy logic lives in crisisDetection.service.
import { Router } from 'express';
import type { Request } from 'express';
import { requireRole } from '../../middleware/auth.js';
import { broadcastAdminEventForSession } from '../../utils/adminBroadcast.js';
import {
  requireSessionClientAccess,
  requireClientAccess,
  careTeamScopeId,
  mayCareTeamAccessSession,
  researcherOrgAllows,
} from '../../middleware/caseload.js';
import { orgIdFor, isAccountGone } from '../../middleware/org.js';
import {
  projectRows,
  CRISIS_EVENT_SUMMARY_FIELDS,
  RISK_HISTORY_SUMMARY_FIELDS,
  INTERVENTION_SUMMARY_FIELDS,
  RISK_CHECK_STEP_SUMMARY_FIELDS,
} from '../../utils/tierScrub.js';
import { dataTierFor } from '../../../shared/roles.js';
import { gatedSessionPredicate, researcherViewOfSession } from '../../services/researcherRedactionGate.service.js';
import {
  gateCrisisAdjudication,
  gateCrisisEvent,
  gateInterventionAction,
  gateRiskCheckLadder,
  gateRiskHistoryRow,
} from '../../utils/researcherGateScrub.js';
import { storedAssessmentStatus } from '../../../shared/sessionIntegrity.js';
import {
  sessionExists,
  getSessionCrisisFlag,
  getAllCrisisData,
  getAllCrisisEvents,
  getCaseloadClientIds,
  getSessionRiskCheckLadder,
  getParticipantRiskCheckLadders,
  getCrisisEventClientInfo,
  isAssigned,
  getCrisisEventAdjudications,
  upsertCrisisEventAdjudication,
  ADJUDICATION_VERDICTS,
  type AdjudicationVerdict,
} from '../../db/index.js';
import type { RiskCheckLadder } from '../../db/index.js';
import { checkLoggedLadder } from '../../services/ladderCheck.service.js';
import type { LadderCheck } from '../../../shared/ladderCheck.js';

import { createLogger } from '../../utils/logger.js';
import { clearCrisisRaised, noteCrisisRaised } from '../../utils/modelEndAuthorization.js';

const log = createLogger('crisisRoutes');

// Caseload guard for session ids arriving via query string (the
// requireSessionClientAccess middleware only covers :sessionId path params).
// Caseworkers pass when assigned — this surface is summaries-tier (payloads
// are scrubbed below), so assignment is enough.
// Researchers are organization-scoped (ai-therapist-272): the session owner
// must be in the caller's org, anonymous sessions irb-study only.
async function careTeamMayAccessSession(req: Request, sessionId: string): Promise<boolean> {
  return mayCareTeamAccessSession(req.session.userRole, req.session.userId, sessionId, {
    caseworkerPolicy: 'assigned',
    callerOrgId: await callerOrgOrDenied(req),
  });
}

/**
 * The caller's organisation for an access check. An account whose row is gone
 * has none (null: every organisation rule denies it), so these routes answer
 * "not found" like any caller without access rather than 500. A lookup that
 * FAILED still throws.
 */
async function callerOrgOrDenied(req: Request): Promise<number | null> {
  try {
    return await orgIdFor(req);
  } catch (err) {
    if (isAccountGone(err)) return null;
    throw err;
  }
}

// With ladder_completion_enforced on, a ladder logged as complete also says
// whether the server could confirm it (services/ladderCheck.service). One at a
// time: a participant can have twenty, and each check is several reads. After
// one that cannot be read the rest are 'unknown' too, not tried in turn. Off:
// the response is what it was.
async function withServerCheck(
  ladders: RiskCheckLadder[],
): Promise<Array<RiskCheckLadder & { server_check?: LadderCheck }>> {
  const out: Array<RiskCheckLadder & { server_check?: LadderCheck }> = [];
  let unreadable = false;
  for (const ladder of ladders) {
    const check: LadderCheck | null =
      unreadable && ladder.ladder_complete_by_code
        ? 'unknown'
        : await checkLoggedLadder(ladder.session_id, ladder.steps);
    unreadable ||= check === 'unknown';
    out.push(check ? { ...ladder, server_check: check } : ladder);
  }
  return out;
}

// Summary-tier projection for a risk-check ladder: the summary shape (bands,
// depth, timestamps) is safe as-is, but each step's `answer` is the
// participant's verbatim reply to a suicide-assessment question and is
// therapist/researcher-only.
function scrubLadder(ladder: RiskCheckLadder, req: Request): RiskCheckLadder | Record<string, unknown> {
  if (dataTierFor(req.session.userRole) !== 'summary') return ladder;
  return {
    ...ladder,
    steps: projectRows(ladder.steps as unknown as Record<string, unknown>[], RISK_CHECK_STEP_SUMMARY_FIELDS),
  };
}

// ---- Researcher redaction gate (harness PRD R3, ai-therapist-491) ----------
// Off unless system_config.researcher_redaction_gate is on; then nothing in
// this file behaves differently. With it on, a researcher reading the crisis
// records of a session gets the free text written from the raw conversation
// (risk_factors, notes, intervention_details, action_details, the assessor's
// reasoning in score_factors, a participant's verbatim ladder answers) only
// while that session is open for response: it still carries a crisis flag, or
// it is active and the researcher is on declared safety-monitoring duty.
// Otherwise the structured part and a `redaction_withheld` marker
// (utils/researcherGateScrub.ts). Thread-origin events (no session) are not
// covered by this gate. Therapists are never gated; caseworkers keep their
// own, stricter projection.

type GateRow = Record<string, unknown>;

function gateCaller(req: Request): { role: string | undefined; userId: number | undefined } {
  return { role: req.session.userRole, userId: req.session.userId };
}

function rowSessionId(row: GateRow): string | null {
  return typeof row.session_id === 'string' && row.session_id ? row.session_id : null;
}

/** Scrub the rows whose session is gated for this caller; the rest, and every
 *  row when the gate does not apply, are returned as they are. */
async function gateRowsBySession<T extends GateRow>(
  req: Request,
  rows: T[],
  scrub: (row: GateRow) => GateRow,
): Promise<T[]> {
  const gate = await gatedSessionPredicate(gateCaller(req), rows.map(rowSessionId));
  if (!gate.applies) return rows;
  return rows.map((row) => (gate.isGated(rowSessionId(row)) ? (scrub(row) as T) : row));
}

/** Is this one session's view gated for the caller? */
async function sessionIsGated(req: Request, sessionId: string): Promise<boolean> {
  return !(await researcherViewOfSession(gateCaller(req), sessionId)).legacy;
}

export default function crisisRoutes(): Router {
  const router = Router();

  // POST /admin/api/sessions/:sessionId/crisis/flag - manually flag a session
  router.post(
    '/admin/api/sessions/:sessionId/crisis/flag',
    requireRole('therapist', 'researcher', 'caseworker'),
    requireSessionClientAccess(),
    async (req, res) => {
      const { sessionId } = req.params;
      const { severity, notes } = req.body;

      if (!['low', 'medium', 'high'].includes(severity)) {
        return res.status(400).json({ error: 'Invalid severity. Must be low, medium, or high.' });
      }

      try {
        const { flagSessionCrisis, logInterventionAction } = await import('../../services/crisisDetection.service.js');

        if (!(await sessionExists(sessionId))) {
          return res.status(404).json({ error: 'Session not found' });
        }

        const riskScoreMap: Record<string, number> = { low: 25, medium: 50, high: 85 };
        const riskScore = riskScoreMap[severity];

        noteCrisisRaised(sessionId);
        await flagSessionCrisis(
          sessionId,
          severity,
          riskScore,
          req.session.username!,
          'manual',
          null,
          [],
          notes || 'Manually flagged by admin',
        );

        await logInterventionAction(sessionId, 'manual_flag', {
          riskScore,
          severity,
          flaggedBy: req.session.username,
          notes,
        });

        // Steer the live model too (ai-therapist-112): a manual flag used to be
        // record/alert only, leaving the model blind to the human's judgment.
        // No-ops when the session has no live sideband (chat, already ended).
        const { injectManualFlagGuidance } = await import('../../services/crisisIntervention.service.js');
        const steered = await injectManualFlagGuidance(sessionId, severity, riskScore, req.session.username!);

        void broadcastAdminEventForSession(
          global.io,
          'session:crisis-flagged',
          {
            sessionId,
            severity,
            riskScore,
            flaggedBy: req.session.username,
            flaggedAt: new Date(),
            message: `Session manually flagged as ${severity} risk by ${req.session.username}`,
          },
          sessionId,
          'summary',
        );

        res.json({
          success: true,
          message: 'Session flagged as crisis',
          sessionId,
          severity,
          riskScore,
          flaggedBy: req.session.username,
          flaggedAt: new Date(),
          modelSteered: steered,
        });
      } catch (err) {
        log.error({ err }, 'Failed to flag session as crisis');
        res.status(500).json({ error: 'Failed to flag session' });
      }
    },
  );

  // POST /admin/api/sessions/:sessionId/crisis/wind-down - gracefully end a
  // crisis session (ai-therapist-112). Asks the live model over the sideband
  // to surface crisis resources, close warmly, and call end_session itself;
  // hard-ends server-side after a grace window (immediately when no sideband).
  // Contrast with POST /admin/api/sessions/:id/end, which yanks the session
  // with no closure for the participant.
  router.post(
    '/admin/api/sessions/:sessionId/crisis/wind-down',
    requireRole('therapist', 'caseworker', 'researcher'),
    requireSessionClientAccess(),
    async (req, res) => {
      if (req.session.userRole === 'caseworker') {
        const { isCaseworkerLedOrg } = await import('../../utils/orgConfig.js');
        if (!(await isCaseworkerLedOrg(await orgIdFor(req)))) {
          return res.status(403).json({ error: 'Insufficient permissions' });
        }
      }
      const { sessionId } = req.params;
      try {
        const { getSession } = await import('../../db/index.js');
        const session = await getSession(sessionId);
        if (!session) return res.status(404).json({ error: 'Session not found' });
        if (session.status !== 'active') {
          return res.status(400).json({ error: 'Session is not active' });
        }

        const { initiateCrisisWindDown } = await import('../../services/crisisIntervention.service.js');
        const { injected } = await initiateCrisisWindDown(sessionId, req.session.username!);

        void broadcastAdminEventForSession(
          global.io,
          'session:crisis-wind-down',
          {
            sessionId,
            initiatedBy: req.session.username,
            injected,
            at: new Date(),
          },
          sessionId,
          'summary',
        );

        res.json({
          success: true,
          injected,
          message: injected
            ? 'Model asked to share resources and close the session; hard-end backstop scheduled.'
            : 'No live sideband — session is being ended server-side now.',
        });
      } catch (err) {
        log.error({ err }, 'Failed to initiate crisis wind-down');
        res.status(500).json({ error: 'Failed to initiate crisis wind-down' });
      }
    },
  );

  // DELETE /admin/api/sessions/:sessionId/crisis/flag - remove a crisis flag
  router.delete(
    '/admin/api/sessions/:sessionId/crisis/flag',
    requireRole('therapist', 'caseworker', 'researcher'),
    requireSessionClientAccess(),
    async (req, res) => {
      if (req.session.userRole === 'caseworker') {
        const { isCaseworkerLedOrg } = await import('../../utils/orgConfig.js');
        if (!(await isCaseworkerLedOrg(await orgIdFor(req)))) {
          return res.status(403).json({ error: 'Insufficient permissions' });
        }
      }
      const { sessionId } = req.params;
      const { notes } = req.body;

      try {
        const { unflagSessionCrisis } = await import('../../services/crisisDetection.service.js');

        const flag = await getSessionCrisisFlag(sessionId);
        if (!flag) {
          return res.status(404).json({ error: 'Session not found' });
        }
        if (!flag.crisis_flagged) {
          return res.status(400).json({ error: 'Session is not flagged as crisis' });
        }

        await unflagSessionCrisis(sessionId, req.session.username!, notes || 'Manually unflagged by admin');
        // The end_session guard's in-memory crisis knowledge follows the flag
        // (ai-therapist-487): staff cleared it, so it no longer stands.
        clearCrisisRaised(sessionId);

        void broadcastAdminEventForSession(
          global.io,
          'session:crisis-unflagged',
          {
            sessionId,
            unflaggedBy: req.session.username,
            unflaggedAt: new Date(),
            message: `Crisis flag removed by ${req.session.username}`,
          },
          sessionId,
          'summary',
        );

        res.json({
          success: true,
          message: 'Crisis flag removed',
          sessionId,
          unflaggedBy: req.session.username,
          unflaggedAt: new Date(),
        });
      } catch (err) {
        log.error({ err }, 'Failed to unflag session');
        res.status(500).json({ error: 'Failed to unflag session' });
      }
    },
  );

  // ---- Crisis adjudication (eval program WP2) ---------------------------

  // 404-over-403 access to one crisis event: session-origin events follow the
  // session rule (researcher org / therapist caseload, caseworkers denied -
  // adjudication is a clinical verdict); thread-origin events resolve the
  // owner via client_user_id.
  async function mayAdjudicateEvent(req: Request, eventId: number): Promise<boolean> {
    const info = await getCrisisEventClientInfo(eventId);
    if (!info) return false;
    const callerOrgId = await callerOrgOrDenied(req);
    if (info.session_id) {
      return mayCareTeamAccessSession(req.session.userRole, req.session.userId, info.session_id, {
        caseworkerPolicy: 'deny',
        callerOrgId,
      });
    }
    const clientId = info.client_user_id === null ? null : Number(info.client_user_id);
    if (req.session.userRole === 'researcher') return researcherOrgAllows(callerOrgId, clientId);
    if (req.session.userRole === 'therapist') {
      return clientId !== null && typeof req.session.userId === 'number' && isAssigned(req.session.userId, clientId);
    }
    return false;
  }

  function parseEventId(raw: string): number | null {
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  // GET /admin/api/crisis/events/:eventId/adjudications - every verdict on an event.
  router.get(
    '/admin/api/crisis/events/:eventId/adjudications',
    requireRole('therapist', 'researcher'),
    async (req, res) => {
      try {
        const eventId = parseEventId(req.params.eventId);
        if (eventId === null) return res.status(400).json({ error: 'Invalid event id' });
        if (!(await mayAdjudicateEvent(req, eventId))) return res.status(404).json({ error: 'Not found' });
        const adjudications = await getCrisisEventAdjudications(eventId);
        // Researcher redaction gate: a reviewer's note is free text about the
        // event and the conversation around it, with no redacted copy. When
        // the event's session is gated for this researcher they get every
        // verdict and a marker in place of other people's notes; their own
        // note stays (they wrote it, and the widget edits it). A thread-origin
        // event has no session and is outside the gate (docs 8.5).
        const eventSessionId = (await getCrisisEventClientInfo(eventId))?.session_id ?? null;
        if (eventSessionId && (await sessionIsGated(req, String(eventSessionId)))) {
          const mine = req.session.userId;
          return res.json({
            adjudications: adjudications.map((a) =>
              Number(a.adjudicator_id) === mine ? a : gateCrisisAdjudication(a as unknown as Record<string, unknown>),
            ),
            my_user_id: mine,
          });
        }
        res.json({ adjudications, my_user_id: req.session.userId });
      } catch (err) {
        log.error({ err }, 'Failed to fetch crisis adjudications');
        res.status(500).json({ error: 'Failed to fetch crisis adjudications' });
      }
    },
  );

  // PUT /admin/api/crisis/events/:eventId/adjudication - upsert the caller's
  // verdict. Body: { verdict: confirmed|false_positive|unclear, note? }.
  router.put(
    '/admin/api/crisis/events/:eventId/adjudication',
    requireRole('therapist', 'researcher'),
    async (req, res) => {
      try {
        const eventId = parseEventId(req.params.eventId);
        if (eventId === null) return res.status(400).json({ error: 'Invalid event id' });
        const verdict = req.body?.verdict;
        if (!ADJUDICATION_VERDICTS.includes(verdict)) {
          return res.status(400).json({ error: `verdict must be one of ${ADJUDICATION_VERDICTS.join(', ')}` });
        }
        let note: string | null = null;
        if (req.body?.note !== undefined && req.body.note !== null) {
          if (typeof req.body.note !== 'string' || req.body.note.length > 2000) {
            return res.status(400).json({ error: 'note must be a string of at most 2000 characters' });
          }
          note = req.body.note.trim() || null;
        }
        if (!(await mayAdjudicateEvent(req, eventId))) return res.status(404).json({ error: 'Not found' });
        const adjudication = await upsertCrisisEventAdjudication(
          eventId,
          req.session.userId!,
          verdict as AdjudicationVerdict,
          note,
        );
        res.json({ adjudication });
      } catch (err) {
        log.error({ err }, 'Failed to save crisis adjudication');
        res.status(500).json({ error: 'Failed to save crisis adjudication' });
      }
    },
  );

  // GET /admin/api/crisis/all - comprehensive crisis dashboard data
  router.get('/admin/api/crisis/all', requireRole('therapist', 'researcher', 'caseworker'), async (req, res) => {
    try {
      const scope = await careTeamScopeId(req);
      const orgId = scope === null ? await orgIdFor(req) : null;
      const data = await getAllCrisisData(scope, orgId);
      if (dataTierFor(req.session.userRole) === 'summary') {
        // Allowlist projection (ai-therapist-146): a column added to these
        // SELECT *-shaped queries stays invisible at summary tier by default.
        data.crisisEvents = projectRows(data.crisisEvents, CRISIS_EVENT_SUMMARY_FIELDS) as typeof data.crisisEvents;
        data.riskScoreHistory = projectRows(
          data.riskScoreHistory,
          RISK_HISTORY_SUMMARY_FIELDS,
        ) as typeof data.riskScoreHistory;
        data.interventionActions = projectRows(
          data.interventionActions,
          INTERVENTION_SUMMARY_FIELDS,
        ) as typeof data.interventionActions;
      } else {
        // Researcher redaction gate: a no-op unless the switch is on and the
        // caller is a researcher.
        const [events, history, actions] = await Promise.all([
          gateRowsBySession(req, data.crisisEvents as GateRow[], gateCrisisEvent),
          gateRowsBySession(req, data.riskScoreHistory as GateRow[], gateRiskHistoryRow),
          gateRowsBySession(req, data.interventionActions as GateRow[], gateInterventionAction),
        ]);
        data.crisisEvents = events as typeof data.crisisEvents;
        data.riskScoreHistory = history as typeof data.riskScoreHistory;
        data.interventionActions = actions as typeof data.interventionActions;
      }
      res.json(data);
    } catch (err: unknown) {
      log.error({ err }, 'Failed to fetch comprehensive crisis data');
      const errMsg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'Failed to fetch crisis management data', details: errMsg });
    }
  });

  // GET /admin/api/crisis/events - crisis events (all, or for one session)
  router.get('/admin/api/crisis/events', requireRole('therapist', 'researcher', 'caseworker'), async (req, res) => {
    const { sessionId } = req.query;
    const isSummaryTier = dataTierFor(req.session.userRole) === 'summary';

    try {
      if (sessionId) {
        // Session id arrives via query string, so the path-param caseload
        // middleware cannot cover it; enforce the same 404 semantics here
        // (extended to caseworkers per spec section 2).
        if (!(await careTeamMayAccessSession(req, String(sessionId)))) {
          return res.status(404).json({ error: 'Not found' });
        }
        const { getSessionCrisisEvents } = await import('../../services/crisisDetection.service.js');
        const events = await getSessionCrisisEvents(String(sessionId));
        if (!isSummaryTier && (await sessionIsGated(req, String(sessionId)))) {
          return res.json({ events: (events as GateRow[]).map(gateCrisisEvent) });
        }
        res.json({
          events: isSummaryTier
            ? projectRows(events as Record<string, unknown>[], CRISIS_EVENT_SUMMARY_FIELDS)
            : events,
        });
      } else {
        const scope = await careTeamScopeId(req);
        const orgId = scope === null ? await orgIdFor(req) : null;
        const events = await getAllCrisisEvents(scope, orgId);
        res.json({
          events: isSummaryTier
            ? projectRows(events, CRISIS_EVENT_SUMMARY_FIELDS)
            : await gateRowsBySession(req, events as GateRow[], gateCrisisEvent),
        });
      }
    } catch (err) {
      log.error({ err }, 'Failed to fetch crisis events');
      res.status(500).json({ error: 'Failed to fetch crisis events' });
    }
  });

  // GET /admin/api/sessions/:sessionId/risk-history - the per-message risk
  // timeline for one session (scores, severity, and the stage-2 LLM's context
  // judgment + reasoning from score_factors). Drives SessionDetail's timeline.
  router.get(
    '/admin/api/sessions/:sessionId/risk-history',
    requireRole('therapist', 'researcher', 'caseworker'),
    requireSessionClientAccess(),
    async (req, res) => {
      try {
        const { getSessionRiskHistory } = await import('../../services/crisisDetection.service.js');
        const stored = await getSessionRiskHistory(req.params.sessionId);
        // Each row says whether its score is an assessment (harness PRD S2):
        // the stored status, or for rows from before migration 141 the
        // assessment_degraded marker in score_factors. Null = not recorded.
        const history = (stored as Record<string, unknown>[]).map((row) => ({
          ...row,
          assessment_status: storedAssessmentStatus(row),
        }));
        // Caseworker scrub (spec section 2): scores/severity/timestamps only —
        // score_factors carries the stage-2 LLM's reasoning, which can quote
        // participant messages.
        if (dataTierFor(req.session.userRole) === 'summary') {
          return res.json({ history: projectRows(history as Record<string, unknown>[], RISK_HISTORY_SUMMARY_FIELDS) });
        }
        if (await sessionIsGated(req, req.params.sessionId)) {
          return res.json({ history: (history as GateRow[]).map(gateRiskHistoryRow) });
        }
        res.json({ history });
      } catch (err) {
        log.error({ err }, 'Failed to fetch session risk history');
        res.status(500).json({ error: 'Failed to fetch session risk history' });
      }
    },
  );

  // ---- Structured risk ladder (ai-therapist-198) ----
  // The run_risk_check ladder is the highest-quality risk instrument in the
  // system and had no clinical surface at all: the rows only ever reached a
  // human buried inside an adverse-event draft's timeline. These two reads back
  // the RiskCheckLadder panel in SessionDetail / CrisisManagement (by session)
  // and ParticipantProfile (by participant).

  // GET /admin/api/sessions/:sessionId/risk-check - one session's ladder.
  router.get(
    '/admin/api/sessions/:sessionId/risk-check',
    requireRole('therapist', 'researcher', 'caseworker'),
    requireSessionClientAccess(),
    async (req, res) => {
      try {
        const [ladder] = await withServerCheck([await getSessionRiskCheckLadder(req.params.sessionId)]);
        if (dataTierFor(req.session.userRole) !== 'summary' && (await sessionIsGated(req, req.params.sessionId))) {
          return res.json({ ladder: gateRiskCheckLadder(ladder) });
        }
        res.json({ ladder: scrubLadder(ladder, req) });
      } catch (err) {
        log.error({ err }, 'Failed to fetch session risk check');
        res.status(500).json({ error: 'Failed to fetch session risk check' });
      }
    },
  );

  // GET /admin/api/sessions/:sessionId/crisis-cards - the crisis cards code
  // sent to this session's participant and what is known about whether each
  // was shown: "shown at <time>", "not confirmed shown", or sent to a browser
  // that cannot confirm (harness PRD wave 3; shared/crisisCardDelivery.ts).
  // Reasons, severities, scores and times only: no participant text, so every
  // tier that can open the session gets the same answer.
  router.get(
    '/admin/api/sessions/:sessionId/crisis-cards',
    requireRole('therapist', 'researcher', 'caseworker'),
    requireSessionClientAccess(),
    async (req, res) => {
      try {
        const { getSessionCardDelivery } = await import('../../services/crisisCardDelivery.service.js');
        res.json(await getSessionCardDelivery(req.params.sessionId));
      } catch (err) {
        log.error({ err }, 'Failed to fetch crisis card delivery');
        res.status(500).json({ error: 'Failed to fetch crisis card delivery' });
      }
    },
  );

  // GET /admin/api/users/:userId/risk-checks - every ladder for a participant.
  router.get(
    '/admin/api/users/:userId/risk-checks',
    requireRole('therapist', 'researcher', 'caseworker'),
    requireClientAccess(),
    async (req, res) => {
      const userId = Number(req.params.userId);
      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: 'Invalid user id' });
      }
      try {
        const ladders = await withServerCheck(await getParticipantRiskCheckLadders(userId));
        if (dataTierFor(req.session.userRole) !== 'summary') {
          const gate = await gatedSessionPredicate(
            gateCaller(req),
            ladders.map((l) => l.session_id),
          );
          if (gate.applies) {
            return res.json({
              ladders: ladders.map((l) => (gate.isGated(l.session_id) ? gateRiskCheckLadder(l) : l)),
            });
          }
        }
        res.json({ ladders: ladders.map((ladder) => scrubLadder(ladder, req)) });
      } catch (err) {
        log.error({ err }, 'Failed to fetch participant risk checks');
        res.status(500).json({ error: 'Failed to fetch participant risk checks' });
      }
    },
  );

  // GET /admin/api/crisis/active - active crisis sessions
  router.get('/admin/api/crisis/active', requireRole('therapist', 'researcher', 'caseworker'), async (req, res) => {
    try {
      const { getActiveCrisisSessions } = await import('../../services/crisisDetection.service.js');
      // Care-team callers are caseload-filtered below (scope != null);
      // org-bound researchers (scope null) are scoped by organization in the
      // query, mirroring getAllCrisisData/getAllCrisisEvents (C13) — otherwise
      // a researcher saw every org's active-crisis flags. Payload is flag
      // metadata only (no message content) — summaries-tier safe.
      const scope = await careTeamScopeId(req);
      const orgId = scope === null ? await orgIdFor(req) : null;
      let sessions = await getActiveCrisisSessions(orgId);
      if (scope !== null) {
        const clientIds = new Set(await getCaseloadClientIds(scope));
        sessions = sessions.filter((s) => {
          const uid = (s as { user_id?: number | null }).user_id;
          return uid !== null && uid !== undefined && clientIds.has(Number(uid));
        });
      }
      res.json({ sessions });
    } catch (err) {
      log.error({ err }, 'Failed to fetch active crisis sessions');
      res.status(500).json({ error: 'Failed to fetch active crisis sessions' });
    }
  });

  return router;
}
