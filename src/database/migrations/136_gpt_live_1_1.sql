-- Migration 136: move the voice model from gpt-live-1 to gpt-live-1.1.
-- Date: 2026-12-01
--
-- gpt-live-1.1 is OpenAI's current GPT-Live voice model (more accurate
-- transcription, steadier voice across languages), billed at the same
-- per-minute rate. Sessions already running keep the model they started
-- with; session_configurations.ai_model records the id per session, so the
-- boundary is verifiable afterwards (docs/model-pinning.md).
--
-- Only a row that still names gpt-live-1 is moved: an environment that was
-- deliberately set to another model (Grok Voice, a different GPT-Live id) is
-- left alone, and re-running this is a no-op.
--
-- Rollback: 136_gpt_live_1_1_rollback.sql, or set the model back in
-- Admin > System Config. No redeploy either way.

UPDATE system_config
SET config_value = jsonb_set(config_value, '{model}', '"gpt-live-1.1"'::jsonb, true),
    updated_at = CURRENT_TIMESTAMP
WHERE config_key = 'ai_model'
  AND config_value->>'model' = 'gpt-live-1';
