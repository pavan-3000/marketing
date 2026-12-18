-- Up Migration
--
-- Bug: RLS tenant-isolation policies fail-closed assumption is false
-- -------------------------------------------------------------------
-- Every tenant-isolation policy since 013_enable_rls_policies.sql uses the
-- pattern:
--
--   USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
--
-- 013's own comment documents the intended fail-closed behavior: "If the
-- variable is never set, current_setting(..., true) returns NULL, and
-- every policy below evaluates to false". That assumption does not hold in
-- practice.
--
-- `app.current_tenant_id` / `app.current_user_id` are custom placeholder
-- GUCs (never declared via an extension, so Postgres treats them as
-- per-connection string settings with no real default). The FIRST time any
-- backend sets one with `SELECT set_config('app.current_tenant_id', $1,
-- true)` (tx-local, as every request handler does — see
-- apps/api/src/db/pool.ts withUserContext and
-- apps/api/src/middleware/tenant.ts), the value is set for that
-- transaction only, as intended. But once that transaction COMMITs or
-- ROLLBACKs, the GUC does NOT revert to NULL — it reverts to the EMPTY
-- STRING ''. This holds even if the app explicitly tries to reset it via
-- `set_config('app.current_tenant_id', NULL, true)`, which also leaves it
-- at '' after commit, not NULL. There is no way for application code to
-- force a pooled connection back to a truly unset state once this GUC has
-- been touched once.
--
-- Impact: once ANY pooled connection has handled one tenant/user-scoped
-- request, every LATER reuse of that same physical connection for a query
-- that does NOT itself set these GUCs (e.g. GET /auth/me's cross-tenant
-- membership lookup, GET /tenants) evaluates
-- `current_setting('app.current_tenant_id', true)` as '' rather than NULL,
-- and `''::uuid` throws `invalid input syntax for type uuid: ""` (Postgres
-- 22P02) — a real 500 in production. Reproduced live via concurrent
-- POST /tenants + GET /auth/me requests, which force pool reuse across
-- request types.
--
-- This is a reliability bug, not a security bypass: comparing
-- `uuid_column = ''::uuid` always throws rather than ever evaluating
-- true, so no cross-tenant data has ever leaked through it — queries
-- crash instead of correctly filtering to zero rows. It still needs a
-- real fix so those queries stop crashing.
--
-- Fix: NULLIF(..., '') before the ::uuid cast
-- ---------------------------------------------
-- NULLIF(current_setting('app.current_tenant_id', true), '') returns NULL
-- whenever the setting is '' (the post-commit "reset" state) just as
-- readily as when it is already NULL (the true pre-first-use state), so
-- the subsequent ::uuid cast only ever receives a real UUID string or a
-- true NULL — never ''. NULL::uuid compared to anything is NULL (falsy),
-- which restores the originally-intended fail-closed behavior in both the
-- "never set" and "set earlier, now stale" cases.
--
-- This migration rewrites every one of the 117 affected policies in the
-- `public` schema (confirmed live against pg_policy at the time this
-- migration was written) by textually substituting, within each policy's
-- USING/WITH CHECK expression, the exact substring Postgres' own
-- pg_get_expr() renders for these two GUC calls:
--
--   current_setting('app.current_tenant_id'::text, true)
--   current_setting('app.current_user_id'::text, true)
--
-- with the NULLIF-wrapped equivalent. Nothing else about any policy
-- changes: same table, same policy name, same command (ALL/SELECT/
-- INSERT/UPDATE/DELETE), same PERMISSIVE/RESTRICTIVE flag, same target
-- roles, and every other fragment of the expression (e.g.
-- agent_templates_isolation's `tenant_id IS NULL OR ...`,
-- tenants_isolation's membership-subquery OR-branch, projects_isolation's
-- unrelated `app.lookup_public_api_key` branch) is left byte-for-byte
-- untouched, because the substitution only matches those two exact GUC
-- call substrings.
--
-- This is generated programmatically (not hand-typed per table) by
-- iterating pg_policy directly, so it is guaranteed to cover every
-- affected policy that exists at migration time, including any added by
-- migrations between 013 and now.
DO $$
DECLARE
  pol RECORD;
  new_using  text;
  new_check  text;
  roles_sql  text;
  cmd_sql    text;
  permissive_sql text;
  stmt text;
  rewritten_count int := 0;
