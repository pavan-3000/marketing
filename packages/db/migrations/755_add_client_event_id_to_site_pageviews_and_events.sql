-- Up Migration
--
-- Visitor Analytics production-readiness audit (docs/NINE_STAGE_FULL_ASSESSMENT.md,
-- Stage 3, section 3/4's "duplicate event delivery" requirement): today
-- neither site_pageviews nor site_events has any way to recognize a
-- resubmission of the SAME browser beacon (e.g. navigator.sendBeacon firing
-- twice under flaky connectivity, or a page's own script accidentally
-- calling track()/pageview() more than once for the same real event) — each
-- POST unconditionally inserts a new row, so a retried beacon silently
-- double-counts a pageview or event.
--
-- Additive, nullable, backward-compatible fix: a client-generated opaque
-- idempotency token (packages/embed-widget/analytics.js generates one per
-- beacon going forward), with a PARTIAL unique index that only applies when
-- the column is actually populated — so rows from before this change (or
-- from any caller that never sends one) are completely unaffected, and
-- uniqueness is enforced per (tenant, project) exactly like every other
-- constraint on these tables.
ALTER TABLE site_pageviews ADD COLUMN IF NOT EXISTS client_event_id text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_site_pageviews_client_event_id
  ON site_pageviews (tenant_id, project_id, client_event_id)
  WHERE client_event_id IS NOT NULL;

ALTER TABLE site_events ADD COLUMN IF NOT EXISTS client_event_id text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_site_events_client_event_id
  ON site_events (tenant_id, project_id, client_event_id)
  WHERE client_event_id IS NOT NULL;

-- Down Migration

DROP INDEX IF EXISTS uq_site_events_client_event_id;
ALTER TABLE site_events DROP COLUMN IF EXISTS client_event_id;

DROP INDEX IF EXISTS uq_site_pageviews_client_event_id;
ALTER TABLE site_pageviews DROP COLUMN IF EXISTS client_event_id;
