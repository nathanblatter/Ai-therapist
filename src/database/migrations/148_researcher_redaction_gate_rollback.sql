-- Rollback for migration 148 (researcher redaction gate).
--
-- Removes the switch row and the duty index. With the row gone the gate reads
-- as off, which is the behaviour before the migration. The duty declarations
-- themselves are rows of the append-only data-access audit and are kept.

BEGIN;

DROP INDEX IF EXISTS idx_data_access_log_monitoring_duty;

DELETE FROM system_config WHERE config_key = 'researcher_redaction_gate';

COMMIT;
