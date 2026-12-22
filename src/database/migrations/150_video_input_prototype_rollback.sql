-- Rollback for 150_video_input_prototype.sql
-- Removes the switch row. The code treats an absent row as off, so the
-- prototype is closed whatever the row held. The video_grant_* rows in
-- client_events are left alone: they are what identifies the sessions in
-- which a camera grant happened.
BEGIN;
DELETE FROM system_config WHERE config_key = 'video_input_prototype';
COMMIT;
