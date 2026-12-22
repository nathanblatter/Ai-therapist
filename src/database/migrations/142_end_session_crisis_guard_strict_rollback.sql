-- Rollback for 142_end_session_crisis_guard_strict.sql
-- Removes the switch row. The code treats an absent row as off, so this
-- restores the guard as it was before ai-therapist-487 whatever the row held.
-- Restores migration 118's action_type list; the anomaly rows must go first
-- or the restored CHECK would reject the table (the same shape as 118's own
-- rollback). The code then falls back to a log line and a live admin event.
BEGIN;
DELETE FROM system_config WHERE config_key = 'end_session_crisis_guard_strict';

DELETE FROM intervention_actions WHERE action_type = 'safety_tool_call_anomaly';

ALTER TABLE intervention_actions DROP CONSTRAINT IF EXISTS intervention_actions_action_type_check;
ALTER TABLE intervention_actions ADD CONSTRAINT intervention_actions_action_type_check
  CHECK (action_type IN (
    'low_risk_resources', 'medium_risk_alert', 'high_risk_emergency',
    'supervisor_review', 'clinical_review', 'handoff_initiated',
    'monitoring_increased', 'external_api_called', 'auto_flag', 'manual_flag',
    'risk_steering', 'ai_escalation', 'crisis_sms_alert', 'safety_protocol',
    'eligibility_minor_end', 'voice_refusal_recovery', 'model_end_refused',
    'model_end_participant_requested', 'crisis_timer_extended'
  ));
COMMIT;
