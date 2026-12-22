-- Migration 140: per-session version record (PRD "the delightful harness", R1).
-- Date: 2026-12-22
--
-- One row per session, written once when the session starts: the model ids,
-- the prompt versions, the app commit and the value of every safety switch
-- the session ran under. Purpose: any session can be grouped by configuration
-- in analysis, and a model change (gpt-live-1.1 to gpt-live-1.2) is a clean
-- boundary in the data instead of a date someone has to remember.
--
-- Two tables.
--
-- prompt_versions: content-addressed prompt wording. prompt_hash is the
-- sha256 of the exact text; a text is inserted the first time a session runs
-- under it and never again. A session row stores hashes only, so the wording
-- is stored once however many sessions used it, and a reviewer can read the
-- exact text any session ran under. Holds configuration only (the configured
-- base prompt, the per-arm assembled prompt WITHOUT the participant's memory
-- or check-in, the assessor rubric, the steers, the redaction request): no
-- participant content, ever. session_configurations.instructions keeps the
-- full per-session prompt, participant context included, as before.
--
-- session_config_records: the record. A table of its own, not more columns on
-- session_configurations, because that row is upserted (the lazy /logs/batch
-- default, switch_language and the Grok model pin all rewrite it) and this
-- one must be write-once.
--   status = 'recorded'  the snapshot was captured; config_hash is set.
--   status = 'failed'    the capture or its insert failed; only `error` is
--                        set. The session ran, its configuration is NOT
--                        RECORDED, and nothing may be inferred for it.
--   no row               the session predates this migration, or even the
--                        failure marker could not be written. Also "not
--                        recorded".
-- Scalar columns repeat what `snapshot` holds, for filtering and grouping
-- without reading JSON. In them NULL means "does not apply to this channel"
-- (a typed chat has no voice model) and the text 'unknown' means "applies,
-- could not be determined". Neither is ever a default.
--
-- config_hash is sha256 over the canonical JSON of {version, channel, voice
-- vendor, models, base and safety prompt hashes, switches}
-- (src/server/utils/sessionConfigRecord.ts, computeConfigHash). It leaves out
-- app_commit and everything assigned per session (arm, language, voice,
-- recovery start) on purpose: see that file's header.
--
-- Write-once by policy, enforced by the only writer
-- (src/server/db/sessionConfigRecords.queries.ts): INSERT ... ON CONFLICT DO
-- NOTHING, and one write-once column, voice_model_reported, set when the
-- vendor reports the model id an alias resolved to (xAI reports it after the
-- socket opens, which is after the session has started).
--
-- Foreign key and deletion as the other per-session tables (134, 135): the
-- row belongs to the session and goes when the session goes.

BEGIN;

CREATE TABLE IF NOT EXISTS prompt_versions (
    prompt_hash       TEXT PRIMARY KEY CHECK (prompt_hash ~ '^[0-9a-f]{64}$'),
    -- Registry id of the first use: 'base.realtime', 'base.chat', 'session',
    -- 'risk_assessor', 'redaction', 'steer.<name>'.
    kind              TEXT NOT NULL,
    -- Human label where one exists (e.g. where the base prompt came from and
    -- when it was saved). Provenance of the first use, not part of the hash.
    label             TEXT,
    content           TEXT NOT NULL,
    char_count        INTEGER NOT NULL,
    first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    first_seen_commit TEXT
);

COMMENT ON TABLE prompt_versions IS
    'Content-addressed prompt wording (sha256 of the text), inserted once. Configuration only: no participant content. Referenced by session_config_records.';

CREATE TABLE IF NOT EXISTS session_config_records (
    session_id            TEXT PRIMARY KEY REFERENCES therapy_sessions(session_id) ON DELETE CASCADE,
    status                TEXT NOT NULL CHECK (status IN ('recorded', 'failed')),
    record_version        INTEGER NOT NULL,
    config_hash           TEXT,

    channel               TEXT,
    variant               TEXT,
    voice_vendor          TEXT,
    chat_model            TEXT,
    voice_model           TEXT,
    -- The model id the vendor reported for the session, when it reports one.
    -- Written once, after the row (see the header).
    voice_model_reported  TEXT,
    voice_backend_model   TEXT,
    assessor_model        TEXT,
    redaction_model       TEXT,

    base_prompt_hash      TEXT,
    base_prompt_label     TEXT,
    session_prompt_hash   TEXT,
    evaluated_config_fingerprint TEXT,
    app_commit            TEXT,

    -- The whole snapshot (models, prompt hashes, every switch reading).
    snapshot              JSONB,
    -- Set when, and only when, status = 'failed'. An error message.
    error                 TEXT,
    recorded_at           TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT session_config_records_shape CHECK (
        (status = 'recorded' AND config_hash IS NOT NULL AND snapshot IS NOT NULL AND error IS NULL)
        OR (status = 'failed' AND config_hash IS NULL AND snapshot IS NULL AND error IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_session_config_records_config_hash
    ON session_config_records (config_hash) WHERE config_hash IS NOT NULL;

COMMENT ON TABLE session_config_records IS
    'Per-session version record (R1): models, prompt versions, app commit and every safety switch at session start. Write-once. status=failed or no row means NOT RECORDED, never a default.';
COMMENT ON COLUMN session_config_records.config_hash IS
    'Group key: sha256 over models + prompt versions + switches for this channel. Excludes app_commit and per-session assignments (arm, language, voice).';
COMMENT ON COLUMN session_config_records.voice_model IS
    'Voice model id requested for the session. NULL = typed chat. See voice_model_reported for what the vendor said it resolved to.';

COMMIT;
