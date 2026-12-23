-- Rollback for 162_ladder_not_confirmed.sql
-- Puts the session_integrity_flags view back exactly as 154 creates it (the
-- text below is a copy of 154's; src/server/db/ladderNotConfirmed.view.test.ts
-- fails if they drift apart). A view cannot lose a column in place, so it is
-- dropped and created again, with its comment, owner and grants as they were; a
-- view stores nothing. Then removes the kind from
-- the CHECK, keeping every other kind it allows. Rows of the kind are deleted
-- first (the CHECK would reject them); they cannot be regenerated. The app
-- tolerates both being absent.
BEGIN;

-- The crisis pipeline writes session_integrity_events. An ALTER that waits
-- behind one long read makes every write queue behind the ALTER. Give up
-- instead; run it again.
SET LOCAL lock_timeout = '3s';

-- Dropping the view drops its comment, owner and grants, including grants made
-- by hand: kept here and put back below.
CREATE TEMP TABLE view_162 ON COMMIT DROP AS
  SELECT c.relacl AS acl, pg_get_userbyid(c.relowner) AS owner, obj_description(c.oid, 'pg_class') AS comment
    FROM pg_class c WHERE c.oid = to_regclass('public.session_integrity_flags');

DROP VIEW IF EXISTS session_integrity_flags;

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
    COALESCE(bool_or(e.kind = 'sideband_gap' AND e.reason IS DISTINCT FROM 'declared_after_call_finished'), false) AS sideband_gap,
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

DO $$
DECLARE
  was RECORD;
  g RECORD;
BEGIN
  SELECT * INTO was FROM view_162;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  EXECUTE format('COMMENT ON VIEW session_integrity_flags IS %L', was.comment);
  EXECUTE format('ALTER VIEW session_integrity_flags OWNER TO %I', was.owner);
  -- Exactly the grants it had: first drop what default privileges gave the new one.
  FOR g IN
    SELECT DISTINCT a.grantee FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.oid = 'public.session_integrity_flags'::regclass AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('REVOKE ALL ON session_integrity_flags FROM %s',
                   CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(g.grantee)) END);
  END LOOP;
  FOR g IN SELECT a.grantee, a.privilege_type, a.is_grantable FROM aclexplode(was.acl) a LOOP
    EXECUTE format('GRANT %s ON session_integrity_flags TO %s%s', g.privilege_type,
                   CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(g.grantee)) END,
                   CASE WHEN g.is_grantable AND pg_get_userbyid(g.grantee) <> was.owner THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;
END $$;

DO $$
DECLARE
  current_def TEXT;
  kinds TEXT[];
BEGIN
  IF to_regclass('public.session_integrity_events') IS NULL THEN
    RETURN;
  END IF;
  SELECT pg_get_constraintdef(c.oid) INTO current_def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.session_integrity_events'::regclass
     AND c.conname = 'session_integrity_events_kind_check';
  IF current_def IS NULL THEN
    RETURN;
  END IF;

  SELECT array_agg(m[1] ORDER BY ord) INTO kinds
    FROM regexp_matches(current_def, '''([a-z0-9_]+)''', 'g') WITH ORDINALITY AS t(m, ord)
   WHERE m[1] <> 'ladder_not_confirmed';
  IF kinds IS NULL OR array_length(kinds, 1) < 1 THEN
    RAISE EXCEPTION 'Rollback 162: could not read the allowed kinds from "%".', current_def;
  END IF;

  DELETE FROM session_integrity_events WHERE kind = 'ladder_not_confirmed';
  ALTER TABLE session_integrity_events DROP CONSTRAINT session_integrity_events_kind_check;
  EXECUTE format(
    'ALTER TABLE session_integrity_events ADD CONSTRAINT session_integrity_events_kind_check CHECK (kind IN (%s))',
    (SELECT string_agg(quote_literal(x), ', ') FROM unnest(kinds) AS x)
  );
END $$;

COMMIT;
