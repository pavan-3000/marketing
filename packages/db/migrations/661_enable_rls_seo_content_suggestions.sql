-- Up Migration
--
-- Same tenant-isolation pattern as 079_enable_rls_seo.sql, applied to
-- 660_create_seo_content_suggestions.sql.

ALTER TABLE seo_content_suggestions ENABLE ROW LEVEL SECURITY;
ALTER TABLE seo_content_suggestions FORCE ROW LEVEL SECURITY;

CREATE POLICY seo_content_suggestions_isolation ON seo_content_suggestions
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

-- Down Migration

DROP POLICY IF EXISTS seo_content_suggestions_isolation ON seo_content_suggestions;
ALTER TABLE seo_content_suggestions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE seo_content_suggestions DISABLE ROW LEVEL SECURITY;
