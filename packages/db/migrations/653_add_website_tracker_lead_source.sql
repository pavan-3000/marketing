-- Up Migration
--
-- Widens leads.source (015_create_leads.sql, already widened once by
-- 030_add_discovery_lead_source.sql for 'discovery') so a lead created from
-- a real website visitor's form_submit/conversion event on the
-- general-purpose site-wide tracking snippet (src/routes/publicAnalytics.ts,
-- packages/embed-widget/analytics.js) can be honestly tagged
-- 'website_tracker' instead of being misfiled under 'public_widget' (which
-- already means the separate lead-capture widget / landing-page builder
-- form in src/routes/publicLeads.ts / publicLandingPages.ts).
ALTER TABLE leads DROP CONSTRAINT leads_source_check;
ALTER TABLE leads ADD CONSTRAINT leads_source_check
  CHECK (source IN ('internal', 'public_widget', 'agent', 'import', 'discovery', 'website_tracker'));

-- Down Migration

ALTER TABLE leads DROP CONSTRAINT leads_source_check;
ALTER TABLE leads ADD CONSTRAINT leads_source_check
  CHECK (source IN ('internal', 'public_widget', 'agent', 'import', 'discovery'));
