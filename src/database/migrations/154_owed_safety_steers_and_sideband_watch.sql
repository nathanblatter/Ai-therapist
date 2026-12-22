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
--    (session.closed, a normal socket close, or the server ending it): a
--    finished call is never judged, even while the therapy session row is
--    still active (a participant who closed the tab). Only a call the vendor
--    may still consider live, or whose state nobody saw, can be a gap.
--    Numbers and timestamps only.
--
-- 3. Two switch rows in system_config, seeded OFF. The code treats an absent
--    row exactly like these. Never overwrites an existing row.

BEGIN;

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
  closed_reason    VARCHAR(24)
);

CREATE INDEX IF NOT EXISTS idx_sideband_watch_seen_at ON sideband_watch (seen_at);
CREATE INDEX IF NOT EXISTS idx_sideband_watch_unmonitored
  ON sideband_watch (unmonitored_at) WHERE unmonitored_at IS NOT NULL;

COMMENT ON TABLE sideband_watch IS
  'Harness PRD row 18: when any app instance last held an open monitoring connection for a voice session (heartbeat), and whether a sustained gap on a session with risk on record or an owed steer was declared unmonitored. Numbers and timestamps only.';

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
