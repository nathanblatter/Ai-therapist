-- Migration 162: an integrity kind and a flag of its own for a risk ladder the
-- model logged as complete and the server could not confirm.
-- Date: 2026-12-22
--
-- 1. session_integrity_events.kind gains
--      ladder_not_confirmed   with ladder_completion_enforced on, the logged
--                             steps complete the risk ladder and the
--                             participant's answers on record do not confirm
--                             it (services/ladderCheck.service.ts). It is NOT
--                             risk_check_undelivered: the requirement reached
--                             the model.
--    The CHECK is rebuilt from the kinds the constraint ALREADY allows plus
--    this one (the pattern of migrations 152 to 160), so kinds added by
--    another migration are kept.
-- 2. The session_integrity_flags view gains a last column of the same name:
--    true when the session has such an event. FALSE does not mean a ladder was
--    confirmed: the switch may have been off, or no ladder logged.
--    It is NOT counted in any_flag. any_flag is exported (sessions.csv,
--    integrity_any_flag) and documented as "any of the exported integrity
--    columns", and this flag is for the admin pages only: counting it would
--    change study data with no column to say why.
--
-- The view text is 154's with exactly two additions (the last column and its
-- term in the events join); src/server/db/ladderNotConfirmed.view.test.ts
-- fails if they drift apart. After this migration 154 cannot be re-run as it
-- stands (CREATE OR REPLACE VIEW cannot drop a column): re-run this file after
-- rolling it back. A later migration that redefines the view must keep the
-- column.
--
-- Additive and idempotent. Requires migrations 141, 147 and 154 and refuses to
-- run without the table and the view. Until it is applied the event is
-- rejected by the old CHECK: the write is dropped, logged and counted as a lost
-- safety write, staff still get the dashboard notice, and the flag reads "not
-- recorded" (null), never false. Record only: nothing here is read by the
-- crisis pipeline.

BEGIN;

-- The crisis pipeline writes session_integrity_events. An ALTER that waits
-- behind one long read makes every write queue behind the ALTER. Give up
-- instead; run it again.
SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  current_def TEXT;
  kinds TEXT[];
  wanted TEXT[] := ARRAY['ladder_not_confirmed'];
  k TEXT;
BEGIN
  IF to_regclass('public.session_integrity_events') IS NULL THEN
    RAISE EXCEPTION 'Migration 162 needs session_integrity_events (migration 141).';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'session_integrity_flags'
                    AND column_name = 'version_record_missing') THEN
    RAISE EXCEPTION 'Migration 162 needs session_integrity_flags with version_record_missing (migrations 147 and 154).';
  END IF;

  SELECT pg_get_constraintdef(c.oid) INTO current_def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.session_integrity_events'::regclass
     AND c.conname = 'session_integrity_events_kind_check';
  IF current_def IS NULL THEN
    RAISE EXCEPTION 'Migration 162: constraint session_integrity_events_kind_check not found.';
  END IF;

  -- Every quoted literal in the current definition is an allowed kind.
  SELECT array_agg(m[1] ORDER BY ord) INTO kinds
    FROM regexp_matches(current_def, '''([a-z0-9_]+)''', 'g') WITH ORDINALITY AS t(m, ord);
  IF kinds IS NULL OR array_length(kinds, 1) < 1 THEN
    RAISE EXCEPTION 'Migration 162: could not read the allowed kinds from "%".', current_def;
  END IF;

  FOREACH k IN ARRAY wanted LOOP
    IF NOT (k = ANY (kinds)) THEN
      kinds := kinds || k;
    END IF;
  END LOOP;

  ALTER TABLE session_integrity_events DROP CONSTRAINT session_integrity_events_kind_check;
  EXECUTE format(
    'ALTER TABLE session_integrity_events ADD CONSTRAINT session_integrity_events_kind_check CHECK (kind IN (%s))',
    (SELECT string_agg(quote_literal(x), ', ') FROM unnest(kinds) AS x)
  );
END $$;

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
  vr.missing                                                       AS version_record_missing,
  ev.ladder_not_confirmed                                          AS ladder_not_confirmed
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
    COALESCE(bool_or(e.kind = 'sideband_gap' AND e.reason IS DISTINCT FROM 'declared_after_call_finished'), false) AS sideband_gap,
    COALESCE(bool_or(e.kind = 'pipeline_error_after_scoring'), false) AS pipeline_error,
    COALESCE(bool_or(e.kind = 'ladder_not_confirmed'), false) AS ladder_not_confirmed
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

COMMIT;
