-- Rollback for 153_crisis_card_shown.sql
-- Drops the record of which crisis cards were confirmed shown (it cannot be
-- regenerated) and the switch row. The app tolerates the columns being
-- absent: it records the send as migration 149 did, keeps confirmations in
-- memory and says so in the log. 'card_not_shown' is taken back out of the
-- integrity kinds only when no such event is stored (a stored one would
-- violate the narrower CHECK); otherwise the kind is left in place.
BEGIN;

DROP INDEX IF EXISTS idx_crisis_resource_emits_unshown;
DROP INDEX IF EXISTS idx_crisis_resource_emits_emit_key;

ALTER TABLE crisis_resource_emits
  DROP COLUMN IF EXISTS closed_unseen_at,
  DROP COLUMN IF EXISTS not_shown_alert_try_at,
  DROP COLUMN IF EXISTS not_shown_alert_at,
  DROP COLUMN IF EXISTS not_shown_reason,
  DROP COLUMN IF EXISTS not_shown_at,
  DROP COLUMN IF EXISTS last_sent_via,
  DROP COLUMN IF EXISTS last_sent_at,
  DROP COLUMN IF EXISTS send_count,
  DROP COLUMN IF EXISTS ack_source,
  DROP COLUMN IF EXISTS shown_at,
  DROP COLUMN IF EXISTS emit_key;

DO $$
DECLARE
  def text;
  narrowed text;
BEGIN
  IF to_regclass('public.session_integrity_events') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM session_integrity_events WHERE kind = 'card_not_shown') THEN
    RETURN; -- stored events keep their kind
  END IF;
  SELECT pg_get_constraintdef(c.oid) INTO def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.session_integrity_events'::regclass
     AND c.conname = 'session_integrity_events_kind_check';
  IF def IS NULL OR position('card_not_shown' IN def) = 0 THEN
    RETURN;
  END IF;
  -- Postgres stores the list in its own spelling, which differs by version:
  -- 'x'::character varying, or ('x'::character varying)::text.
  narrowed := regexp_replace(def, '\(?''card_not_shown''::character varying\)?(::text)?,\s*', '');
  IF narrowed = def THEN
    RETURN; -- not in the form this migration wrote: leave it
  END IF;
  ALTER TABLE session_integrity_events DROP CONSTRAINT session_integrity_events_kind_check;
  EXECUTE 'ALTER TABLE session_integrity_events ADD CONSTRAINT session_integrity_events_kind_check ' || narrowed;
END $$;

DELETE FROM system_config WHERE config_key = 'crisis_card_redelivery';

COMMIT;
