-- Rollback for 154_owed_safety_steers_and_sideband_watch.sql
-- Drops the owed-steer and sideband-watch records (they cannot be
-- regenerated) and the two switch rows. The app tolerates all of them being
-- absent: owed steers fall back to process memory and both switches read off.
BEGIN;
DROP TABLE IF EXISTS owed_safety_steers;
DROP TABLE IF EXISTS sideband_watch;
DELETE FROM system_config WHERE config_key IN ('sideband_gap_enforcement', 'ladder_completion_enforced');
COMMIT;
