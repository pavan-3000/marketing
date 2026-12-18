-- Up Migration
--
-- Bug: routes/admin.ts's genuinely-cross-tenant reads were silently empty
-- -------------------------------------------------------------------------
-- routes/admin.ts's own header comment claims "neither `tenants` nor
-- `users` carries a tenant-isolation RLS policy" — true for `users`
-- (003_create_users.sql has no RLS), but FALSE for `tenants`
-- (013_enable_rls_policies.sql's tenants_isolation) and for `memberships`
-- (same migration's memberships_isolation). Both policies only admit a row
-- when `app.current_tenant_id` matches, OR (for tenants) the row's id is in
-- the caller's own memberships, OR (for memberships) the row's user_id is
-- the caller's own. A platform admin's whole purpose is to see tenants/
-- memberships they do NOT belong to — so routes/admin.ts's plain
-- `pool.query(...)` calls (no app.current_tenant_id ever set) silently
-- returned ZERO rows for `tenants`, and silently dropped every OTHER
-- user's membership info in `GET /admin/users`'s LEFT JOIN (a filtered-out
-- join side produces no match, not an error — so this shipped looking like
-- "no memberships" rather than visibly broken). Confirmed live: 89 real
-- tenants existed, GET /admin/tenants returned 0.
--
-- Fix: a real, narrow platform-admin bypass flag
-- ------------------------------------------------
-- Adds `OR (NULLIF(current_setting('app.is_platform_admin', true), '') = 'true')`
-- to tenants_isolation and memberships_isolation only (the two tables
-- routes/admin.ts's cross-tenant reads actually touch) — same NULLIF-guard
-- convention as 651_fix_rls_empty_string_guc.sql, so a pooled connection
-- that reset to '' after an earlier transaction never falsely reads as
-- "true". This flag is only ever set, tx-local, by routes/admin.ts itself,
-- itself gated behind requirePlatformAdmin's real email+DB lookup against
-- env.PLATFORM_ADMIN_EMAILS — it grants no access on its own; it only
-- widens what these two policies admit when the caller already passed that
-- gate. Every other tenant-owned table (leads, deals, campaigns, ...) is
-- deliberately left untouched: a platform admin reading one specific
-- tenant's own data still goes through requireTenantMembership's existing
-- app.current_tenant_id path (see middleware/tenant.ts's own
-- checkPlatformAdmin fallback), never this flag.
ALTER POLICY tenants_isolation ON tenants
  USING (
    (id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)
    OR (id IN (
      SELECT memberships.tenant_id FROM memberships
      WHERE memberships.user_id = (NULLIF(current_setting('app.current_user_id'::text, true), ''::text))::uuid
    ))
    OR (NULLIF(current_setting('app.is_platform_admin'::text, true), ''::text) = 'true'::text)
  );

ALTER POLICY memberships_isolation ON memberships
  USING (
    (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)
    OR (user_id = (NULLIF(current_setting('app.current_user_id'::text, true), ''::text))::uuid)
    OR (NULLIF(current_setting('app.is_platform_admin'::text, true), ''::text) = 'true'::text)
  );

-- Down Migration

ALTER POLICY tenants_isolation ON tenants
  USING (
    (id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)
    OR (id IN (
      SELECT memberships.tenant_id FROM memberships
      WHERE memberships.user_id = (NULLIF(current_setting('app.current_user_id'::text, true), ''::text))::uuid
    ))
  );

ALTER POLICY memberships_isolation ON memberships
  USING (
    (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)
    OR (user_id = (NULLIF(current_setting('app.current_user_id'::text, true), ''::text))::uuid)
  );
