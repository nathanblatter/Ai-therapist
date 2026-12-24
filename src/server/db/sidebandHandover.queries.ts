// Handing a live voice call from one app instance to another (sideband_watch,
// migration 154). Only the instance that monitors a call can offer it:
//
//   seen_by = '<instance>'                      monitored by that instance
//   seen_by = 'released:<instance>'             offered by the instance that had it
//   seen_by = 'reattach:<epoch s>:<instance>'   being taken by that instance
//
// Between running instances nothing is inferred from how old a heartbeat is: a
// holder that is paused, or cut off from the database, has not offered its
// calls. Only an instance that has just started takes a call whose holder is
// silent (sidebandManager reattachActiveSessions), and it lets go again when
// that holder beats after all.
import { pool } from '../config/db.js';
import { GAP_MAX_AGE_SECONDS, harnessStateKnownMissing, isHarnessStateMissing } from './harnessState.queries.js';

/** A claim whose maker has neither attached nor put the call back is void after this. */
const CLAIM_S = 30;

export const releasedMark = (instance: string): string => `released:${instance}`.slice(0, 80);
export const isHandoverMark = (seenBy: string): boolean => /^(released|reattach):/.test(seenBy);

export interface SidebandHolder {
  session_id: string;
  seen_by: string | null;
  age_ms: number;
}

/** Who the watch says monitors these calls. A finished call and one without a row are not in the answer. Throws. */
export async function readSidebandHolders(sessionIds: string[]): Promise<SidebandHolder[]> {
  if (sessionIds.length === 0) return [];
  const result = await pool.query<{ session_id: string; seen_by: string | null; age_ms: number | string }>(
    `SELECT session_id, seen_by, EXTRACT(EPOCH FROM (now() - seen_at)) * 1000 AS age_ms
       FROM sideband_watch WHERE session_id = ANY($1::text[]) AND closed_at IS NULL`,
    [sessionIds],
  );
  return result.rows.map((r) => ({ ...r, age_ms: Number(r.age_ms) }));
}

/** No beat for this long (they come every 10 s): the holder is silent, which does not prove that it is gone. */
export const SILENT_S = 15;

export interface SidebandSign {
  session_id: string;
  seen_by: string | null;
  silent: boolean;
  /** The call was seen to finish, or whether it goes on is not known. */
  over: boolean;
}

/** What the watch says about these calls, finished ones too. Without migration 154: nothing. Throws. */
export async function readSidebandSigns(sessionIds: string[]): Promise<SidebandSign[]> {
  if (sessionIds.length === 0 || harnessStateKnownMissing()) return [];
  try {
    const result = await pool.query<SidebandSign>(
      `SELECT session_id, seen_by, seen_at < now() - make_interval(secs => ${SILENT_S}) AS silent,
              (closed_at IS NOT NULL OR closed_reason IS NOT NULL) AS over
         FROM sideband_watch WHERE session_id = ANY($1::text[])`,
      [sessionIds],
    );
    return result.rows;
  } catch (err) {
    if (isHarnessStateMissing(err)) return [];
    throw err;
  }
}

/**
 * Offer calls to the other instances. `held`: monitored here at this moment,
 * so the row is seen now. `lost`: this instance was attaching to them again,
 * so the last beat stays what it was. Only rows that name this instance, or
 * one that has not beaten for `silentMs`. Throws.
 */
export async function releaseSidebands(
  calls: { held: string[]; lost: string[] },
  instance: string,
  silentMs: number,
): Promise<void> {
  await pool.query(
    `UPDATE sideband_watch
        SET seen_by = $3, seen_at = CASE WHEN session_id = ANY($1::text[]) THEN now() ELSE seen_at END
      WHERE session_id = ANY($1::text[] || $2::text[]) AND closed_at IS NULL
        AND (seen_by IN ($4, $3)
             OR (seen_by NOT LIKE 'reattach:%' AND seen_at < now() - make_interval(secs => $5::double precision / 1000)))`,
    [calls.held, calls.lost, releasedMark(instance), instance.slice(0, 80), silentMs],
  );
}

export interface ReleasedCall {
  session_id: string;
  openai_live_session_id: string;
  ai_model: string | null;
  live_backend_model: string | null;
  recovery: boolean;
  /** Since it was last monitored, as far as the watch knows. */
  gap_ms: number;
}

/**
 * Take the calls that have been offered. One instance gets a call. Never a
 * session that is over, a call that finished or whose state is not known, or
 * one with no vendor call to attach to (a typed chat, a Grok call). `silent`:
 * calls to take although nobody offers them, if their holder is still silent.
 * Throws.
 */
export async function claimReleasedSidebands(
  instance: string,
  skip: string[],
  silent: string[] = [],
): Promise<ReleasedCall[]> {
  const result = await pool.query<Omit<ReleasedCall, 'gap_ms'> & { gap_ms: number | string }>(
    `WITH offered AS (
       SELECT w.session_id FROM sideband_watch w
         JOIN therapy_sessions ts ON ts.session_id = w.session_id
        WHERE w.seen_at > now() - make_interval(secs => ${GAP_MAX_AGE_SECONDS})
          AND w.closed_at IS NULL AND w.closed_reason IS NULL
          AND CASE WHEN w.seen_by LIKE 'released:%' THEN true
                   WHEN w.seen_by LIKE 'reattach:%'
                   THEN split_part(w.seen_by, ':', 2)::bigint < EXTRACT(EPOCH FROM now()) - ${CLAIM_S}
                   ELSE w.session_id = ANY($3::text[])
                        AND w.seen_at < now() - make_interval(secs => ${SILENT_S}) END
          AND ts.status = 'active' AND ts.session_type = 'realtime'
          AND ts.openai_live_session_id IS NOT NULL
          AND ts.created_at > now() - INTERVAL '2 hours'
          AND NOT (w.session_id = ANY($2::text[]))
        ORDER BY w.seen_at LIMIT 50
          FOR UPDATE OF w SKIP LOCKED
     ), claimed AS (
       UPDATE sideband_watch w
          SET seen_by = left('reattach:' || floor(EXTRACT(EPOCH FROM now()))::bigint || ':' || $1, 80)
         FROM offered WHERE w.session_id = offered.session_id
       RETURNING w.session_id, EXTRACT(EPOCH FROM (now() - w.seen_at)) * 1000 AS gap_ms
     )
     SELECT c.session_id, c.gap_ms, ts.openai_live_session_id, sc.ai_model, sc.live_backend_model,
            -- As in sidebandManager reattachActiveSessions.
            EXISTS (SELECT 1 FROM crisis_events ce
                     WHERE ce.session_id = c.session_id
                       AND ce.risk_factors @> '["recovery_continuation"]'::jsonb) AS recovery
       FROM claimed c
       JOIN therapy_sessions ts ON ts.session_id = c.session_id
       LEFT JOIN session_configurations sc ON sc.session_id = c.session_id`,
    [instance, skip, silent],
  );
  return result.rows.map((r) => ({ ...r, gap_ms: Math.round(Number(r.gap_ms)) }));
}

/** Offer a claimed call again: this instance could not attach to it. Throws. */
export async function putBackSideband(sessionId: string, instance: string): Promise<void> {
  await pool.query(
    `UPDATE sideband_watch SET seen_by = $2
      WHERE session_id = $1 AND closed_at IS NULL
        AND seen_by = left('reattach:' || split_part(seen_by, ':', 2) || ':' || $3, 80)`,
    [sessionId, releasedMark(instance), instance],
  );
}
