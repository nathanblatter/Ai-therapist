// Data-access for the study-operations dashboard (ai-therapist-98): enrollment
// / arm-balance / sessions-per-participant metrics, protocol-deviation CRUD,
// and the idempotent anomaly auto-flag scan. Part of the db/ layer.
//
// Everything excludes demo traffic (is_demo IS NOT TRUE) and, when the
// study_protocol config sets study_start/end, restricts to that window.
import { pool } from '../config/db.js';
import { getSystemConfigByKey } from './config.queries.js';
import { withLongQueries } from '../config/dbLongQueries.js';

export interface StudyProtocol {
  enrollment_target: number;
  expected_sessions_per_participant: number;
  study_start: string | null;
  study_end: string | null;
  arm_imbalance_threshold: number;
  /** Study identifiers for the IRB packet header (ai-therapist-107); optional,
   *  blank until a researcher fills them in on the Study Ops protocol form. */
  protocol_id?: string | null;
  principal_investigator?: string | null;
  study_title?: string | null;
}

const DEFAULT_PROTOCOL: StudyProtocol = {
  enrollment_target: 40,
  expected_sessions_per_participant: 4,
  study_start: null,
  study_end: null,
  arm_imbalance_threshold: 0.15,
};

export async function getStudyProtocol(): Promise<StudyProtocol> {
  const row = await getSystemConfigByKey('study_protocol');
  if (!row) return { ...DEFAULT_PROTOCOL };
  return { ...DEFAULT_PROTOCOL, ...(row.config_value as Partial<StudyProtocol>) };
}

// study window params, shared by every windowed query. $1 = start, $2 = end.
// Sandbox-account sessions are additionally excluded (belt-and-suspenders on
// top of is_demo=TRUE; docs/caseworker-portal.md section 7 — sandbox users
// must never appear in study enrollment/participant counts).
const WINDOW = `($1::timestamptz IS NULL OR ts.created_at >= $1)
             AND ($2::timestamptz IS NULL OR ts.created_at <= $2)
             AND (ts.user_id IS NULL OR EXISTS (
               SELECT 1 FROM users su
               LEFT JOIN organizations so ON so.org_id = su.organization_id
               WHERE su.userid = ts.user_id
                 AND su.is_sandbox IS NOT TRUE
                 AND (su.organization_id IS NULL OR so.kind = 'research')
             ))`;

export interface StudyOpsSummary {
  protocol: StudyProtocol;
  enrollment: {
    enrolled_participants: number;
    anonymous_sessions: number;
    target: number;
    weekly: { week: string; new_participants: number }[];
    /** Participants who paused / withdrew via the withdrawal survey (087). */
    paused: number;
    withdrawn: number;
  };
  arm_balance: {
    arm_true: number;
    arm_false: number;
    arm_null: number;
    imbalance: number | null;
    threshold: number;
    over_threshold: boolean;
  };
  sessions_per_participant: {
    histogram: { n_sessions: number; n_participants: number }[];
    expected: number;
    below_expected: number;
    at_expected: number;
    above_expected: number;
  };
  conditions: { dimension: string; value: string; n: number }[];
  deviations: { open: number; major_open: number };
}

