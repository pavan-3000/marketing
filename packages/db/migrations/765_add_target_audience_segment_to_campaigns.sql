-- Up Migration
--
-- Campaigns UI/UX redesign: the creation flow's "Audience and targeting"
-- step lets a user target an existing audience segment (the 7 real,
-- code-defined segments in apps/api/src/lib/audienceSegments.ts's
-- SEGMENT_KEYS) directly, alongside the existing target_icp_profile_id FK.
-- Nullable and purely additive -- a campaign with no segment selected
-- behaves exactly as before (ICP-only or free-text audience_description).
-- The CHECK list is a deliberate, intentional duplication of
-- audienceSegments.ts's SEGMENT_KEYS (SQL can't import a TS constant) --
-- keep both in sync if a segment is ever added/removed/renamed.
ALTER TABLE campaigns ADD COLUMN target_audience_segment text
  CHECK (target_audience_segment IN (
    'new_visitors', 'engaged_visitors', 'new_leads', 'high_intent_leads',
    'returning_prospects', 'existing_customers', 'inactive_customers'
  ));

-- Down Migration

ALTER TABLE campaigns DROP COLUMN target_audience_segment;
