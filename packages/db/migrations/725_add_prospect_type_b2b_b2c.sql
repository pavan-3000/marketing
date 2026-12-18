-- Up Migration
--
-- Discovery Quality Phase 3 ("B2B and B2C prospect data model") —
-- foundation only, per the spec's own explicit instruction not to build a
-- full B2C marketing-automation system here.
--
-- Additive and backward-compatible: every existing row (organization or
-- contact) defaults to prospect_type = 'b2b', which is exactly what it
-- already was implicitly. No existing API contract, qualification rule, or
-- dedup behavior for B2B rows changes.
--
-- discovered_organizations.prospect_type exists mainly for filtering/
-- reporting symmetry with discovered_contacts — a discovered_organizations
-- row is, by this table's own definition, always a company-shaped record
-- (see dedup.ts's normalizeOrgName/normalizeDomain, companyIcpMatching.ts's
-- firmographic matching — none of that makes sense for an individual
-- consumer). This is the explicit reason an INDIVIDUAL B2C prospect is
-- modeled as a discovered_contacts row with organization_id = NULL, NOT as
-- a discovered_organizations row — the spec explicitly forbids "creating
-- artificial company records for individual consumers", and a person is not
-- a company.
--
-- discovered_contacts.organization_id becomes NULLABLE (previously NOT
-- NULL) specifically so a B2C individual prospect can exist with no
-- organization at all, per the spec's explicit instruction: "Do not assume
-- B2C prospects must have an organization or decision-maker." A CHECK
-- constraint enforces the validation rule per type: a 'b2b' contact must
-- still reference a real organization (unchanged, existing behavior); a
-- 'b2c' contact never does.
ALTER TABLE discovered_organizations
  ADD COLUMN prospect_type text NOT NULL DEFAULT 'b2b' CHECK (prospect_type IN ('b2b', 'b2c'));

ALTER TABLE discovered_contacts
  ALTER COLUMN organization_id DROP NOT NULL,
  ADD COLUMN prospect_type text NOT NULL DEFAULT 'b2b' CHECK (prospect_type IN ('b2b', 'b2c')),
  ADD CONSTRAINT discovered_contacts_prospect_type_organization_rule CHECK (
    (prospect_type = 'b2b' AND organization_id IS NOT NULL) OR (prospect_type = 'b2c' AND organization_id IS NULL)
  );

-- Dedup guard for B2C contacts (no organization_id to scope the existing
-- uq_discovered_contacts_organization_normalized_email index against): the
-- same email should not appear twice as a B2C individual prospect within a
-- tenant. Project-scoped would be tighter, but discovered_contacts has no
-- project_id column of its own (it is scoped through organization_id today,
-- which B2C rows don't have) — tenant-scoped is the least-disruptive
-- correct choice available without widening this migration's blast radius.
CREATE UNIQUE INDEX uq_discovered_contacts_tenant_normalized_email_b2c
  ON discovered_contacts (tenant_id, normalized_email)
  WHERE organization_id IS NULL AND normalized_email IS NOT NULL;

CREATE INDEX idx_discovered_organizations_prospect_type ON discovered_organizations (prospect_type);
CREATE INDEX idx_discovered_contacts_prospect_type ON discovered_contacts (prospect_type);

-- Down Migration

DROP INDEX IF EXISTS idx_discovered_contacts_prospect_type;
DROP INDEX IF EXISTS idx_discovered_organizations_prospect_type;
DROP INDEX IF EXISTS uq_discovered_contacts_tenant_normalized_email_b2c;
ALTER TABLE discovered_contacts
  DROP CONSTRAINT IF EXISTS discovered_contacts_prospect_type_organization_rule,
  DROP COLUMN IF EXISTS prospect_type,
  ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE discovered_organizations
  DROP COLUMN IF EXISTS prospect_type;
