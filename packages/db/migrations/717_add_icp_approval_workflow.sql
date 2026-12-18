-- Up Migration
--
-- Stage 4/5 "Fully Automated Weekly Qualified Lead Generation" spec, Part 2:
-- ICP profiles need an explicit draft/approved/archived lifecycle so Stage 5's
-- weekly discovery scheduler can gate on "this project has an APPROVED ICP",
-- not merely "an icp_profiles row exists". Before this migration,
-- icp_profiles (007_create_icp_profiles.sql) had no status column at all —
-- confirmed by reading that migration and routes/icpProfiles.ts fresh; every
-- row was implicitly "usable" the moment it was created, with only
-- `is_primary` (652_icp_review_workflow.sql) as any kind of flag.
--
-- Existing rows are backfilled to 'draft' (never silently treated as
-- pre-approved) except is_primary rows, which are backfilled to 'approved' —
-- a project that already marked one ICP primary clearly intended it as the
-- one in active use, and the weekly scheduler (item 4 of this pass) must not
-- regress every pre-existing project's primary ICP into "not eligible for
-- discovery" the moment this migration runs.
--
-- Also adds the editable-criteria columns the spec's Stage 4 "ICP workspace"
-- calls for beyond what already existed (pain_points, firmographics):
-- decision_maker_titles (who to target at a matched company),
-- buying_signals (what observable signal indicates readiness), and
-- exclusions (disqualifying criteria) — all text[], same convention as the
-- existing pain_points/channels columns, defaulting to an empty array so
-- every pre-existing row is well-formed with no backfill guesswork.
--
-- Same NULLIF(..., '') RLS GUC convention is not needed here (icp_profiles
-- has no RLS policy of its own in 013/651 — it relies on route-level
-- tenant_id/project_id filtering in icpProfiles.ts, unchanged by this
-- migration).

ALTER TABLE icp_profiles
  ADD COLUMN status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'archived')),
  ADD COLUMN approved_at timestamptz,
  ADD COLUMN approved_by uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN archived_at timestamptz,
  ADD COLUMN decision_maker_titles text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN buying_signals text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN exclusions text[] NOT NULL DEFAULT ARRAY[]::text[];

UPDATE icp_profiles SET status = 'approved', approved_at = now() WHERE is_primary = true;

CREATE INDEX idx_icp_profiles_status ON icp_profiles (status);

-- Down Migration

DROP INDEX IF EXISTS idx_icp_profiles_status;
ALTER TABLE icp_profiles
  DROP COLUMN IF EXISTS exclusions,
  DROP COLUMN IF EXISTS buying_signals,
  DROP COLUMN IF EXISTS decision_maker_titles,
  DROP COLUMN IF EXISTS archived_at,
  DROP COLUMN IF EXISTS approved_by,
  DROP COLUMN IF EXISTS approved_at,
  DROP COLUMN IF EXISTS status;