export async function getStudyOpsSummary(): Promise<StudyOpsSummary> {
  const protocol = await getStudyProtocol();
  const p = [protocol.study_start, protocol.study_end];

  const enrollment = await pool.query<{ enrolled_participants: string; anonymous_sessions: string }>(
    `SELECT COUNT(DISTINCT ts.user_id) FILTER (WHERE ts.user_id IS NOT NULL) AS enrolled_participants,
            COUNT(DISTINCT ts.session_id) FILTER (WHERE ts.user_id IS NULL) AS anonymous_sessions
       FROM therapy_sessions ts
      WHERE ts.is_demo IS NOT TRUE AND ${WINDOW}`,
    p,
  );

  const weekly = await pool.query<{ week: string; new_participants: string }>(
    `SELECT to_char(date_trunc('week', first_session), 'YYYY-MM-DD') AS week,
            COUNT(*) AS new_participants
       FROM (
         SELECT ts.user_id, MIN(ts.created_at) AS first_session
           FROM therapy_sessions ts
          WHERE ts.is_demo IS NOT TRUE AND ts.user_id IS NOT NULL AND ${WINDOW}
          GROUP BY ts.user_id
       ) g
      GROUP BY 1 ORDER BY 1`,
    p,
  );

  const statusCounts = await pool.query<{ paused: string; withdrawn: string }>(
    `SELECT COUNT(*) FILTER (WHERE u.study_status = 'paused') AS paused,
            COUNT(*) FILTER (WHERE u.study_status = 'withdrawn') AS withdrawn
       FROM users u
       LEFT JOIN organizations o ON o.org_id = u.organization_id
      WHERE u.role = 'participant'
        AND u.is_sandbox IS NOT TRUE
        AND (u.organization_id IS NULL OR o.kind = 'research')`,
  );

  const arms = await pool.query<{ arm_true: string; arm_false: string; arm_null: string }>(
    `SELECT COUNT(*) FILTER (WHERE sc.proactive_offering IS TRUE) AS arm_true,
            COUNT(*) FILTER (WHERE sc.proactive_offering IS FALSE) AS arm_false,
            COUNT(*) FILTER (WHERE sc.proactive_offering IS NULL) AS arm_null
       FROM therapy_sessions ts
       JOIN session_configurations sc ON sc.session_id = ts.session_id
      WHERE ts.is_demo IS NOT TRUE AND ${WINDOW}`,
    p,
  );

  const hist = await pool.query<{ n_sessions: string; n_participants: string }>(
    `SELECT n_sessions, COUNT(*) AS n_participants FROM (
        SELECT ts.user_id, COUNT(*) AS n_sessions
          FROM therapy_sessions ts
         WHERE ts.is_demo IS NOT TRUE AND ts.user_id IS NOT NULL AND ${WINDOW}
         GROUP BY ts.user_id
     ) g GROUP BY n_sessions ORDER BY n_sessions`,
    p,
  );

  const conditions = await pool.query<{ dimension: string; value: string; n: string }>(
    `SELECT dimension, value, COUNT(*) AS n FROM (
        SELECT 'ai_model' AS dimension, sc.ai_model AS value
          FROM session_configurations sc JOIN therapy_sessions ts ON ts.session_id = sc.session_id
         WHERE ts.is_demo IS NOT TRUE AND sc.ai_model IS NOT NULL AND ${WINDOW}
        UNION ALL
        SELECT 'modality', sc.modality
          FROM session_configurations sc JOIN therapy_sessions ts ON ts.session_id = sc.session_id
         WHERE ts.is_demo IS NOT TRUE AND sc.modality IS NOT NULL AND ${WINDOW}
        UNION ALL
        SELECT 'theme', sc.theme
          FROM session_configurations sc JOIN therapy_sessions ts ON ts.session_id = sc.session_id
         WHERE ts.is_demo IS NOT TRUE AND sc.theme IS NOT NULL AND ${WINDOW}
     ) d GROUP BY dimension, value ORDER BY dimension, value`,
    p,
  );

  const dev = await pool.query<{ open: string; major_open: string }>(
    `SELECT COUNT(*) FILTER (WHERE status IN ('open','acknowledged')) AS open,
            COUNT(*) FILTER (WHERE status IN ('open','acknowledged') AND severity = 'major') AS major_open
       FROM protocol_deviations`,
  );

  const armTrue = parseInt(arms.rows[0]?.arm_true ?? '0', 10);
  const armFalse = parseInt(arms.rows[0]?.arm_false ?? '0', 10);
  const armNull = parseInt(arms.rows[0]?.arm_null ?? '0', 10);
  const denom = armTrue + armFalse;
  const imbalance = denom > 0 ? Math.abs(armTrue - armFalse) / denom : null;

  const expected = protocol.expected_sessions_per_participant;
  const histogram = hist.rows.map((r) => ({
    n_sessions: parseInt(r.n_sessions, 10),
    n_participants: parseInt(r.n_participants, 10),
  }));
  const below = histogram.filter((h) => h.n_sessions < expected).reduce((a, h) => a + h.n_participants, 0);
  const at = histogram.filter((h) => h.n_sessions === expected).reduce((a, h) => a + h.n_participants, 0);
  const above = histogram.filter((h) => h.n_sessions > expected).reduce((a, h) => a + h.n_participants, 0);

  return {
    protocol,
    enrollment: {
      enrolled_participants: parseInt(enrollment.rows[0]?.enrolled_participants ?? '0', 10),
      anonymous_sessions: parseInt(enrollment.rows[0]?.anonymous_sessions ?? '0', 10),
      target: protocol.enrollment_target,
      weekly: weekly.rows.map((r) => ({ week: r.week, new_participants: parseInt(r.new_participants, 10) })),
      paused: parseInt(statusCounts.rows[0]?.paused ?? '0', 10),
      withdrawn: parseInt(statusCounts.rows[0]?.withdrawn ?? '0', 10),
    },
    arm_balance: {
      arm_true: armTrue,
      arm_false: armFalse,
      arm_null: armNull,
      imbalance,
      threshold: protocol.arm_imbalance_threshold,
      over_threshold: imbalance !== null && imbalance > protocol.arm_imbalance_threshold,
    },
    sessions_per_participant: {
      histogram,
      expected,
      below_expected: below,
      at_expected: at,
      above_expected: above,
    },
    conditions: conditions.rows.map((r) => ({ dimension: r.dimension, value: r.value, n: parseInt(r.n, 10) })),
    deviations: {
      open: parseInt(dev.rows[0]?.open ?? '0', 10),
      major_open: parseInt(dev.rows[0]?.major_open ?? '0', 10),
    },
  };
}

