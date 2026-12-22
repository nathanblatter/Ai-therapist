// Study-operations dashboard API (ai-therapist-98). Enrollment / arm-balance /
// sessions-per-participant metrics, protocol-deviation CRUD, the anomaly scan,
// and editable protocol targets. Researcher-only, except the read-only summary
// which therapists may also view.
import { Router, type Request, type Response } from 'express';
import { requireRole } from '../../middleware/auth.js';
import {
  getStudyOpsSummary,
  getStudyProtocol,
  listDeviations,
  createDeviation,
  updateDeviation,
  deleteDeviation,
  scanForDeviations,
  deviationSessionInOrg,
  isStudyOrganization,
  DeviationScopeUnavailableError,
} from '../../db/index.js';
import { orgIdFor, isAccountGone } from '../../middleware/org.js';
import { updateSystemConfig } from '../../db/config.queries.js';
import { parsePagination } from '../../utils/pagination.js';

import { createLogger } from '../../utils/logger.js';

const log = createLogger('studyOpsRoutes');

const MANUAL_CATEGORIES = ['technical_failure', 'enrollment', 'procedure', 'other'];
const ALL_CATEGORIES = [
  'config_change_mid_study',
  'arm_imbalance',
  'session_limit_exceeded',
  'consent_version_change',
  ...MANUAL_CATEGORIES,
];
const SEVERITIES = ['minor', 'major'];
const STATUSES = ['open', 'acknowledged', 'resolved', 'dismissed'];

/**
 * The caller's organisation, which every deviation row is scoped by (harness
 * audit row 12). Answers the request itself and returns null when there is
 * none to scope by: an account whose row is gone is refused (403); orgIdFor
 * throws on a failed lookup, which reaches the route's catch (500). Never
 * unscoped.
 */
async function deviationOrg(req: Request, res: Response): Promise<number | null> {
  try {
    const orgId = await orgIdFor(req);
    if (typeof orgId === 'number') return orgId;
  } catch (err) {
    if (!isAccountGone(err)) throw err;
  }
  res.status(403).json({ error: 'Access denied' });
  return null;
}

