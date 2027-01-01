-- Rollback 165: remove welfare consent seed, organization_id, and restore 2-audience CHECK.

BEGIN;

DELETE FROM consent_documents WHERE audience = 'welfare';
DROP INDEX IF EXISTS idx_consent_documents_org_audience;
ALTER TABLE consent_documents DROP COLUMN IF EXISTS organization_id;

ALTER TABLE consent_documents DROP CONSTRAINT IF EXISTS consent_documents_audience_check;
ALTER TABLE consent_documents
  ADD CONSTRAINT consent_documents_audience_check
  CHECK (audience IN ('research', 'clinical'));

COMMIT;
