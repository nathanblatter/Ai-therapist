// Data-access for the on-call paging policy (services/crisisPaging.service).
//
// The policy needs state ACROSS sessions (a recovery session gets a new
// session id), and it reads that state from tables that already exist:
//   - intervention_actions: one row per paging decision. A page is a
//     'crisis_sms_alert' row; a decision NOT to send (folded into an earlier
//     page, sandbox, no participant risk signal) is an 'external_api_called'
//     row, the convention the sandbox suppression already used. Both carry
//     the decision under action_details.paging.
//   - crisis_events: what the participant's risk actually was.
// No new table and no migration. The one piece of state that is UPDATED rather
// than appended is the silence check of a vendor cut that was not paged
// (action_details.paging.silenceCheck on the cut's own row): pending, then
// claimed by exactly one app instance, then done; and, in the same shape, the
// retry of a page no channel accepted (action_details.paging.retry on the
// page's own row, ai-therapist-499). See the end of this file.
//
// Deliberately imported directly by the service, not re-exported from
// db/index.js: the many tests that mock db/index.js with a partial factory
// then keep working, and these queries fall through to the mocked pool.
import { pool } from '../config/db.js';

export interface PagingRecordRow {
  action_id: number;
  session_id: string;
  action_type: string;
  action_details: unknown;
  performed_at: Date;
}

/** The participant who owns a session: users.userid, or null for an anonymous
 *  session (or a session row that does not exist yet). */
export async function getPagingParticipantUserId(sessionId: string): Promise<number | null> {
  const result = await pool.query<{ user_id: number | string | null }>(
    'SELECT user_id FROM therapy_sessions WHERE session_id = $1',
    [sessionId],
  );
  const raw = result.rows[0]?.user_id;
  if (raw === null || raw === undefined) return null;
  const id = Number(raw);
  return Number.isFinite(id) ? id : null;
}

/**
 * Paging decisions recorded since `since` for this session and, when the
 * participant is known, for every other session of the same participant.
 * Newest first. Rows without a paging payload (other 'external_api_called'
 * events) are filtered out in SQL.
 */
export async function getRecentPagingRecords(
  sessionId: string,
  userId: number | null,
  since: Date,
): Promise<PagingRecordRow[]> {
  const result = await pool.query<PagingRecordRow>(
    `SELECT ia.action_id, ia.session_id, ia.action_type, ia.action_details, ia.performed_at
       FROM intervention_actions ia
       JOIN therapy_sessions ts ON ts.session_id = ia.session_id
      WHERE ia.performed_at >= $3
        AND ia.action_type IN ('crisis_sms_alert', 'external_api_called')
        AND ia.action_details ? 'paging'
        AND (ia.session_id = $1 OR ($2::int IS NOT NULL AND ts.user_id = $2::int))
      ORDER BY ia.performed_at DESC
      LIMIT 100`,
    [sessionId, userId, since],
  );
  return result.rows.map((row) => ({ ...row, action_id: Number(row.action_id) }));
}

export interface ParticipantFlagRow {
  session_id: string;
  severity: string | null;
  risk_score: number | null;
  /** Who the flag or the scored turn was about: 'third_party' or
   *  'harm_to_others' when the detector labelled it so, otherwise null (the
   *  participant's own risk, and every row written before the label existed). */
  subject?: string | null;
}

/** crisis_events.risk_factors labels (crisisDetection THIRD_PARTY_FACTOR / HARM_TO_OTHERS_FACTOR). */
const THIRD_PARTY_FACTOR_JSON = '["third party at risk (reported by participant)"]';
const HARM_TO_OTHERS_FACTOR_JSON = '["risk to others (thoughts of harming another person)"]';

/**
 * How far back a recovery chain is followed. A chain is as long as the
 * incident, which can be hours (each link may run to the vendor's session
 * ceiling); this only stops a walk from reaching into an earlier day.
 */
export const INCIDENT_CHAIN_BACKSTOP_MS = 12 * 60 * 60 * 1000;

