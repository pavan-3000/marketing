-- Up Migration
--
-- Discovery Quality Phase 1 ("organization identity and website
-- classification"). Root cause: tavilySearchConnector.ts's extractDomain()
-- previously turned ANY search-result URL's hostname into an organization's
-- `domain` unconditionally — including a Yelp/Justdial/Google-Maps directory
-- listing, a social profile, or a news article/listicle. That domain then
-- flowed straight into this table with source_confidence = 'verified', and
-- company_verifications later crawled it and marked it 'verified' too — a
-- live example: "Intero Restaurant - Austin, TX" (discovered via a Yelp
-- listing, discovered_organizations.domain = 'yelp.com',
-- source_confidence = 'verified').
--
-- Additive only: `domain`/`source_confidence` are untouched (existing
-- consumers — leadQualification.ts's companyVerified check, dedup.ts,
-- qualified_leads — keep working exactly as before). Two new columns record
-- what connectors/companyVerification.ts now classify about the recorded
-- domain (or lack of one), without ever requiring one:
--
--   website_status: tri-state verified/unverified/unavailable, set by
--     companyVerification.ts (apps/worker/src/agents/companyVerification.ts)
--     after a real crawl attempt — 'unavailable' when the organization has no
--     domain on record at all (e.g. only ever surfaced via a directory
--     listing with no independently-confirmed official site), 'unverified'
--     when a domain exists but hasn't been confirmed to represent this
--     organization yet (crawl pending/failed/name-mismatched), 'verified'
--     only once a real crawl succeeded AND the crawled content was checked
--     against the organization's own name.
--
--   website_source_classification: what kind of source the recorded
--     source_url itself is (official_website / directory_listing /
--     social_profile / article_listicle / search_result / unknown), written
--     by discoveryRun.ts from the connector's rawMetadata.sourceUrlClassification
--     (sourceClassification.ts, packages/agent-sdk/src/lib/). Purely
--     descriptive of the evidence — never gates anything by itself.
ALTER TABLE discovered_organizations
  ADD COLUMN website_status text NOT NULL DEFAULT 'unavailable'
    CHECK (website_status IN ('verified', 'unverified', 'unavailable')),
  ADD COLUMN website_source_classification text
    CHECK (website_source_classification IS NULL OR website_source_classification IN (
      'official_website', 'directory_listing', 'social_profile', 'article_listicle', 'search_result', 'unknown'
    ));

-- Backfill: a row that already has a domain on record is at least
-- 'unverified' (not 'unavailable') — it has SOMETHING to verify, even if no
-- company_verifications row exists yet. Rows with a real 'verified'
-- company_verifications row (crawl already succeeded before this migration)
-- are marked 'verified' outright so existing good data isn't demoted.
UPDATE discovered_organizations SET website_status = 'unverified' WHERE domain IS NOT NULL;
UPDATE discovered_organizations o SET website_status = 'verified'
  WHERE EXISTS (
    SELECT 1 FROM company_verifications cv
    WHERE cv.organization_id = o.id AND cv.status = 'verified'
  );

CREATE INDEX idx_discovered_organizations_website_status ON discovered_organizations (website_status);

-- Down Migration

DROP INDEX IF EXISTS idx_discovered_organizations_website_status;
ALTER TABLE discovered_organizations
  DROP COLUMN IF EXISTS website_source_classification,
  DROP COLUMN IF EXISTS website_status;
