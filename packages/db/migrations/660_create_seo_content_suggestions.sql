-- Up Migration
--
-- Master spec Stage 2 ("AI actions: Generate improved page titles/
-- descriptions") gap fill. One row per AI-generated suggestion for a
-- specific seo_audit_issues row (missing_title / title_too_long /
-- missing_meta_description / meta_description_too_long). Generated via
-- the existing apps/api/src/lib/llmProvider.ts abstraction (the one real
-- LLM client in this codebase) with the same honest not_configured /
-- budget_exceeded / error fallback convention as
-- contentGeneration.ts's enhanceBlogBodyWithLlm — never a fabricated
-- suggestion when no provider is configured.
--
-- Review/approval: mirrors the accept/dismiss shape already established by
-- growth_recommendations (apps/api/src/routes/growthAnalyzer.ts's
-- accept-icp) rather than inventing a new mechanism — a suggestion starts
-- 'pending' and only a human accept/dismiss call changes its status. This
-- codebase has no CMS/publish integration for a customer's own site, so
-- "accepted" never auto-publishes anything; it only records that a human
-- reviewed and approved the suggested copy (spec: "Do not automatically
-- publish website changes without user approval").

CREATE TABLE seo_content_suggestions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id      uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  audit_id        uuid NOT NULL REFERENCES seo_audits (id) ON DELETE CASCADE,
  issue_id        uuid NOT NULL REFERENCES seo_audit_issues (id) ON DELETE CASCADE,
  url             text NOT NULL,
  suggestion_type text NOT NULL CHECK (suggestion_type IN ('page_title', 'meta_description')),
  original_detail text NOT NULL,
  suggested_text  text,
  llm_status      text NOT NULL CHECK (llm_status IN ('ok', 'not_configured', 'budget_exceeded', 'error')),
  llm_provider    text,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'dismissed')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  decided_at      timestamptz
);

CREATE INDEX idx_seo_content_suggestions_tenant_id ON seo_content_suggestions (tenant_id);
CREATE INDEX idx_seo_content_suggestions_audit_id ON seo_content_suggestions (audit_id);
CREATE INDEX idx_seo_content_suggestions_issue_id ON seo_content_suggestions (issue_id);

-- Down Migration

DROP TABLE IF EXISTS seo_content_suggestions;
