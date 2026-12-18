-- Up Migration
--
-- Visitor Analytics production-readiness audit (docs/NINE_STAGE_FULL_ASSESSMENT.md,
-- Stage 3): migration 504_enable_rls_site_analytics.sql still defines
-- site_visitors/site_sessions/site_pageviews/site_events' RLS policies using
-- the raw, unwrapped `current_setting('app.current_tenant_id', true)::uuid`
-- form. The LIVE database already runs the corrected, NULLIF-wrapped form
-- for these four tables (confirmed via a live pg_policies read during this
-- audit) -- almost certainly from an out-of-band fix applied directly
-- against this dev database at some point, never captured in a committed
-- migration. Migration 744_fix_rls_empty_string_guc_regressions.sql, which
-- swept up several other post-651 regressions, explicitly does NOT include
-- these four tables.
--
-- Net effect without this migration: a fresh environment built strictly by
-- replaying migrations (new dev box, CI test database, disaster recovery)
-- would silently regress to the unwrapped policy and reintroduce the
-- documented bug class (a pooled connection's app.current_tenant_id GUC
-- reverting to '' rather than NULL post-commit causes `''::uuid` to throw
-- 22P02, a hard error, not a cross-tenant leak -- see
-- 651_fix_rls_empty_string_guc.sql's own root-cause writeup). This migration
-- makes the committed history match what is already safely running live, so
-- that gap is permanently closed regardless of deployment path.
--
-- Idempotent-safe content: this just replaces each policy's definition with
-- the wrapped form; CREATE OR REPLACE isn't available for policies, so each
-- is dropped and recreated, same convention 744 itself used.

DROP POLICY IF EXISTS site_visitors_isolation ON site_visitors;
CREATE POLICY site_visitors_isolation ON site_visitors
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS site_sessions_isolation ON site_sessions;
CREATE POLICY site_sessions_isolation ON site_sessions
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS site_pageviews_isolation ON site_pageviews;
CREATE POLICY site_pageviews_isolation ON site_pageviews
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS site_events_isolation ON site_events;
CREATE POLICY site_events_isolation ON site_events
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration
--
-- Reverts to 504's original (vulnerable) policy text -- a deliberate, exact
-- rollback for consistency with every other down-migration in this schema,
-- not a recommendation to ever actually run this down migration in a real
-- deployment.

DROP POLICY IF EXISTS site_events_isolation ON site_events;
CREATE POLICY site_events_isolation ON site_events
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS site_pageviews_isolation ON site_pageviews;
CREATE POLICY site_pageviews_isolation ON site_pageviews
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS site_sessions_isolation ON site_sessions;
CREATE POLICY site_sessions_isolation ON site_sessions
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS site_visitors_isolation ON site_visitors;
CREATE POLICY site_visitors_isolation ON site_visitors
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);
