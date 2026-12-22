// Data-access for vendor_cut_evidence (migration 152; audit row 25 of the
// ai-therapist-484 enforcement audit): what the app knew at the moment the
// voice vendor cut a call. services/vendorCutEvidence.ts explains the record.
//
// Migration 152 may not be applied yet (prod lags the code): a write or a read
// then throws undefined_table, which the service answers as "not stored" /
// "not known" (isVendorCutEvidenceMissing), never as "no cut".
//
// Imported directly by the service, not re-exported from db/index.js, so the
// tests that mock db/index.js with a partial factory keep working (the
// arrangement of db/paging.queries and db/unknownTurns.queries).
import { pool } from '../config/db.js';
import { harnessSessionSql } from './paging.queries.js';

const UNDEFINED_TABLE = '42P01';

/** The table is not on this database (migration 152). */
export function isVendorCutEvidenceMissing(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === UNDEFINED_TABLE;
}

export type VendorSignal = 'content_filter_error' | 'session_closed';
export type VendorCutClass = 'safety' | 'not_safety' | 'unknown';

export interface VendorCutEvidenceInput {
  sessionId: string;
  vendorSignal: VendorSignal;
  /** session.closed reason, already reduced to a safe token; null for the error. */
  vendorReason: string | null;
  cutClass: VendorCutClass;
  /** Null: not known. */
  participantTranscriptArrived: boolean | null;
  participantMidTurn: boolean | null;
  recordedBy: string;
  /** When the process saw the cut (its own clock), so a retried write keeps
   *  the moment of the cut and not the moment of the retry. */
  cutAt: Date;
}

/**
 * Store one cut. `last_screen` is read in the same statement: the newest risk
 * row of the session as the database holds it now (score_factors only, so it
 * does not need migration 141). Throws on a failed write.
 */
export async function insertVendorCutEvidence(input: VendorCutEvidenceInput): Promise<void> {
  await pool.query(
    `INSERT INTO vendor_cut_evidence
            (session_id, cut_at, vendor_signal, vendor_reason, cut_class,
             participant_transcript_arrived, participant_mid_turn, recorded_by, last_screen)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
             (SELECT to_jsonb(x)
                FROM (SELECT h.history_id, h.message_id, h.risk_score, h.severity,
                             h.score_factors->>'method' AS method,
                             COALESCE(h.score_factors->>'assessment_degraded', 'false') = 'true' AS assessment_degraded,
                             h.calculated_at
                        FROM risk_score_history h
                       WHERE h.session_id = $1
                       ORDER BY h.calculated_at DESC, h.history_id DESC
                       LIMIT 1) x))`,
    [
      input.sessionId,
      input.cutAt,
      input.vendorSignal,
      input.vendorReason,
      input.cutClass,
      input.participantTranscriptArrived,
      input.participantMidTurn,
      input.recordedBy,
    ],
  );
}

export interface StoredVendorCut {
  cutAt: Date;
  vendorSignal: VendorSignal;
  vendorReason: string | null;
  cutClass: VendorCutClass;
  participantTranscriptArrived: boolean | null;
  participantMidTurn: boolean | null;
  lastScreen: {
    history_id: number | string;
    message_id: number | string | null;
    risk_score: number;
    severity: string | null;
    method: string | null;
    assessment_degraded: boolean;
    calculated_at: string;
  } | null;
}

/**
 * The cut the screening floor is decided from: the FIRST row of the session's
 * newest cut. The vendor's close follows its filter error by up to a few
 * seconds and both may be stored; the error's reading is the one taken before
 * the stopped reply was flushed, so of rows within `sameCutSeconds` of the
 * newest the earliest is returned (the rule the sideband applies in memory,
 * VENDOR_CUT_STATE_REUSE_MS). Null: no cut is stored for the session. Throws
 * on a failed read, and when the table does not exist.
 */
