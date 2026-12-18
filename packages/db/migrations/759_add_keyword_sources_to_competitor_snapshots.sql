-- Up Migration
--
-- Competitor Intelligence / Keyword Opportunities unification (spec:
-- "Keyword opportunities retain competitor and source-page provenance").
-- 096_create_competitors.sql's competitor_snapshots.extracted_keywords is
-- computed from the COMBINED text of every crawled page
-- (routes/competitors.ts POST /:id/crawl: `pages.map(p =>
-- p.extractedText).join(" ")`), so there was never a record of WHICH page a
-- given keyword actually came from. This column is additive and nullable —
-- existing rows simply have no provenance until their competitor is
-- re-crawled (never backfilled/fabricated).
ALTER TABLE competitor_snapshots ADD COLUMN keyword_sources jsonb;

COMMENT ON COLUMN competitor_snapshots.keyword_sources IS
  'Map of keyword -> array of page URLs (from this snapshot''s own pages[]) where that keyword was actually found, computed by running ../lib/keywordExtraction.ts per page at crawl time. Nullable: null on snapshots taken before this column existed, never backfilled from the combined-text extraction (that cannot honestly reconstruct per-page provenance after the fact).';

-- Down Migration

ALTER TABLE competitor_snapshots DROP COLUMN IF EXISTS keyword_sources;
