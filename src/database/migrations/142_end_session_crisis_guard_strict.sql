-- Migration 142: the strict end_session crisis guard's switch (ai-therapist-487).
-- Date: 2026-12-22
--
-- Seeds system_config.end_session_crisis_guard_strict = {"enabled": false}.
-- Additive: one config row, no schema change. Seeded OFF, and the code treats
-- an absent row exactly like this one, so applying or not applying this
-- migration changes nothing a participant or the on-call sees.
--
-- With enabled = true, the end_session tool's crisis guard
-- (toolRegistry.service.ts refuseCrisisEnd) stops trusting three things:
--   1. a crisis-state read that fails, is slow or finds no session row is
--      treated as a crisis (the end is refused), and a crisis signal the
--      server process saw in the last 10 minutes counts even when the
--      database does not show the flag yet;
--   2. the model's own `participant_requested: true` ends a crisis session
--      only when one of the participant's two latest turns reads as a request
--      to stop (utils/stopRequestScreen.ts, code, no model); otherwise the
--      end is refused with the existing "stay with them" tool result;
--   3. a server end grant (time limit, admin wind-down, admin trigger) covers
--      a model end for 90 seconds instead of 10 minutes, and not at all when a
--      crisis signal arrived after it was issued.
-- The participant's own End button is not affected by any of this.
--
-- Turning it on changes when a voice session in crisis ends: the study
-- owner's decision per environment. Never overwrites an existing row.

BEGIN;

INSERT INTO system_config (config_key, config_value, description) VALUES
(
    'end_session_crisis_guard_strict',
    '{"enabled": false}'::jsonb,
    'Strict end_session crisis guard (ai-therapist-487): when enabled, a model-initiated end of a session in crisis is refused when the crisis state cannot be read, when the model says the participant asked to stop but the participant''s latest turns do not, and when the server''s end grant is older than 90 seconds or predates the crisis. Default off.'
)
ON CONFLICT (config_key) DO NOTHING;

COMMIT;
