-- Up Migration
--
-- Nine-stage strengthening program, Phase 11 (platform reliability audit):
-- re-confirms the exact bug class 651_fix_rls_empty_string_guc.sql already
-- fixed (a pooled connection's app.current_tenant_id GUC reverts to the
-- EMPTY STRING '', not NULL, after the transaction that first SET LOCAL's
-- it commits/rolls back — see that migration's own root-cause writeup) and
-- closes 3 confirmed regressions that landed WITHOUT the NULLIF(...,
-- '') wrap 651 requires, because they were authored in the same batch as
-- 651 and not swept up by its own 117-policy rewrite:
--
--   - journey_progress        (650_create_journey_progress.sql)
--   - website_tracking_configs (655_create_website_tracking_configs.sql)
--   - seo_content_suggestions  (661_enable_rls_seo_content_suggestions.sql)
--
-- This is a pure policy correction — no column/table change, no data
-- migration, no behavior change for a correctly-set GUC. Purely additive
-- safety for the empty-string case these 3 policies previously evaluated
-- as `''::uuid`, which throws 22P02 (invalid input syntax for type uuid)
-- rather than cleanly denying access — i.e. today these 3 tables are
-- "broken" (hard error) rather than "fail-open" on a reused pooled
-- connection, not a cross-tenant data leak, but still a real reliability
-- bug matching AGENTS.md's documented historical bug class.
DROP POLICY IF EXISTS journey_progress_isolation ON journey_progress;
CREATE POLICY journey_progress_isolation ON journey_progress
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS website_tracking_configs_isolation ON website_tracking_configs;
CREATE POLICY website_tracking_configs_isolation ON website_tracking_configs
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS seo_content_suggestions_isolation ON seo_content_suggestions;
CREATE POLICY seo_content_suggestions_isolation ON seo_content_suggestions
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration
--
-- Reverts to the exact pre-fix (buggy) policy text, matching each original
-- migration's own down section — intentionally restoring the bug, not a
-- design choice; only for emergency rollback symmetry.

DROP POLICY IF EXISTS seo_content_suggestions_isolation ON seo_content_suggestions;
CREATE POLICY seo_content_suggestions_isolation ON seo_content_suggestions
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS website_tracking_configs_isolation ON website_tracking_configs;
CREATE POLICY website_tracking_configs_isolation ON website_tracking_configs
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS journey_progress_isolation ON journey_progress;
CREATE POLICY journey_progress_isolation ON journey_progress
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);
