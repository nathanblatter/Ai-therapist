-- Rollback for 161_random_user_ids.sql
-- New accounts take the next number from the sequence again. Accounts created
-- in between keep their random id; the sequence was never advanced past them,
-- so it carries on from where it stopped.
BEGIN;

ALTER TABLE users ALTER COLUMN userid SET DEFAULT nextval('users_userid_seq'::regclass);
DROP FUNCTION IF EXISTS random_user_id();

COMMIT;
