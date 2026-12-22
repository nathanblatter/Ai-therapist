-- Migration 159: what was done about ending an unmonitored voice session,
-- kept on the row every app instance reads (harness PRD ai-therapist-484,
-- package X2, review of PR 197).
-- Date: 2026-12-22
--
-- The on-call page is a person's phone. "This gap was paged" and "do not try
-- again before" used to live in the memory of one server process, so a second
-- instance or a restart paged again. sideband_watch (migration 154) gets
-- seven nullable columns; none of its existing columns can hold them.
--
-- They belong to ONE monitoring gap (an incident) and are current only while
-- end_incident_at >= seen_at: the heartbeat that ends a gap makes all of them
-- stale without naming them, so the heartbeat statement is the same with or
-- without this migration.
--
--   end_incident_at      an app instance first went to end the session in
--                        this gap
--   end_paged_at         the one first page was taken (before it is sent, so
--                        two instances, or a restart, never send it twice)
--   end_page_delivered   whether a channel accepted it (null: not known)
--   end_correction_at    the one CORRECTION page ("could NOT be ended") was
--                        taken
--   end_attempts         failed attempts to end the session
--   end_first_failed_at  when the first of them failed
--   end_next_attempt_at  no instance tries again before this
--
-- And one integrity event kind, added the way migration 156 adds its kinds
-- (from the kinds the CHECK already allows, so other migrations' kinds are
-- kept whatever the order):
--
--   monitoring_state_unknown   the monitoring socket of a voice call closed
--                              normally with no session.closed, on a session
--                              with no risk on record: the call may simply
--                              have ended. A record, not a flag: the view
--                              session_integrity_flags does not read it.
--
-- Additive and idempotent. Requires migrations 141 and 154 and refuses to run
-- without them. Numbers and timestamps only: no participant text.
--
-- Until it is applied: the first page is kept to one per incident in each
-- process's memory (never more than one per trigger, as before), NO
-- correction page is sent, the backoff is per process, and the unknown state
-- of a call is on its watch row only.

BEGIN;

-- The heartbeat of every live voice call writes sideband_watch. An ALTER that
-- waits behind one long read makes every write queue behind the ALTER, and
-- calls would read as unmonitored. Give up instead; run it again.
SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF to_regclass('public.sideband_watch') IS NULL THEN
    RAISE EXCEPTION 'Migration 159 needs sideband_watch (migration 154).';
  END IF;
  IF to_regclass('public.session_integrity_events') IS NULL THEN
    RAISE EXCEPTION 'Migration 159 needs session_integrity_events (migration 141).';
  END IF;
END $$;

ALTER TABLE sideband_watch ADD COLUMN IF NOT EXISTS end_incident_at     TIMESTAMPTZ;
ALTER TABLE sideband_watch ADD COLUMN IF NOT EXISTS end_paged_at        TIMESTAMPTZ;
ALTER TABLE sideband_watch ADD COLUMN IF NOT EXISTS end_page_delivered  BOOLEAN;
ALTER TABLE sideband_watch ADD COLUMN IF NOT EXISTS end_correction_at   TIMESTAMPTZ;
ALTER TABLE sideband_watch ADD COLUMN IF NOT EXISTS end_attempts        INTEGER;
ALTER TABLE sideband_watch ADD COLUMN IF NOT EXISTS end_first_failed_at TIMESTAMPTZ;
ALTER TABLE sideband_watch ADD COLUMN IF NOT EXISTS end_next_attempt_at TIMESTAMPTZ;

DO $$
DECLARE
  current_def TEXT;
  kinds TEXT[];
  wanted TEXT[] := ARRAY['monitoring_state_unknown'];
  k TEXT;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO current_def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.session_integrity_events'::regclass
     AND c.conname = 'session_integrity_events_kind_check';
  IF current_def IS NULL THEN
    RAISE EXCEPTION 'Migration 159: constraint session_integrity_events_kind_check not found.';
  END IF;

  -- Every quoted literal in the current definition is an allowed kind.
  SELECT array_agg(m[1] ORDER BY ord) INTO kinds
    FROM regexp_matches(current_def, '''([a-z0-9_]+)''', 'g') WITH ORDINALITY AS t(m, ord);
  IF kinds IS NULL OR array_length(kinds, 1) < 1 THEN
    RAISE EXCEPTION 'Migration 159: could not read the allowed kinds from "%".', current_def;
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
