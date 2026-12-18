-- Up Migration
--
-- Growth Journey feature: journey_progress tracks, per (tenant, project,
-- user), whether that user has dismissed or last viewed one of the 9
-- guided onboarding/growth stages (business_setup, market_intelligence,
-- visitor_analytics, icp, lead_generation, marketing_engagement, outreach,
-- sales_conversion, growth_optimization). Stage COMPLETION is never stored here — it is
-- always computed live from real data by apps/api/src/lib/journeyStages.ts
-- (the same honesty convention as growth_advisor_recommendations/
-- growth_analyses: no cached/derivable boolean that could drift from the
-- real underlying tables). This table only stores the two genuinely
-- user-driven, non-derivable facts: "did this user dismiss this stage's
-- card" and "when did this user last view this stage."
--
-- user_id-scoped (not just tenant/project-scoped) because dismissing a
-- stage card is a per-user UI preference, same convention as
-- notifications (251_enable_rls_notifications.sql) being read-scoped to
-- app.current_user_id.
CREATE TABLE journey_progress (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id     uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  stage_key      text NOT NULL CHECK (stage_key IN (
                   'business_setup', 'market_intelligence', 'visitor_analytics', 'icp', 'lead_generation',
                   'marketing_engagement', 'outreach', 'sales_conversion', 'growth_optimization'
                 )),
  dismissed_at   timestamptz,
  last_viewed_at timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT journey_progress_unique UNIQUE (tenant_id, project_id, user_id, stage_key)
);

CREATE TRIGGER trg_journey_progress_set_updated_at
  BEFORE UPDATE ON journey_progress
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE INDEX idx_journey_progress_tenant_project_user ON journey_progress (tenant_id, project_id, user_id);

-- Same tenant-isolation convention as every other tenant-owned table (see
-- 013_enable_rls_policies.sql) — FORCE ROW LEVEL SECURITY so the policy
-- applies even to the table owner, fail-closed when app.current_tenant_id
-- is unset.
ALTER TABLE journey_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE journey_progress FORCE ROW LEVEL SECURITY;

CREATE POLICY journey_progress_isolation ON journey_progress
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

-- Down Migration

DROP POLICY IF EXISTS journey_progress_isolation ON journey_progress;
ALTER TABLE journey_progress NO FORCE ROW LEVEL SECURITY;
ALTER TABLE journey_progress DISABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS trg_journey_progress_set_updated_at ON journey_progress;
DROP TABLE IF EXISTS journey_progress;
