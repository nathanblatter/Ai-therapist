-- Rollback of 137. The wider account_audit_log action list is left in place:
-- narrowing it would fail on (or force deleting) audit rows already written
-- with the new actions, and the audit trail is append-only.
ALTER TABLE users DROP COLUMN IF EXISTS cognito_passkey_enrolled_at;
