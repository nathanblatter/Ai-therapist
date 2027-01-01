-- Rollback 166: drop knowledge_chunks program/org scope and restore practice_assignments kind CHECK.

BEGIN;

DROP INDEX IF EXISTS idx_knowledge_program_org;
ALTER TABLE knowledge_chunks DROP CONSTRAINT IF EXISTS knowledge_chunks_program_type_check;
ALTER TABLE knowledge_chunks DROP COLUMN IF EXISTS organization_id;
ALTER TABLE knowledge_chunks DROP COLUMN IF EXISTS program_type;

UPDATE practice_assignments
   SET kind = 'custom'
 WHERE kind IN ('action_step', 'referral', 'document_prep', 'appointment');

ALTER TABLE practice_assignments DROP CONSTRAINT IF EXISTS practice_assignments_kind_check;
ALTER TABLE practice_assignments
  ADD CONSTRAINT practice_assignments_kind_check
  CHECK (kind IN ('worksheet', 'exercise', 'observation', 'custom'));

COMMIT;
