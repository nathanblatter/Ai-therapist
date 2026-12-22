-- Migration 156: two integrity event kinds for the staff live feed
-- (harness audit rows 12 and 14).
-- Date: 2026-12-22
--
-- session_integrity_events.kind has a CHECK (migration 141). This adds:
--   org_unknown_broadcast     a safety-critical staff event was sent to every
--                             organisation as a minimal payload because the
--                             session's organisation could not be determined
--                             in time (utils/adminBroadcast.ts)
--   gate_state_unknown_view   with the researcher redaction gate on, a
--                             session's crisis state could not be read and a
--                             researcher not on duty was served it as a
--                             responder (services/gateStateOutage.ts)
--
-- The new CHECK is built from the kinds the constraint ALREADY allows plus
-- these two, not from a list written here: another migration that added its
-- own kinds, applied before this one in any order, keeps them. (A migration
-- applied AFTER this one that rewrites the constraint from a fixed list must
-- include these two.) Additive and idempotent. Requires migration 141 and
-- refuses to run without it.
--
-- Until it is applied the two events are rejected by the old CHECK: the write
-- is dropped and logged loudly (db/sessionIntegrity.queries.ts
-- insertIntegrityEvent never throws), and nothing else changes. Record only:
-- nothing here is read by the crisis pipeline.

BEGIN;

DO $$
DECLARE
  current_def TEXT;
  kinds TEXT[];
  wanted TEXT[] := ARRAY['org_unknown_broadcast', 'gate_state_unknown_view'];
  k TEXT;
BEGIN
  IF to_regclass('public.session_integrity_events') IS NULL THEN
    RAISE EXCEPTION 'Migration 156 needs session_integrity_events (migration 141).';
  END IF;

  SELECT pg_get_constraintdef(c.oid) INTO current_def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.session_integrity_events'::regclass
     AND c.conname = 'session_integrity_events_kind_check';
  IF current_def IS NULL THEN
    RAISE EXCEPTION 'Migration 156: constraint session_integrity_events_kind_check not found.';
  END IF;

  -- Every quoted literal in the current definition is an allowed kind.
  SELECT array_agg(m[1] ORDER BY ord) INTO kinds
    FROM regexp_matches(current_def, '''([a-z0-9_]+)''', 'g') WITH ORDINALITY AS t(m, ord);
  IF kinds IS NULL OR array_length(kinds, 1) < 1 THEN
    RAISE EXCEPTION 'Migration 156: could not read the allowed kinds from "%".', current_def;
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
