-- Up Migration
--
-- Stage 5 "Fully Automated Weekly Qualified Lead Generation" spec, Part 4:
-- a centralized qualification service's persisted outcome. Previously
-- entirely absent from this codebase (confirmed by grep across
-- apps/api/src, packages/db/migrations for "qualified_lead"/"qualification"
-- — zero hits before this migration): "qualification" existed only as the
-- 0-100 lead_scores.total_score (apps/api/src/lib/scoreLead.ts) plus the
-- discovery promote-to-lead flow's informal contact ranking
-- (routes/discovery.ts's rankContactsForPromotion) — no explicit pass/fail
-- gate against the spec's strict 3-requirement definition (verified company
-- + relevant decision-maker + usable verified contact) existed anywhere.
--
-- One row per discovered_organizations row (UNIQUE organization_id below) —
-- re-evaluating the same organization is an idempotent UPSERT (see
-- apps/api/src/lib/leadQualification.ts), never a new row, so a retried
-- evaluation (e.g. a cron tick re-processing the same week's discovery
-- batch after a partial failure) can never create a duplicate qualified
-- lead. tenant_id is denormalized from the parent organization, same
-- convention as discovered_contacts.tenant_id, so RLS can filter this table
-- directly without a join.
--
-- The three boolean columns are the spec's three literal requirements,
-- each with its own machine-readable reason code (not free text) so the
-- Stage 5 "Qualified Lead Queue" UI (not built in this pass) can render an
-- honest evidence/reasons breakdown rather than a single opaque score.
-- `status` is the auditable lifecycle: 'pending' (not yet fully evaluated —
-- never actually written by evaluateLeadQualification, which always
-- produces a final qualified/disqualified outcome, but kept as the honest
-- starting state for a future queued-but-not-yet-run design), 'qualified'
-- (all three checks passed), 'disqualified' (at least one failed),
-- 'promoted' (a qualified row that has since been promoted to a real lead
-- via the EXISTING promote-to-lead flow — this table never duplicates that
-- flow, only tracks that it happened for this organization).
CREATE TABLE qualified_leads (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id                  uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  organization_id             uuid NOT NULL REFERENCES discovered_organizations (id) ON DELETE CASCADE,
  icp_profile_id              uuid REFERENCES icp_profiles (id) ON DELETE SET NULL,
  status                      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'qualified', 'disqualified', 'promoted')),
  company_verified            boolean NOT NULL DEFAULT false,
  company_reason              text NOT NULL,
  decision_maker_found         boolean NOT NULL DEFAULT false,
  decision_maker_reason        text NOT NULL,
  contact_usable              boolean NOT NULL DEFAULT false,
  contact_reason              text NOT NULL,
  evidence                    jsonb NOT NULL DEFAULT '{}'::jsonb,
  evaluated_at                timestamptz NOT NULL DEFAULT now(),
  promoted_lead_id            uuid REFERENCES leads (id) ON DELETE SET NULL,
  promoted_at                 timestamptz,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_qualified_leads_set_updated_at
  BEFORE UPDATE ON qualified_leads
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE INDEX idx_qualified_leads_tenant_project ON qualified_leads (tenant_id, project_id);
CREATE INDEX idx_qualified_leads_status ON qualified_leads (status);

-- Idempotency guard: re-evaluating the same discovered organization upserts
-- in place (mirrors decision_maker_cache's uq_..._organization_id pattern)
-- rather than accumulating duplicate qualification rows.
CREATE UNIQUE INDEX uq_qualified_leads_organization_id ON qualified_leads (organization_id);

ALTER TABLE qualified_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE qualified_leads FORCE ROW LEVEL SECURITY;

CREATE POLICY qualified_leads_isolation ON qualified_leads
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS qualified_leads_isolation ON qualified_leads;
DROP TABLE IF EXISTS qualified_leads;