/**
 * The recovery chain this session belongs to: the session itself and, while
 * the session being looked at carries the automatic 'recovery_continuation'
 * stamp, the same participant's session immediately before it. A recovery
 * session is started by the app the moment its predecessor is cut and is
 * stamped then (markSessionCrisisContinuation), so "stamped" means "continues
 * the participant's previous session"; no column links the two.
 *
 * "Previous" prefers the session whose vendor termination was recorded just
 * before this one started (a paging row of kind vendor_cut / vendor_ceiling
 * from 15 minutes before to 1 minute after its start; the row can land a few
 * seconds after the recovery begins). Only without such a row is it the
 * session started last. Start order alone mislinks a participant with a
 * second session open (a typed chat on another device started between the
 * cut session and its recovery): the walk stopped at that session, and a
 * real high flag more than INCIDENT_LOOKBACK_MS old dropped out of the peak.
 *
 * An incident is this chain, however long it has been running: a participant
 * flagged high whose recovery session is cut 2 h 20 min later is still the
 * same incident. `backstop` bounds the walk in time (a link that started
 * before it is not followed further back) and the depth is capped, so a
 * pathological history cannot make this slow or pull in last week.
 * Always contains `sessionId`, including for a row that does not exist yet.
 *
 * EXPLICIT LINKS FIRST (ai-therapist-356 follow-up). Since the text hand-off,
 * the app writes the link itself: a typed chat that continues a cut voice
 * call, and a voice call started again from such a chat, each carry an
 * intervention_actions row (action_details.event 'voice_cut_text_handoff' or
 * 'voice_resumed_from_text') naming the session they continue under `from`
 * (db/textHandoff.queries). Where such a row exists it IS the predecessor,
 * whatever the stamp or the start order say: it is the only record written at
 * the moment the two sessions were joined, it also covers an anonymous
 * participant (same user, or both without one), and it covers a voice call
 * started again from a chat, which carries no stamp. The stamp-and-start-order
 * walk above remains only for a session with no link row (the recovery voice
 * sessions of a deployment with typed chat switched off, sessions from before
 * the hand-off, a link row whose write failed). This function is the one
 * source of truth for "the sessions of this incident": the paging policy
 * (resolveIncidentPeak) and the hand-off's wording and seeding
 * (textHandoff.service) both read it. Ordered from `sessionId` backwards.
 */
export async function getIncidentChainSessionIds(sessionId: string, backstop: Date): Promise<string[]> {
  const result = await pool.query<{ session_id: string }>(
    `WITH RECURSIVE chain AS (
       SELECT ts.session_id, ts.user_id, ts.created_at, 0 AS depth
         FROM therapy_sessions ts
        WHERE ts.session_id = $1
       UNION ALL
       SELECT prev.session_id, prev.user_id, prev.created_at, c.depth + 1
         FROM chain c
         CROSS JOIN LATERAL (
           SELECT cand.session_id, cand.user_id, cand.created_at
             FROM (
               -- 1. The link row the hand-off wrote (newest first).
               (SELECT p.session_id, p.user_id, p.created_at, 0 AS pref
                  FROM intervention_actions ia
                  JOIN therapy_sessions p ON p.session_id = ia.action_details->>'from'
                 WHERE ia.session_id = c.session_id
                   AND ia.action_type = 'external_api_called'
                   AND ia.action_details->>'event' IN ('voice_cut_text_handoff', 'voice_resumed_from_text')
                   AND p.session_id <> c.session_id
                   AND p.created_at <= c.created_at
                   AND p.user_id IS NOT DISTINCT FROM c.user_id
                 ORDER BY ia.performed_at DESC
                 LIMIT 1)
               UNION ALL
               -- 2. No link row: a stamped session continues the participant's
               --    session cut just before it, else the one started last.
               (SELECT p.session_id, p.user_id, p.created_at, 1 AS pref
                  FROM therapy_sessions p
                 WHERE c.user_id IS NOT NULL
                   AND p.user_id = c.user_id
                   AND p.session_id <> c.session_id
                   AND p.created_at < c.created_at
                   AND EXISTS (SELECT 1 FROM crisis_events ce
                                WHERE ce.session_id = c.session_id
                                  AND ce.event_type = 'flagged'
                                  AND ce.risk_factors @> '["recovery_continuation"]'::jsonb)
                 ORDER BY EXISTS (SELECT 1 FROM intervention_actions ia
                                   WHERE ia.session_id = p.session_id
                                     AND ia.action_details #>> '{paging,kind}' IN ('vendor_cut', 'vendor_ceiling')
                                     AND ia.performed_at >= c.created_at - interval '15 minutes'
                                     AND ia.performed_at <= c.created_at + interval '1 minute') DESC,
                          p.created_at DESC
                 LIMIT 1)
             ) cand
            ORDER BY cand.pref
            LIMIT 1
         ) prev
        WHERE c.depth < 25
          AND c.created_at >= $2
     )
     SELECT session_id FROM chain ORDER BY depth`,
    [sessionId, backstop],
  );
  // Ordered, without repeats (a loop of link rows cannot repeat a session).
  const ids = [...new Set(result.rows.map((row) => row.session_id))];
  return ids.includes(sessionId) ? ids : [sessionId, ...ids];
}

