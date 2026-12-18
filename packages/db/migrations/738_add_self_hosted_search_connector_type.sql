-- Up Migration

-- Prospect Discovery provider expansion: SearXNG (a self-hosted, free
-- metasearch engine) must NOT be shoehorned into 'licensed_api' — that value
-- describes a paid/licensed third-party API (Apollo/Google/Tavily/Exa/
-- SerpApi/Serper), a materially different cost/ownership model from
-- operator-controlled self-hosted infrastructure. Widens
-- discovery_sources.connector_type's CHECK constraint (026_create_discovery_
-- sources.sql) with a new, honest 'self_hosted_search' value instead.
ALTER TABLE discovery_sources DROP CONSTRAINT discovery_sources_connector_type_check;

ALTER TABLE discovery_sources
  ADD CONSTRAINT discovery_sources_connector_type_check
  CHECK (connector_type IN ('public_directory', 'website_crawl', 'csv_upload', 'licensed_api', 'self_hosted_search'));

-- Down Migration

ALTER TABLE discovery_sources DROP CONSTRAINT discovery_sources_connector_type_check;

ALTER TABLE discovery_sources
  ADD CONSTRAINT discovery_sources_connector_type_check
  CHECK (connector_type IN ('public_directory', 'website_crawl', 'csv_upload', 'licensed_api'));
