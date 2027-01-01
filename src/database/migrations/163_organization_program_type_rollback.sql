-- Rollback 163: remove organizations.program_type and restore 3-value kind CHECK.
-- Any 'service' organizations must be migrated or deleted before running rollback.

BEGIN;

ALTER TABLE organizations DROP CONSTRAINT IF EXISTS organizations_program_type_check;
ALTER TABLE organizations DROP COLUMN IF EXISTS program_type;

ALTER TABLE organizations DROP CONSTRAINT IF EXISTS organizations_kind_check;
ALTER TABLE organizations
  ADD CONSTRAINT organizations_kind_check
  CHECK (kind IN ('research', 'practice', 'sandbox'));

COMMIT;
