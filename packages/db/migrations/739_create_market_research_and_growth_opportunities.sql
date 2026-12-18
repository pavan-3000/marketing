-- Up Migration
--
-- Market Intelligence -> AI Market Research Engine (spec sections 3, 4, 7):
-- two new tables, reusing every existing building block rather than
-- duplicating one.
--
-- 1. market_research_findings: persisted, source-attributed research
--    results from running this project's real ICP/industry terms through
--    the EXISTING searchProviderManager infrastructure
--    (apps/api/src/lib/searchProviderManager.ts's SearchProviderManager,
--    already used for competitor auto-discovery) — never a new provider
--    integration, never a fabricated market-size number. `research_type`
--    enumerates the spec's real research categories; `confidence` is
--    nullable (only ever set when a real signal supports it — e.g. how many
--    independent search results agreed); `source`/`source_url` keep the
--    real search result's provenance so a finding can always be traced back.
--    One row per (project_id, research_type, query, source_url) so re-running
--    research never creates duplicate rows for the same already-found
--    source — a later run with a 'resolved' answer replaces the row's
--    content rather than piling up history, same convention as
--    discovery_strategies (735).
CREATE TABLE market_research_findings (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id     uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  research_type  text NOT NULL CHECK (research_type IN (
                   'industry_overview', 'industry_segments', 'market_trends', 'customer_problems',
                   'buyer_behavior', 'emerging_opportunities', 'competitive_landscape',
                   'market_positioning', 'geographic_markets', 'industry_terminology', 'regulatory'
                 )),
  query          text NOT NULL,
  title          text,
  summary        text NOT NULL,
  source         text NOT NULL,
  source_url     text,
  confidence     numeric(4, 3) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  run_id         uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_market_research_findings_source ON market_research_findings (project_id, research_type, query, COALESCE(source_url, ''));
CREATE INDEX idx_market_research_findings_tenant ON market_research_findings (tenant_id);
CREATE INDEX idx_market_research_findings_project ON market_research_findings (project_id);

CREATE TRIGGER trg_market_research_findings_set_updated_at
  BEFORE UPDATE ON market_research_findings
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

ALTER TABLE market_research_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE market_research_findings FORCE ROW LEVEL SECURITY;

CREATE POLICY market_research_findings_isolation ON market_research_findings
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- 2. growth_opportunities: the spec's 10-field opportunity record
-- (title/description/category/evidence/source/confidence/impact/effort/
-- priority/recommended action/status), scoped to the PROJECT (not a single
-- growth_analyses run, unlike growth_recommendations — an opportunity like
-- "geographic expansion" or "keyword gap" should survive across re-analyses,
-- not be tied to one historical run). Deliberately NOT a rename/extension of
-- growth_recommendations (261) or growth_advisor_recommendations (432/710):
-- those are both real, already-shipped, differently-shaped tables actively
-- read by existing routes/UI (see growthIntelligenceReport.ts) — this is a
-- new, additive source, not a replacement.
--
-- `dedupe_key` is what "do not generate duplicate recommendations on every
-- analysis run" means in practice: a stable, caller-computed key (e.g.
-- `keyword_gap:acme-terms` or `competitor_weakness:{competitorId}:pricing`)
-- with a unique constraint — regenerating the same real finding updates the
-- existing row's evidence/confidence instead of inserting a duplicate.
CREATE TABLE growth_opportunities (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id         uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  dedupe_key         text NOT NULL,
  title              text NOT NULL,
  description        text NOT NULL,
  category           text NOT NULL CHECK (category IN (
                       'underserved_segment', 'geographic_expansion', 'product_positioning',
                       'competitor_weakness', 'keyword_gap', 'content_gap', 'conversion_improvement',
                       'new_use_case', 'partnership', 'pricing_packaging'
                     )),
  evidence           text NOT NULL,
  source_references  jsonb NOT NULL DEFAULT '[]',
  confidence         numeric(4, 3) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  estimated_impact   text CHECK (estimated_impact IS NULL OR estimated_impact IN ('low', 'medium', 'high')),
  effort             text CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high')),
  priority           text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high')),
  recommended_action text NOT NULL,
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'dismissed', 'completed')),
  status_updated_at  timestamptz,
  status_updated_by  uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_growth_opportunities_dedupe ON growth_opportunities (project_id, dedupe_key);
CREATE INDEX idx_growth_opportunities_tenant ON growth_opportunities (tenant_id);
CREATE INDEX idx_growth_opportunities_project_status ON growth_opportunities (project_id, status);

CREATE TRIGGER trg_growth_opportunities_set_updated_at
  BEFORE UPDATE ON growth_opportunities
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

ALTER TABLE growth_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE growth_opportunities FORCE ROW LEVEL SECURITY;

CREATE POLICY growth_opportunities_isolation ON growth_opportunities
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- 3. Competitor classification (spec section 4): direct/indirect/alternative/
-- emerging. Nullable — an existing or newly-added competitor has no
-- classification until either the user sets one or the deterministic
-- classifier (apps/api/src/lib/competitorClassification.ts) computes one
-- from real keyword-overlap evidence; never defaults to "direct" by
-- assumption.
ALTER TABLE competitors
  ADD COLUMN IF NOT EXISTS competitor_type text
    CHECK (competitor_type IS NULL OR competitor_type IN ('direct', 'indirect', 'alternative', 'emerging')),
  ADD COLUMN IF NOT EXISTS competitor_type_source text
    CHECK (competitor_type_source IS NULL OR competitor_type_source IN ('user_set', 'inferred'));

-- Down Migration

ALTER TABLE competitors
  DROP COLUMN IF EXISTS competitor_type_source,
  DROP COLUMN IF EXISTS competitor_type;

DROP POLICY IF EXISTS growth_opportunities_isolation ON growth_opportunities;
DROP TABLE IF EXISTS growth_opportunities;

DROP POLICY IF EXISTS market_research_findings_isolation ON market_research_findings;
DROP TABLE IF EXISTS market_research_findings;