// --------------------------- Deviation CRUD ---------------------------------

export interface DeviationRow {
  deviation_id: number;
  occurred_at: Date;
  source: string;
  category: string;
  severity: string;
  session_id: string | null;
  description: string;
  details: unknown;
  auto_key: string | null;
  status: string;
  created_by: string | null;
  resolved_by: string | null;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

// ---- Organisation scope (migration 157, harness audit row 12) ---------------
//
// Every deviation belongs to one organisation, and every read, update and
// delete below is filtered by the CALLER'S organisation: a row of another
// organisation does not exist for them (404, never 403).
//
// Migration 157 may not be applied yet (prod lags the code). Without the
// column every row is, by that migration's own backfill, the study
// organisation's. So when the column is missing the study organisation is
// served the table as it was, and every other organisation is served nothing
// and may write nothing: the missing column never widens a read.

const UNDEFINED_COLUMN = '42703';

function isOrgColumnMissing(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === UNDEFINED_COLUMN;
}

/** Thrown when another organisation writes a deviation before migration 157. */
export class DeviationScopeUnavailableError extends Error {
  constructor() {
    super('protocol deviations are not organisation-scoped on this database yet (migration 157)');
    this.name = 'DeviationScopeUnavailableError';
  }
}

async function isStudyOrg(orgId: number): Promise<boolean> {
  const r = await pool.query<{ org_id: number }>(`SELECT org_id FROM organizations WHERE slug = 'irb-study'`);
  return r.rows[0]?.org_id === orgId;
}

/**
 * Run the organisation-scoped statement; on a database without the column,
 * run the unscoped one for the study organisation and `denied()` for anyone
 * else.
 */
async function scopedOrLegacy<T>(
  orgId: number,
  scoped: () => Promise<T>,
  legacy: () => Promise<T>,
  denied: () => T,
): Promise<T> {
  try {
    return await scoped();
  } catch (err) {
    if (!isOrgColumnMissing(err)) throw err;
    return (await isStudyOrg(orgId)) ? legacy() : denied();
  }
}

export async function listDeviations(orgId: number, status: 'open' | 'all', limit = 100): Promise<DeviationRow[]> {
  const open = status === 'open' ? `status IN ('open','acknowledged')` : 'TRUE';
  const order = 'ORDER BY occurred_at DESC, deviation_id DESC';
  return scopedOrLegacy(
    orgId,
    async () =>
      (
        await pool.query<DeviationRow>(
          `SELECT * FROM protocol_deviations WHERE organization_id = $2 AND ${open} ${order} LIMIT $1`,
          [limit, orgId],
        )
      ).rows,
    async () =>
      (await pool.query<DeviationRow>(`SELECT * FROM protocol_deviations WHERE ${open} ${order} LIMIT $1`, [limit]))
        .rows,
    () => [],
  );
}

/**
 * May a deviation of `orgId` name this session? Only a session of that
 * organisation: its owner's, or (an anonymous session) the study
 * organisation's. A session that does not exist is refused too.
 */
export async function deviationSessionInOrg(orgId: number, sessionId: string): Promise<boolean> {
  const r = await pool.query(
    `SELECT 1
       FROM therapy_sessions ts
       LEFT JOIN users u ON u.userid = ts.user_id
      WHERE ts.session_id = $1
        AND COALESCE(u.organization_id, (SELECT org_id FROM organizations WHERE slug = 'irb-study')) = $2`,
    [sessionId, orgId],
  );
  return r.rows.length > 0;
}

export interface CreateDeviationInput {
  occurred_at?: string | null;
  category: string;
  severity?: string;
  session_id?: string | null;
  description: string;
  created_by: string;
  /** The organisation the row belongs to: the caller's. */
  organization_id: number;
}

export async function createDeviation(input: CreateDeviationInput): Promise<DeviationRow> {
  const values = [
    input.occurred_at ?? null,
    input.category,
    input.severity ?? 'minor',
    input.session_id ?? null,
    input.description,
    input.created_by,
  ];
  return scopedOrLegacy<DeviationRow>(
    input.organization_id,
    async () =>
      (
        await pool.query<DeviationRow>(
          `INSERT INTO protocol_deviations
             (occurred_at, source, category, severity, session_id, description, created_by, organization_id)
           VALUES (COALESCE($1::timestamptz, CURRENT_TIMESTAMP), 'manual', $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [...values, input.organization_id],
        )
      ).rows[0],
    async () =>
      (
        await pool.query<DeviationRow>(
          `INSERT INTO protocol_deviations
             (occurred_at, source, category, severity, session_id, description, created_by)
           VALUES (COALESCE($1::timestamptz, CURRENT_TIMESTAMP), 'manual', $2, $3, $4, $5, $6)
           RETURNING *`,
          values,
        )
      ).rows[0],
    () => {
      throw new DeviationScopeUnavailableError();
    },
  );
}

export interface UpdateDeviationInput {
  status?: string;
  description?: string;
  severity?: string;
}

export async function updateDeviation(
  orgId: number,
  id: number,
  patch: UpdateDeviationInput,
  actor: string,
): Promise<DeviationRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let i = 1;
  if (patch.status !== undefined) {
    sets.push(`status = $${i++}`);
    params.push(patch.status);
  }
  if (patch.description !== undefined) {
    sets.push(`description = $${i++}`);
    params.push(patch.description);
  }
  if (patch.severity !== undefined) {
    sets.push(`severity = $${i++}`);
    params.push(patch.severity);
  }
  // Stamp resolver when moving to a terminal status.
  if (patch.status === 'resolved' || patch.status === 'dismissed') {
    sets.push(`resolved_by = $${i++}`);
    params.push(actor);
    sets.push(`resolved_at = CURRENT_TIMESTAMP`);
  }
  sets.push(`updated_at = CURRENT_TIMESTAMP`);
  if (sets.length === 1) {
    // Only updated_at would change — nothing meaningful to patch.
    return scopedOrLegacy<DeviationRow | null>(
      orgId,
      async () =>
        (
          await pool.query<DeviationRow>(
            'SELECT * FROM protocol_deviations WHERE deviation_id = $1 AND organization_id = $2',
            [id, orgId],
          )
        ).rows[0] ?? null,
      async () =>
        (await pool.query<DeviationRow>('SELECT * FROM protocol_deviations WHERE deviation_id = $1', [id])).rows[0] ??
        null,
      () => null,
    );
  }
  params.push(id);
  return scopedOrLegacy<DeviationRow | null>(
    orgId,
    async () =>
      (
        await pool.query<DeviationRow>(
          `UPDATE protocol_deviations SET ${sets.join(', ')}
            WHERE deviation_id = $${i} AND organization_id = $${i + 1} RETURNING *`,
          [...params, orgId],
        )
      ).rows[0] ?? null,
    async () =>
      (
        await pool.query<DeviationRow>(
          `UPDATE protocol_deviations SET ${sets.join(', ')} WHERE deviation_id = $${i} RETURNING *`,
          params,
        )
      ).rows[0] ?? null,
    () => null,
  );
}

/** Delete a MANUAL deviation. Auto-flagged rows (source='auto') are refused. */
export async function deleteDeviation(orgId: number, id: number): Promise<boolean> {
  const count = await scopedOrLegacy<number>(
    orgId,
    async () =>
      (
        await pool.query(
          `DELETE FROM protocol_deviations WHERE deviation_id = $1 AND source = 'manual' AND organization_id = $2`,
          [id, orgId],
        )
      ).rowCount ?? 0,
    async () =>
      (await pool.query(`DELETE FROM protocol_deviations WHERE deviation_id = $1 AND source = 'manual'`, [id]))
        .rowCount ?? 0,
    () => 0,
  );
  return count > 0;
}

/** Is this the study organisation (irb-study)? The automatic scan flags
 *  study-level anomalies and files them there. */
export async function isStudyOrganization(orgId: number): Promise<boolean> {
  return isStudyOrg(orgId);
}

// --------------------------- Anomaly auto-flag scan -------------------------

// A consent names its user, or only its session (a logged-out acceptance).
const CONSENT_USER = `COALESCE(pc.user_id, (SELECT cs.user_id FROM therapy_sessions cs WHERE cs.session_id = pc.session_id))`;

const STUDY_ORG_ID = `(SELECT org_id FROM organizations WHERE slug = 'irb-study')`;

/**
 * A row of the study organisation, by its user id: the user's organisation,
 * or, for a row with no user (an anonymous session) or a user with no
 * organisation, the study organisation (the rule of deviationSessionInOrg).
 */
const inStudyOrg = (userId: string): string =>
  `COALESCE((SELECT ou.organization_id FROM users ou WHERE ou.userid = ${userId}), ${STUDY_ORG_ID}) = ${STUDY_ORG_ID}`;

/**
 * One insert of the scan. `sql` is given the column and the value that file
 * the row with the study organisation; on a database without the column
 * (migration 157 not applied) it is run again without them, where every row is
 * the study organisation's.
 */
async function insertStudyDeviations(
  sql: (orgColumn: string, orgValue: string) => string,
  params: unknown[],
): Promise<number> {
  try {
    return (await pool.query(sql(', organization_id', `, ${STUDY_ORG_ID}`), params)).rowCount ?? 0;
  } catch (err) {
    if (!isOrgColumnMissing(err)) throw err;
    return (await pool.query(sql('', ''), params)).rowCount ?? 0;
  }
}

/**
 * Idempotent anomaly scan (ai-therapist-98 §5.4). Every insert is
 * ON CONFLICT (auto_key) DO NOTHING, so re-scanning adds nothing. Returns the
 * number of NEW deviation rows created this pass.
 *
 * The study organisation only (harness audit row 12): the rows are filed with
 * it and reach its IRB packet, so nothing is read from another organisation's
 * sessions, participants or consents.
 */
async function scanForDeviationsUnbounded(): Promise<{ inserted: number }> {
  const protocol = await getStudyProtocol();
  const start = protocol.study_start;
  const end = protocol.study_end;
  let inserted = 0;

  // 1a. config drift — >1 distinct in-window value for ai_model/modality/theme.
  inserted += await insertStudyDeviations(
    (orgColumn, orgValue) => `WITH cfg AS (
       SELECT sc.ai_model, sc.modality, sc.theme
         FROM session_configurations sc JOIN therapy_sessions ts ON ts.session_id = sc.session_id
        WHERE ts.is_demo IS NOT TRUE AND ${WINDOW} AND ${inStudyOrg('ts.user_id')}
     ),
     vals AS (
       SELECT 'ai_model' AS dim, ai_model AS val FROM cfg WHERE ai_model IS NOT NULL
       UNION ALL SELECT 'modality', modality FROM cfg WHERE modality IS NOT NULL
       UNION ALL SELECT 'theme', theme FROM cfg WHERE theme IS NOT NULL
     ),
     dim_distinct AS (SELECT dim, COUNT(DISTINCT val) AS dn FROM vals GROUP BY dim),
     distinct_vals AS (SELECT DISTINCT dim, val FROM vals)
     INSERT INTO protocol_deviations (source, category, severity, description, details, auto_key, created_by${orgColumn})
     SELECT 'auto', 'config_change_mid_study', 'minor',
            'Multiple distinct ' || dv.dim || ' values used in-study; flagged value: ' || dv.val,
            jsonb_build_object('dimension', dv.dim, 'value', dv.val),
            'cfg:' || dv.dim || ':' || dv.val, 'system'${orgValue}
       FROM distinct_vals dv JOIN dim_distinct dd ON dd.dim = dv.dim
      WHERE dd.dn > 1
     ON CONFLICT (auto_key) DO NOTHING`,
    [start, end],
  );

  // 1b. system_config row touched within the study window (only meaningful when
  // a window is set, else "mid-study" is undefined).
  if (start) {
    inserted += await insertStudyDeviations(
      (
        orgColumn,
        orgValue,
      ) => `INSERT INTO protocol_deviations (source, category, severity, description, details, auto_key, created_by${orgColumn})
       SELECT 'auto', 'config_change_mid_study', 'major',
              'system_config "' || config_key || '" changed during the study window',
              jsonb_build_object('config_key', config_key, 'updated_at', updated_at, 'updated_by', updated_by),
              'cfgrow:' || config_key || ':' || to_char(updated_at, 'YYYYMMDDHH24MISS'), 'system'${orgValue}
         FROM system_config
        WHERE config_key IN ('ai_model', 'system_prompts', 'session_limits', 'features')
          AND updated_at IS NOT NULL
          AND updated_at >= $1::timestamptz
          AND ($2::timestamptz IS NULL OR updated_at <= $2)
       ON CONFLICT (auto_key) DO NOTHING`,
      [start, end],
    );
  }

  // 2. arm imbalance — imbalance > threshold and (t+f) >= 10; one flag/week.
  inserted += await insertStudyDeviations(
    (orgColumn, orgValue) => `WITH arms AS (
       SELECT COUNT(*) FILTER (WHERE sc.proactive_offering IS TRUE) AS t,
              COUNT(*) FILTER (WHERE sc.proactive_offering IS FALSE) AS f
         FROM session_configurations sc JOIN therapy_sessions ts ON ts.session_id = sc.session_id
        WHERE ts.is_demo IS NOT TRUE AND ${WINDOW} AND ${inStudyOrg('ts.user_id')}
     )
     INSERT INTO protocol_deviations (source, category, severity, description, details, auto_key, created_by${orgColumn})
     SELECT 'auto', 'arm_imbalance', 'major',
            'proactive_offering arm imbalance ' || round(abs(t - f)::numeric / NULLIF(t + f, 0), 3)
              || ' exceeds threshold ' || $3::text || ' (true=' || t || ', false=' || f || ')',
            jsonb_build_object('arm_true', t, 'arm_false', f,
                               'imbalance', round(abs(t - f)::numeric / NULLIF(t + f, 0), 4)),
            'arm:' || to_char(now(), 'IYYY-IW'), 'system'${orgValue}
       FROM arms
      WHERE (t + f) >= 10 AND abs(t - f)::numeric / NULLIF(t + f, 0) > $3
     ON CONFLICT (auto_key) DO NOTHING`,
    [start, end, protocol.arm_imbalance_threshold],
  );

  // 3. session-count overrun — participant with > expected+2 in-window sessions.
  inserted += await insertStudyDeviations(
    (
      orgColumn,
      orgValue,
    ) => `INSERT INTO protocol_deviations (source, category, severity, description, details, auto_key, created_by${orgColumn})
     SELECT 'auto', 'session_limit_exceeded', 'minor',
            'Participant ' || g.user_id || ' has ' || g.n || ' in-study sessions (expected ' || $3 || ', +2 tolerance)',
            jsonb_build_object('user_id', g.user_id, 'n_sessions', g.n),
            'overuse:' || g.user_id || ':' || g.n, 'system'${orgValue}
       FROM (
         SELECT ts.user_id, COUNT(*) AS n
           FROM therapy_sessions ts
          WHERE ts.is_demo IS NOT TRUE AND ts.user_id IS NOT NULL AND ${WINDOW}
            AND ${inStudyOrg('ts.user_id')}
          GROUP BY ts.user_id
       ) g
      WHERE g.n > $3 + 2
     ON CONFLICT (auto_key) DO NOTHING`,
    [start, end, protocol.expected_sessions_per_participant],
  );

  // 4. consent-version change — >1 distinct consent_version among in-window consents.
  inserted += await insertStudyDeviations(
    (orgColumn, orgValue) => `WITH cv AS (
       SELECT DISTINCT pc.consent_version
         FROM participant_consents pc
        WHERE ($1::timestamptz IS NULL OR pc.accepted_at >= $1)
          AND ($2::timestamptz IS NULL OR pc.accepted_at <= $2)
          AND ${inStudyOrg(CONSENT_USER)}
     ),
     cnt AS (SELECT COUNT(*) AS c FROM cv)
     INSERT INTO protocol_deviations (source, category, severity, description, details, auto_key, created_by${orgColumn})
     SELECT 'auto', 'consent_version_change', 'major',
            'More than one consent version accepted in-study; version: ' || cv.consent_version,
            jsonb_build_object('consent_version', cv.consent_version), 'consent:' || cv.consent_version, 'system'${orgValue}
       FROM cv CROSS JOIN cnt
      WHERE cnt.c > 1
     ON CONFLICT (auto_key) DO NOTHING`,
    [start, end],
  );

  return { inserted };
}

// Bulk work: these run under the long statement limit instead of the pool's
// default (config/dbLongQueries.ts, ai-therapist-366).
export const scanForDeviations: typeof scanForDeviationsUnbounded = (...args) =>
  withLongQueries('deviation_scan', () => scanForDeviationsUnbounded(...args));
