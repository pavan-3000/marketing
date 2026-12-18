-- Up Migration
--
-- Prospect Intelligence Pipeline sprint — three new, narrowly-scoped tables
-- for real gaps confirmed absent from this schema (see the sprint's own
-- audit: company-level ICP fit, company website verification, and
-- per-stage pipeline execution tracking did not exist anywhere before this
-- migration). Everything else the sprint needs (discovered_organizations,
-- discovered_contacts, decision_maker_cache, qualified_leads,
-- weekly_discovery_runs, icp_profiles) is reused as-is, unmodified.
--
-- company_icp_scores: a company-fit score for a discovered_organizations
-- row — deliberately a NEW table, not a reuse of icp_match_scores
-- (082_create_icp_match_scores.sql), because that table's lead_id is
-- NOT NULL with its own unique (lead_id, icp_profile_id) constraint relied
-- on by 13 existing call sites (icpMatching.ts, leadIntelligenceOverview.ts,
-- meetingPrep.ts, icpRefinement.ts, etc.) — loosening it to also accept a
-- organization_id-only row would be a real behavioral risk to all of those
-- for a conceptually different question ("does this still-unpromoted
-- discovered company match this ICP persona on industry/geography/
-- product/exclusions", using icp_profiles.firmographics/exclusions, which
-- icp_match_scores's own word-overlap scorer never reads at all) — kept
-- separate, same "don't merge conceptually different scores" convention
-- this codebase already follows for lead_scores vs icp_match_scores vs
-- qualified_leads.
CREATE TABLE company_icp_scores (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id          uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  organization_id      uuid NOT NULL REFERENCES discovered_organizations (id) ON DELETE CASCADE,
  icp_profile_id       uuid NOT NULL REFERENCES icp_profiles (id) ON DELETE CASCADE,
  score                numeric NOT NULL CHECK (score >= 0 AND score <= 100),
  -- Explainability per the spec: matched/unmatched/unknown criteria kept as
  -- separate arrays (never flattened into one opaque "reasons" blob) so the
  -- Stage 5 UI can honestly show "unknown" as distinct from "didn't match".
  matched_criteria     jsonb NOT NULL DEFAULT '[]'::jsonb,
  unmatched_criteria   jsonb NOT NULL DEFAULT '[]'::jsonb,
  unknown_criteria     jsonb NOT NULL DEFAULT '[]'::jsonb,
  rejection_reasons    jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence             jsonb NOT NULL DEFAULT '{}'::jsonb,
  rule_version         text NOT NULL,
  computed_at          timestamptz NOT NULL DEFAULT now(),
  created_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_company_icp_scores_org_icp UNIQUE (organization_id, icp_profile_id)
);

CREATE INDEX idx_company_icp_scores_tenant_project ON company_icp_scores (tenant_id, project_id);
CREATE INDEX idx_company_icp_scores_organization ON company_icp_scores (organization_id);

ALTER TABLE company_icp_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_icp_scores FORCE ROW LEVEL SECURITY;

CREATE POLICY company_icp_scores_isolation ON company_icp_scores
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- company_verifications: append-only history of real website-verification
-- attempts for a discovered_organizations row (crawlOrganizationSite,
-- apps/worker/src/agents/websiteCrawler.ts, already existed with SSRF
-- guards/robots.txt/rate-limiting but had zero callers from the discovery
-- pipeline before this sprint — confirmed by audit). Append-only (no
-- UNIQUE(organization_id)) so re-verifying a company keeps its prior
-- attempts as real history rather than overwriting them, per the spec's
-- own "Qualification History" / verification-history requirement; callers
-- needing "the latest" order by verified_at DESC LIMIT 1 per organization.
CREATE TABLE company_verifications (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id              uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  organization_id          uuid NOT NULL REFERENCES discovered_organizations (id) ON DELETE CASCADE,
  status                   text NOT NULL CHECK (status IN ('verified', 'unverified', 'needs_review', 'not_configured')),
  pages_crawled            jsonb NOT NULL DEFAULT '[]'::jsonb,
  pages_skipped            jsonb NOT NULL DEFAULT '[]'::jsonb,
  extracted_description    text,
  extracted_evidence       jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason                   text NOT NULL,
  verified_at              timestamptz NOT NULL DEFAULT now(),
  created_at               timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_company_verifications_tenant_project ON company_verifications (tenant_id, project_id);
CREATE INDEX idx_company_verifications_organization ON company_verifications (organization_id, verified_at DESC);

ALTER TABLE company_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_verifications FORCE ROW LEVEL SECURITY;

CREATE POLICY company_verifications_isolation ON company_verifications
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- pipeline_stage_executions: per-stage, per-organization execution record
-- for the full discover -> verify -> icp-match -> decision-maker ->
-- contact-enrich -> contact-verify -> qualify pipeline (spec section 10:
-- "store stage-level execution results... never mark a job successful if
-- required stages failed silently"). weekly_discovery_run_id links back to
-- the existing weekly_discovery_runs row (719_create_weekly_discovery_
-- automation.sql) when this stage ran as part of that cron tick; nullable
-- so a manually-triggered single-organization pipeline run (not tied to a
-- weekly batch) can also be recorded.
CREATE TABLE pipeline_stage_executions (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id               uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  organization_id           uuid REFERENCES discovered_organizations (id) ON DELETE CASCADE,
  weekly_discovery_run_id   uuid REFERENCES weekly_discovery_runs (id) ON DELETE SET NULL,
  stage                     text NOT NULL CHECK (stage IN (
                               'discovery', 'company_verification', 'icp_matching',
                               'decision_maker_discovery', 'contact_enrichment',
                               'contact_verification', 'qualification'
                             )),
  status                    text NOT NULL CHECK (status IN ('succeeded', 'failed', 'skipped')),
  detail                    jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message             text,
  started_at                timestamptz NOT NULL,
  completed_at              timestamptz NOT NULL DEFAULT now(),
  created_at                timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_pipeline_stage_executions_tenant_project ON pipeline_stage_executions (tenant_id, project_id);
CREATE INDEX idx_pipeline_stage_executions_organization ON pipeline_stage_executions (organization_id, stage);
CREATE INDEX idx_pipeline_stage_executions_run ON pipeline_stage_executions (weekly_discovery_run_id);

ALTER TABLE pipeline_stage_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pipeline_stage_executions FORCE ROW LEVEL SECURITY;

CREATE POLICY pipeline_stage_executions_isolation ON pipeline_stage_executions
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS pipeline_stage_executions_isolation ON pipeline_stage_executions;
DROP TABLE IF EXISTS pipeline_stage_executions;
DROP POLICY IF EXISTS company_verifications_isolation ON company_verifications;
DROP TABLE IF EXISTS company_verifications;
DROP POLICY IF EXISTS company_icp_scores_isolation ON company_icp_scores;
DROP TABLE IF EXISTS company_icp_scores;
