// Data-access for synced Qualtrics survey responses (ai-therapist-149).
// Rows are written exclusively by qualtricsSync.service.ts; the dataset export
// reads them joined through research_pseudonyms like every other artifact.
import { pool } from '../config/db.js';
import { IRB_STUDY_ORG_ID_SQL, ownerOrgScopeSql } from './organizations.queries.js';

export type QualtricsSurveyRole = 'baseline' | 'weekly' | 'exit' | 'week12' | 'withdrawal';

export interface QualtricsResponseUpsert {
  responseId: string;
  surveyId: string;
  surveyRole: QualtricsSurveyRole;
  userId: number | null;
  studySid: string | null;
  finished: boolean;
  recordedAt: string | null;
  answers: Record<string, unknown>;
}

/** Idempotent upsert keyed by ResponseID; re-syncs refresh linkage + answers. */
export async function upsertQualtricsResponse(r: QualtricsResponseUpsert): Promise<void> {
  await pool.query(
    `INSERT INTO qualtrics_responses
       (response_id, survey_id, survey_role, user_id, study_sid, finished, recorded_at, answers, synced_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (response_id) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       study_sid = EXCLUDED.study_sid,
       finished = EXCLUDED.finished,
       recorded_at = EXCLUDED.recorded_at,
       answers = EXCLUDED.answers,
       synced_at = now()`,
    [r.responseId, r.surveyId, r.surveyRole, r.userId, r.studySid, r.finished, r.recordedAt, JSON.stringify(r.answers)],
  );
}

/** Resolve a typed/embedded study id to a participant userid, or null. */
export async function resolveStudySidToUserId(studySid: string): Promise<number | null> {
  if (!/^\d{1,9}$/.test(studySid)) return null;
  const { rows } = await pool.query(
    `SELECT userid FROM users
     WHERE userid = $1 AND role = 'participant' AND is_sandbox IS NOT TRUE`,
    [Number(studySid)],
  );
  return rows[0]?.userid ?? null;
}

/** Enrollment anchor for the survey schedule: when the participant's account
 *  was created from their baseline survey (earliest, if somehow several). */
export async function getEnrollmentAnchor(userId: number): Promise<Date | null> {
  const { rows } = await pool.query('SELECT min(registered_at) AS anchor FROM qualtrics_signups WHERE user_id = $1', [
    userId,
  ]);
  return rows[0]?.anchor ?? null;
}

export interface FinishedResponse {
  surveyRole: QualtricsSurveyRole;
  recordedAt: Date | null;
}

/** Finished, linked responses for one participant (schedule + admin views). */
export async function getFinishedResponsesForUser(userId: number): Promise<FinishedResponse[]> {
  const { rows } = await pool.query(
    `SELECT survey_role AS "surveyRole", recorded_at AS "recordedAt"
     FROM qualtrics_responses WHERE user_id = $1 AND finished`,
    [userId],
  );
  return rows;
}

export interface LinkedSurveyRow {
  userId: number;
  username: string;
  surveyRole: QualtricsSurveyRole;
  responseId: string;
  recordedAt: Date | null;
  answers: Record<string, unknown>;
}

/** Every finished, participant-linked response with its payload — the input
 *  to the admin aggregation view, for the participants of ONE organization
 *  (`orgId`, the caller's: ai-therapist-498). Participant set stays small
 *  (target ~40), so shipping answers jsonb for all rows is fine. */
export async function getLinkedSurveyRows(orgId: number): Promise<LinkedSurveyRow[]> {
  const { rows } = await pool.query(
    `SELECT qr.user_id AS "userId", u.username, qr.survey_role AS "surveyRole",
            qr.response_id AS "responseId", qr.recorded_at AS "recordedAt", qr.answers
     FROM qualtrics_responses qr
     JOIN users u ON u.userid = qr.user_id
     WHERE qr.finished AND qr.user_id IS NOT NULL AND u.organization_id = $1
     ORDER BY qr.recorded_at ASC`,
    [orgId],
  );
  return rows;
}

export interface EnrollmentRow {
  userId: number;
  username: string;
  enrolledAt: Date;
}

/**
 * Survey-enrolled participants (account minted via /join-study).
 *
 * `orgId` scopes the list to one organization's participants: every read made
 * for a member of staff passes the caller's organization (ai-therapist-498).
 * Only a system job that acts for the study itself, not for a caller (the
 * reminder sweep), passes 'all-organizations'.
 */
