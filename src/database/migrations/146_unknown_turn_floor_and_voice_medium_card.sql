-- Migration 146: two safety switches, both seeded OFF (harness PRD S5 and P5;
-- ai-therapist-486, -493, -495).
-- Date: 2026-12-22
--
-- Seeds system_config.unknown_turn_floor = {"enabled": false} and
-- system_config.voice_medium_crisis_card = {"enabled": false}.
-- Additive: two config rows, no schema change. The code treats an absent,
-- malformed or unreadable row exactly like these, so applying or not applying
-- this migration changes nothing a participant or the on-call sees.
--
-- unknown_turn_floor, enabled = true: a participant turn the risk assessor
-- was needed for and could not score (an outage, a timeout, an exception) is
-- handled as at least MEDIUM instead of as no risk (the medium steer, risk
-- ladder, flag and crisis card, one lowest-level "risk UNKNOWN" page), counts
-- as risk unknown at a text hand-off and a vendor cut, and is scored again
-- when the assessor works. The hand-off's "still scoring" wait also fails
-- closed. See src/server/services/unknownTurnFloor.ts.
--
-- voice_medium_crisis_card, enabled = true: a voice turn scored medium puts
-- the crisis-resource card on the participant's screen, as a medium typed
-- turn already does. See src/server/services/crisisResources.ts.
--
-- Turning either on changes what a study participant sees and when the
-- on-call is texted: the study owner's decision per environment, with the PI
-- aware. Never overwrites an existing row.

BEGIN;

INSERT INTO system_config (config_key, config_value, description) VALUES
(
    'unknown_turn_floor',
    '{"enabled": false}'::jsonb,
    'Unknown-turn floor (harness PRD S5): when enabled, a participant turn the risk assessor was needed for and could not score is handled as at least medium (steer, risk ladder, flag, card, one lowest-level "risk UNKNOWN" page), counts as unknown at a hand-off, and is re-scored when the assessor recovers. Default off.'
),
(
    'voice_medium_crisis_card',
    '{"enabled": false}'::jsonb,
    'Medium crisis card on voice (harness PRD P5): when enabled, a voice turn scored medium shows the crisis-resource card on the participant''s screen, once per session, as a medium typed turn does. Default off.'
)
ON CONFLICT (config_key) DO NOTHING;

COMMIT;
