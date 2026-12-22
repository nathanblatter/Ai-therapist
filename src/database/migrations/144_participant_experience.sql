-- Migration 144: participant experience (harness PRD P1, P2, P3).
-- Date: 2026-12-22
--
-- Additive and idempotent. Three things:
--
-- 1. Three switch rows in system_config, all seeded OFF. The code treats an
--    absent row exactly like these, so applying or not applying this
--    migration changes nothing a participant sees:
--      opening_contract      P1: a "How this works" screen before the first
--                            session, acknowledged once.
--      perception_indicator  P2: a constant indicator of what the assistant
--                            can perceive (microphone on / muted / not in use).
--      honest_endings        P3: one end screen per way a session can end.
--    Turning any of them on changes what a study participant reads: the study
--    owner's decision per environment. Never overwrites an existing row.
--
-- 2. session_endings: one row per session that has ended, saying how.
--    `category` is one of the three endings a participant can be shown
--    (finished, handed_to_person, paused_our_side) or `unknown` when nobody
--    could tell; `reason` is the specific cause (src/shared/sessionEnding.ts).
--    `source` says who named the cause: the server saw it itself, or the
--    browser reported it. `screen` is what the browser says it showed, NULL
--    until (and unless) it reports: NULL is "not known", never "nothing".
--    Written for every session whether or not honest_endings is on, so
--    "sessions that ended on a generic message" can be counted before and
--    after. A table of its own rather than columns on therapy_sessions: every
--    end path already updates that row, and this record must be able to be
--    missing (prod before this migration) without touching those updates.
--    The app tolerates the table not existing: nothing is recorded and reads
--    answer "not recorded".
--    Holds no conversation text. Goes with its session (ON DELETE CASCADE),
--    like the other per-session derived tables (095, 107, 134, 135).
--
-- 3. opening_contract_acknowledgements: one row each time a participant
--    acknowledges the opening contract: who (NULL for an anonymous browser
--    session), when, which wording version, and a sha256 of the exact text
--    shown, so the record says which contract text a participant saw. Append
--    only. The user reference is SET NULL on account deletion, like
--    participant_consents (039).

BEGIN;

INSERT INTO system_config (config_key, config_value, description) VALUES
(
    'opening_contract',
    '{"enabled": false}'::jsonb,
    'Opening contract (harness PRD P1): when enabled, a participant is shown one "How this works" screen before their first session (what the assistant is, what it will not do, when a person steps in) and their acknowledgement is recorded with the wording version. Research deployments only. Default off.'
),
(
    'perception_indicator',
    '{"enabled": false}'::jsonb,
    'Perception indicator (harness PRD P2): when enabled, a session shows a small constant indicator of what the assistant can perceive right now (microphone on, muted, not in use, or not confirmed), driven by the real media track and connection state. Default off.'
),
(
    'honest_endings',
    '{"enabled": false}'::jsonb,
    'Honest endings (harness PRD P3): when enabled, a session ends on one of three screens (finished, the safety path, a technical problem) worded from what the server confirms, instead of a toast and "Session complete". Recording why a session ended does not depend on this switch. Default off.'
)
ON CONFLICT (config_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS session_endings (
    session_id          TEXT PRIMARY KEY REFERENCES therapy_sessions(session_id) ON DELETE CASCADE,
    category            TEXT NOT NULL CHECK (category IN ('finished', 'handed_to_person', 'paused_our_side', 'unknown')),
    -- Specific cause, one of END_REASONS in src/shared/sessionEnding.ts. Not
    -- CHECK-constrained: the list grows in code, and an older database must
    -- not refuse a newer reason.
    reason              TEXT NOT NULL,
    source              TEXT NOT NULL CHECK (source IN ('server', 'client')),
    -- Was the session flagged at high risk when it ended (what makes the
    -- ending the safety path's)? NULL: the flag could not be read.
    safety_path         BOOLEAN,
    -- Supporting facts, no conversation text: the raw server reason, the
    -- cause the browser named, who ended it.
    detail              JSONB NOT NULL DEFAULT '{}'::jsonb,
    recorded_at         TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- What the browser reported showing (END_SCREENS). NULL = not reported.
    screen              TEXT,
    screen_reported_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_session_endings_recorded_at ON session_endings(recorded_at);

COMMENT ON TABLE session_endings IS 'How each session ended: category, specific reason, who named it, and the screen the browser reported showing (harness PRD P3). One row per ended session; absent = not recorded.';
COMMENT ON COLUMN session_endings.screen IS 'What the browser says it showed when the session ended; NULL means it never reported (unknown), not that nothing was shown.';

CREATE TABLE IF NOT EXISTS opening_contract_acknowledgements (
    acknowledgement_id  BIGSERIAL PRIMARY KEY,
    user_id             INTEGER REFERENCES users(userid) ON DELETE SET NULL,
    contract_version    TEXT NOT NULL,
    -- sha256 (hex) of the exact contract text shown (openingContractText()).
    body_hash           TEXT NOT NULL,
    acknowledged_at     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_opening_contract_ack_user ON opening_contract_acknowledgements(user_id, acknowledged_at DESC);

COMMENT ON TABLE opening_contract_acknowledgements IS 'Each acknowledgement of the opening contract (harness PRD P1): who, when, which wording version and a hash of the text shown. Append only; user_id NULL for an anonymous browser session.';

COMMIT;