export default function studyOpsRoutes(): Router {
  const router = Router();

  // GET summary — researcher + therapist (read-only).
  router.get('/admin/api/study-ops/summary', requireRole('researcher', 'therapist'), async (_req, res) => {
    try {
      res.json(await getStudyOpsSummary());
    } catch (err) {
      log.error({ err }, 'Failed to fetch study-ops summary');
      res.status(500).json({ error: 'Failed to fetch study-ops summary' });
    }
  });

  // GET deviations.
  router.get('/admin/api/study-ops/deviations', requireRole('researcher'), async (req, res) => {
    const status = req.query.status === 'all' ? 'all' : 'open';
    const { limit } = parsePagination(req.query, { defaultLimit: 100, maxLimit: 500 });
    try {
      const orgId = await deviationOrg(req, res);
      if (orgId === null) return;
      res.json({ deviations: await listDeviations(orgId, status, limit) });
    } catch (err) {
      log.error({ err }, 'Failed to fetch deviations');
      res.status(500).json({ error: 'Failed to fetch deviations' });
    }
  });

  // POST deviation (manual).
  router.post('/admin/api/study-ops/deviations', requireRole('researcher'), async (req, res) => {
    const { occurred_at, category, severity, session_id, description } = req.body ?? {};
    if (!MANUAL_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: `category must be one of: ${MANUAL_CATEGORIES.join(', ')}` });
    }
    if (severity !== undefined && !SEVERITIES.includes(severity)) {
      return res.status(400).json({ error: 'severity must be minor or major' });
    }
    if (typeof description !== 'string' || description.trim().length === 0) {
      return res.status(400).json({ error: 'description is required' });
    }
    if (session_id !== undefined && session_id !== null && typeof session_id !== 'string') {
      return res.status(400).json({ error: 'session_id must be a string' });
    }
    try {
      const orgId = await deviationOrg(req, res);
      if (orgId === null) return;
      // A deviation may only name a session of the caller's own organisation
      // (the same answer for "another organisation's" and "no such session").
      if (session_id && !(await deviationSessionInOrg(orgId, session_id))) {
        return res.status(404).json({ error: 'session not found' });
      }
      const row = await createDeviation({
        occurred_at: occurred_at ?? null,
        category,
        severity,
        session_id: session_id || null,
        description,
        created_by: req.session.username!,
        organization_id: orgId,
      });
      res.status(201).json({ deviation: row });
    } catch (err) {
      if (err instanceof DeviationScopeUnavailableError) {
        return res.status(403).json({ error: 'Access denied' });
      }
      log.error({ err }, 'Failed to create deviation');
      res.status(500).json({ error: 'Failed to create deviation' });
    }
  });

  // PATCH deviation.
  router.patch('/admin/api/study-ops/deviations/:id', requireRole('researcher'), async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid id' });
    const { status, description, severity } = req.body ?? {};
    if (status !== undefined && !STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${STATUSES.join(', ')}` });
    }
    if (severity !== undefined && !SEVERITIES.includes(severity)) {
      return res.status(400).json({ error: 'severity must be minor or major' });
    }
    try {
      const orgId = await deviationOrg(req, res);
      if (orgId === null) return;
      const row = await updateDeviation(orgId, id, { status, description, severity }, req.session.username!);
      if (!row) return res.status(404).json({ error: 'deviation not found' });
      res.json({ deviation: row });
    } catch (err) {
      log.error({ err }, 'Failed to update deviation');
      res.status(500).json({ error: 'Failed to update deviation' });
    }
  });

  // DELETE deviation (manual rows only).
  router.delete('/admin/api/study-ops/deviations/:id', requireRole('researcher'), async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid id' });
    try {
      const orgId = await deviationOrg(req, res);
      if (orgId === null) return;
      const ok = await deleteDeviation(orgId, id);
      if (!ok)
        return res
          .status(404)
          .json({ error: 'deviation not found or not deletable (auto-flagged rows cannot be deleted)' });
      res.json({ success: true });
    } catch (err) {
      log.error({ err }, 'Failed to delete deviation');
      res.status(500).json({ error: 'Failed to delete deviation' });
    }
  });

  // POST scan — run the anomaly auto-flag pass now.
  // The scan flags study-level anomalies (configuration drift, arm balance,
  // session counts, consent versions) and files them with the study
  // organisation, so only its researchers may run it.
  router.post('/admin/api/study-ops/scan', requireRole('researcher'), async (req, res) => {
    try {
      const orgId = await deviationOrg(req, res);
      if (orgId === null) return;
      if (!(await isStudyOrganization(orgId))) return res.status(403).json({ error: 'Access denied' });
      const { inserted } = await scanForDeviations();
      res.json({ success: true, inserted });
    } catch (err) {
      log.error({ err }, 'Failed to run deviation scan');
      res.status(500).json({ error: 'Failed to run deviation scan' });
    }
  });

  // PUT protocol — update study_protocol targets.
  router.put('/admin/api/study-ops/protocol', requireRole('researcher'), async (req, res) => {
    const b = req.body ?? {};
    const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
    if (!num(b.enrollment_target) || b.enrollment_target < 1) {
      return res.status(400).json({ error: 'enrollment_target must be a positive number' });
    }
    if (!num(b.expected_sessions_per_participant) || b.expected_sessions_per_participant < 1) {
      return res.status(400).json({ error: 'expected_sessions_per_participant must be a positive number' });
    }
    if (!num(b.arm_imbalance_threshold) || b.arm_imbalance_threshold < 0 || b.arm_imbalance_threshold > 1) {
      return res.status(400).json({ error: 'arm_imbalance_threshold must be between 0 and 1' });
    }
    const isoOrNull = (v: unknown) => v == null || (typeof v === 'string' && !isNaN(new Date(v).getTime()));
    if (!isoOrNull(b.study_start) || !isoOrNull(b.study_end)) {
      return res.status(400).json({ error: 'study_start/study_end must be ISO dates or null' });
    }
    // Optional study identifiers (IRB packet header). Short free text; an
    // absent key leaves the stored value alone, an empty string clears it.
    const ident: Record<string, string | null> = {};
    for (const key of ['protocol_id', 'principal_investigator', 'study_title']) {
      if (b[key] === undefined) continue;
      if (b[key] !== null && typeof b[key] !== 'string') {
        return res.status(400).json({ error: `${key} must be a string` });
      }
      const v = typeof b[key] === 'string' ? b[key].trim() : '';
      if (v.length > 200) return res.status(400).json({ error: `${key} must be <= 200 chars` });
      ident[key] = v || null;
    }
    try {
      const current = await getStudyProtocol();
      const value = {
        enrollment_target: b.enrollment_target,
        expected_sessions_per_participant: b.expected_sessions_per_participant,
        study_start: b.study_start ?? null,
        study_end: b.study_end ?? null,
        arm_imbalance_threshold: b.arm_imbalance_threshold,
        protocol_id: current.protocol_id ?? null,
        principal_investigator: current.principal_investigator ?? null,
        study_title: current.study_title ?? null,
        ...ident,
      };
      const row = await updateSystemConfig('study_protocol', value, req.session.username);
      if (!row) return res.status(404).json({ error: 'study_protocol config missing (run migration 053)' });
      res.json({ success: true, protocol: row.config_value });
    } catch (err) {
      log.error({ err }, 'Failed to update study protocol');
      res.status(500).json({ error: 'Failed to update study protocol' });
    }
  });

  return router;
}