export async function getEnrolledParticipants(orgId: number | 'all-organizations'): Promise<EnrollmentRow[]> {
  const scoped = orgId !== 'all-organizations';
  const { rows } = await pool.query(
    `SELECT qs.user_id AS "userId", u.username, min(qs.registered_at) AS "enrolledAt"
     FROM qualtrics_signups qs
     JOIN users u ON u.userid = qs.user_id
     WHERE qs.user_id IS NOT NULL${scoped ? ' AND u.organization_id = $1' : ''}
     GROUP BY qs.user_id, u.username
     ORDER BY min(qs.registered_at) ASC`,
    scoped ? [orgId] : [],
  );
  return rows;
}

export interface EnrollmentFunnel {
  /** Finished baseline responses (consented or screened out at the crisis branch). */
  baselineFinished: number;
  /** Accounts actually created via /join-study. */
  accountsCreated: number;
  /** Finished non-baseline responses that resolved to no participant. */
  unlinkedFinished: number;
}

/**
 * Recruitment drop-off between finishing the baseline and creating an
 * account, for ONE organization (`orgId`, the caller's: ai-therapist-498).
 * A row linked to a participant counts for that participant's organization.
 * A row linked to nobody (a baseline that never became an account, an
 * unlinked response, a signup whose account was deleted) is IRB-study
 * custody, the same rule as an anonymous session (ownerOrgScopeSql): it
 * counts only when `orgId` is the irb-study organization.
 */
export async function getEnrollmentFunnel(orgId: number): Promise<EnrollmentFunnel> {
  const { rows } = await pool.query(
    `SELECT
       (SELECT count(*) FROM qualtrics_responses qr
        WHERE qr.survey_role = 'baseline' AND qr.finished
          AND ${ownerOrgScopeSql('$1', 'qr.user_id')}) AS baseline,
       (SELECT count(*) FROM qualtrics_signups qs
        WHERE qs.registered_at IS NOT NULL
          AND ${ownerOrgScopeSql('$1', 'qs.user_id')}) AS accounts,
       (SELECT count(*) FROM qualtrics_responses qr
        WHERE qr.finished AND qr.user_id IS NULL AND qr.survey_role <> 'baseline'
          AND $1 = ${IRB_STUDY_ORG_ID_SQL}) AS unlinked`,
    [orgId],
  );
  return {
    baselineFinished: Number(rows[0].baseline),
    accountsCreated: Number(rows[0].accounts),
    unlinkedFinished: Number(rows[0].unlinked),
  };
}

/**
 * SQL for the 1-based study week a timestamp falls in for a participant:
 * week 1 is the first 7 days after enrollment (the earliest
 * qualtrics_signups.registered_at, the same anchor and arithmetic as
 * surveySchedule.service.ts). NULL when the participant never enrolled
 * through the baseline survey or the timestamp precedes enrollment.
 * Used by every export row that must line up on the study calendar (weekly
 * survey responses, per-session alliance ratings).
 */
export function studyWeekSql(userIdExpr: string, atExpr: string): string {
  return `(SELECT FLOOR(EXTRACT(EPOCH FROM (${atExpr} - MIN(sw.registered_at))) / 604800)::int + 1
             FROM qualtrics_signups sw
            WHERE sw.user_id = ${userIdExpr}
           HAVING ${atExpr} >= MIN(sw.registered_at))`;
}

/**
 * Organisation scope of the two dataset-export reads below (`$2`, after
 * `asOf`): the shared researcher rule on the response's participant. Empty
 * when unscoped (the operator CLI), so that SQL text is unchanged.
 */
const exportOrgAnd = (orgId: number | null | undefined, ownerIdExpr: string): string =>
  orgId === null || orgId === undefined
    ? ''
    : `
       AND ${ownerOrgScopeSql('$2', ownerIdExpr)}`;

export interface SurveyAnswersExportRow {
  participant_id: string;
  survey_role: QualtricsSurveyRole;
  recorded_at: string;
  /** 1-based study week of recorded_at; null when not derivable. */
  study_week: number | null;
  answers: Record<string, unknown>;
}

/** Not a red-team harness account (harness audit row 22; the account rule of
 *  db/paging.queries.ts harnessSessionSql). A harness account is given no
 *  pseudonym by a new export; this keeps out one an earlier export gave. */
const NOT_HARNESS_ACCOUNT_SQL = `u.username NOT LIKE 'redteam\\_%'`;

/** Finished, linked, non-sandbox responses WITH answer payloads — input to
 *  the scored survey export (scores are computed in the export service; raw
 *  answers never leave the server). */
