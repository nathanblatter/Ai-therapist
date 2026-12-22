-- Rollback for 149_crisis_resource_emits.sql
-- Drops the record of crisis cards sent (it cannot be regenerated). The app
-- tolerates the table being absent: the write is dropped with a log and the
-- session trace says the send is not recorded.
BEGIN;
DROP TABLE IF EXISTS crisis_resource_emits;
COMMIT;
