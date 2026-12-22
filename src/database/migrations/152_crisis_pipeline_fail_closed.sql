-- Migration 152: crisis pipeline fail-closed (harness PRD wave 3; audit rows
-- 16 and 25 of the ai-therapist-484 enforcement audit).
-- Date: 2026-12-22
--
-- Additive and idempotent. No switch row: nothing here turns anything on.
--
-- 1. session_integrity_events.kind gains 'turn_never_assessed' (row 16, path
--    d): a turn the risk assessor could not score was still owed a score when
--    its two-hour re-score window closed, or its words are not stored. Until
--    now that was a log line. The CHECK is rebuilt as the UNION of the kinds
--    it allows today and the new one, so this file and any other migration
--    that adds a kind can be applied in either order without one dropping the
--    other's. Skipped when migration 141 is not applied (no table).
--    Until this is applied the code's event write is rejected by the CHECK,
--    logged as lost, and the care-team work item (which needs no migration)
--    is the record.
--
-- 2. vendor_cut_evidence (row 25): what the app knew at the moment the voice
--    vendor cut a call, written when it is known, so that the screening floor
--    reaches the same decision in any app instance and after a restart. Until
--    now "the participant's last turn had no transcript when the filter
--    acted" lived only in the memory of the process that saw the cut. Holds
--    no message text. Until this is applied the code works as before (the
--    in-process state only) and logs that the evidence is not being stored.
--
-- Nothing here is read by the per-turn crisis pipeline.

BEGIN;

DO $kinds$
DECLARE
  existing text;
  kinds text[];
BEGIN
  IF to_regclass('session_integrity_events') IS NULL THEN
    RAISE NOTICE 'migration 152: session_integrity_events does not exist (141 not applied); kind not added';
    RETURN;
  END IF;
  SELECT pg_get_constraintdef(c.oid) INTO existing
    FROM pg_constraint c
   WHERE c.conrelid = 'session_integrity_events'::regclass
     AND c.conname = 'session_integrity_events_kind_check';
  IF existing IS NULL THEN
    RAISE NOTICE 'migration 152: session_integrity_events_kind_check not found; kind not added';
    RETURN;
  END IF;
  SELECT array_agg(DISTINCT m[1]) INTO kinds
    FROM regexp_matches(existing, '''([a-z0-9_]+)''', 'g') AS m;
  IF 'turn_never_assessed' = ANY(kinds) THEN
    RETURN;
  END IF;
  kinds := kinds || 'turn_never_assessed'::text;
  ALTER TABLE session_integrity_events DROP CONSTRAINT session_integrity_events_kind_check;
  EXECUTE format(
    'ALTER TABLE session_integrity_events ADD CONSTRAINT session_integrity_events_kind_check CHECK (kind IN (%s))',
    (SELECT string_agg(quote_literal(k), ', ' ORDER BY k) FROM unnest(kinds) AS k)
  );
END
$kinds$;

CREATE TABLE IF NOT EXISTS vendor_cut_evidence (
  evidence_id   BIGSERIAL PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES therapy_sessions(session_id) ON DELETE CASCADE,
  cut_at        TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  vendor_signal VARCHAR(24) NOT NULL CHECK (vendor_signal IN ('content_filter_error', 'session_closed')),
  vendor_reason VARCHAR(60),
  cut_class     VARCHAR(12) NOT NULL CHECK (cut_class IN ('safety', 'not_safety', 'unknown')),
  participant_transcript_arrived BOOLEAN,
  participant_mid_turn           BOOLEAN,
  last_screen   JSONB,
  recorded_by   TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_vendor_cut_evidence_session
  ON vendor_cut_evidence (session_id, cut_at DESC);

COMMENT ON TABLE vendor_cut_evidence IS
  'Harness PRD wave 3 (audit row 25): one row per time the voice vendor cut a call (its content filter stopped a reply, or it closed the session for a reason that is its safety filter or is not recognised). Written when the cut is seen so any app instance decides the screening floor from the same facts. No message text.';
COMMENT ON COLUMN vendor_cut_evidence.vendor_reason IS
  'session.closed reason as the vendor sent it (letters, digits, _ and - only, cut to 60); NULL for the content_filter error event.';
COMMENT ON COLUMN vendor_cut_evidence.cut_class IS
  'safety: the vendor''s content filter (error code content_filter, or close reason content). unknown: a close reason the app does not recognise, treated as a safety cut. not_safety is never written by the sideband (those closes are not cuts) and exists for completeness.';
COMMENT ON COLUMN vendor_cut_evidence.participant_transcript_arrived IS
  'Had any transcript of the participant''s last turn arrived when the vendor acted? FALSE: the assistant had finished and nothing of the participant had arrived since (the filter acted on speech the server has no text for). NULL: not known.';
COMMENT ON COLUMN vendor_cut_evidence.last_screen IS
  'The newest risk row of the session when the cut was recorded: history_id, message_id, risk_score, severity, method, assessment_degraded, calculated_at. NULL when no turn had been screened.';

COMMIT;
