-- Rollback for 155_output_content_guard.sql
-- Removes the two switch rows and the record. The code treats an absent row as off
-- and a missing table as "not recorded", so this restores the behaviour
-- before the output content guard whatever the row held. Destroys the guard's
-- records, including any withheld text not yet wiped.
BEGIN;
DROP TABLE IF EXISTS output_guard_events;
DELETE FROM system_config WHERE config_key IN ('output_content_guard', 'output_content_guard_shadow');
COMMIT;