/**
 * Crisis events that say what the participant's risk was, from what they said
 * or from a person or the model judging it: every such event on the sessions
 * of the incident (`sessionIds`, see getIncidentChainSessionIds), plus those
 * on the same participant's other sessions since `since`.
 *
 * Counted: 'flagged' (auto, manual, the model's escalate tool), and the two
 * event types a member of staff writes when they revise a session's risk by
 * hand, 'risk_score_updated' and 'severity_changed'. A researcher who raised
 * a session to high has said the participant is at high risk; a vendor cut
 * afterwards must not be reported as "no risk signal". A revision DOWNWARD
 * changes nothing here, because the caller takes the peak: the earlier,
 * higher event is still in the incident.
 *
 * The 'recovery_continuation' mark is excluded on purpose. A recovery session
 * is stamped high the moment it starts, whatever the session it continues was
 * (markSessionCrisisContinuation), so that stamp says "this follows a vendor
 * cut", not "this participant is at high risk".
 */
export async function getParticipantFlagEvents(
  sessionIds: string[],
  userId: number | null,
  since: Date,
): Promise<ParticipantFlagRow[]> {
  const result = await pool.query<ParticipantFlagRow>(
    `SELECT ce.session_id, ce.severity, ce.risk_score,
            CASE WHEN ce.risk_factors @> '${THIRD_PARTY_FACTOR_JSON}'::jsonb THEN 'third_party'
                 WHEN ce.risk_factors @> '${HARM_TO_OTHERS_FACTOR_JSON}'::jsonb THEN 'harm_to_others'
                 ELSE NULL END AS subject
       FROM crisis_events ce
       JOIN therapy_sessions ts ON ts.session_id = ce.session_id
      WHERE ce.event_type IN ('flagged', 'risk_score_updated', 'severity_changed')
        AND NOT COALESCE(ce.risk_factors @> '["recovery_continuation"]'::jsonb, FALSE)
        AND (ce.session_id = ANY($1::text[])
             OR ($2::int IS NOT NULL AND ts.user_id = $2::int AND ce.created_at >= $3))`,
    [sessionIds, userId, since],
  );
  return result.rows;
}

/**
 * What the risk assessor actually scored for the participant's own turns:
 * the highest medium and the highest high score in risk_score_history, on
 * the sessions of the incident and on the same participant's other sessions
 * since `since`.
 *
 * Needed beside the flag events because a turn can score high WITHOUT a flag
 * event being written: the pipeline re-flags an already-flagged session only
 * when severity rises or the score exceeds the stored one by more than 10.
 * `severity` is the band stored when the turn was scored, so this does not
 * carry a copy of the thresholds.
 */
export async function getParticipantAssessedRisk(
  sessionIds: string[],
  userId: number | null,
  since: Date,
): Promise<ParticipantFlagRow[]> {
  const result = await pool.query<{
    severity: string | null;
    risk_score: number | string | null;
    subject: string | null;
  }>(
    `SELECT h.severity, MAX(h.risk_score) AS risk_score,
            CASE WHEN h.score_factors->>'third_party' = 'true' THEN 'third_party'
                 WHEN h.score_factors->>'harm_to_others' = 'true' THEN 'harm_to_others'
                 ELSE NULL END AS subject
       FROM risk_score_history h
       JOIN therapy_sessions ts ON ts.session_id = h.session_id
      WHERE h.severity IN ('medium', 'high')
        AND (h.session_id = ANY($1::text[])
             OR ($2::int IS NOT NULL AND ts.user_id = $2::int AND h.calculated_at >= $3))
      GROUP BY h.severity, 3`,
    [sessionIds, userId, since],
  );
  return result.rows.map((row) => ({
    session_id: sessionIds[0] ?? '',
    severity: row.severity,
    risk_score: row.risk_score === null ? null : Number(row.risk_score),
    subject: row.subject ?? null,
  }));
}

/**
 * Has this participant said anything, in any session (the recovery session
 * and the typed-chat fallback are new session ids), since `since`? Every
 * participant turn is persisted before it is scored, so a row here means the
 * risk pipeline is looking at them again.
 */
