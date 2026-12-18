-- Up Migration
--
-- Campaigns UI/UX redesign, creation wizard's "Landing page" step, Option C
-- ("Use an external website"): a campaign can point at a destination URL
-- that isn't one of this project's own landing_pages rows at all (e.g. the
-- customer's existing marketing site). Nullable and purely additive --
-- never required, never conflicts with a real landing_pages.campaign_id
-- link (a campaign can have one, the other, or neither, but the wizard UI
-- only ever offers one at a time per campaign).
ALTER TABLE campaigns ADD COLUMN external_landing_url text;

-- Down Migration

ALTER TABLE campaigns DROP COLUMN external_landing_url;
