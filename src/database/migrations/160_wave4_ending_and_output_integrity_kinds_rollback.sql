-- Rollback for 160_wave4_ending_and_output_integrity_kinds.sql
-- Removes the three kinds from the CHECK, keeping every other kind it allows.
-- Rows of the three kinds are deleted first (the CHECK would reject them); they
-- cannot be regenerated. The app tolerates the kinds being absent: the write
-- is dropped and logged.
BEGIN;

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
   WHERE m[1] NOT IN ('ending_recorded_late', 'output_unscreened_crisis_reply', 'age_confirm_failed');
  IF kinds IS NULL OR array_length(kinds, 1) < 1 THEN
    RAISE EXCEPTION 'Rollback 160: could not read the allowed kinds from "%".', current_def;
  END IF;

  DELETE FROM session_integrity_events WHERE kind IN ('ending_recorded_late', 'output_unscreened_crisis_reply', 'age_confirm_failed');
  ALTER TABLE session_integrity_events DROP CONSTRAINT session_integrity_events_kind_check;
  EXECUTE format(
    'ALTER TABLE session_integrity_events ADD CONSTRAINT session_integrity_events_kind_check CHECK (kind IN (%s))',
    (SELECT string_agg(quote_literal(x), ', ') FROM unnest(kinds) AS x)
  );
END $$;

COMMIT;
