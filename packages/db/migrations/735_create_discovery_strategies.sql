-- Up Migration
--
-- Prospect Discovery AI Strategy: one row per (project, icp_profile) holding
-- the AI-generated (or deterministic-fallback) discovery targeting config —
-- target company types/industry/geography/decision-maker roles/search
-- keywords/recommended sources/exclusions — derived from the project's own
-- saved onboarding profile, growth analysis, competitors and the approved
-- ICP itself (see lib/discoveryStrategyGenerator.ts). This replaces asking
-- the customer to re-enter industry/geography/company-name by hand in
-- Prospect Discovery; approving/editing the underlying ICP is what triggers
-- a refresh, not a separate manual form.
--
-- `customer_edited` is the "never silently overwrite a human's edit" guard:
-- once a customer edits any field via PATCH, a later AI refresh must leave
-- edited fields alone unless the caller explicitly asks to overwrite (same
-- non-destructive convention as icpGapAnalysis's recommendations, which only
-- ever recommend, never auto-apply).
--
-- One row per (tenant, project, icp_profile) — re-generating replaces this
-- same row's content rather than creating history rows, same "the DB holds
-- current state, audit_events holds history" convention already used by
-- discovery_sources' setup-recommended endpoint.
CREATE TABLE discovery_strategies (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id             uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  icp_profile_id         uuid NOT NULL REFERENCES icp_profiles (id) ON DELETE CASCADE,
  status                 text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'accepted')),
  source                 text NOT NULL CHECK (source IN ('ai_generated', 'deterministic_fallback')),
  target_company_types   text[] NOT NULL DEFAULT '{}',
  industry               text,
  sub_industry           text,
  geography              text,
  company_characteristics text[] NOT NULL DEFAULT '{}',
  company_size           text,
  decision_maker_titles  text[] NOT NULL DEFAULT '{}',
  search_keywords        text[] NOT NULL DEFAULT '{}',
  recommended_sources    jsonb NOT NULL DEFAULT '[]',
  exclusions             text[] NOT NULL DEFAULT '{}',
  icp_fit_criteria       text,
  rationale              text,
  context_summary        text,
  customer_edited        boolean NOT NULL DEFAULT false,
  generated_at           timestamptz NOT NULL DEFAULT now(),
  accepted_at            timestamptz,
  accepted_by            uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_discovery_strategies_set_updated_at
  BEFORE UPDATE ON discovery_strategies
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE UNIQUE INDEX uq_discovery_strategies_project_icp ON discovery_strategies (project_id, icp_profile_id);
CREATE INDEX idx_discovery_strategies_tenant ON discovery_strategies (tenant_id);

ALTER TABLE discovery_strategies ENABLE ROW LEVEL SECURITY;
ALTER TABLE discovery_strategies FORCE ROW LEVEL SECURITY;

CREATE POLICY discovery_strategies_isolation ON discovery_strategies
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS discovery_strategies_isolation ON discovery_strategies;
DROP TABLE IF EXISTS discovery_strategies;
