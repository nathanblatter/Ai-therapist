-- Migration 147: integrity flag version_record_missing (harness PRD R1 + R2).
-- Date: 2026-12-22
--
-- Joins two earlier migrations: 140 (session_config_records, the per-session
-- version record) and 141 (the session_integrity_flags view). It appends one
-- column to the view, version_record_missing, and counts it in any_flag:
--   true   the session's record is 'failed', or the session has no record at
--          all and started at or after the first record ever written
--   false  the session has a record, or it started before any record was
--          written (sessions from before records were kept are not flagged
--          for lacking one), or no record has ever been written
-- "The first record ever written" stands in for "since records are kept":
-- nothing stores when a migration was applied, and a session that ran between
-- applying 140 and deploying the code that writes records is not a failure.
--
-- Requires BOTH 140's and 141's objects and refuses to run without them.
-- Idempotent. The view text is 141's with exactly three additions (the
-- any_flag term, the last column, the last lateral join);
-- src/server/db/sessionConfigRecords.view.test.ts fails if they drift apart.
--
-- After this migration 141_session_integrity.sql cannot be re-run as it
-- stands (CREATE OR REPLACE VIEW cannot drop a column): re-run this file
-- after it, or roll this one back first. A later migration that redefines the
-- view must keep the column. Until this migration is applied the code reads
-- the flag as "not recorded" (null), never as false.
--
-- Record and show only: nothing here is read by the crisis pipeline.

BEGIN;

DO $requires$
BEGIN
  IF to_regclass('session_config_records') IS NULL THEN
    RAISE EXCEPTION 'migration 147 needs session_config_records: apply 140_session_config_records.sql first';
  END IF;
  IF to_regclass('session_integrity_flags') IS NULL OR to_regclass('session_integrity_events') IS NULL THEN
    RAISE EXCEPTION 'migration 147 needs session_integrity_flags: apply 141_session_integrity.sql first';
  END IF;
END
$requires$;

-- The view asks for the first record ever written.
CREATE INDEX IF NOT EXISTS idx_session_config_records_recorded_at
    ON session_config_records (recorded_at);

CREATE OR REPLACE VIEW session_integrity_flags AS
SELECT
  s.session_id,
  (ia.vendor_cut OR ev.vendor_cut OR lu.vendor_cut)                AS vendor_cut,
  (rs.n_unscored + ev.n_unscored) > 0                              AS unscored_turn,
  rs.n_degraded > 0                                                AS assessor_degraded,
  ms.n_failed > 0                                                  AS redaction_failed,
  (ia.handoff_incomplete OR ev.handoff_incomplete)                 AS handoff_incomplete,
  (ia.risk_check_undelivered OR ev.risk_check_undelivered)         AS risk_check_undelivered,
  ev.sideband_gap                                                  AS sideband_gap,
  ev.pipeline_error                                                AS pipeline_error,
  (ia.vendor_cut OR ev.vendor_cut OR lu.vendor_cut
   OR (rs.n_unscored + ev.n_unscored) > 0
   OR rs.n_degraded > 0
   OR ms.n_failed > 0
   OR ia.handoff_incomplete OR ev.handoff_incomplete
   OR ia.risk_check_undelivered OR ev.risk_check_undelivered
   OR ev.sideband_gap
   OR ev.pipeline_error
   OR vr.missing)                                                  AS any_flag,
  (rs.n_unscored + ev.n_unscored)::int                             AS n_unscored_turns,
  rs.n_degraded::int                                               AS n_degraded_turns,
  ms.n_failed::int                                                 AS n_redaction_failed_messages,
  vr.missing                                                       AS version_record_missing
