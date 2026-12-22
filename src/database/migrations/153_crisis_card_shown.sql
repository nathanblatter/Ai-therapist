-- Migration 153: the crisis card is confirmed SHOWN, not only sent
-- (harness PRD, wave 3: audit rows 1 and 2).
-- Date: 2026-12-22
--
-- crisis_resource_emits (migration 149) recorded that the card (988, the text
-- line, 911) was SENT to the participant's session room. The send is a socket
-- emit nobody acknowledged: a card emitted while the browser was reconnecting
-- was lost and still read as sent. The participant's browser now confirms
-- each card once it is really on the screen, the server re-sends an
-- unconfirmed card, and a high card nobody confirmed is raised to staff
-- (services/crisisCardDelivery.service.ts). This migration is the record.
--
-- crisis_resource_emits gains:
--   emit_key        the id the browser is sent with the card and sends back
--                   (made by the app before the row is written, because the
--                   card must leave before any database write)
--   shown_at        when the browser confirmed the crisis numbers were on
--                   the participant's screen. NULL = not confirmed.
--   ack_source      how it was confirmed: '<channel>:<surface>', channel
--                   socket or http, surface one of card, safety_plan,
--                   pinned_card, recovery_screen, end_screen, status_screen,
--                   dismissed (src/shared/crisisCardDelivery.ts); or
--                   'covered_by_later_card' for an older row of the same or
--                   lower severity that a later confirmed card stands for.
--   send_count      how many times the card has been sent (1 = the first
--                   emit only), and last_sent_at / last_sent_via for the
--                   latest re-send (join, timer, sweep)
--   not_shown_at    when the server gave up waiting for the confirmation of
--                   a HIGH card (CARD_NOT_SHOWN_AFTER_MS after the emit), and
--   not_shown_reason  what it then did: 'not_acknowledged' /
--                   'participant_unreachable' (staff were alerted and a
--                   card_not_shown integrity event written) or
--                   'legacy_client' (the browser runs a page from before this
--                   change and cannot confirm: no alert). A row can have both
--                   not_shown_at and a later shown_at.
--   not_shown_alert_at  when the staff alert for that verdict was actually
--                   SENT. The verdict and the alert are separate facts: a
--                   verdict whose alert could not be sent has this NULL, is
--                   never shown to staff as "staff were alerted", and is
--                   taken up again by the sweep.
--   not_shown_alert_try_at  when an instance last took the verdict to send
--                   its alert (a short lease, so two instances do not alert
--                   at once and a failed attempt is retried).
--   closed_unseen_at  the participant closed the card while it was NOT on
--                   screen (covered by another screen, or the tab hidden).
--                   That is not a confirmation: shown_at stays NULL.
--
-- session_integrity_events.kind gains 'card_not_shown'. The CHECK from
-- migration 141 is widened in place by ADDING the value to whatever list the
-- constraint holds now, so a kind another migration added is kept.
--
-- system_config.crisis_card_redelivery, seeded OFF: the two things in this
-- change a participant whose connection works could see differently (the
-- card drawn above every overlay that does not itself carry the crisis
-- numbers; a card the browser received but never displayed being opened
-- again when it is re-sent). Confirmation, recording, re-sending a card the
-- browser never received and the staff alert are not behind it.
--
-- Additive and idempotent. Not applied by the code: until it is, the card is
-- recorded as before (migration 149's columns), confirmations are kept in
-- memory only and said so loudly in the log, and the session trace says the
-- display is not recorded on this database.

BEGIN;

ALTER TABLE crisis_resource_emits
  ADD COLUMN IF NOT EXISTS emit_key UUID,
  ADD COLUMN IF NOT EXISTS shown_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ack_source VARCHAR(40),
  ADD COLUMN IF NOT EXISTS send_count INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS last_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_sent_via VARCHAR(16),
  ADD COLUMN IF NOT EXISTS not_shown_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS not_shown_reason VARCHAR(40),
  ADD COLUMN IF NOT EXISTS not_shown_alert_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS not_shown_alert_try_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS closed_unseen_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_crisis_resource_emits_emit_key
  ON crisis_resource_emits (emit_key) WHERE emit_key IS NOT NULL;

-- The cards still waiting for a confirmation: what the re-send and the
-- "not shown" sweep read. Small by construction (a confirmed row leaves it).
CREATE INDEX IF NOT EXISTS idx_crisis_resource_emits_unshown
  ON crisis_resource_emits (emitted_at) WHERE shown_at IS NULL AND emit_key IS NOT NULL;

COMMENT ON TABLE crisis_resource_emits IS
  'One row per crisis resource card sent to a participant''s browser (session:crisis-emergency, session:crisis-resources). shown_at says the browser confirmed the numbers were on screen (migration 153); NULL = sent, not confirmed shown. No message text.';
COMMENT ON COLUMN crisis_resource_emits.shown_at IS
  'When the participant''s browser confirmed the crisis numbers were on screen. NULL = not confirmed (never "shown").';
COMMENT ON COLUMN crisis_resource_emits.ack_source IS
  '<channel>:<surface> of the confirmation (src/shared/crisisCardDelivery.ts), or covered_by_later_card.';
COMMENT ON COLUMN crisis_resource_emits.not_shown_at IS
  'When the server stopped waiting for the confirmation of a high card; not_shown_reason says whether staff were alerted. A later shown_at can follow.';

DO $$
DECLARE
  def text;
  widened text;
BEGIN
  IF to_regclass('public.session_integrity_events') IS NULL THEN
    RETURN; -- migration 141 not applied: nothing to widen
  END IF;
  SELECT pg_get_constraintdef(c.oid) INTO def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.session_integrity_events'::regclass
     AND c.conname = 'session_integrity_events_kind_check';
  IF def IS NULL OR position('card_not_shown' IN def) > 0 THEN
    RETURN; -- no such constraint, or already widened
  END IF;
  widened := replace(def, 'ARRAY[', 'ARRAY[''card_not_shown''::character varying, ');
  IF widened = def THEN
    RAISE EXCEPTION 'migration 153: session_integrity_events_kind_check has an unexpected form: %', def;
  END IF;
  ALTER TABLE session_integrity_events DROP CONSTRAINT session_integrity_events_kind_check;
  EXECUTE 'ALTER TABLE session_integrity_events ADD CONSTRAINT session_integrity_events_kind_check ' || widened;
END $$;

INSERT INTO system_config (config_key, config_value, description) VALUES
(
    'crisis_card_redelivery',
    '{"enabled": false}'::jsonb,
    'Crisis card re-presentation (harness PRD, audit rows 1 and 2): when enabled, the crisis card is drawn above every participant overlay that does not itself carry the crisis numbers, and a card the browser received but never displayed is opened again when the server re-sends it. Confirmation that the card was shown, re-sending a card the browser never received, and the staff alert for an unconfirmed high card do not depend on this switch. Default off.'
)
ON CONFLICT (config_key) DO NOTHING;

COMMIT;
