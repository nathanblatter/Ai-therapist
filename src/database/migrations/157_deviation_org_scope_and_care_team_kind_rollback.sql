-- Rollback for 157_deviation_org_scope_and_care_team_kind.sql
--
-- 1. Drops protocol_deviations.organization_id (and its index). Which
--    organisation each deviation belonged to is lost and cannot be
--    regenerated; every row is again visible to every organisation's
--    researchers once the application is rolled back too. The application at
--    this migration's release tolerates the column being absent (it serves
--    the study organisation only).
-- 2. Removes the kind from the CHECK, keeping every other kind it allows.
--    Rows of that kind are deleted first (the CHECK would reject them); they
--    cannot be regenerated. The app tolerates the kind being absent: the
--    write is dropped, logged and counted.
BEGIN;

DROP INDEX IF EXISTS idx_protocol_deviations_org_status;
ALTER TABLE IF EXISTS protocol_deviations DROP COLUMN IF EXISTS organization_id;

DO $$
DECLARE
  current_def TEXT;
  kinds TEXT[];
BEGIN
  IF to_regclass('public.session_integrity_events') IS NULL THEN
    RETURN;
  END IF;
  SELECT pg_get_constraintdef(c.oid) INTO current_def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.session_integrity_events'::regclass
     AND c.conname = 'session_integrity_events_kind_check';
  IF current_def IS NULL THEN
    RETURN;
  END IF;

  SELECT array_agg(m[1] ORDER BY ord) INTO kinds
    FROM regexp_matches(current_def, '''([a-z0-9_]+)''', 'g') WITH ORDINALITY AS t(m, ord)
   WHERE m[1] NOT IN ('care_team_not_notified');
  IF kinds IS NULL OR array_length(kinds, 1) < 1 THEN
    RAISE EXCEPTION 'Rollback 157: could not read the allowed kinds from "%".', current_def;
  END IF;

  DELETE FROM session_integrity_events WHERE kind IN ('care_team_not_notified');
  ALTER TABLE session_integrity_events DROP CONSTRAINT session_integrity_events_kind_check;
  EXECUTE format(
    'ALTER TABLE session_integrity_events ADD CONSTRAINT session_integrity_events_kind_check CHECK (kind IN (%s))',
    (SELECT string_agg(quote_literal(x), ', ') FROM unnest(kinds) AS x)
  );
END $$;

COMMIT;
