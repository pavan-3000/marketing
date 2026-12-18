-- Up Migration
-- First Customer Production Readiness audit (P0.4): closes the confirmed
-- "two ICPs simultaneously approved for the same project" defect at the DB
-- level, as a backstop to the application-level fix in
-- apps/api/src/routes/icpProfiles.ts's POST /:id/approve (which now
-- demotes any other approved row in the same transaction before promoting
-- the new one). Without this constraint, any future code path that sets
-- status='approved' without going through that one endpoint (or a bug in
-- it) can silently reintroduce the ambiguity the audit found live.
--
-- Pre-migration cleanup: this exact situation already existed in this
-- database (confirmed live, project 01c6d4da-5097-4e7f-ae30-d55225210b58
-- had 2 simultaneously-approved rows) — a bare `CREATE UNIQUE INDEX` would
-- fail against that existing data. Resolve deterministically first: for
-- each project with more than one 'approved' row, keep only the most
-- recently approved one (ORDER BY approved_at DESC NULLS LAST, so a NULL
-- approved_at — which should not occur for an 'approved' row per
-- icpProfiles.ts's own UPDATE, but is handled defensively — always loses
-- to a real timestamp) and demote every other approved row for that
-- project back to 'draft', the same safe, non-destructive status the
-- approve endpoint already demotes to. No row is deleted; no non-status
-- data is touched.
WITH ranked AS (
  SELECT
    id,
    row_number() OVER (
      PARTITION BY project_id
      ORDER BY approved_at DESC NULLS LAST, created_at DESC
    ) AS rn
  FROM icp_profiles
  WHERE status = 'approved'
)
UPDATE icp_profiles
SET status = 'draft'
WHERE id IN (SELECT id FROM ranked WHERE rn > 1);

CREATE UNIQUE INDEX uq_icp_profiles_project_approved
  ON icp_profiles (project_id)
  WHERE status = 'approved';

-- Down Migration
DROP INDEX IF EXISTS uq_icp_profiles_project_approved;
-- Intentionally does not attempt to restore the demoted rows' prior
-- 'approved' status — that prior state was the confirmed defect this
-- migration fixes, and node-pg-migrate down migrations are for schema
-- reversal, not for reintroducing known-bad data states.
