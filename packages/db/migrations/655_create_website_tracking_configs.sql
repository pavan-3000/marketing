-- Up Migration
--
-- Website Visitor Intelligence follow-up: per-project SERVER-SIDE
-- configuration of website-visitor tracking (distinct from the existing
-- `consent_records` table added in 036_*, which is for OUTBOUND EMAIL
-- compliance — suppression/consent for sending email to leads — and has
-- nothing to do with the tracking snippet in
-- packages/embed-widget/analytics.js).
--
-- Checked `projects`/`project_profiles` first for an existing generic
-- project-level jsonb settings column to extend instead of adding a new
-- table: project_profiles has `goals`/`metadata` jsonb, but both are
-- profile-specific (not a generic settings bucket), and `projects` has no
-- jsonb column at all — so a small, dedicated, typed table is the honest
-- choice here over overloading an unrelated jsonb blob.
--
-- analytics.js already supports a client-side DNT check and an
-- optOut()/optIn() localStorage flag (see that file's own CONSENT doc
-- comment), but that is purely client-side and per-browser. This table is
-- the project-level, server-side control plane: whether tracking is
-- enabled for this project at all, and whether the server should also
-- honor a request's DNT header (defense in depth alongside the client's
-- own DNT check — see apps/api/src/routes/publicAnalytics.ts). Deliberately
-- minimal, out of scope for a full cookie-consent-banner system.
--
-- One row per project (UNIQUE), same ownership model as projects itself.
CREATE TABLE website_tracking_configs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id        uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  tracking_enabled  boolean NOT NULL DEFAULT true,
  respect_dnt       boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT website_tracking_configs_project_key UNIQUE (tenant_id, project_id)
);

CREATE TRIGGER trg_website_tracking_configs_set_updated_at
  BEFORE UPDATE ON website_tracking_configs
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE INDEX idx_website_tracking_configs_tenant_project ON website_tracking_configs (tenant_id, project_id);

-- Same tenant-isolation RLS pattern as every other table in this schema
-- (see 504_enable_rls_site_analytics.sql). No public-lookup carve-out is
-- needed: the public ingestion route (publicAnalytics.ts) resolves the
-- project and sets app.current_tenant_id via the existing
-- public_api_key/allowed_origins lookup BEFORE it ever reads this table,
-- the same sequencing 504's own comment documents for the site_* tables.
ALTER TABLE website_tracking_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE website_tracking_configs FORCE ROW LEVEL SECURITY;

CREATE POLICY website_tracking_configs_isolation ON website_tracking_configs
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

-- Down Migration

DROP POLICY IF EXISTS website_tracking_configs_isolation ON website_tracking_configs;
ALTER TABLE website_tracking_configs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE website_tracking_configs DISABLE ROW LEVEL SECURITY;

DROP TABLE IF EXISTS website_tracking_configs;
