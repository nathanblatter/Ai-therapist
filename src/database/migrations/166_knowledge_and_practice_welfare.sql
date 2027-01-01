-- Migration 166: program/org scoping for knowledge_chunks and welfare action-step
-- kinds for practice_assignments.
-- Date: 2027-01-01
--
-- 1. knowledge_chunks gains program_type (default 'therapy' for all existing
--    NIMH/CBT/ACT rows) and nullable organization_id so an agency can ingest
--    local community resources, benefits guides, and checklists without mixing
--    them into therapy psychoeducation or other organizations.
-- 2. practice_assignments.kind widens to accept welfare action-plan kinds
--    ('action_step', 'referral', 'document_prep', 'appointment') alongside
--    existing therapy kinds.

BEGIN;

ALTER TABLE knowledge_chunks
  ADD COLUMN IF NOT EXISTS program_type TEXT NOT NULL DEFAULT 'therapy',
  ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(org_id) ON DELETE CASCADE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.knowledge_chunks'::regclass
       AND conname = 'knowledge_chunks_program_type_check'
  ) THEN
    ALTER TABLE knowledge_chunks
      ADD CONSTRAINT knowledge_chunks_program_type_check
      CHECK (program_type IN ('therapy', 'welfare'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_knowledge_program_org
  ON knowledge_chunks (program_type, organization_id, kind)
  WHERE active IS TRUE;

COMMENT ON COLUMN knowledge_chunks.kind IS 'psychoeducation | worksheet | technique | resource | guide | checklist';
COMMENT ON COLUMN knowledge_chunks.program_type IS 'therapy | welfare (shared corpus scope when organization_id IS NULL)';
COMMENT ON COLUMN knowledge_chunks.organization_id IS 'Optional org-private knowledge/resource chunk; NULL = shared for program_type';

DO $$
DECLARE
  con_name TEXT;
BEGIN
  FOR con_name IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.practice_assignments'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ILIKE '%kind%'
  LOOP
    EXECUTE format('ALTER TABLE practice_assignments DROP CONSTRAINT %I', con_name);
  END LOOP;

  ALTER TABLE practice_assignments
    ADD CONSTRAINT practice_assignments_kind_check
    CHECK (kind IN (
      'worksheet', 'exercise', 'observation', 'custom',
      'action_step', 'referral', 'document_prep', 'appointment'
    ));
END $$;

COMMENT ON COLUMN practice_assignments.kind IS
  'worksheet | exercise | observation | custom | action_step | referral | document_prep | appointment';

COMMIT;
