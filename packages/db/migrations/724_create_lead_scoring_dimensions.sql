-- Up Migration
--
-- Discovery Quality Phase 2 ("four-dimensional explainable scoring").
-- Additive, backward-compatible alongside the EXISTING combined scores —
-- icpMatching.ts's matchLeadToIcp (a `leads` row's free-text score) and
-- companyIcpMatching.ts's scoreCompanyAgainstIcp (persisted into
-- company_icp_scores, 720_create_prospect_pipeline_tables.sql) are both
-- untouched by this migration and keep being computed/read exactly as
-- before. qualified_leads' strict 3-requirement AND-gate
-- (leadQualification.ts) is also untouched — this table is read-only
-- explanatory data, it is NEVER consulted to decide `qualified_leads.status`.
--
-- This table stores four INDEPENDENT scores per discovered_organizations
-- row (apps/api/src/lib/explainableScoring.ts computes and upserts it):
--   1. icp_fit            — industry/geography/firmographic alignment.
--                            Reuses companyIcpMatching.ts's existing
--                            deterministic rule engine verbatim (not a
--                            second implementation) — this dimension's
--                            score/evidence is the same number already
--                            written to company_icp_scores, just also
--                            surfaced here alongside its three siblings.
--   2. contact_relevance   — decision-maker title/seniority match against
--                            the ICP's configured decision_maker_titles
--                            (icp_profiles.decision_maker_titles) or a
--                            sensible built-in default list. Deterministic,
--                            rule-based (title-keyword tiering) — no LLM
--                            judgment call is needed for "is 'Owner' a more
--                            senior title than 'Manager'".
--   3. data_confidence     — evidence quality/reliability: organization
--                            source_confidence, website_status (Phase 1),
--                            and contact verification_status. Deterministic.
--   4. buying_intent       — reuses buying_intent_signals (716_...) rows
--                            already scanned for this organization. When no
--                            scan has ever run, this dimension is explicitly
--                            'not_evaluated' (score NULL) — absence of a
--                            buying-intent signal is NEVER scored as "low
--                            intent" (that would be treating missing
--                            evidence as negative evidence, which the spec
--                            forbids just as much as fabricating a positive
--                            signal).
--
-- Each dimension carries its own *_status ('evaluated' | 'not_evaluated')
-- alongside its score so a NULL/0 score is never ambiguous between "scored
-- zero" and "never evaluated" — the honesty convention every other
-- provider/scoring module in this codebase already follows
-- (NotConfiguredError, 'not_configured' decision_maker_cache status, etc).
CREATE TABLE lead_scoring_dimensions (
  id                              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id                     uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  organization_id                 uuid NOT NULL REFERENCES discovered_organizations (id) ON DELETE CASCADE,
  icp_profile_id                  uuid REFERENCES icp_profiles (id) ON DELETE SET NULL,

  icp_fit_score                   int CHECK (icp_fit_score IS NULL OR icp_fit_score BETWEEN 0 AND 100),
  icp_fit_status                  text NOT NULL DEFAULT 'not_evaluated' CHECK (icp_fit_status IN ('evaluated', 'not_evaluated')),
  icp_fit_evidence                jsonb NOT NULL DEFAULT '[]'::jsonb,

  contact_relevance_score         int CHECK (contact_relevance_score IS NULL OR contact_relevance_score BETWEEN 0 AND 100),
  contact_relevance_status        text NOT NULL DEFAULT 'not_evaluated' CHECK (contact_relevance_status IN ('evaluated', 'not_evaluated')),
  contact_relevance_evidence      jsonb NOT NULL DEFAULT '[]'::jsonb,

  data_confidence_score           int CHECK (data_confidence_score IS NULL OR data_confidence_score BETWEEN 0 AND 100),
  data_confidence_status          text NOT NULL DEFAULT 'not_evaluated' CHECK (data_confidence_status IN ('evaluated', 'not_evaluated')),
  data_confidence_evidence        jsonb NOT NULL DEFAULT '[]'::jsonb,

  buying_intent_score             int CHECK (buying_intent_score IS NULL OR buying_intent_score BETWEEN 0 AND 100),
  buying_intent_status            text NOT NULL DEFAULT 'not_evaluated' CHECK (buying_intent_status IN ('evaluated', 'not_evaluated')),
  buying_intent_evidence          jsonb NOT NULL DEFAULT '[]'::jsonb,

  rule_version                    text NOT NULL,
  computed_at                      timestamptz NOT NULL DEFAULT now(),
  created_at                       timestamptz NOT NULL DEFAULT now(),
  updated_at                       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT uq_lead_scoring_dimensions_organization UNIQUE (organization_id)
);

CREATE TRIGGER trg_lead_scoring_dimensions_set_updated_at
  BEFORE UPDATE ON lead_scoring_dimensions
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE INDEX idx_lead_scoring_dimensions_tenant_project ON lead_scoring_dimensions (tenant_id, project_id);

ALTER TABLE lead_scoring_dimensions ENABLE ROW LEVEL SECURITY;
ALTER TABLE lead_scoring_dimensions FORCE ROW LEVEL SECURITY;

CREATE POLICY lead_scoring_dimensions_isolation ON lead_scoring_dimensions
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS lead_scoring_dimensions_isolation ON lead_scoring_dimensions;
DROP INDEX IF EXISTS idx_lead_scoring_dimensions_tenant_project;
DROP TRIGGER IF EXISTS trg_lead_scoring_dimensions_set_updated_at ON lead_scoring_dimensions;
DROP TABLE IF EXISTS lead_scoring_dimensions;
