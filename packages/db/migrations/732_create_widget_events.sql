-- Up Migration
--
-- Website Lead Capture Studio analytics (tier 2): a minimal, honest
-- real-events table so the Step-4/analytics panel can report actual form
-- views vs. "not tracked" instead of fabricating numbers. One row per
-- public widget-config fetch (a "view") or public form submission (a
-- "submission", mirrored here in addition to the `leads` row so views and
-- submissions can be queried together). Written only by the same
-- rate-limited, origin-checked, RLS-scoped public endpoints already used
-- by apps/api/src/routes/publicLeads.ts -- no new public write surface
-- beyond what already exists, and no private tenant data is ever stored
-- here (just counts + coarse source/day).
CREATE TABLE widget_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id  uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  event_type  text NOT NULL CHECK (event_type IN ('view', 'submission')),
  origin      text,
  utm_source  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_widget_events_project_type_created ON widget_events (project_id, event_type, created_at);
CREATE INDEX idx_widget_events_tenant_id ON widget_events (tenant_id);

ALTER TABLE widget_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE widget_events FORCE ROW LEVEL SECURITY;

-- Same tenant-isolation pattern as 017_enable_rls_leads.sql /
-- 724_create_lead_scoring_dimensions.sql: authenticated dashboard reads are
-- scoped to app.current_tenant_id. The public insert path
-- (publicLeads.ts) explicitly sets app.current_tenant_id to the
-- looked-up project's tenant right before writing, exactly like it already
-- does for `leads`, so it is covered by this same policy -- no separate
-- public-insert policy/bypass is introduced.
CREATE POLICY widget_events_isolation ON widget_events
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS widget_events_isolation ON widget_events;
DROP TABLE IF EXISTS widget_events;
