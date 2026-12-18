-- Up Migration
--
-- Growth Journey Stage 9 ("Sales Conversion"): turning the Sales Pipeline
-- page from a passive Kanban into a real lead-to-revenue workspace (see
-- apps/dashboard/src/pages/SalesPipelinePage.tsx). The spec for this stage
-- asks that a deal carry, "where supported by the existing schema": a deal
-- name, company, product/service, currency, description, and source/
-- campaign attribution.
--
-- Today (278_create_deals.sql) `deals` has none of these — only lead_id,
-- stage, value_amount, expected_close_date, owner_user_id. Rather than
-- inventing a second deal-like table (explicitly forbidden), this adds
-- additive, nullable columns to the SAME `deals` table, the exact pattern
-- 442_add_outcome_reasons_to_deals.sql already used for lost_reason/
-- won_reason.
--
-- name / currency / description / product_service: plain deal metadata a
-- sales rep fills in. currency defaults to 'USD' (this codebase's existing
-- currency convention — see growthRevenueAnalytics.ts's CacResult, which
-- is hardcoded to "USD" throughout) so every pre-existing deal is valid
-- under the new NOT NULL default without a backfill UPDATE.
--
-- company_id / contact_id: a deal today can only be traced to a company/
-- contact indirectly, via its lead (leads.company_id ->
-- 302_create_companies.sql; contacts.lead_id -> 307_create_contacts.sql).
-- That indirection is fine for a single deal's detail page (one extra
-- lookup), but makes a Kanban board of many deals require one lookup per
-- distinct lead just to show "Company" / "Contact" on a card — the exact
-- fields the Stage 9 spec requires on every card. These two columns are a
-- direct, real FK into the SAME existing `companies`/`contacts` tables
-- (not a new entity), nullable and ON DELETE SET NULL (identical
-- cardinality/delete semantics to leads.company_id and contacts.company_id)
-- so a deal is never force-deleted just because its linked company/contact
-- record is later removed.
--
-- source_campaign_id: real source/campaign attribution, a direct FK into
-- the existing `campaigns` table (020_create_campaigns.sql) — the same
-- "no fabricated attribution, only a real FK" convention
-- campaignAttribution.ts already documents. Nullable: a deal converted from
-- an inbound/organic lead may have no originating outbound campaign at all.
ALTER TABLE deals
  ADD COLUMN name               text,
  ADD COLUMN currency           text NOT NULL DEFAULT 'USD',
  ADD COLUMN description        text,
  ADD COLUMN product_service    text,
  ADD COLUMN company_id         uuid REFERENCES companies (id) ON DELETE SET NULL,
  ADD COLUMN contact_id         uuid REFERENCES contacts (id) ON DELETE SET NULL,
  ADD COLUMN source_campaign_id uuid REFERENCES campaigns (id) ON DELETE SET NULL;

CREATE INDEX idx_deals_company_id ON deals (company_id);
CREATE INDEX idx_deals_contact_id ON deals (contact_id);
CREATE INDEX idx_deals_source_campaign_id ON deals (source_campaign_id);

-- Down Migration

DROP INDEX IF EXISTS idx_deals_source_campaign_id;
DROP INDEX IF EXISTS idx_deals_contact_id;
DROP INDEX IF EXISTS idx_deals_company_id;

ALTER TABLE deals
  DROP COLUMN IF EXISTS source_campaign_id,
  DROP COLUMN IF EXISTS contact_id,
  DROP COLUMN IF EXISTS company_id,
  DROP COLUMN IF EXISTS product_service,
  DROP COLUMN IF EXISTS description,
  DROP COLUMN IF EXISTS currency,
  DROP COLUMN IF EXISTS name;
