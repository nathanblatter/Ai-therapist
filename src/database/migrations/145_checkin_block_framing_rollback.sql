-- Rollback for 145_checkin_block_framing.sql
-- Removes the switch row. The code treats an absent row as off, so this
-- restores the prompt as it was before ai-therapist-489's framing whatever
-- the row held.
BEGIN;
DELETE FROM system_config WHERE config_key = 'checkin_block_framing';
COMMIT;
