-- Rollback for 141_session_integrity.sql
-- Drops the integrity events (they cannot be regenerated) and the per-turn
-- assessment status. The app tolerates all three being absent.
BEGIN;
DROP VIEW IF EXISTS session_integrity_flags;
DROP TABLE IF EXISTS session_integrity_events;
ALTER TABLE risk_score_history DROP CONSTRAINT IF EXISTS risk_score_history_assessment_status_check;
ALTER TABLE risk_score_history DROP COLUMN IF EXISTS assessment_status;
COMMIT;
