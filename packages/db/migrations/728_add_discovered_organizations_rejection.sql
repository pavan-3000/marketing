-- Up Migration
--
-- Sprint 1.4 P0 fix: tavilySearchConnector.ts already classified every
-- search-result URL (official_website / directory_listing / social_profile
-- / article_listicle / search_result — sourceClassification.ts) but never
-- acted on that classification — EVERY result was pushed into
-- discoveredOrganizations unconditionally, including Wikipedia pages,
-- ranking articles and PDF/document links, all inserted with status='new'
-- indistinguishable from a genuine candidate institution. This is the
-- confirmed root cause of the live Engineering Colleges & Placement Offices
-- ICP project surfacing Wikipedia/ranking-article "organizations".
--
-- Additive: two new values on the existing status CHECK ('rejected' for a
-- candidate the classifier is confident is not an organization at all —
-- an article, a PDF, a search-results page; 'needs_review' for a directory/
-- listing page that names real institutions but isn't itself one), plus a
-- nullable rejection_reason recording why. No existing row's status value
-- changes; no existing query that filters status IN (...) breaks, since
-- this only adds new possible values a query can choose to filter on.
ALTER TABLE discovered_organizations DROP CONSTRAINT discovered_organizations_status_check;
ALTER TABLE discovered_organizations ADD CONSTRAINT discovered_organizations_status_check
  CHECK (status = ANY (ARRAY['new'::text, 'researched'::text, 'duplicate'::text, 'archived'::text, 'rejected'::text, 'needs_review'::text]));

ALTER TABLE discovered_organizations ADD COLUMN rejection_reason text;

-- Down Migration

ALTER TABLE discovered_organizations DROP COLUMN IF EXISTS rejection_reason;

ALTER TABLE discovered_organizations DROP CONSTRAINT discovered_organizations_status_check;
ALTER TABLE discovered_organizations ADD CONSTRAINT discovered_organizations_status_check
  CHECK (status = ANY (ARRAY['new'::text, 'researched'::text, 'duplicate'::text, 'archived'::text]));
