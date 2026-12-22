-- Rollback for 139_vendor_cut_screening_floor.sql
-- Removes the switch row. The code treats an absent row as off, so this
-- restores the behaviour before ai-therapist-482 whatever the row held.
BEGIN;
DELETE FROM system_config WHERE config_key = 'vendor_cut_screening_floor';
COMMIT;
