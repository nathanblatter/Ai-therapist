-- Rollback for 146_unknown_turn_floor_and_voice_medium_card.sql
-- Removes the two switch rows. The code treats an absent row as off, so this
-- restores the behaviour before harness PRD S5 / P5 whatever the rows held.
-- Risk rows already marked score_factors.unknown_turn keep the marker; with
-- the switch off nothing reads it.
BEGIN;
DELETE FROM system_config WHERE config_key IN ('unknown_turn_floor', 'voice_medium_crisis_card');
COMMIT;
