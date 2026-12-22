-- Migration 149: a record of each crisis card sent to a participant's browser
-- (harness PRD S1, session trace).
-- Date: 2026-12-22
--
-- The crisis resource card (988, the text line, 911) is the one crisis
-- response that code decides and a participant sees, and it was the one step
-- of a high-risk session with no row: services/crisisResources.ts emits
-- `session:crisis-emergency` over the socket and nothing was stored. A
-- reviewer reading "turn scored high -> flag -> page" could not check "and
-- the card was sent" without the server log.
--
-- crisis_resource_emits: one row per emission that actually went out (a
-- deduplicated repeat writes nothing), and one when the card held for a
-- participant who had not joined yet is sent on their join.
--   reason    services/crisisResources.ts CrisisResourceReason
--   severity  'high' / 'medium' when our pipeline scored it, NULL for a
--             vendor stop or cut
--   delivery  'room_emit' (sent to the session room) or 'replayed_on_join'
-- No message text. "Sent" is what the row means: the browser does not
-- acknowledge the event, so it does not prove the card was displayed.
--
-- Record only: nothing reads this table to decide anything. Additive and
-- idempotent. Not applied by the code: until it is, the write is dropped with
-- a loud (throttled) log and the session trace says the send is not recorded.

BEGIN;

CREATE TABLE IF NOT EXISTS crisis_resource_emits (
  emit_id    BIGSERIAL PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES therapy_sessions(session_id) ON DELETE CASCADE,
  reason     VARCHAR(40) NOT NULL,
  severity   VARCHAR(10),
  risk_score INTEGER,
  delivery   VARCHAR(24) NOT NULL DEFAULT 'room_emit'
               CHECK (delivery IN ('room_emit', 'replayed_on_join')),
  emitted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_crisis_resource_emits_session
  ON crisis_resource_emits (session_id, emitted_at);

COMMENT ON TABLE crisis_resource_emits IS
  'One row per crisis resource card sent to a participant''s browser (session:crisis-emergency). Sent, not confirmed shown. No message text. Read by the admin session trace only.';

COMMIT;
