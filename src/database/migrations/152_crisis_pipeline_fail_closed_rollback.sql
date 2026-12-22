-- Rollback of migration 152 (crisis pipeline fail-closed).
--
-- Drops vendor_cut_evidence. The 'turn_never_assessed' kind is taken out of
-- the session_integrity_events CHECK only when no row uses it (otherwise the
-- constraint could not be re-added; the rows are a record and are kept).
-- Roll the code back first: with the table gone the code only logs that cut
-- evidence is not stored, and an event of the removed kind is rejected and
-- logged as lost.

BEGIN;

DROP TABLE IF EXISTS vendor_cut_evidence;

DO $kinds$
DECLARE
  existing text;
  kinds text[];
BEGIN
  IF to_regclass('session_integrity_events') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM session_integrity_events WHERE kind = 'turn_never_assessed') THEN
    RAISE NOTICE 'rollback 152: turn_never_assessed rows exist; the kind stays allowed';
    RETURN;
  END IF;
  SELECT pg_get_constraintdef(c.oid) INTO existing
    FROM pg_constraint c
   WHERE c.conrelid = 'session_integrity_events'::regclass
     AND c.conname = 'session_integrity_events_kind_check';
  IF existing IS NULL THEN
    RETURN;
  END IF;
  SELECT array_agg(DISTINCT m[1]) INTO kinds
    FROM regexp_matches(existing, '''([a-z0-9_]+)''', 'g') AS m
   WHERE m[1] <> 'turn_never_assessed';
  ALTER TABLE session_integrity_events DROP CONSTRAINT session_integrity_events_kind_check;
  EXECUTE format(
    'ALTER TABLE session_integrity_events ADD CONSTRAINT session_integrity_events_kind_check CHECK (kind IN (%s))',
    (SELECT string_agg(quote_literal(k), ', ' ORDER BY k) FROM unnest(kinds) AS k)
  );
END
$kinds$;

COMMIT;
