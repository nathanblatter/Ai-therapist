-- Rollback for 145_checkin_input_switches.sql
-- Removes the two switch rows. The code treats an absent row as off, so this
-- restores the prompt as it was before ai-therapist-489 whatever the rows held.
BEGIN;
DELETE FROM system_config WHERE config_key IN ('checkin_prompt_screen', 'checkin_block_framing');
COMMIT;
