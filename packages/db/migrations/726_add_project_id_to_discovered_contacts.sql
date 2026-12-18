-- Up Migration
--
-- Follow-up to 725_add_prospect_type_b2b_b2c.sql: a B2C discovered_contacts
-- row has organization_id = NULL, so it previously had no way at all to be
-- scoped to a project (every existing query scoped contacts to a project
-- only indirectly, via organization_id -> discovered_organizations.project_id
-- — B2C rows have no organization to join through). Without this, a
-- B2C-contacts listing endpoint could only scope by tenant, which would leak
-- one project's individual prospects into another project's list within the
-- same tenant.
--
-- Additive: nullable initially so the backfill can run, then backfilled for
-- every EXISTING (necessarily B2B) row from its organization's project_id,
-- then set NOT NULL — no existing row is left without a value, and no
-- existing API contract changes (nothing previously read or wrote this
-- column).
ALTER TABLE discovered_contacts ADD COLUMN project_id uuid REFERENCES projects (id) ON DELETE CASCADE;

UPDATE discovered_contacts dc
  SET project_id = o.project_id
  FROM discovered_organizations o
  WHERE dc.organization_id = o.id AND dc.project_id IS NULL;

-- Every row should now have a project_id (B2B rows backfilled above; any
-- future B2C row insert is required to supply one). Guard with NOT NULL
-- only if the backfill actually covered every row — defensive in case some
-- unforeseen orphaned row exists in a given environment.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM discovered_contacts WHERE project_id IS NULL) THEN
    ALTER TABLE discovered_contacts ALTER COLUMN project_id SET NOT NULL;
  END IF;
END $$;

CREATE INDEX idx_discovered_contacts_project_id ON discovered_contacts (project_id);

-- Down Migration

DROP INDEX IF EXISTS idx_discovered_contacts_project_id;
ALTER TABLE discovered_contacts
  ALTER COLUMN project_id DROP NOT NULL,
  DROP COLUMN IF EXISTS project_id;
