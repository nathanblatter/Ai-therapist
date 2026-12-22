-- Rollback for 142_end_session_crisis_guard_strict.sql
-- Removes the switch row. The code treats an absent row as off, so this
-- restores the guard as it was before ai-therapist-487 whatever the row held.
BEGIN;
DELETE FROM system_config WHERE config_key = 'end_session_crisis_guard_strict';
COMMIT;
