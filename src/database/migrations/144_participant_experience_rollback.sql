-- Rollback for 144_participant_experience.sql
-- Removes the three switch rows (the code treats an absent row as off, so
-- the participant app is as it was whatever the rows held) and drops the two
-- tables. Dropping them loses the recorded end reasons and the opening
-- contract acknowledgements: export them first if the study needs them.
BEGIN;
DELETE FROM system_config WHERE config_key IN ('opening_contract', 'perception_indicator', 'honest_endings');
DROP TABLE IF EXISTS session_endings;
DROP TABLE IF EXISTS opening_contract_acknowledgements;
COMMIT;
