-- Up Migration
--
-- Growth Advisor redesign (Section 9 / "Add evaluation history" of the
-- redesign spec): today there is no table tracking "N rules evaluated at
-- timestamp T" as a batch/run entity — growth_advisor_recommendations rows
-- are upserted per-rule with no shared run/batch id, so "how many rules
-- were evaluated" (including rules that did NOT fire) can't be reconstructed
-- from them. This table is populated once per POST /growth-advisor/run call
-- (apps/api/src/routes/growthAdvisor.ts), after apps/api/src/lib/
-- growthAdvisor.ts's runGrowthAdvisor() now runs each rule inside its own
-- SAVEPOINT and reports which (if any) failed, so this run row can
-- distinguish "ran clean", "ran with some rules failing", from "never run".
--
-- Policy declared with the NULLIF(..., '') guard from the start (see
-- packages/db/migrations/651_fix_rls_empty_string_guc.sql's root-cause
-- writeup) — unlike 433/435_enable_rls_growth_advisor_*.sql, which predate
-- that fix in their own migration text (confirmed live via pg_policy that
-- 651's sweep did in fact rewrite both of those at the time it ran, so no
-- separate fix is needed there; this table simply never existed yet to need
-- rewriting).

CREATE TABLE growth_advisor_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now(),
  rules_evaluated_count int NOT NULL,
  rules_succeeded_count int NOT NULL,
  recommendations_open_count int NOT NULL,
  failed_rules jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX growth_advisor_runs_tenant_project_started_idx
  ON growth_advisor_runs (tenant_id, project_id, started_at DESC);

ALTER TABLE growth_advisor_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE growth_advisor_runs FORCE ROW LEVEL SECURITY;

CREATE POLICY growth_advisor_runs_isolation ON growth_advisor_runs
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS growth_advisor_runs_isolation ON growth_advisor_runs;
DROP TABLE IF EXISTS growth_advisor_runs;
