-- Migration 148: researcher redaction gate (harness PRD R3, ai-therapist-491).
-- Date: 2026-12-22
--
-- Additive and idempotent. Two things:
--
-- 1. One switch row in system_config, seeded OFF. The code treats an absent
--    row exactly like this one (services/researcherRedactionGate.service.ts),
--    so applying or not applying this migration changes nothing anyone sees.
--    Turning it on changes what RESEARCHERS can see: message text only where
--    redaction succeeded and was checked, raw-derived free text withheld, and
--    raw content of an active session only while on declared
--    safety-monitoring duty or when the session carries a crisis flag
--    (docs/data-access-boundary.md section 8). The study owner's decision per
--    environment. Never overwrites an existing row.
--
-- 2. An index for the duty read. A researcher's safety-monitoring duty is
--    read from their newest monitoring_duty_start / monitoring_duty_end row in
--    data_access_log (migration 091): the audit rows are the state. The table
--    is indexed by time and by session only; this partial index holds just
--    the duty rows. The read is correct without it (it is only slower), so
--    the app does not depend on this migration having been applied.
--
-- No new table and no new column: nothing here stores participant data.

BEGIN;

INSERT INTO system_config (config_key, config_value, description) VALUES
(
    'researcher_redaction_gate',
    '{"enabled": false}'::jsonb,
    'Researcher redaction gate (harness PRD R3): when enabled, a researcher is served message text only where redaction succeeded AND the leak check passed or a person reviewed it (every other row says "pending verification" and why, in the transcript view, the exports and semantic search); free text written from the raw conversation (crisis notes and risk factors, the assessor''s reasoning, judge rationales, verbatim risk-ladder answers, feedback comments) is withheld with a marker; and raw content of an active session goes only to a researcher on declared safety-monitoring duty. A session that still carries a crisis flag stays fully readable to the staff entitled to open it. Therapists are not affected. Default off.'
)
ON CONFLICT (config_key) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_data_access_log_monitoring_duty
    ON data_access_log (accessed_by, created_at DESC)
    WHERE action IN ('monitoring_duty_start', 'monitoring_duty_end');

COMMIT;