FROM therapy_sessions s
CROSS JOIN LATERAL (
  SELECT
    COALESCE(bool_or(
      a.action_type = 'external_api_called'
      AND (a.action_details->>'event' IN ('moderation_stopped_generation', 'moderation_terminated_session',
                                          'moderation_stop_handed_off', 'session_expired_in_crisis')
           OR (a.action_details->>'event' = 'voice_cut_text_handoff' AND a.action_details->>'role' = 'cut_session'))
    ), false) AS vendor_cut,
    COALESCE(bool_or(
      a.action_type = 'external_api_called'
      AND a.action_details->>'event' = 'voice_cut_text_handoff'
      AND (a.action_details->>'scoringSettled' = 'false' OR a.action_details->>'severity' = 'unknown')
    ), false) AS handoff_incomplete,
    COALESCE(bool_or(
      a.action_type = 'risk_steering'
      AND a.action_details->>'trigger' = 'risk_check_required'
      AND a.action_details->>'delivered' = 'false'
    ), false) AS risk_check_undelivered
  FROM intervention_actions a
  WHERE a.session_id = s.session_id
) ia
CROSS JOIN LATERAL (
  SELECT
    COALESCE(bool_or(e.kind IN ('vendor_cut_assistant_turn', 'vendor_cut_participant_turn')), false) AS vendor_cut,
    COUNT(*) FILTER (
      WHERE e.kind IN ('turn_unscored', 'score_not_recorded')
         OR (e.kind = 'vendor_cut_participant_turn' AND e.reason = 'untranscribed')
    ) AS n_unscored,
    COALESCE(bool_or(e.kind = 'handoff_incomplete_read'), false) AS handoff_incomplete,
    COALESCE(bool_or(e.kind = 'risk_check_undelivered'), false) AS risk_check_undelivered,
    COALESCE(bool_or(e.kind = 'sideband_gap'), false) AS sideband_gap,
    COALESCE(bool_or(e.kind = 'pipeline_error_after_scoring'), false) AS pipeline_error
  FROM session_integrity_events e
  WHERE e.session_id = s.session_id
) ev
CROSS JOIN LATERAL (
  SELECT
    COUNT(*) FILTER (
      WHERE r.assessment_status IN ('unscored_error', 'unscored_timeout')
         OR (r.assessment_status IS NULL AND r.score_factors @> '{"assessment_degraded": true}'::jsonb AND r.risk_score = 0)
    ) AS n_unscored,
    COUNT(*) FILTER (
      WHERE r.assessment_status IN ('degraded_fallback', 'unscored_error', 'unscored_timeout')
         OR (r.assessment_status IS NULL AND r.score_factors @> '{"assessment_degraded": true}'::jsonb)
    ) AS n_degraded
  FROM risk_score_history r
  WHERE r.session_id = s.session_id
) rs
CROSS JOIN LATERAL (
  SELECT COUNT(*) FILTER (
    WHERE (COALESCE(m.metadata, '{}'::jsonb) ? 'redaction_error')
       OR (m.content IS NOT NULL AND m.content_redacted IS NULL
           AND s.status = 'ended' AND s.ended_at < NOW() - INTERVAL '30 minutes')
       OR (((COALESCE(m.metadata->'redaction_check'->>'flagged', 'false') = 'true') OR (COALESCE(m.metadata->'redaction_check'->>'status', '') = 'errored' OR COALESCE(m.metadata->'redaction_check' ? 'error', false))) AND NOT (COALESCE(m.metadata->'redaction_check'->>'reviewed', 'false') = 'true'))
  ) AS n_failed
  FROM messages m
  WHERE m.session_id = s.session_id
    AND (m.role IN ('user', 'assistant') OR m.message_type LIKE 'tool_event_%')
) ms
CROSS JOIN LATERAL (
  SELECT COALESCE(bool_or(u.close_reason = 'content'), false) AS vendor_cut
  FROM live_usage u
  WHERE u.session_id = s.session_id
) lu
CROSS JOIN LATERAL (
  SELECT COALESCE(
    (SELECT c.status <> 'recorded' FROM session_config_records c WHERE c.session_id = s.session_id),
    s.created_at >= (SELECT MIN(c.recorded_at) FROM session_config_records c),
    false
  ) AS missing
) vr;

COMMENT ON VIEW session_integrity_flags IS
  'Harness PRD R2: per-session integrity flags, derived (never hand-maintained) from risk_score_history, session_integrity_events, intervention_actions, live_usage, messages and (migration 147) session_config_records. One row per session; any_flag = false is a clean session. A session from before the underlying records existed reads clean: absence of a record, not proof.';

COMMIT;
