-- Rollback for 140_session_config_records.sql
-- Drops every stored version record and the prompt wording they point to.
-- Neither can be regenerated: a record is a capture of the configuration at a
-- moment that has passed. Take a backup first, and prefer rolling forward.
--
-- If migration 147 is applied, the session_integrity_flags view reads
-- session_config_records and this rollback stops at the DROP TABLE: roll 147
-- back first (147_version_record_missing_flag_rollback.sql).
BEGIN;
DROP TABLE IF EXISTS session_config_records;
DROP TABLE IF EXISTS prompt_versions;
COMMIT;
