-- Up Migration
--
-- Gap 1: growth_recommendations (261_create_growth_recommendations.sql) has
-- `accepted`/`accepted_at` to record a human accepting an 'icp' suggestion
-- (routes/growthAnalyzer.ts's POST .../accept-icp) but no symmetric way to
-- record a human explicitly REJECTING one. Today the only way to make a
-- pending ICP suggestion go away from a review queue is to accept it —
-- there's no "no thanks" path, so a dashboard reviewing these suggestions
-- has no honest way to tell "never looked at" apart from "looked at and
-- rejected". `dismissed_at` fixes that, parallel to `accepted_at`: NULL
-- means still pending, a timestamp means a human explicitly dismissed it
-- (see the new POST .../dismiss-icp endpoint). A row can be accepted XOR
-- dismissed, never both — enforced at the API layer (both endpoints
-- conflict-check against the other's column) rather than a DB constraint,
-- same convention as `accepted`/`accepted_at` themselves not having a DB
-- constraint tying them together.
ALTER TABLE growth_recommendations ADD COLUMN dismissed_at timestamptz;

-- Gap 2: icp_profiles (007_create_icp_profiles.sql) has an `is_primary`
-- boolean but nothing ever enforced "at most one primary ICP per project".
-- apps/api/src/lib/journeyStages.ts's icpSignal already reads
-- `count(*) FILTER (WHERE is_primary)` and treats >1 as if it were fine,
-- but every caller of "the" primary ICP (e.g. a future "show the project's
-- primary ICP" UI) implicitly assumes there is at most one. Nothing before
-- this migration stopped two concurrent accept-icp calls, or a client
-- POSTing isPrimary: true twice, from leaving two primary rows for the same
-- project. A plain UNIQUE (project_id, is_primary) index can't express
-- "at most one true, any number of false" — hence the partial unique index
-- below, scoped to `is_primary = true` only, so any number of
-- is_primary = false rows remain unrestricted.
CREATE UNIQUE INDEX uq_icp_profiles_project_primary
  ON icp_profiles (project_id)
  WHERE is_primary = true;

-- Down Migration

DROP INDEX IF EXISTS uq_icp_profiles_project_primary;
ALTER TABLE growth_recommendations DROP COLUMN IF EXISTS dismissed_at;