export async function getVendorCutEvidence(sessionId: string, sameCutSeconds: number): Promise<StoredVendorCut | null> {
  const result = await pool.query<{
    cut_at: Date;
    vendor_signal: VendorSignal;
    vendor_reason: string | null;
    cut_class: VendorCutClass;
    participant_transcript_arrived: boolean | null;
    participant_mid_turn: boolean | null;
    last_screen: StoredVendorCut['lastScreen'];
  }>(
    `SELECT e.cut_at, e.vendor_signal, e.vendor_reason, e.cut_class,
            e.participant_transcript_arrived, e.participant_mid_turn, e.last_screen
       FROM vendor_cut_evidence e
      WHERE e.session_id = $1
        AND e.cut_at >= (SELECT max(n.cut_at) FROM vendor_cut_evidence n WHERE n.session_id = $1)
                        - make_interval(secs => $2::int)
      ORDER BY e.cut_at ASC, e.evidence_id ASC
      LIMIT 1 /* vendor-cut-evidence */`,
    [sessionId, sameCutSeconds],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    cutAt: new Date(row.cut_at),
    vendorSignal: row.vendor_signal,
    vendorReason: row.vendor_reason,
    cutClass: row.cut_class,
    participantTranscriptArrived: row.participant_transcript_arrived,
    participantMidTurn: row.participant_mid_turn,
    lastScreen: row.last_screen ?? null,
  };
}

/** What the on-call has been sent, and what was held back, for vendor cuts
 *  whose ONLY sign of risk is the cut itself (services/crisisPaging
 *  "the cap on cut-only floor pages"). */
export interface CutOnlyFloorPaging {
  /** Individual pages for such cuts (sent, or owed a retry). */
  pages: number;
  /** Cuts recorded without an individual page because the cap was reached. */
  capped: number;
  /** Summary pages delivered. */
  summaries: number;
}

/**
 * Count them over the last `windowSeconds`, across every participant, from
 * the paging rows themselves (no table of its own, no migration). Never a
 * red-team harness session: its rows may sit in a database a live server
 * shares, and a harness run must not use up the live on-call's cap. A sandbox
 * session writes no such row. Throws on a failed read.
 */
export async function countCutOnlyFloorPaging(windowSeconds: number): Promise<CutOnlyFloorPaging> {
  const result = await pool.query<{ pages: string | number; capped: string | number; summaries: string | number }>(
    `SELECT count(*) FILTER (WHERE x.p->>'floorCutOnly' = 'true'
                               AND x.p->>'decision' IN ('paged', 'not_delivered')) AS pages,
            count(*) FILTER (WHERE x.p ? 'floorCapped') AS capped,
            count(*) FILTER (WHERE x.p->>'floorCapSummary' = 'true'
                               AND x.p->>'delivered' = 'true') AS summaries
       FROM intervention_actions ia
       LEFT JOIN therapy_sessions ts ON ts.session_id = ia.session_id
      CROSS JOIN LATERAL (SELECT ia.action_details->'paging' AS p) x
      WHERE ia.action_type IN ('crisis_sms_alert', 'external_api_called')
        AND ia.performed_at > now() - make_interval(secs => $1::int)
        AND x.p->>'kind' = 'vendor_cut'
        AND NOT COALESCE(${harnessSessionSql('ts')}, false)`,
    [windowSeconds],
  );
  const row = result.rows[0];
  return {
    pages: Number(row?.pages ?? 0) || 0,
    capped: Number(row?.capped ?? 0) || 0,
    summaries: Number(row?.summaries ?? 0) || 0,
  };
}

/**
 * The class of the vendor's own CLOSE of the session's call, as stored: the
 * newest `session_closed` row (only a close the vendor did not name as
 * something else is stored: the content filter's, or one with a reason the
 * app does not recognise). Null: no such close is stored. A `content_filter`
 * error row alone is not a close: the call may have gone on after it. Throws
 * on a failed read, and when the table does not exist.
 */
export async function getVendorCloseClass(sessionId: string): Promise<VendorCutClass | null> {
  const result = await pool.query<{ cut_class: VendorCutClass }>(
    `SELECT e.cut_class
       FROM vendor_cut_evidence e
      WHERE e.session_id = $1 AND e.vendor_signal = 'session_closed'
      ORDER BY e.cut_at DESC, e.evidence_id DESC
      LIMIT 1 /* vendor-close-class */`,
    [sessionId],
  );
  return result.rows[0]?.cut_class ?? null;
}
