-- Up Migration
--
-- Phase 4 of the "AI Prospect Intelligence & Buying Intent Engine" spec —
-- public buying-intent signal detection. Previously entirely absent from
-- this codebase (confirmed by grep across apps/api/src, apps/dashboard/src,
-- packages/db/migrations for "buying.intent"/"buyingIntent"/"procurement"/
-- "RFP" — zero hits before this migration).
--
-- Reuses existing infrastructure rather than building a parallel system:
-- `discovered_organizations` for the optional company link,
-- `searchProviderManager.ts`'s existing Tavily/SearXNG/Exa/SerpAPI
-- abstraction (apps/api/src/lib/buyingIntentSignals.ts) for the actual
-- search calls, and the same RLS/tenant-isolation pattern as every other
-- tenant-scoped table.
--
-- `organization_id` is nullable: a signal found during a general ICP-wide
-- scan (not yet tied to one tracked company) is stored with
-- organization_id = NULL and whatever company name was mentioned in
-- `company_name_hint`, pending a human linking it to a real
-- discovered_organizations row — never auto-linked by a fuzzy name match,
-- to avoid silently attaching a signal to the wrong company.
--
-- `intent_classification` only ever has four honest values per the spec:
-- strong (explicit public request for a solution/vendor), moderate
-- (relevant comparison/procurement activity), weak (indirect: hiring/
-- expansion signals), unverified (insufficient evidence to classify higher
-- — the deterministic classifier's default, never upgraded without a
-- matched evidence phrase).
--
-- Policy declared with the NULLIF(..., '') guard from the start (see
-- packages/db/migrations/651_fix_rls_empty_string_guc.sql's root-cause
-- writeup), same as 715_create_growth_advisor_runs.sql.

CREATE TABLE buying_intent_signals (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id              uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  organization_id         uuid REFERENCES discovered_organizations (id) ON DELETE CASCADE,
  company_name_hint       text,
  signal_category         text NOT NULL CHECK (signal_category IN (
                            'vendor_recommendation_request',
                            'product_comparison',
                            'operational_problem_discussion',
                            'rfp_procurement',
                            'tech_migration_announcement',
                            'hiring_signal',
                            'company_announcement',
                            'industry_news'
                          )),
  intent_classification   text NOT NULL CHECK (intent_classification IN ('strong', 'moderate', 'weak', 'unverified')),
  confidence_score        int NOT NULL CHECK (confidence_score BETWEEN 0 AND 100),
  source_url              text NOT NULL,
  source_provider         text NOT NULL,
  query_used              text NOT NULL,
  published_at            timestamptz,
  discovered_at           timestamptz NOT NULL DEFAULT now(),
  evidence_excerpt        text NOT NULL,
  relevance_explanation   text NOT NULL,
  matched_keywords        jsonb NOT NULL DEFAULT '[]'::jsonb,
  verification_status     text NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('unverified', 'user_verified', 'dismissed')),
  verified_by             uuid REFERENCES users (id) ON DELETE SET NULL,
  verified_at             timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_buying_intent_signals_set_updated_at
  BEFORE UPDATE ON buying_intent_signals
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE INDEX idx_buying_intent_signals_tenant_project ON buying_intent_signals (tenant_id, project_id);
CREATE INDEX idx_buying_intent_signals_organization ON buying_intent_signals (organization_id);
CREATE INDEX idx_buying_intent_signals_category ON buying_intent_signals (signal_category);
CREATE INDEX idx_buying_intent_signals_classification ON buying_intent_signals (intent_classification);

-- Dedup guard: the same tenant/project should never store the same source
-- URL twice as a signal (a re-run of a scan commonly re-surfaces the same
-- page from the same provider).
CREATE UNIQUE INDEX uq_buying_intent_signals_tenant_project_source_url
  ON buying_intent_signals (tenant_id, project_id, source_url);

ALTER TABLE buying_intent_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE buying_intent_signals FORCE ROW LEVEL SECURITY;

CREATE POLICY buying_intent_signals_isolation ON buying_intent_signals
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS buying_intent_signals_isolation ON buying_intent_signals;
DROP TABLE IF EXISTS buying_intent_signals;
