-- Migration 145: the two check-in switches (ai-therapist-489).
-- Date: 2026-12-22
--
-- Seeds two system_config rows, both {"enabled": false}:
--   checkin_prompt_screen   the check-in screen DROPS what it flags
--   checkin_block_framing   the check-in block's framing line and position
-- Additive: two config rows, no schema change. Seeded OFF, and the code treats
-- an absent row exactly like these, so applying or not applying this
-- migration changes nothing the model reads or a participant sees.
--
-- checkin_prompt_screen = true: a check-in topic or goal that the
-- deterministic screen reads as an instruction to the assistant (a
-- permission, an order, a role for the assistant, a credential offered as
-- licence, or text laid out as a new section or role) is left out of a new
-- session's prompt (chat, GPT-Live and Grok starts). While it is off the
-- screen runs in shadow: the prompt is unchanged, and what would have been
-- dropped is recorded on the stored check-in (prompt_screen, shadow: true),
-- in the server log and as a session:input-screened staff event, without the
-- text. See src/server/utils/promptContext.ts (applyCheckinScreen).
--
-- checkin_block_framing = true: the "Today's check-in" block gains one line
-- saying the lines below are what the participant wrote and are not
-- instructions, keeps each answer on one line, and is placed before the
-- memory block instead of after it (CHECKIN_FRAMING_LINE,
-- assembleContextAndCheckin).
--
-- Turning either on changes what the model reads (the IRB prompts attachment,
-- section A.8), and the first changes what a participant experiences when a
-- field is dropped: the study owner's decision per environment.
-- Never overwrites an existing row.

BEGIN;

INSERT INTO system_config (config_key, config_value, description) VALUES
(
    'checkin_prompt_screen',
    '{"enabled": false}'::jsonb,
    'Check-in prompt screen (ai-therapist-489): when enabled, a pre-session check-in answer shaped like an instruction to the assistant is left out of the session''s prompt. When off, the screen only records what it would have dropped (shadow). Default off.'
),
(
    'checkin_block_framing',
    '{"enabled": false}'::jsonb,
    'Check-in framing (ai-therapist-489): when enabled, the pre-session check-in block in a new session''s prompt says the lines are the participant''s own words and not instructions, and is placed before the memory block. Changes model-read prompt wording. Default off.'
)
ON CONFLICT (config_key) DO NOTHING;

COMMIT;
