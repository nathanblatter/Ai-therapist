-- 137: staff sign in with a passkey under Cognito (decided 2026-12-02).
--
-- cognito_passkey_enrolled_at: when a staff account's passkey was set up
-- through this app. At that moment the app also replaces the account's pool
-- password with a random value nobody knows, so the passkey is the only way
-- in. The Cognito callback reads it:
--   NULL     = no passkey set up through this app (a new account, or reset
--              because a password was set for it): a password sign-in is held
--              for passkey setup, and a passkey sign-in is refused.
--   NOT NULL = a passkey sign-in gets a session; a password sign-in is refused.
-- Only the Cognito code paths read or write it, so a deployment on the legacy
-- login or on Squawk is unaffected whether or not this has been applied. A
-- Cognito deployment needs it: staff sign-in answers "server_error" without it.
--
-- users.cognito_totp_enrolled_at (migration 131) is left in place and is no
-- longer read or written.
--
-- account_audit_log.action gains 'passkey_enrolled' and 'passkey_reset'.
-- 'authenticator_reset' stays for rows already written. Apply migration 132
-- (the table) first: on a database without it the two audit statements do
-- nothing, and this file has to be run again after 132.
--
-- Safe to run twice.

BEGIN;

ALTER TABLE users ADD COLUMN IF NOT EXISTS cognito_passkey_enrolled_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS account_audit_log DROP CONSTRAINT IF EXISTS account_audit_log_action_check;
ALTER TABLE IF EXISTS account_audit_log ADD CONSTRAINT account_audit_log_action_check CHECK (action IN (
  'account_created', 'account_deleted', 'role_changed', 'password_changed',
  'username_changed', 'email_changed', 'authenticator_reset',
  'passkey_enrolled', 'passkey_reset'
));

COMMIT;
