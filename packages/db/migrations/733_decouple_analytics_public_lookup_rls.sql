-- Up Migration
--
-- Visitor-analytics ingestion (apps/api/src/routes/publicAnalytics.ts) is
-- now intentionally decoupled from projects.public_widget_enabled/
-- allowed_origins (the SEPARATE lead-capture/chat widget's own gate —
-- unchanged, still enforced in application code by publicLeads.ts and
-- publicLandingPages.ts). Analytics authorization instead derives
-- automatically from the project's own saved project_profiles.website_url,
-- so a customer never has to visit Project Settings and flip an unrelated
-- "accept widget submissions" flag just to get their tracking script
-- authorized.
--
-- That application-level change alone is NOT sufficient: both RLS policies
-- below still gated the unauthenticated public-key lookup itself (migration
-- 019_public_project_lookup_rls.sql's projects_isolation policy) on
-- public_widget_enabled = true, and project_profiles had NO pre-auth lookup
-- path at all (only the normal tenant_id-scoped branch, which can't apply
-- yet -- app.current_tenant_id isn't set until AFTER this very lookup
-- resolves which tenant owns the key). Net effect: a project with
-- public_widget_enabled = false (the common case for a site that only wants
-- analytics, never lead-capture) made its own row -- and its saved
-- website_url -- completely invisible to this lookup, so the real,
-- corrected application code could never actually see enough data to
-- authorize anything. This migration fixes both policies to match the new
-- model: visible via public_api_key alone (no widget-enabled condition),
-- narrowly scoped to the exact project that key belongs to -- never opens
-- either table for browsing/enumeration, and grants no write access (WITH
-- CHECK is untouched on both, still requiring the normal tenant_id match).
ALTER TABLE projects DISABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS projects_isolation ON projects;

CREATE POLICY projects_isolation ON projects
  USING (
    tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR (
      public_api_key IS NOT NULL
      AND public_api_key = current_setting('app.lookup_public_api_key', true)
    )
  )
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;

ALTER TABLE project_profiles DISABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS project_profiles_isolation ON project_profiles;

CREATE POLICY project_profiles_isolation ON project_profiles
  USING (
    tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR project_id IN (
      SELECT id FROM projects
      WHERE public_api_key IS NOT NULL
        AND public_api_key = current_setting('app.lookup_public_api_key', true)
    )
  )
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE project_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_profiles FORCE ROW LEVEL SECURITY;

-- Down Migration

ALTER TABLE projects DISABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS projects_isolation ON projects;

CREATE POLICY projects_isolation ON projects
  USING (
    tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR (
      public_widget_enabled = true
      AND public_api_key IS NOT NULL
      AND public_api_key = current_setting('app.lookup_public_api_key', true)
    )
  )
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;

ALTER TABLE project_profiles DISABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS project_profiles_isolation ON project_profiles;

CREATE POLICY project_profiles_isolation ON project_profiles
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE project_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_profiles FORCE ROW LEVEL SECURITY;
