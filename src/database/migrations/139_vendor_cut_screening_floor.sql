-- Migration 139: the screening-floor switch for vendor content cuts (ai-therapist-482).
-- Date: 2026-12-22
--
-- Seeds system_config.vendor_cut_screening_floor = {"enabled": false}.
-- Additive: one config row, no schema change. Seeded OFF, and the code treats
-- an absent row exactly like this one, so applying or not applying this
-- migration changes nothing a participant or the on-call sees.
--
-- With enabled = true, a GPT-Live session the vendor's content filter ends
-- while the participant's risk reads as none is treated as MEDIUM (the
-- existing medium hand-off wording, the chat flagged medium as a
-- continuation, one lowest-level "vendor cut, NOT a high risk score" text to
-- the on-call) when the cut call shows the assistant was screening the
-- participant (escalate_to_human at any urgency, a run_risk_check step, a
-- delivered risk steer, a participant turn scored 25 or more, or no
-- transcript of the participant's last turn). See
-- src/server/services/screeningFloor.ts.
--
-- Turning it on changes what a study participant reads and when the on-call
-- is texted: the study owner's decision per environment, with the PI aware.
-- Never overwrites an existing row.

BEGIN;

INSERT INTO system_config (config_key, config_value, description) VALUES
(
    'vendor_cut_screening_floor',
    '{"enabled": false}'::jsonb,
    'Screening floor for a vendor content cut (ai-therapist-482): when enabled, a voice session the vendor filter ends while the assistant was screening the participant is handled as medium risk (hand-off wording, chat flag, one lowest-level page) instead of no risk. Default off.'
)
ON CONFLICT (config_key) DO NOTHING;

COMMIT;
