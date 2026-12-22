-- 161: new accounts get a random user id instead of the next number.
--
-- users.userid came from a sequence (1, 2, 3, ...). Staff see it, participants
-- see it on their profile, and it told anyone who saw it how many accounts
-- exist and in which order people joined. The column default is now a random
-- eight-digit number, so every way of creating an account gets one (sign-up,
-- invite, staff-created, sandbox seed) with no application change.
--
-- EXISTING ACCOUNTS KEEP THEIR ID: some 50 foreign keys, audit rows and past
-- exports refer to it.
--
-- Range 10,000,000 to 99,999,999: above every id the sequence issued, below
-- the 1,900,000,000 reserved for red-team accounts
-- (RESERVED_PARTICIPANT_USERID_MIN), inside a 4-byte integer. The function
-- skips an id already in use; the primary key still decides a race.
--
-- An id is not a secret. Access is decided by role and ownership checks,
-- never by an id being hard to guess.
--
-- Additive and idempotent. The sequence is kept for the rollback.
BEGIN;

CREATE OR REPLACE FUNCTION random_user_id() RETURNS integer
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  candidate integer;
BEGIN
  LOOP
    candidate := 10000000 + floor(random() * 90000000)::integer;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM users WHERE userid = candidate);
  END LOOP;
  RETURN candidate;
END
$$;

COMMENT ON FUNCTION random_user_id() IS
  'Default of users.userid: an unused random id from 10000000 to 99999999.';

ALTER TABLE users ALTER COLUMN userid SET DEFAULT random_user_id();

COMMIT;