BEGIN
  FOR pol IN
    SELECT
      n.nspname,
      c.relname,
      p.polname,
      p.polcmd,
      p.polpermissive,
      p.polroles,
      pg_get_expr(p.polqual, p.polrelid) AS using_expr,
      pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND (
        pg_get_expr(p.polqual, p.polrelid) ~ 'current_setting\(''app\.current_(tenant|user)_id''::text, true\)'
        OR pg_get_expr(p.polwithcheck, p.polrelid) ~ 'current_setting\(''app\.current_(tenant|user)_id''::text, true\)'
      )
    ORDER BY n.nspname, c.relname, p.polname
  LOOP
    -- Textual substitution: wrap each targeted GUC call in NULLIF(..., '').
    -- regexp_replace() on a NULL input returns NULL, so a policy with no
    -- USING or no WITH CHECK (e.g. notifications_insert has no USING,
    -- notifications_select has no WITH CHECK) correctly stays NULL on
    -- whichever side it didn't have, rather than gaining one.
    new_using := regexp_replace(
      regexp_replace(
        pol.using_expr,
        'current_setting\(''app\.current_tenant_id''::text, true\)',
        'NULLIF(current_setting(''app.current_tenant_id''::text, true), '''')',
        'g'
      ),
      'current_setting\(''app\.current_user_id''::text, true\)',
      'NULLIF(current_setting(''app.current_user_id''::text, true), '''')',
      'g'
    );
    new_check := regexp_replace(
      regexp_replace(
        pol.check_expr,
        'current_setting\(''app\.current_tenant_id''::text, true\)',
        'NULLIF(current_setting(''app.current_tenant_id''::text, true), '''')',
        'g'
      ),
      'current_setting\(''app\.current_user_id''::text, true\)',
      'NULLIF(current_setting(''app.current_user_id''::text, true), '''')',
      'g'
    );

    -- Target roles: pg_policy.polroles = ARRAY[0] is Postgres' encoding of
    -- PUBLIC (there is no pg_roles row for oid 0). Every policy in this
    -- database currently targets PUBLIC, but the general case is handled
    -- too so this migration keeps working if that ever changes.
    IF pol.polroles = ARRAY[0]::oid[] THEN
      roles_sql := 'public';
    ELSE
      SELECT string_agg(quote_ident(rolname), ', ')
        INTO roles_sql
        FROM pg_roles
        WHERE oid = ANY (pol.polroles);
    END IF;

    cmd_sql := CASE pol.polcmd
      WHEN 'r' THEN 'SELECT'
      WHEN 'a' THEN 'INSERT'
      WHEN 'w' THEN 'UPDATE'
      WHEN 'd' THEN 'DELETE'
      ELSE 'ALL'
    END;

    permissive_sql := CASE WHEN pol.polpermissive THEN 'PERMISSIVE' ELSE 'RESTRICTIVE' END;

    RAISE NOTICE 'Rewriting policy %.% on %.%: USING % -> %, CHECK % -> %',
      pol.nspname, pol.polname, pol.nspname, pol.relname,
      pol.using_expr, new_using, pol.check_expr, new_check;

    EXECUTE format('DROP POLICY %I ON %I.%I', pol.polname, pol.nspname, pol.relname);

    stmt := format(
      'CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s',
      pol.polname, pol.nspname, pol.relname, permissive_sql, cmd_sql, roles_sql
    );
    IF new_using IS NOT NULL THEN
      stmt := stmt || format(' USING (%s)', new_using);
    END IF;
    IF new_check IS NOT NULL THEN
      stmt := stmt || format(' WITH CHECK (%s)', new_check);
    END IF;

    EXECUTE stmt;

    rewritten_count := rewritten_count + 1;
  END LOOP;

  RAISE NOTICE 'Rewrote % RLS polic(ies) to guard against the empty-string GUC reset.', rewritten_count;
END $$;

-- Down Migration
--
-- Reverts every policy rewritten above back to its original expression, by
-- doing the textual substitution in reverse: stripping the
-- `NULLIF(current_setting(...), '')` wrapper this migration's Up block
-- introduced back down to the bare `current_setting(...)` call. This is
-- the exact inverse of the Up transformation (same two GUC names, same
-- literal wrapper text), so it is as mechanical/safe as the forward
-- direction, and does not depend on any audit table surviving between the
-- Up and Down runs.
DO $$
DECLARE
  pol RECORD;
  orig_using text;
  orig_check text;
  roles_sql  text;
  cmd_sql    text;
  permissive_sql text;
  stmt text;
  reverted_count int := 0;
BEGIN
  FOR pol IN
    SELECT
      n.nspname,
      c.relname,
      p.polname,
      p.polcmd,
      p.polpermissive,
      p.polroles,
      pg_get_expr(p.polqual, p.polrelid) AS using_expr,
      pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND (
        pg_get_expr(p.polqual, p.polrelid) ~ 'NULLIF\(current_setting\(''app\.current_(tenant|user)_id''::text, true\), ''''\)'
        OR pg_get_expr(p.polwithcheck, p.polrelid) ~ 'NULLIF\(current_setting\(''app\.current_(tenant|user)_id''::text, true\), ''''\)'
      )
    ORDER BY n.nspname, c.relname, p.polname
  LOOP
    orig_using := regexp_replace(
      regexp_replace(
        pol.using_expr,
        'NULLIF\(current_setting\(''app\.current_tenant_id''::text, true\), ''''\)',
        'current_setting(''app.current_tenant_id''::text, true)',
        'g'
      ),
      'NULLIF\(current_setting\(''app\.current_user_id''::text, true\), ''''\)',
      'current_setting(''app.current_user_id''::text, true)',
      'g'
    );
    orig_check := regexp_replace(
      regexp_replace(
        pol.check_expr,
        'NULLIF\(current_setting\(''app\.current_tenant_id''::text, true\), ''''\)',
        'current_setting(''app.current_tenant_id''::text, true)',
        'g'
      ),
      'NULLIF\(current_setting\(''app\.current_user_id''::text, true\), ''''\)',
      'current_setting(''app.current_user_id''::text, true)',
      'g'
    );

    IF pol.polroles = ARRAY[0]::oid[] THEN
      roles_sql := 'public';
    ELSE
      SELECT string_agg(quote_ident(rolname), ', ')
        INTO roles_sql
        FROM pg_roles
        WHERE oid = ANY (pol.polroles);
    END IF;

    cmd_sql := CASE pol.polcmd
      WHEN 'r' THEN 'SELECT'
      WHEN 'a' THEN 'INSERT'
      WHEN 'w' THEN 'UPDATE'
      WHEN 'd' THEN 'DELETE'
      ELSE 'ALL'
    END;

    permissive_sql := CASE WHEN pol.polpermissive THEN 'PERMISSIVE' ELSE 'RESTRICTIVE' END;

    RAISE NOTICE 'Reverting policy % on %.%: USING % -> %, CHECK % -> %',
      pol.polname, pol.nspname, pol.relname,
      pol.using_expr, orig_using, pol.check_expr, orig_check;

    EXECUTE format('DROP POLICY %I ON %I.%I', pol.polname, pol.nspname, pol.relname);

    stmt := format(
      'CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s',
      pol.polname, pol.nspname, pol.relname, permissive_sql, cmd_sql, roles_sql
    );
    IF orig_using IS NOT NULL THEN
      stmt := stmt || format(' USING (%s)', orig_using);
    END IF;
    IF orig_check IS NOT NULL THEN
      stmt := stmt || format(' WITH CHECK (%s)', orig_check);
    END IF;

    EXECUTE stmt;

    reverted_count := reverted_count + 1;
  END LOOP;

  RAISE NOTICE 'Reverted % RLS polic(ies) back to the pre-NULLIF expression.', reverted_count;
END $$;
