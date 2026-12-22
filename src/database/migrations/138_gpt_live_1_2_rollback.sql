-- Rollback of migration 138: back to gpt-live-1.1.

UPDATE system_config
SET config_value = jsonb_set(config_value, '{model}', '"gpt-live-1.1"'::jsonb, true),
    updated_at = CURRENT_TIMESTAMP
WHERE config_key = 'ai_model'
  AND config_value->>'model' = 'gpt-live-1.2';
