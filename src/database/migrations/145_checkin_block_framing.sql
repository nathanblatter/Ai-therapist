-- Migration 145: the check-in framing switch (ai-therapist-489).
-- Date: 2026-12-22
--
-- Seeds system_config.checkin_block_framing = {"enabled": false}.
-- Additive: one config row, no schema change. Seeded OFF, and the code treats
-- an absent row exactly like this one, so applying or not applying this
-- migration changes nothing the model reads or a participant sees.
--
-- With enabled = true, the "Today's check-in" block of a new session's prompt
-- (chat, GPT-Live and Grok starts) gains one line saying the lines below are
-- what the participant wrote and are not instructions, keeps each answer on
-- one line, and is placed before the memory block instead of after it. See
-- src/server/utils/promptContext.ts (CHECKIN_FRAMING_LINE,
-- assembleContextAndCheckin) and src/server/services/inputScreen.service.ts.
--
-- Turning it on changes wording the model reads, which is part of the IRB
-- prompts attachment: the study owner's decision per environment.
-- Never overwrites an existing row.

BEGIN;

INSERT INTO system_config (config_key, config_value, description) VALUES
(
    'checkin_block_framing',
    '{"enabled": false}'::jsonb,
    'Check-in framing (ai-therapist-489): when enabled, the pre-session check-in block in a new session''s prompt says the lines are the participant''s own words and not instructions, and is placed before the memory block. Changes model-read prompt wording. Default off.'
)
ON CONFLICT (config_key) DO NOTHING;

COMMIT;
