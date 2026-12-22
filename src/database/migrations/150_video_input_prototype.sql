-- Migration 150: the video input prototype switch (harness PRD, "Video",
-- staged path step 1). STAGE ONLY, NOT PART OF THE STUDY.
-- Date: 2026-12-22
--
-- Additive and idempotent. One switch row in system_config, seeded OFF. The
-- code treats an absent row exactly like this one, so applying or not
-- applying this migration changes nothing anyone sees.
--
--   video_input_prototype   camera input for the assistant during a grounding
--                           exercise, granted per exercise, nothing stored.
--
-- The switch is one of three locks, and by itself it opens nothing: the
-- server also requires the stage deployment (DEMO_SITE=true, which prod never
-- sets) and a signed-in demo or sandbox account
-- (src/server/services/videoPrototype.service.ts). Turning it on in prod
-- therefore does nothing. Never overwrites an existing row.
--
-- No table, no column: grant events (offered, accepted, declined, started,
-- stopped) are rows in the existing client_events table (migration 059), kind
-- video_grant_*. No picture is stored anywhere.

BEGIN;

INSERT INTO system_config (config_key, config_value, description) VALUES
(
    'video_input_prototype',
    '{"enabled": false}'::jsonb,
    'Video input prototype (harness PRD, Video step 1). STAGE ONLY, not part of the study. When enabled AND the deployment is stage (DEMO_SITE=true) AND the account is a signed-in demo or sandbox account, a grounding exercise in a voice call may ask to use the camera as input for the assistant, for that exercise only. Nothing from the camera is stored. Has no effect in prod. Default off.'
)
ON CONFLICT (config_key) DO NOTHING;

COMMIT;
