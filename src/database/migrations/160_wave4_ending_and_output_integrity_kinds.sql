-- Migration 160: three integrity event kinds (harness wave 4, package X4:
-- "endings name their cause; the output guard never passes silently").
-- Date: 2026-12-22
--
-- session_integrity_events.kind has a CHECK (migration 141). This adds:
--   ending_recorded_late            the record of how a session ended could
--                                   not be written when it ended (the write
--                                   failed or timed out) and was written by a
--                                   background retry (services/
--                                   sessionEnding.service.ts)
--   output_unscreened_crisis_reply  with the output content guard on, a typed
--                                   reply on a turn the crisis pipeline
--                                   scored medium or high (or the first turn
--                                   after a crisis text hand-off) could not
--                                   be screened and was shown all the same
--                                   (services/outputContentGuard.service.ts)
--   age_confirm_failed              the participant's words matched the
--                                   under-18 pattern screen and the check
--                                   did not finish: no confirmation could be
--                                   obtained, or handling its answer failed
--                                   (services/ageConfirmFailure.ts; `reason`
--                                   says which)
--
-- The new CHECK is built from the kinds the constraint ALREADY allows plus
-- these three, not from a list written here: another migration that added its
-- own kinds, applied before this one in any order, keeps them. (A migration
-- applied AFTER this one that rewrites the constraint from a fixed list must
-- include these three.) Additive and idempotent. Requires migration 141 and
-- refuses to run without it.
--
-- Until it is applied the three events are rejected by the old CHECK: the
-- write is dropped, logged loudly and counted on the health strip
-- (db/sessionIntegrity.queries.ts insertIntegrityEvent never throws), and
-- nothing else changes: the staff notices, the ending row's own
-- `recorded_late` detail and the output guard's own row do not depend on it.
-- Record only: nothing here is read by the crisis pipeline.

BEGIN;

DO $$
DECLARE
  current_def TEXT;
  kinds TEXT[];
  wanted TEXT[] := ARRAY['ending_recorded_late', 'output_unscreened_crisis_reply', 'age_confirm_failed'];
  k TEXT;
BEGIN
  IF to_regclass('public.session_integrity_events') IS NULL THEN
    RAISE EXCEPTION 'Migration 160 needs session_integrity_events (migration 141).';
  END IF;

  SELECT pg_get_constraintdef(c.oid) INTO current_def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.session_integrity_events'::regclass
     AND c.conname = 'session_integrity_events_kind_check';
  IF current_def IS NULL THEN
    RAISE EXCEPTION 'Migration 160: constraint session_integrity_events_kind_check not found.';
  END IF;

  -- Every quoted literal in the current definition is an allowed kind.
  SELECT array_agg(m[1] ORDER BY ord) INTO kinds
    FROM regexp_matches(current_def, '''([a-z0-9_]+)''', 'g') WITH ORDINALITY AS t(m, ord);
  IF kinds IS NULL OR array_length(kinds, 1) < 1 THEN
    RAISE EXCEPTION 'Migration 160: could not read the allowed kinds from "%".', current_def;
  END IF;

  FOREACH k IN ARRAY wanted LOOP
    IF NOT (k = ANY (kinds)) THEN
      kinds := kinds || k;
    END IF;
  END LOOP;

  ALTER TABLE session_integrity_events DROP CONSTRAINT session_integrity_events_kind_check;
  EXECUTE format(
    'ALTER TABLE session_integrity_events ADD CONSTRAINT session_integrity_events_kind_check CHECK (kind IN (%s))',
    (SELECT string_agg(quote_literal(x), ', ') FROM unnest(kinds) AS x)
  );
END $$;

COMMIT;
