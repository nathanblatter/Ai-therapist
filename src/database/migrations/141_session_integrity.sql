-- Migration 141: unknowns are marked, and sessions carry integrity flags
-- (harness PRD S2 and R2, from the ai-therapist-484 enforcement audit).
-- Date: 2026-12-22
--
-- Record and show only. Nothing here is read by the crisis pipeline, the
-- hand-off, the flagging or the paging: no participant-facing behaviour
-- depends on any of it.
--
-- 1. risk_score_history.assessment_status: how the stored score was produced
--    (src/shared/sessionIntegrity.ts). Until now a turn whose assessor call
--    failed was stored as an ordinary row, 0 / NULL severity when no keyword
--    matched, with the only trace inside score_factors. NULL = a row written
--    before this column: not recorded (rows since ai-therapist-190 carry
--    score_factors.assessment_degraded, which the view below also reads).
--
-- 2. session_integrity_events: what happened for which there is no risk row,
--    so "no row" can no longer mean both "clean" and "lost": a turn that was
--    never scored, a score that could not be written, a hand-off decided on an
--    incomplete read, a risk-check requirement that was not delivered, a turn
--    cut by the voice vendor, a sideband gap. Holds NO message text: kinds and
--    reasons from a fixed vocabulary, and a small JSON detail of enums,
--    numbers and session ids. The nightly content wipe has nothing to remove.
--    Follows risk_score_history for the keys: session_id ON DELETE CASCADE,
--    message_id ON DELETE SET NULL, both indexed (migration 111's rule).
--
-- 3. session_integrity_flags: a VIEW, one row per session, derived from the
--    two records above and from what the tables already held (the vendor's
--    close reason, the vendor-cut and hand-off rows in intervention_actions,
--    the redaction state of messages). Derived, never hand-maintained, so it
--    also covers sessions from before this migration wherever the older
--    records exist. A later migration can add a column at the END of the
--    select list with CREATE OR REPLACE VIEW (for example a missing
--    per-session version record).
--
-- The redaction predicates repeat db/redactionScope.ts (redactableRowsSql) and
-- db/leakCheckSql.ts (leakCheckNeedsReviewSql);
-- db/sessionIntegrity.queries.test.ts fails if they drift apart.
--
-- Additive and idempotent. Not applied by the code: until it is, writes are
-- dropped with a loud log and the admin UI says "not recorded".

BEGIN;

ALTER TABLE risk_score_history ADD COLUMN IF NOT EXISTS assessment_status VARCHAR(24);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'risk_score_history_assessment_status_check') THEN
    ALTER TABLE risk_score_history
      ADD CONSTRAINT risk_score_history_assessment_status_check
      CHECK (assessment_status IS NULL
             OR assessment_status IN ('scored', 'degraded_fallback', 'unscored_error', 'unscored_timeout'));
  END IF;
END $$;

COMMENT ON COLUMN risk_score_history.assessment_status IS
  'How the score was produced: scored; degraded_fallback (assessor failed, a screen signal stood in: the score is a floor); unscored_error / unscored_timeout (assessor failed and nothing stood in: the 0 is NOT a score). NULL = written before migration 141, not recorded.';

CREATE TABLE IF NOT EXISTS session_integrity_events (
  event_id    BIGSERIAL PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES therapy_sessions(session_id) ON DELETE CASCADE,
  message_id  BIGINT REFERENCES messages(message_id) ON DELETE SET NULL,
  kind        VARCHAR(40) NOT NULL CHECK (kind IN (
                'turn_unscored',
                'score_not_recorded',
                'pipeline_error_after_scoring',
                'handoff_incomplete_read',
                'risk_check_undelivered',
                'vendor_cut_assistant_turn',
                'vendor_cut_participant_turn',
                'sideband_gap'
              )),
  reason      VARCHAR(60),
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_session_integrity_events_session_id ON session_integrity_events (session_id);
CREATE INDEX IF NOT EXISTS idx_session_integrity_events_message_id
  ON session_integrity_events (message_id) WHERE message_id IS NOT NULL;

COMMENT ON TABLE session_integrity_events IS
  'Harness PRD S2/R2: what the app could not establish about a turn or a session (unscored turn, lost score row, hand-off on an incomplete read, undelivered risk-check requirement, vendor cut, sideband gap). Never read by the crisis pipeline. Holds no message text.';
COMMENT ON COLUMN session_integrity_events.reason IS
  'Fixed vocabulary per kind (src/shared/sessionIntegrity.ts), never message or error text.';
COMMENT ON COLUMN session_integrity_events.detail IS
  'Enums, numbers and session ids only (channel, away_ms, the other session of a hand-off). Never message text.';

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
   OR ev.pipeline_error)                                           AS any_flag,
  (rs.n_unscored + ev.n_unscored)::int                             AS n_unscored_turns,
  rs.n_degraded::int                                               AS n_degraded_turns,
  ms.n_failed::int                                                 AS n_redaction_failed_messages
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
) lu;

COMMENT ON VIEW session_integrity_flags IS
  'Harness PRD R2: per-session integrity flags, derived (never hand-maintained) from risk_score_history, session_integrity_events, intervention_actions, live_usage and messages. One row per session; any_flag = false is a clean session. A session from before the underlying records existed reads clean: absence of a record, not proof.';

COMMIT;
