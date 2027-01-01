-- Migration 164: per-organization configuration overrides (organization_config).
-- Date: 2027-01-01
--
-- Sparse per-org overrides layered on top of program_type defaults and global
-- system_config. Lets agencies (e.g., welfare/human-services deployments) set
-- their own branding, welfare domains, prompts, enabled tools, crisis contacts,
-- on-call alert phone, quiet hours, and staffing model without affecting
-- irb-study or any other organization.

BEGIN;

CREATE TABLE IF NOT EXISTS organization_config (
  org_id       INTEGER NOT NULL REFERENCES organizations(org_id) ON DELETE CASCADE,
  config_key   TEXT NOT NULL,
  config_value JSONB NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by   TEXT,
  PRIMARY KEY (org_id, config_key)
);

CREATE INDEX IF NOT EXISTS idx_organization_config_org
  ON organization_config (org_id);

COMMENT ON TABLE organization_config IS
  'Per-organization overrides for branding, welfare domains, prompts, tools, crisis contacts, on-call routing, and feature toggles.';

COMMIT;
