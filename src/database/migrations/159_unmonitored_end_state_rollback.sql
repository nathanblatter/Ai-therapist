-- Rollback for 159_unmonitored_end_state.sql
-- Drops the seven columns and removes the kind from the CHECK, keeping every
-- other kind it allows. Rows of that kind are deleted first (the CHECK would
-- reject them); they cannot be regenerated. The app tolerates all of it being
-- absent (see the migration's header).
BEGIN;

-- The heartbeat of every live voice call writes sideband_watch. An ALTER that
-- waits behind one long read makes every write queue behind the ALTER, and
-- calls would read as unmonitored. Give up instead; run it again.
SET LOCAL lock_timeout = '3s';

ALTER TABLE IF EXISTS sideband_watch DROP COLUMN IF EXISTS end_paged_at;
ALTER TABLE IF EXISTS sideband_watch DROP COLUMN IF EXISTS end_page_delivered;
ALTER TABLE IF EXISTS sideband_watch DROP COLUMN IF EXISTS end_correction_at;
ALTER TABLE IF EXISTS sideband_watch DROP COLUMN IF EXISTS end_attempts;
ALTER TABLE IF EXISTS sideband_watch DROP COLUMN IF EXISTS end_first_failed_at;
ALTER TABLE IF EXISTS sideband_watch DROP COLUMN IF EXISTS end_next_attempt_at;
ALTER TABLE IF EXISTS sideband_watch DROP COLUMN IF EXISTS end_incident_at;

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
   WHERE m[1] NOT IN ('monitoring_state_unknown');
  IF kinds IS NULL OR array_length(kinds, 1) < 1 THEN
    RAISE EXCEPTION 'Rollback 159: could not read the allowed kinds from "%".', current_def;
  END IF;

  DELETE FROM session_integrity_events WHERE kind IN ('monitoring_state_unknown');
  ALTER TABLE session_integrity_events DROP CONSTRAINT session_integrity_events_kind_check;
  EXECUTE format(
    'ALTER TABLE session_integrity_events ADD CONSTRAINT session_integrity_events_kind_check CHECK (kind IN (%s))',
    (SELECT string_agg(quote_literal(x), ', ') FROM unnest(kinds) AS x)
  );
END $$;

COMMIT;
