-- Rollback 164: drop organization_config table.

BEGIN;

DROP TABLE IF EXISTS organization_config;

COMMIT;
