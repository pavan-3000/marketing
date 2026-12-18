-- Up Migration
-- ROOT CAUSE FIX (First Customer Production Readiness audit, Phase 2 P0.4,
-- surfaced while fixing the stalled-deal cron): every worker cron that
-- needs to answer "which tenants/projects currently have work to do"
-- (stalledDealCron.ts, sequenceSchedulerCron.ts, workflowTriggerCron.ts,
-- audienceSegmentRecomputeCron.ts, reports/scheduleLoop.ts) runs a plain
-- cross-tenant `pool.query(...)` against a FORCE-ROW-LEVEL-SECURITY table
-- with no `app.current_tenant_id` set, under the documented assumption
-- that "apps/worker connects as a superuser in this environment, so RLS is
-- bypassed for this one scan." That assumption is FALSE as of migration
-- 321_create_app_role.sql: apps/worker (like apps/api) connects as
-- `devlaunch_app`, a deliberately NOSUPERUSER/NOBYPASSRLS role (that
-- change was itself a real security fix — see 321's own header and
-- docs/SECURITY_REVIEW.md's "RLS bypass" entry). The practical effect:
-- every one of those five cross-tenant discovery queries has been silently
-- returning ZERO rows this entire time, so every one of those five
-- schedulers ticks forever and never finds any work — confirmed live for
-- the stalled-deal cron and the audience-segment-recompute cron during
-- this audit (both return 0 rows under `devlaunch_app` with no tenant
-- context, non-zero under the real table owner).
--
-- Fix: five narrowly-scoped `SECURITY DEFINER` functions, one per existing
-- query (no new capability, no dynamic SQL, no parameters — each is the
-- exact literal query the calling TypeScript file already ran), owned by
-- this migration's own connecting role (the real superuser table owner,
-- per docker-compose.yml's `migrate` service), with `SET search_path =
-- public` (the standard SECURITY DEFINER search-path-hijack guard) and
-- EXECUTE granted only to `devlaunch_app`. A SECURITY DEFINER function
-- runs with its OWNER's privileges regardless of FORCE ROW LEVEL SECURITY,
-- so these correctly cross RLS for exactly this one "which tenant/project
-- pairs have pending work" scan, while every subsequent read/write for a
-- specific pair still goes through withTenantContext(tenantId, ...) in the
-- calling TypeScript, exactly as each file's own existing comment already
-- documented as the real security boundary. Each function returns ONLY
-- (tenant_id, project_id) id pairs (or, for report schedules, the same
-- non-sensitive scheduling metadata the old query already selected) — no
-- deal/lead/workflow content ever crosses this boundary.
--
-- This intentionally does NOT attempt to grant `devlaunch_app` a general
-- RLS bypass (that would undo migration 321's fix) and does NOT make these
-- functions owned by `devlaunch_app` itself (a SECURITY DEFINER function
-- owned by a non-bypass role would still be subject to FORCE ROW LEVEL
-- SECURITY and would not fix anything).

CREATE FUNCTION find_projects_with_non_terminal_deals()
RETURNS TABLE(tenant_id uuid, project_id uuid)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT DISTINCT d.tenant_id, d.project_id
  FROM deals d
  WHERE d.stage NOT IN ('won', 'lost');
$$;

CREATE FUNCTION find_projects_with_active_sequences()
RETURNS TABLE(tenant_id uuid, project_id uuid)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT DISTINCT s.tenant_id, s.project_id
  FROM sequences s
  WHERE s.is_active = true
    AND EXISTS (
      SELECT 1 FROM sequence_enrollments se
      WHERE se.sequence_id = s.id AND se.tenant_id = s.tenant_id AND se.status = 'active'
    );
$$;

CREATE FUNCTION find_projects_with_active_triggerable_workflows()
RETURNS TABLE(tenant_id uuid, project_id uuid)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT DISTINCT tenant_id, project_id
  FROM workflow_definitions
  WHERE status = 'active' AND trigger_type IN ('scheduled', 'condition');
$$;

CREATE FUNCTION find_projects_with_leads()
RETURNS TABLE(tenant_id uuid, project_id uuid)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT DISTINCT tenant_id, project_id FROM leads;
$$;

CREATE FUNCTION find_enabled_report_schedules()
RETURNS TABLE(
  id uuid,
  tenant_id uuid,
  project_id uuid,
  frequency text,
  last_generated_at timestamptz,
  enabled boolean
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT id, tenant_id, project_id, frequency, last_generated_at, enabled
  FROM report_schedules
  WHERE enabled = true;
$$;

GRANT EXECUTE ON FUNCTION find_projects_with_non_terminal_deals() TO devlaunch_app;
GRANT EXECUTE ON FUNCTION find_projects_with_active_sequences() TO devlaunch_app;
GRANT EXECUTE ON FUNCTION find_projects_with_active_triggerable_workflows() TO devlaunch_app;
GRANT EXECUTE ON FUNCTION find_projects_with_leads() TO devlaunch_app;
GRANT EXECUTE ON FUNCTION find_enabled_report_schedules() TO devlaunch_app;

-- Down Migration
DROP FUNCTION IF EXISTS find_enabled_report_schedules();
DROP FUNCTION IF EXISTS find_projects_with_leads();
DROP FUNCTION IF EXISTS find_projects_with_active_triggerable_workflows();
DROP FUNCTION IF EXISTS find_projects_with_active_sequences();
DROP FUNCTION IF EXISTS find_projects_with_non_terminal_deals();
