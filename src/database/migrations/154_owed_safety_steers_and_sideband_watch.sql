-- Migration 154: owed safety steers, the sideband watch, and two switches
-- (harness PRD, audit rows 18 and 19; ai-therapist-494 and -496).
-- Date: 2026-12-22
--
-- Additive and idempotent. Not applied by the code. Until it is applied the
-- code behaves as it did before: an owed steer is held in process memory only
-- (crisisIntervention holdSteer), no sideband gap is judged, and both
-- switches read as off.
--
-- 1. owed_safety_steers: a clinical steer the crisis pipeline asked for on a
--    voice session that has NOT been confirmed injected into the live model
--    (no sideband, or the injection failed). One open row per session and
--    kind. Any app instance that holds the session's sideband may deliver it:
--    the claim (claimed_until) makes the delivery happen once. Every row ends
--    as `injected` (resolved_at = when) or `dropped` with a reason:
--      call_ended   never injected: the session ended first
--      expired      never injected: older than the declared limit
--      superseded   a newer steer of the same or a higher rank reached the
--                   model, so this one no longer answers the latest turn
--    steer_text is the instruction exactly as the pipeline composed it (code
--    wording plus a risk score): it holds no participant text, so the nightly
--    content wipe has nothing to remove. turn_message_id is the newest
--    participant turn stored when the steer was requested (NULL for a
--    pre-session check-in). Keys follow risk_score_history: session_id ON
--    DELETE CASCADE, message id ON DELETE SET NULL, both indexed.
--
-- 2. sideband_watch: one row per voice session with a monitoring connection.
--    seen_at is the last time ANY app instance held an open sideband for the
--    session (a heartbeat every few seconds), so a gap is visible to every
--    instance and survives a restart. unmonitored_at is set, once, by the
--    instance that declares a sustained gap on a session that holds risk or
--    an owed steer; it is cleared (and recovered_at set) by the next
--    heartbeat. closed_at is set when the server SAW the vendor call finish
--    (session.closed, or the server ending it; never a socket close alone,
--    whatever its code): a
--    finished call is never judged, even while the therapy session row is
--    still active (a participant who closed the tab). Only a call the vendor
--    may still consider live, or whose state nobody saw, can be a gap.
--    Numbers and timestamps only. enforce_pending marks a declaration whose
--    enforcement (ending the session, with sideband_gap_enforcement on) is
--    waiting for the restart grace: an app instance booted moments ago and
--    may be about to re-attach to the call.
--
-- 3. app_instance_boots: one row per app instance (host:pid) with when it
--    started its sideband watch. Read by the gap watch only: with
--    sideband_gap_enforcement on, a call is not ended as unmonitored while an
--    instance booted within the restart grace, because that instance re-attaches
--    to live calls a few seconds after it boots. Rows older than a day are
--    pruned by the next boot. No participant data.
--
-- 4. The session_integrity_flags view (migration 141, as redefined by 147) is
--    redefined with ONE change: a sideband_gap event whose reason is
--    'declared_after_call_finished' does not set the sideband_gap flag. That
--    reason is written when a gap was declared on a call that an instance had
--    in fact seen finish (its record of the finish could not be written in
--    time): the declaration is kept on the record, corrected, and is not a
--    monitoring gap. Every other column and term is 147's, text for text
--    (src/server/db/harnessState.view.test.ts fails if they drift). A later
--    migration that redefines the view must keep this term. Requires 141 and
--    147 and refuses to run without them.
--
-- 5. Two switch rows in system_config, seeded OFF. The code treats an absent
--    row exactly like these. Never overwrites an existing row.

BEGIN;

DO $requires$
BEGIN
  IF to_regclass('session_integrity_flags') IS NULL OR to_regclass('session_integrity_events') IS NULL THEN
    RAISE EXCEPTION 'migration 154 needs session_integrity_flags: apply 141_session_integrity.sql first';
  END IF;
  IF to_regclass('session_config_records') IS NULL THEN
    RAISE EXCEPTION 'migration 154 needs session_config_records: apply 140 and 147 first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_name = 'session_integrity_flags' AND column_name = 'version_record_missing') THEN
    RAISE EXCEPTION 'migration 154 needs the version_record_missing flag: apply 147_version_record_missing_flag.sql first';
  END IF;
END
$requires$;

