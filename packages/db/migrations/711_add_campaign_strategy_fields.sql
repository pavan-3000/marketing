-- Up Migration
--
-- "AI Campaign Generator" feature: extends the EXISTING campaigns table
-- (020_create_campaigns.sql) rather than creating a parallel campaigns/
-- campaign-proposals table. An AI-generated campaign proposal is just a
-- campaign row with generation_source='ai' and status='draft' — it goes
-- through the exact same draft -> pending_approval -> approved/rejected
-- lifecycle (approvals.ts) as a manually-created one. "Reject" on a
-- not-yet-submitted AI proposal reuses the existing 'rejected' status value
-- (no new status needed); "Regenerate" replaces strategy/generation_meta on
-- the same row via UPDATE, allowed only while status='draft'.
--
-- New columns, all nullable/defaulted so every existing row stays valid:
--   - generation_source: 'manual' (default, every existing row) | 'ai'.
--   - campaign_type: one of the Phase 5 categories (nullable — a manually
--     created campaign may not pick one).
--   - target_icp_profile_id: optional link to an existing icp_profiles row
--     (manual creation's "Target ICP" field, and AI generation's own ICP
--     pick when it matches a real profile by name).
--   - budget: a manually-entered PLANNED budget — distinct from the
--     existing `spend` column (282_add_campaign_spend_to_campaigns.sql),
--     which is actual recorded spend after the fact. NULL means "no budget
--     set", never zero.
--   - end_at: pairs with the existing `scheduled_at` (treated as the start)
--     for campaigns that have a defined run window.
--   - strategy: jsonb holding the full AI-generated (or, for a manual
--     campaign, null) rich plan — target ICP, customer problem, proposed
--     solution, value proposition, competitive differentiation, competitor
--     evidence, messaging angle, content ideas, CTA, landing page/lead
--     magnet recommendation, timeline, success metrics, risks/assumptions,
--     why-recommended, data sources used, and a confidence/evidence-quality
--     label. Every field in here must trace to real gathered intelligence
--     or be explicitly labeled an AI assumption — never fabricated as fact
--     (apps/api/src/lib/campaignGenerator.ts enforces this in the prompt).
--   - generation_meta: jsonb — which LLM provider generated this, when, and
--     real token counts (never fabricated), for honest "how was this made"
--     display and cost accounting via llmBudget.ts's existing usage_events
--     path (no parallel ledger).
ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS generation_source text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS campaign_type text,
  ADD COLUMN IF NOT EXISTS target_icp_profile_id uuid REFERENCES icp_profiles (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS budget numeric(12, 2),
  ADD COLUMN IF NOT EXISTS end_at timestamptz,
  ADD COLUMN IF NOT EXISTS strategy jsonb,
  ADD COLUMN IF NOT EXISTS generation_meta jsonb;

ALTER TABLE campaigns
  ADD CONSTRAINT campaigns_generation_source_check CHECK (generation_source IN ('manual', 'ai'));

ALTER TABLE campaigns
  ADD CONSTRAINT campaigns_campaign_type_check CHECK (campaign_type IS NULL OR campaign_type IN (
    'email_marketing', 'social_media', 'seo_content', 'lead_generation', 'competitor_alternative',
    'product_launch', 'customer_reactivation', 'event', 'partnership', 'retargeting', 'other'
  ));

CREATE INDEX IF NOT EXISTS idx_campaigns_generation_source ON campaigns (tenant_id, generation_source);

-- Down Migration

DROP INDEX IF EXISTS idx_campaigns_generation_source;

ALTER TABLE campaigns
  DROP CONSTRAINT IF EXISTS campaigns_campaign_type_check,
  DROP CONSTRAINT IF EXISTS campaigns_generation_source_check;

ALTER TABLE campaigns
  DROP COLUMN IF EXISTS generation_meta,
  DROP COLUMN IF EXISTS strategy,
  DROP COLUMN IF EXISTS end_at,
  DROP COLUMN IF EXISTS budget,
  DROP COLUMN IF EXISTS target_icp_profile_id,
  DROP COLUMN IF EXISTS campaign_type,
  DROP COLUMN IF EXISTS generation_source;
