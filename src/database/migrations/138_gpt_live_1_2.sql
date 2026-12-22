-- Migration 138: move the voice model from gpt-live-1.1 to gpt-live-1.2.
-- Date: 2026-12-21
--
-- gpt-live-1.2 is OpenAI's current GPT-Live voice model (released
-- 2026-12-18). It adds optional live video input, which this app does not
-- send: sessions stay audio only and bill at the same per-minute audio rate
-- as gpt-live-1.1 (docs/gpt-live.md, "gpt-live-1.2"). Sessions already
-- running keep the model they started with; session_configurations.ai_model
-- records the id per session, so the boundary is verifiable afterwards
-- (docs/model-pinning.md).
--
-- Only a row that still names gpt-live-1.1 is moved: an environment that was
-- deliberately set to another model (Grok Voice, gpt-live-1, a different
-- GPT-Live id) is left alone, and re-running this is a no-op.
--
-- Rollback: 138_gpt_live_1_2_rollback.sql, or set the model back in
-- Admin > System Config. No redeploy either way.

UPDATE system_config
SET config_value = jsonb_set(config_value, '{model}', '"gpt-live-1.2"'::jsonb, true),
    updated_at = CURRENT_TIMESTAMP
WHERE config_key = 'ai_model'
  AND config_value->>'model' = 'gpt-live-1.1';