CREATE TABLE IF NOT EXISTS owed_safety_steers (
  owed_id          BIGSERIAL PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES therapy_sessions(session_id) ON DELETE CASCADE,
  kind             VARCHAR(24) NOT NULL CHECK (kind IN ('safety_protocol', 'risk_steering', 'risk_check_required')),
  turn_message_id  BIGINT REFERENCES messages(message_id) ON DELETE SET NULL,
  steer_text       TEXT NOT NULL,
  detail           JSONB NOT NULL DEFAULT '{}'::jsonb,
  state            VARCHAR(12) NOT NULL DEFAULT 'owed' CHECK (state IN ('owed', 'injected', 'dropped')),
  outcome_reason   VARCHAR(24) CHECK (outcome_reason IS NULL
                                      OR outcome_reason IN ('call_ended', 'expired', 'superseded')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_attempt_at  TIMESTAMPTZ,
  claimed_until    TIMESTAMPTZ,
  claimed_by       VARCHAR(80),
  requested_at     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at      TIMESTAMPTZ,
  CONSTRAINT owed_safety_steers_resolution_check
    CHECK ((state = 'owed' AND resolved_at IS NULL AND outcome_reason IS NULL)
        OR (state = 'injected' AND resolved_at IS NOT NULL AND outcome_reason IS NULL)
        OR (state = 'dropped' AND resolved_at IS NOT NULL AND outcome_reason IS NOT NULL))
);

-- One open debt per session and kind: a second request replaces the first.
CREATE UNIQUE INDEX IF NOT EXISTS idx_owed_safety_steers_open
  ON owed_safety_steers (session_id, kind) WHERE state = 'owed';
CREATE INDEX IF NOT EXISTS idx_owed_safety_steers_session_id ON owed_safety_steers (session_id);
CREATE INDEX IF NOT EXISTS idx_owed_safety_steers_turn_message_id
  ON owed_safety_steers (turn_message_id) WHERE turn_message_id IS NOT NULL;

COMMENT ON TABLE owed_safety_steers IS
  'Harness PRD row 18: clinical steers the crisis pipeline asked for on a voice session that were not confirmed injected. Delivered once by whichever app instance holds the sideband, or dropped with a reason. Holds no participant text.';
COMMENT ON COLUMN owed_safety_steers.steer_text IS
  'The instruction as the pipeline composed it (code wording and a risk score). Never participant text.';
COMMENT ON COLUMN owed_safety_steers.turn_message_id IS
  'The newest participant turn stored when the steer was requested; NULL for a pre-session check-in or when it could not be read.';
COMMENT ON COLUMN owed_safety_steers.detail IS
  'Enums and numbers only (riskScore, severity, subject, crisisLine, channel).';

CREATE TABLE IF NOT EXISTS sideband_watch (
  session_id       TEXT PRIMARY KEY REFERENCES therapy_sessions(session_id) ON DELETE CASCADE,
  seen_at          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  seen_by          VARCHAR(80),
  unmonitored_at   TIMESTAMPTZ,
  unmonitored_gap_ms BIGINT,
  unmonitored_basis  VARCHAR(24),
  enforced         BOOLEAN,
  recovered_at     TIMESTAMPTZ,
  last_gap_ms      BIGINT,
  closed_at        TIMESTAMPTZ,
  closed_reason    VARCHAR(24),
  enforce_pending  BOOLEAN NOT NULL DEFAULT FALSE
);
ALTER TABLE sideband_watch ADD COLUMN IF NOT EXISTS enforce_pending BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_sideband_watch_seen_at ON sideband_watch (seen_at);
CREATE INDEX IF NOT EXISTS idx_sideband_watch_unmonitored
  ON sideband_watch (unmonitored_at) WHERE unmonitored_at IS NOT NULL;

COMMENT ON TABLE sideband_watch IS
  'Harness PRD row 18: when any app instance last held an open monitoring connection for a voice session (heartbeat), and whether a sustained gap on a session with risk on record or an owed steer was declared unmonitored. Numbers and timestamps only.';

CREATE TABLE IF NOT EXISTS app_instance_boots (
  instance   VARCHAR(80) PRIMARY KEY,
  booted_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_app_instance_boots_booted_at ON app_instance_boots (booted_at);

COMMENT ON TABLE app_instance_boots IS
  'Harness PRD row 18: when each app instance (host:pid) started its sideband watch. With sideband_gap_enforcement on, a call is not ended as unmonitored while an instance booted within the restart grace. No participant data.';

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

INSERT INTO system_config (config_key, config_value, description) VALUES
(
    'sideband_gap_enforcement',
    '{"enabled": false}'::jsonb,
    'Sideband gap enforcement (harness PRD row 18): when enabled, a live voice call whose monitoring connection has been down for the declared time, on a session with medium or high risk on record or a safety steer that is still owed, is ended the way an unmonitored session already is (the existing sideband_lost ending, message and on-call page), and a typed hand-off after a vendor cut treats a safety steer that was never injected, or an unmonitored gap, as risk unknown. Off: the gap and the owed steer are recorded and staff are alerted on the dashboards, and nothing a participant sees changes. Default off.'
),
(
    'ladder_completion_enforced',
    '{"enabled": false}'::jsonb,
    'Risk ladder completion (harness PRD row 19): when enabled, the structured risk-check ladder counts as done only when every step the requirement names is on record (ideation, plan, means, timeframe, intent, in any order; an ideation step logged none or low ends it, a plan step logged none or low leaves means out), the requirement is repeated while it is not (at most 3 times), and the model''s end_session is refused while a ladder that reached the model is incomplete. Off: one logged step still stops the requirement and the model may end; an incomplete ladder is recorded and flagged for staff either way. Default off.'
)
ON CONFLICT (config_key) DO NOTHING;

COMMIT;