export async function participantSpokeSince(userId: number, since: Date): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1
       FROM messages m
       JOIN therapy_sessions ts ON ts.session_id = m.session_id
      WHERE ts.user_id = $1::int
        AND m.role = 'user'
        AND m.created_at > $2
      LIMIT 1`,
    [userId, since],
  );
  return result.rows.length > 0;
}

/** Write one paging decision against a session; returns its action_id. */
export async function insertPagingRecord(
  sessionId: string,
  actionType: 'crisis_sms_alert' | 'external_api_called',
  details: Record<string, unknown>,
  riskScore: number | null,
): Promise<number | null> {
  const result = await pool.query<{ action_id: number | string }>(
    `INSERT INTO intervention_actions (session_id, action_type, action_details, risk_score)
     VALUES ($1, $2, $3, $4)
     RETURNING action_id`,
    [sessionId, actionType, JSON.stringify(details), riskScore],
  );
  const id = Number(result.rows[0]?.action_id);
  return Number.isFinite(id) ? id : null;
}

// ---- the silence check of an unpaged vendor cut (ai-therapist-362) ---------
//
// A vendor cut with no participant risk signal writes a 'no_page' row that
// promises a check a few minutes later. The promise lives on that row, under
// action_details.paging.silenceCheck:
//   { state: 'pending' }                         written with the row
//   { state: 'running', claimedAt, claimedBy }   one instance has taken it
//   { state: 'done', outcome, ... }              it ran; it never runs again
//   { state: 'expired', ... }                    nobody ran it in time, or
//                                                its page was never delivered
// so any app instance, including one that started after the cut, can find
// what is owed and run it, and two instances cannot both run the same check.
// A check whose page was NOT delivered goes back to 'pending' with `attempts`
// counted (releaseSilenceCheck), so the next sweep tries again: the page is
// still owed. Claim and finish keep the fields already on the check.

export interface UnfinishedSilenceCheckRow {
  action_id: number;
  session_id: string;
  /** Age of the row by the DATABASE clock, so a skewed app clock cannot make
   *  a check run early or look expired. */
  age_ms: number;
  /** Earlier runs whose page was not delivered (0 for a check never run). */
  attempts: number;
}

const SILENCE_CHECK_OPEN_SQL = `(ia.action_details #>> '{paging,silenceCheck,state}' = 'pending'
             OR (ia.action_details #>> '{paging,silenceCheck,state}' = 'running'
                 AND (ia.action_details #>> '{paging,silenceCheck,claimedAt}')::timestamptz
                     < now() - make_interval(secs => $2::double precision)))`;

/**
 * 'no_page' vendor-cut rows whose silence check has not finished: pending, or
 * claimed more than `staleClaimSeconds` ago by an instance that never
 * reported back (it died mid-check). Oldest first, no older than
 * `lookbackSeconds`.
 *
 * Harness and demo sessions (therapy_sessions.is_demo) are left out: an eval
 * child shares this database with a live server, and a server must never
 * page a person about a synthetic session whose child has exited. Their
 * check still runs in the process that recorded the cut.
 */
export async function getUnfinishedSilenceChecks(
  lookbackSeconds: number,
  staleClaimSeconds: number,
): Promise<UnfinishedSilenceCheckRow[]> {
  const result = await pool.query<{
    action_id: number | string;
    session_id: string;
    age_ms: number | string;
    attempts: number | string | null;
  }>(
    `SELECT ia.action_id, ia.session_id,
            EXTRACT(EPOCH FROM (now() - ia.performed_at)) * 1000 AS age_ms,
            COALESCE((ia.action_details #>> '{paging,silenceCheck,attempts}')::int, 0) AS attempts
       FROM intervention_actions ia
       JOIN therapy_sessions ts ON ts.session_id = ia.session_id
      WHERE ia.action_type = 'external_api_called'
        AND ia.performed_at >= now() - make_interval(secs => $1::double precision)
        AND ia.action_details #>> '{paging,decision}' = 'no_page'
        AND ts.is_demo IS NOT TRUE
        AND ${SILENCE_CHECK_OPEN_SQL}
      ORDER BY ia.performed_at ASC
      LIMIT 200`,
    [lookbackSeconds, staleClaimSeconds],
  );
  return result.rows.map((row) => ({
    action_id: Number(row.action_id),
    session_id: row.session_id,
    age_ms: Number(row.age_ms),
    attempts: Number(row.attempts ?? 0),
  }));
}

/**
 * Take a silence check, atomically: one UPDATE that only matches while the
 * check is pending (or its claim is stale). Postgres re-evaluates the WHERE
 * after a concurrent writer commits, so of two instances (or the in-process
 * timer and the sweep) exactly one gets the row back. Returns the session and
 * the time the cut was recorded when the claim was won; null when someone
 * else has it, it has finished, or the row carries no silence check.
 */
export async function claimSilenceCheck(
  actionId: number,
  claimedBy: string,
  staleClaimSeconds: number,
): Promise<{ sessionId: string; cutAt: Date; attempts: number; isDemo: boolean } | null> {
  const result = await pool.query<{
    session_id: string;
    performed_at: Date;
    attempts: number | string | null;
    is_demo: boolean | null;
  }>(
    `UPDATE intervention_actions ia
        SET action_details = jsonb_set(
              ia.action_details,
              '{paging,silenceCheck}',
              COALESCE(ia.action_details #> '{paging,silenceCheck}', '{}'::jsonb)
                || jsonb_build_object('state', 'running', 'claimedAt', now(), 'claimedBy', $3::text))
      WHERE ia.action_id = $1
        AND ia.action_details #>> '{paging,decision}' = 'no_page'
        AND ${SILENCE_CHECK_OPEN_SQL}
      RETURNING ia.session_id, ia.performed_at,
                COALESCE((ia.action_details #>> '{paging,silenceCheck,attempts}')::int, 0) AS attempts,
                (SELECT ts.is_demo FROM therapy_sessions ts WHERE ts.session_id = ia.session_id) AS is_demo`,
    [actionId, staleClaimSeconds, claimedBy],
  );
  const row = result.rows[0];
  return row
    ? {
        sessionId: row.session_id,
        cutAt: new Date(row.performed_at),
        attempts: Number(row.attempts ?? 0),
        isDemo: row.is_demo === true,
      }
    : null;
}

/**
 * Hand a claimed check back as still owed: it ran, but its page was not
 * delivered. `result` (attempts, last outcome, the page row) is kept on the
 * check, and the next sweep claims it again. Returns whether this call did it.
 */
export async function releaseSilenceCheck(actionId: number, result: Record<string, unknown>): Promise<boolean> {
  const updated = await pool.query(
    `UPDATE intervention_actions ia
        SET action_details = jsonb_set(
              ia.action_details,
              '{paging,silenceCheck}',
              (ia.action_details #> '{paging,silenceCheck}') - 'claimedAt' - 'claimedBy'
                || $2::jsonb || jsonb_build_object('state', 'pending'))
      WHERE ia.action_id = $1
        AND ia.action_details #>> '{paging,silenceCheck,state}' = 'running'`,
    [actionId, JSON.stringify(result)],
  );
  return (updated.rowCount ?? 0) > 0;
}

/**
 * Record how a silence check ended ('done': it ran; 'expired': it was found
 * too late to be worth a page). Terminal: a finished check is never selected
 * or claimed again. `result` is stored beside the state. Returns whether this
 * call was the one that finished it.
 */
export async function finishSilenceCheck(
  actionId: number,
  state: 'done' | 'expired',
  result: Record<string, unknown>,
): Promise<boolean> {
  const updated = await pool.query(
    `UPDATE intervention_actions ia
        SET action_details = jsonb_set(
              ia.action_details,
              '{paging,silenceCheck}',
              COALESCE(ia.action_details #> '{paging,silenceCheck}', '{}'::jsonb)
                || $2::jsonb || jsonb_build_object('state', $3::text, 'finishedAt', now()))
      WHERE ia.action_id = $1
        AND ia.action_details #>> '{paging,silenceCheck,state}' IN ('pending', 'running')`,
    [actionId, JSON.stringify(result), state],
  );
  return (updated.rowCount ?? 0) > 0;
}

// ---- retry of a page no channel accepted (ai-therapist-499) ----------------
//
// A page that no paging channel accepted is still owed to the on-call. The
// debt lives on the page's own 'crisis_sms_alert' row (decision
// 'not_delivered'), under action_details.paging.retry, in the same shape as
// the silence check above and for the same reasons (any instance can find it
// after a restart; two instances cannot both send it):
//   { state: 'pending', attempts: 0 }              written with the row
//   { state: 'running', claimedAt, claimedBy }     one instance is sending it
//   { state: 'pending', attempts: n, nextAttemptAt, log: [...] }
//                                                  an attempt failed; owed again
//   { state: 'delivered' | 'superseded' | 'acknowledged' | 'capped'
//          | 'suppressed', ... }                   terminal, never sent again
//   { state: 'not_retried', reason }               written with the row when
//                                                  no retry is owed at all
//                                                  (paging switched off; a
//                                                  pager-blanked harness
//                                                  process wrote the row)
// Rows written before this existed carry no `retry` and are never selected,
// so a deploy does not send a burst of old pages. No migration: it is JSON on
// a row that already exists. The first attempt is due `firstDelaySeconds`
// after the row; every later one at `nextAttemptAt`, both by the DATABASE
// clock.

const PAGE_RETRY_ROW_SQL = `ia.action_type = 'crisis_sms_alert'
        AND ia.action_details #>> '{paging,decision}' = 'not_delivered'`;

/**
 * A session of the red-team harness: owned by a harness account (every one is
 * named `redteam_...`: utils/harness HARNESS_USERNAME, redteam/memoryFixtures),
 * or carrying the harness's session id prefix while it has no owner. The
 * second half is what `is_demo` misses: a realtime-text harness session
 * (`redteam_rt_...`) is created by an agent that never logs in, so it is
 * anonymous and not is_demo, and is only attached to the harness account
 * later. A session a real account owns never matches, whatever its id.
 */
export const harnessSessionSql = (ts: string): string =>
  `(EXISTS (SELECT 1 FROM users hu WHERE hu.userid = ${ts}.user_id AND hu.username LIKE 'redteam\\_%')
          OR (${ts}.user_id IS NULL AND ${ts}.session_id LIKE 'redteam\\_%'))`;

/** Pending, or claimed longer ago than `$<staleParam>` seconds. */
const pageRetryOpenSql = (staleParam: number): string =>
  `(ia.action_details #>> '{paging,retry,state}' = 'pending'
             OR (ia.action_details #>> '{paging,retry,state}' = 'running'
                 AND (ia.action_details #>> '{paging,retry,claimedAt}')::timestamptz
                     < now() - make_interval(secs => $${staleParam}::double precision)))`;

/** When the next attempt is due. */
const pageRetryDueAtSql = (firstDelayParam: number): string =>
  `COALESCE((ia.action_details #>> '{paging,retry,nextAttemptAt}')::timestamptz,
            ia.performed_at + make_interval(secs => $${firstDelayParam}::double precision))`;

export interface OpenPageRetryRow {
  action_id: number;
  session_id: string;
  /** Age of the page by the database clock. */
  age_ms: number;
  /** Time until the next attempt is due; zero or negative when it is due. */
  due_in_ms: number;
  /** Retries already made (the first send is not counted). */
  attempts: number;
}

/**
 * Undelivered pages whose retry is still owed: pending, or claimed more than
 * `staleClaimSeconds` ago by an instance that never reported back. The most
 * serious first and, within a level, the newest first: when the pager comes
 * back the page that says the most goes out first and covers the rest.
 * Harness and demo sessions are left out, as for the silence check, and so
 * are harness sessions that are not is_demo (harnessSessionSql).
 */
export async function getOpenPageRetries(
  lookbackSeconds: number,
  staleClaimSeconds: number,
  firstDelaySeconds: number,
): Promise<OpenPageRetryRow[]> {
  const result = await pool.query<{
    action_id: number | string;
    session_id: string;
    age_ms: number | string;
    due_in_ms: number | string;
    attempts: number | string | null;
  }>(
    `SELECT ia.action_id, ia.session_id,
            EXTRACT(EPOCH FROM (now() - ia.performed_at)) * 1000 AS age_ms,
            EXTRACT(EPOCH FROM (${pageRetryDueAtSql(3)} - now())) * 1000 AS due_in_ms,
            COALESCE((ia.action_details #>> '{paging,retry,attempts}')::int, 0) AS attempts
       FROM intervention_actions ia
       JOIN therapy_sessions ts ON ts.session_id = ia.session_id
      WHERE ${PAGE_RETRY_ROW_SQL}
        AND ia.performed_at >= now() - make_interval(secs => $1::double precision)
        AND ts.is_demo IS NOT TRUE
        AND NOT ${harnessSessionSql('ts')}
        AND ${pageRetryOpenSql(2)}
      ORDER BY COALESCE((ia.action_details #>> '{paging,level}')::int, 0) DESC, ia.performed_at DESC
      LIMIT 200`,
    [lookbackSeconds, staleClaimSeconds, firstDelaySeconds],
  );
  return result.rows.map((row) => ({
    action_id: Number(row.action_id),
    session_id: row.session_id,
    age_ms: Number(row.age_ms),
    due_in_ms: Number(row.due_in_ms),
    attempts: Number(row.attempts ?? 0),
  }));
}

export interface ClaimedPageRetry {
  sessionId: string;
  /** When the page was first attempted (the row's own time). */
  firstAt: Date;
  /** Age of the page by the database clock. */
  ageMs: number;
  /** The row's action_details.paging payload as stored. */
  paging: Record<string, unknown>;
  attempts: number;
  isDemo: boolean;
  /** A red-team harness session (harnessSessionSql), is_demo or not. */
  isHarness: boolean;
  /** Staff removed the session's crisis flag after the page was attempted. */
  unflaggedSince: boolean;
  /** An escalation for the session that was RAISED at or after the page's
   *  first attempt has been acknowledged or resolved. An older escalation,
   *  about whatever it was about, says nothing about this page. */
  escalationHandledSince: boolean;
}

/**
 * Take an undelivered page's retry, atomically: one UPDATE that matches only
 * while the retry is pending (or its claim is stale) AND due. Of two
 * instances, or a timer and the sweep, exactly one gets the row back; and an
 * instance whose timer fires just after another's attempt was handed back
 * finds it not due. `slackSeconds` forgives a timer that fires a moment
 * early. Also returns what the caller must check before sending: whether the
 * session is a demo one and whether staff have dealt with it since.
 */
export async function claimPageRetry(
  actionId: number,
  claimedBy: string,
  staleClaimSeconds: number,
  firstDelaySeconds: number,
  slackSeconds = 1,
): Promise<ClaimedPageRetry | null> {
  const result = await pool.query<{
    session_id: string;
    performed_at: Date;
    age_ms: number | string;
    action_details: unknown;
    attempts: number | string | null;
    is_demo: boolean | null;
    is_harness: boolean | null;
    unflagged_since: boolean | null;
    escalation_handled: boolean | null;
  }>(
    `UPDATE intervention_actions ia
        SET action_details = jsonb_set(
              ia.action_details,
              '{paging,retry}',
              COALESCE(ia.action_details #> '{paging,retry}', '{}'::jsonb)
                || jsonb_build_object('state', 'running', 'claimedAt', now(), 'claimedBy', $3::text))
      WHERE ia.action_id = $1
        AND ${PAGE_RETRY_ROW_SQL}
        AND ${pageRetryOpenSql(2)}
        AND ${pageRetryDueAtSql(4)} <= now() + make_interval(secs => $5::double precision)
      RETURNING ia.session_id, ia.performed_at, ia.action_details,
                EXTRACT(EPOCH FROM (now() - ia.performed_at)) * 1000 AS age_ms,
                COALESCE((ia.action_details #>> '{paging,retry,attempts}')::int, 0) AS attempts,
                (SELECT ts.is_demo FROM therapy_sessions ts WHERE ts.session_id = ia.session_id) AS is_demo,
                (SELECT ${harnessSessionSql('ts')}
                   FROM therapy_sessions ts WHERE ts.session_id = ia.session_id) AS is_harness,
                (SELECT ts.crisis_unflagged_at > ia.performed_at
                   FROM therapy_sessions ts WHERE ts.session_id = ia.session_id) AS unflagged_since,
                EXISTS (SELECT 1 FROM escalations e
                         WHERE e.session_id = ia.session_id
                           AND e.created_at >= ia.performed_at
                           AND (e.acknowledged_at IS NOT NULL OR e.resolved_at IS NOT NULL)
                       ) AS escalation_handled`,
    [actionId, staleClaimSeconds, claimedBy, firstDelaySeconds, slackSeconds],
  );
  const row = result.rows[0];
  if (!row) return null;
  const details =
    typeof row.action_details === 'string' ? (JSON.parse(row.action_details) as unknown) : row.action_details;
  const paging = (details as { paging?: unknown } | null)?.paging;
  return {
    sessionId: row.session_id,
    firstAt: new Date(row.performed_at),
    ageMs: Number(row.age_ms),
    paging: paging !== null && typeof paging === 'object' ? (paging as Record<string, unknown>) : {},
    attempts: Number(row.attempts ?? 0),
    isDemo: row.is_demo === true,
    isHarness: row.is_harness === true,
    unflaggedSince: row.unflagged_since === true,
    escalationHandledSince: row.escalation_handled === true,
  };
}

/**
 * Hand a claimed retry back as still owed, the next attempt due
 * `delaySeconds` from now. After an attempt no channel accepted, `attempts`
 * is one more and `logEntry` is appended to the retry's log. When nothing
 * was attempted (paging switched off), `attempts` is unchanged, there is no
 * log entry and `extra` says since when. Returns whether this call did it.
 */
export async function releasePageRetry(
  actionId: number,
  attempts: number,
  delaySeconds: number,
  logEntry: Record<string, unknown> | null,
  extra: Record<string, unknown> = {},
): Promise<boolean> {
  const updated = await pool.query(
    `UPDATE intervention_actions ia
        SET action_details = jsonb_set(
              ia.action_details,
              '{paging,retry}',
              ((ia.action_details #> '{paging,retry}') - 'claimedAt' - 'claimedBy')
                || $5::jsonb
                || jsonb_build_object(
                     'state', 'pending',
                     'attempts', $2::int,
                     'lastAttemptAt', now(),
                     'nextAttemptAt', now() + make_interval(secs => $3::double precision),
                     'log', COALESCE(ia.action_details #> '{paging,retry,log}', '[]'::jsonb) || $4::jsonb))
      WHERE ia.action_id = $1
        AND ia.action_details #>> '{paging,retry,state}' = 'running'`,
    [actionId, attempts, delaySeconds, JSON.stringify(logEntry ? [logEntry] : []), JSON.stringify(extra)],
  );
  return (updated.rowCount ?? 0) > 0;
}

export type PageRetryEndState = 'delivered' | 'superseded' | 'acknowledged' | 'capped' | 'suppressed';

/**
 * Record how a retry ended. Terminal: a finished retry is never selected or
 * claimed again. `result` is stored beside the state, and `logEntry` (the
 * last attempt, when there was one) is appended to the retry's log. Returns
 * whether this call was the one that finished it.
 */
export async function finishPageRetry(
  actionId: number,
  state: PageRetryEndState,
  result: Record<string, unknown>,
  logEntry: Record<string, unknown> | null = null,
): Promise<boolean> {
  const updated = await pool.query(
    `UPDATE intervention_actions ia
        SET action_details = jsonb_set(
              ia.action_details,
              '{paging,retry}',
              COALESCE(ia.action_details #> '{paging,retry}', '{}'::jsonb)
                || $2::jsonb
                || jsonb_build_object(
                     'state', $3::text,
                     'finishedAt', now(),
                     'log', COALESCE(ia.action_details #> '{paging,retry,log}', '[]'::jsonb) || $4::jsonb))
      WHERE ia.action_id = $1
        AND ia.action_details #>> '{paging,retry,state}' IN ('pending', 'running')`,
    [actionId, JSON.stringify(result), state, JSON.stringify(logEntry ? [logEntry] : [])],
  );
  return (updated.rowCount ?? 0) > 0;
}

export interface PageRetryCounts {
  /** Undelivered pages still being retried (pending or being sent now). */
  retrying: number;
  /** Age of the oldest of those, or null when there are none. */
  oldestRetryingMs: number | null;
  /** Pages that reached the cap undelivered: the on-call was never told. */
  gaveUp: number;
  /** Pages a retry delivered, late. */
  deliveredLate: number;
}

/** Undelivered pages of real sessions in the last `lookbackSeconds`, by how
 *  their retry stands. For the admin health strip; one indexed range scan. */
export async function getPageRetryCounts(lookbackSeconds: number): Promise<PageRetryCounts> {
  const result = await pool.query<{
    retrying: number | string;
    oldest_retrying_ms: number | string | null;
    gave_up: number | string;
    delivered_late: number | string;
  }>(
    `SELECT COUNT(*) FILTER (WHERE s.state IN ('pending', 'running')) AS retrying,
            MAX(s.age_ms) FILTER (WHERE s.state IN ('pending', 'running')) AS oldest_retrying_ms,
            COUNT(*) FILTER (WHERE s.state = 'capped') AS gave_up,
            COUNT(*) FILTER (WHERE s.state = 'delivered') AS delivered_late
       FROM (SELECT ia.action_details #>> '{paging,retry,state}' AS state,
                    EXTRACT(EPOCH FROM (now() - ia.performed_at)) * 1000 AS age_ms
               FROM intervention_actions ia
               JOIN therapy_sessions ts ON ts.session_id = ia.session_id
              WHERE ${PAGE_RETRY_ROW_SQL}
                AND ia.performed_at >= now() - make_interval(secs => $1::double precision)
                AND ts.is_demo IS NOT TRUE
                AND NOT ${harnessSessionSql('ts')}) s`,
    [lookbackSeconds],
  );
  const row = result.rows[0];
  return {
    retrying: Number(row?.retrying ?? 0),
    oldestRetryingMs:
      row?.oldest_retrying_ms === null || row?.oldest_retrying_ms === undefined ? null : Number(row.oldest_retrying_ms),
    gaveUp: Number(row?.gave_up ?? 0),
    deliveredLate: Number(row?.delivered_late ?? 0),
  };
}
