-- Migration 157: an organisation on every protocol deviation, and one
-- integrity event kind (harness audit row 12).
-- Date: 2026-12-22
--
-- 1. protocol_deviations.organization_id
--    The study-ops deviation log (migration 053) had no organisation: any
--    organisation's researcher could list, edit and delete every row,
--    including rows naming another organisation's session ids. Every existing
--    row belongs to the study organisation (irb-study): the table predates
--    organisations and the automatic scan flags study-level anomalies. So:
--      - the column is added, every existing row is set to irb-study, and it
--        is made NOT NULL;
--      - its DEFAULT is the irb-study organisation id, so a server still
--        running the previous release (which does not name the column) keeps
--        inserting, into the study organisation, during a rolling deploy;
--      - an index for the scoped list.
--    The application names the caller's organisation on every manual row and
--    filters every read, update and delete by it
--    (src/server/db/studyOps.queries.ts). Until this is applied it serves the
--    study organisation the table as before and every other organisation
--    nothing.
--
-- 2. session_integrity_events.kind gains
--      care_team_not_notified   a safety-critical staff event could not be
--                               sent to the participant's care team: the
--                               caseload lookup failed, or the session's owner
--                               never resolved (utils/adminBroadcast.ts)
--    The CHECK is rebuilt from the kinds the constraint ALREADY allows plus
--    this one (the pattern of migrations 152 to 156), so kinds added by
--    another migration applied before or after this one are kept.
--
-- Additive and idempotent. Requires migration 069 (organizations) and 141
-- (session_integrity_events) and refuses to run without them.

BEGIN;

DO $$
DECLARE
  irb_id INTEGER;
BEGIN
  IF to_regclass('public.protocol_deviations') IS NULL THEN
    RAISE EXCEPTION 'Migration 157 needs protocol_deviations (migration 053).';
  END IF;
  IF to_regclass('public.organizations') IS NULL THEN
    RAISE EXCEPTION 'Migration 157 needs organizations (migration 069).';
  END IF;
  SELECT org_id INTO irb_id FROM organizations WHERE slug = 'irb-study';
  IF irb_id IS NULL THEN
    RAISE EXCEPTION 'Migration 157: the irb-study organisation is not seeded (migration 069).';
  END IF;

  ALTER TABLE protocol_deviations
    ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(org_id);
  UPDATE protocol_deviations SET organization_id = irb_id WHERE organization_id IS NULL;
  EXECUTE format('ALTER TABLE protocol_deviations ALTER COLUMN organization_id SET DEFAULT %s', irb_id);
  ALTER TABLE protocol_deviations ALTER COLUMN organization_id SET NOT NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_protocol_deviations_org_status
  ON protocol_deviations (organization_id, status, occurred_at DESC);

DO $$
DECLARE
  current_def TEXT;
  kinds TEXT[];
  wanted TEXT[] := ARRAY['care_team_not_notified'];
  k TEXT;
BEGIN
  IF to_regclass('public.session_integrity_events') IS NULL THEN
    RAISE EXCEPTION 'Migration 157 needs session_integrity_events (migration 141).';
  END IF;

  SELECT pg_get_constraintdef(c.oid) INTO current_def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.session_integrity_events'::regclass
     AND c.conname = 'session_integrity_events_kind_check';
  IF current_def IS NULL THEN
    RAISE EXCEPTION 'Migration 157: constraint session_integrity_events_kind_check not found.';
  END IF;

  -- Every quoted literal in the current definition is an allowed kind.
  SELECT array_agg(m[1] ORDER BY ord) INTO kinds
    FROM regexp_matches(current_def, '''([a-z0-9_]+)''', 'g') WITH ORDINALITY AS t(m, ord);
  IF kinds IS NULL OR array_length(kinds, 1) < 1 THEN
    RAISE EXCEPTION 'Migration 157: could not read the allowed kinds from "%".', current_def;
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
