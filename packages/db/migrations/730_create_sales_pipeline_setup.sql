-- Up Migration
--
-- Growth Journey Stage 8/9 ("Sales Conversion") fix: sales_pipeline_setup
-- records the one genuinely new persisted fact this fix needs — "this
-- tenant/project has configured/activated its sales pipeline" — separate
-- from "a deal/conversation/task exists" (apps/api/src/lib/
-- journeyStages.ts's salesConversionSignal previously conflated the two:
-- it only ever flipped to "completed" once SOME deal/conversation/task
-- existed, so a brand-new workspace that had done real setup work but had
-- zero sales activity yet could never complete the stage, and a workspace
-- with a single stray CRM task looked "done" with no real pipeline in
-- place).
--
-- This does NOT duplicate apps/api/src/lib/salesPipeline.ts's DEAL_STAGES
-- (700_expand_deal_pipeline_stages.sql's 9-value CHECK constraint stays the
-- single source of truth for which stage values a deal's `stage` column can
-- hold) — active_stage_keys only stores a subset of those SAME string
-- values, for optional display customization ("which of the real stages
-- does this business actually use"), never a parallel stage-definition
-- table.
--
-- One row per (tenant, project): activation is a one-time, idempotent "I
-- reviewed and confirmed my sales workspace" action (re-activating just
-- updates the row), not a per-user preference — same cardinality as
-- project_profiles, and deliberately NOT part of journey_progress (that
-- table is explicitly documented, in 650_create_journey_progress.sql, as
-- holding only per-user dismiss/view preference, never a real completion
-- fact — this table holds the real fact instead).
CREATE TABLE sales_pipeline_setup (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id         uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  active_stage_keys  text[] NOT NULL DEFAULT ARRAY[
                       'new_lead', 'contacted', 'interested', 'qualified',
                       'meeting_scheduled', 'proposal_sent', 'negotiation'
                     ]::text[],
  activated_by       uuid REFERENCES users (id) ON DELETE SET NULL,
  activated_at       timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sales_pipeline_setup_project_key UNIQUE (tenant_id, project_id)
);

CREATE TRIGGER trg_sales_pipeline_setup_set_updated_at
  BEFORE UPDATE ON sales_pipeline_setup
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE INDEX idx_sales_pipeline_setup_tenant_id ON sales_pipeline_setup (tenant_id);
CREATE INDEX idx_sales_pipeline_setup_project_id ON sales_pipeline_setup (project_id);

-- Same tenant-isolation convention as every other tenant-owned table (see
-- 013_enable_rls_policies.sql), using the NULLIF-wrapped current_setting
-- form documented as required in 651_fix_rls_empty_string_guc.sql (a bare
-- current_setting(...) comparison fails open on a pooled connection whose
-- GUC reverted to '' between transactions).
ALTER TABLE sales_pipeline_setup ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_pipeline_setup FORCE ROW LEVEL SECURITY;

CREATE POLICY sales_pipeline_setup_isolation ON sales_pipeline_setup
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS sales_pipeline_setup_isolation ON sales_pipeline_setup;
ALTER TABLE sales_pipeline_setup NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sales_pipeline_setup DISABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS trg_sales_pipeline_setup_set_updated_at ON sales_pipeline_setup;
DROP TABLE IF EXISTS sales_pipeline_setup;
