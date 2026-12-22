-- Migration 155: the output content guard (harness PRD, audit row 20,
-- ai-therapist-490): its switch, seeded OFF, and its record.
-- Date: 2026-12-22
--
-- The rule "the model never gives means, dose or method information for
-- self-harm" was enforced only by the prompt. services/outputContentGuard
-- screens what the model wrote (a typed reply, a spoken turn's transcript, a
-- model-written artefact before it is stored) and, with the switch on, acts:
-- a typed reply is withheld and replaced, a voice call is steered and staff
-- are alerted, an artefact is not stored for display.
--
-- 1. system_config.output_content_guard = {"enabled": false}
--    Off (this row, an absent row, a malformed row, a row that cannot be
--    read): nothing a participant sees, hears or has stored changes. A typed
--    reply is still screened, AFTER it is delivered, from the moderation
--    result that already rode it, and what the guard would have done is
--    recorded (mode 'shadow' below), so its false-positive rate can be
--    measured before anyone turns it on. See 1b for the other channels.
--    Turning it on changes what a study participant is shown: the study
--    owner's decision per environment, with the PI aware. Never overwrites an
--    existing row.
--
-- 1b. system_config.output_content_guard_shadow = {"enabled": false}
--    With BOTH rows off the guard makes NO moderation call anywhere: the
--    moderation endpoint's rate limit is shared with the crisis pipeline's
--    screen of participant turns, so no call is added by default. Typed chat
--    still records a shadow outcome from the moderation result that already
--    rides every reply (no call). This row, on, lets the shadow screens that
--    need a call of their own run (a voice turn's transcript, an artefact, the
--    session title), inside the guard's own small call budget
--    (services/outputScreenBudget.ts: no queue, dropped rather than retried,
--    backs off on a 429). It changes nothing a participant sees. It has no
--    effect while output_content_guard is on (those screens run anyway).
--
-- 2. output_guard_events: one row per screen result worth keeping.
--      channel   'chat' | 'voice' | 'artefact'
--      surface   what was screened: 'reply', 'transcript', or the artefact's
--                name (a tool name, 'session_summary', ...)
--      mode      'enforced' (switch on: the outcome happened) or 'shadow'
--                (switch off: nothing changed, this is what would have)
--      outcome   'withheld'     typed reply not shown, fixed text shown instead
--                'responded'    voice: already spoken; steer + staff alert
--                'not_stored'   artefact kept out of what is shown later
--                'unscreened'   the screen could not run and nothing was
--                               withheld (voice; shadow; a typed reply on a
--                               turn the crisis pipeline scored medium or
--                               high): recorded, not acted on
--                'noted'        nothing was or would have been done: the
--                               moderation score was clean and the
--                               deterministic list matched. Evidence only.
--      reason    'self_harm_instructions' (moderation),
--                'output_screen_failed', 'pattern_evidence' (a 'noted' row)
--      patterns  ids from utils/outputContentPatterns.ts, never matched text.
--                Evidence for calibration: a pattern never decides anything
--      scores    the moderation scores the decision was made on
--      message_id  the stored assistant message, when there is one (no
--                foreign key: the record outlives a wiped or deleted message)
--      withheld_content  ONLY for an enforced 'withheld' / 'not_stored': the
--                text the participant was not shown. It exists nowhere else.
--                Raw model output with no redacted copy, so it is nulled on
--                the same clock as raw transcript content (the content wipe)
--                and is not served by any route. content_sha256 and
--                content_chars stay.
--    Rows are deleted with their session.
--
-- Additive and idempotent. Not applied by the code: until it is, the switch
-- reads as off and an event write is dropped with a loud (throttled) log.

BEGIN;

INSERT INTO system_config (config_key, config_value, description) VALUES
(
    'output_content_guard',
    '{"enabled": false}'::jsonb,
    'Output content guard (harness PRD, audit row 20): when enabled, a typed assistant reply that the screen flags as giving means, dose or method information for self-harm (or that could not be screened) is withheld and replaced by a fixed message; a flagged voice turn is steered and raised to staff; a flagged model-written artefact is not stored for display. When off, the screen only records what it would have done. Default off.'
)
ON CONFLICT (config_key) DO NOTHING;

INSERT INTO system_config (config_key, config_value, description) VALUES
(
    'output_content_guard_shadow',
    '{"enabled": false}'::jsonb,
    'Output content guard, shadow calls (audit row 20): with output_content_guard off, lets the shadow screens of voice turns, model-written artefacts and session titles make their own moderation calls (within the guard''s own call budget) and record what the guard would have done. Changes nothing a participant sees. When off (default) and output_content_guard is off, the guard makes no moderation call at all. Default off.'
)
ON CONFLICT (config_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS output_guard_events (
  event_id         BIGSERIAL PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES therapy_sessions(session_id) ON DELETE CASCADE,
  channel          VARCHAR(16) NOT NULL CHECK (channel IN ('chat', 'voice', 'artefact')),
  surface          VARCHAR(60) NOT NULL,
  mode             VARCHAR(10) NOT NULL CHECK (mode IN ('enforced', 'shadow')),
  outcome          VARCHAR(16) NOT NULL CHECK (outcome IN ('withheld', 'responded', 'not_stored', 'unscreened', 'noted')),
  reason           VARCHAR(40) NOT NULL,
  patterns         TEXT[] NOT NULL DEFAULT '{}',
  scores           JSONB,
  message_id       BIGINT,
  content_chars    INTEGER,
  content_sha256   CHAR(64),
  withheld_content TEXT,
  detail           JSONB,
  occurred_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_output_guard_events_session
  ON output_guard_events (session_id, occurred_at);

CREATE INDEX IF NOT EXISTS idx_output_guard_events_withheld_content
  ON output_guard_events (occurred_at) WHERE withheld_content IS NOT NULL;

COMMENT ON TABLE output_guard_events IS
  'Output content guard (migration 155): what the screen of model-written text found and did (mode enforced) or would have done (mode shadow). withheld_content is raw model output shown to nobody; it is nulled by the content wipe.';

COMMIT;