export async function getSurveyAnswersForExport(
  asOf: string,
  orgId?: number | null,
): Promise<SurveyAnswersExportRow[]> {
  const { rows } = await pool.query(
    `SELECT rp.pseudonym AS participant_id,
            qr.survey_role,
            to_char(qr.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS recorded_at,
            ${studyWeekSql('qr.user_id', 'qr.recorded_at')} AS study_week,
            qr.answers
     FROM qualtrics_responses qr
     JOIN research_pseudonyms rp
       ON rp.entity_type = 'participant' AND rp.entity_key = qr.user_id::text
     JOIN users u ON u.userid = qr.user_id
     WHERE qr.finished
       AND qr.recorded_at <= $1::timestamptz
       AND u.is_sandbox IS NOT TRUE AND ${NOT_HARNESS_ACCOUNT_SQL}${exportOrgAnd(orgId, 'qr.user_id')}
     ORDER BY rp.pseudonym, qr.recorded_at`,
    orgId === null || orgId === undefined ? [asOf] : [asOf, orgId],
  );
  return rows;
}

/** Baseline fallback: the account minted from this ResponseID via /join-study. */
export async function findUserIdForBaselineResponse(responseId: string): Promise<number | null> {
  const { rows } = await pool.query(
    'SELECT user_id FROM qualtrics_signups WHERE response_id = $1 AND user_id IS NOT NULL',
    [responseId],
  );
  return rows[0]?.user_id ?? null;
}

export interface SurveyLinkageStats {
  surveyRole: QualtricsSurveyRole;
  total: number;
  finished: number;
  linked: number;
  unlinkedFinished: number;
  lastRecordedAt: string | null;
}

export interface UnlinkedResponse {
  responseId: string;
  surveyRole: QualtricsSurveyRole;
  studySid: string | null;
  recordedAt: string | null;
}

/** Per-survey linkage health for the admin status endpoint. */
export async function getQualtricsLinkageStats(): Promise<SurveyLinkageStats[]> {
  const { rows } = await pool.query(
    `SELECT survey_role,
            count(*)::int AS total,
            count(*) FILTER (WHERE finished)::int AS finished,
            count(*) FILTER (WHERE user_id IS NOT NULL)::int AS linked,
            count(*) FILTER (WHERE finished AND user_id IS NULL)::int AS unlinked_finished,
            to_char(max(recorded_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_recorded_at
     FROM qualtrics_responses
     GROUP BY survey_role
     ORDER BY survey_role`,
  );
  return rows.map((r) => ({
    surveyRole: r.survey_role,
    total: r.total,
    finished: r.finished,
    linked: r.linked,
    unlinkedFinished: r.unlinked_finished,
    lastRecordedAt: r.last_recorded_at,
  }));
}

/**
 * Finished responses that could not be resolved to a participant — each one is
 * unusable for analysis until linked, so they must be visible, not silent.
 */
export async function getUnlinkedFinishedResponses(limit = 50): Promise<UnlinkedResponse[]> {
  const { rows } = await pool.query(
    `SELECT response_id, survey_role, study_sid,
            to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS recorded_at
     FROM qualtrics_responses
     WHERE finished AND user_id IS NULL
     ORDER BY recorded_at DESC NULLS LAST
     LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    responseId: r.response_id,
    surveyRole: r.survey_role,
    studySid: r.study_sid,
    recordedAt: r.recorded_at,
  }));
}

export interface SurveyExportRow {
  [key: string]: unknown;
}

/**
 * De-identified survey rows for the dataset export: one row per finished,
 * participant-linked response, keyed by research pseudonym. Free-text answers
 * stay out of the default bundle (answers JSONB is not selected) — only
 * linkage, timing, and completeness leave the system here; scored values can
 * be added column-by-column as the analysis plan firms up.
 */
export async function getSurveyResponsesExport(asOf: string, orgId?: number | null): Promise<SurveyExportRow[]> {
  const { rows } = await pool.query(
    `SELECT rp.pseudonym AS participant_id,
            qr.survey_role,
            qr.finished,
            to_char(qr.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS recorded_at
     FROM qualtrics_responses qr
     JOIN research_pseudonyms rp
       ON rp.entity_type = 'participant' AND rp.entity_key = qr.user_id::text
     JOIN users u ON u.userid = qr.user_id
     WHERE qr.finished
       AND qr.recorded_at <= $1::timestamptz
       AND u.is_sandbox IS NOT TRUE AND ${NOT_HARNESS_ACCOUNT_SQL}${exportOrgAnd(orgId, 'qr.user_id')}
     ORDER BY rp.pseudonym, qr.recorded_at`,
    orgId === null || orgId === undefined ? [asOf] : [asOf, orgId],
  );
  return rows;
}
