-- Migration 163: separate organization custody (kind) from domain program_type.
-- Date: 2027-01-01
--
-- organizations.kind gains 'service' for live non-research human-services /
-- welfare agencies (no IRB study pipelines, no sandbox suppression).
-- organizations.program_type selects the domain behavior ('therapy' default for
-- all existing rows so irb-study and practice orgs are unchanged; 'welfare' for
-- non-therapy casework and human-services programs).
--
-- Additive and idempotent.

BEGIN;

DO $$
DECLARE
  con_name TEXT;
BEGIN
  IF to_regclass('public.organizations') IS NULL THEN
    RAISE EXCEPTION 'Migration 163 needs organizations (migration 069).';
  END IF;

  -- Drop existing kind CHECK constraint (auto-named organizations_kind_check in 069).
  FOR con_name IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.organizations'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ILIKE '%kind%'
  LOOP
    EXECUTE format('ALTER TABLE organizations DROP CONSTRAINT %I', con_name);
  END LOOP;

  ALTER TABLE organizations
    ADD CONSTRAINT organizations_kind_check
    CHECK (kind IN ('research', 'practice', 'service', 'sandbox'));
END $$;

ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS program_type TEXT NOT NULL DEFAULT 'therapy';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.organizations'::regclass
       AND conname = 'organizations_program_type_check'
  ) THEN
    ALTER TABLE organizations
      ADD CONSTRAINT organizations_program_type_check
      CHECK (program_type IN ('therapy', 'welfare'));
  END IF;
END $$;

COMMENT ON COLUMN organizations.kind IS
  'Custody/governance class: research (IRB study), practice (therapist practice), service (non-research agency/welfare program), sandbox (ephemeral demo).';
COMMENT ON COLUMN organizations.program_type IS
  'Domain behavior preset: therapy (clinical companion, SOAP, screeners) or welfare (non-therapy case support, configurable welfare domains, case summaries).';

COMMIT;
