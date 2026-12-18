-- Up Migration
--
-- AI Marketing & Engagement Engine, spec section 6 ("AI Audience
-- Segmentation and Nurturing"): closes the one real gap found by auditing
-- apps/api/src/lib/behavioralSegmentation.ts — that module computes an
-- ad-hoc segment result on demand but, by its own doc comment, persists
-- NOTHING: no named segment list, no membership history, no "why does this
-- lead belong to this segment" record. This migration adds exactly that,
-- additively — behavioralSegmentation.ts and its ad-hoc rule-array API are
-- UNCHANGED and still used elsewhere; this is a separate, named-segment
-- system (apps/api/src/lib/audienceSegments.ts) built for the fixed set of
-- segments this spec names (new_visitors, engaged_visitors, new_leads,
-- high_intent_leads, returning_prospects, existing_customers,
-- inactive_customers).
--
-- `segment_key` is a fixed, code-defined enum (same "no definitions table"
-- convention as e.g. SUPPORTED_CONNECTOR_TYPES in discoveryRun.ts) rather
-- than a separate `audience_segments` table — there is nothing per-tenant
-- to configure about what "a new lead" means, so a definitions table would
-- be pure, unused abstraction.
--
-- `entity_type`/`entity_id` is deliberately a loose pair (entity_id is
-- `text`, not a `leads.id` FK) because a segment member can be a `lead`
-- (uuid, FK-able) OR a `visitor` (site_sessions/site_visitors' own
-- client-generated opaque text token, per 501_create_site_sessions.sql's
-- own doc comment on why that isn't a hard FK either) — mirroring the exact
-- same "best-effort, no hard FK across a client-generated-vs-server-id
-- boundary" convention 505_add_visitor_session_to_leads.sql already
-- documents for leads.visitor_id.
--
-- `reason` is a short, honest, evidence-grounded sentence (e.g. "Lead score
-- 82/100: strong buying-intent signals" or "3 sessions in the last 30
-- days, no lead captured yet") — never a generic label with no evidence,
-- per the spec's "explain why a lead belongs to a segment" / "do not infer
-- personal information or buying intent without evidence" requirements.
-- `evidence` is the real structured facts `reason` was templated from
-- (e.g. {leadScore: 82, scoreWhySummary: "..."} or {sessionCount: 3,
-- windowDays: 30}) for a UI that wants more than the sentence.
--
-- One row per (project, segment, entity) — POST /audience-segments/recompute
-- diffs the newly-computed membership set against these persisted rows:
-- rows with no new match are deleted (left the segment), new matches are
-- inserted (joined), unchanged rows have `reason`/`evidence`/
-- `last_computed_at` refreshed in place — never duplicated. `first_joined_at`
-- is therefore the one field that survives a recompute untouched, giving a
-- real "how long has this lead been in this segment" signal.
CREATE TABLE audience_segment_memberships (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id       uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  segment_key      text NOT NULL CHECK (segment_key IN (
                     'new_visitors', 'engaged_visitors', 'new_leads', 'high_intent_leads',
                     'returning_prospects', 'existing_customers', 'inactive_customers'
                   )),
  entity_type      text NOT NULL CHECK (entity_type IN ('lead', 'visitor')),
  entity_id        text NOT NULL,
  reason           text NOT NULL,
  evidence         jsonb NOT NULL DEFAULT '{}'::jsonb,
  first_joined_at  timestamptz NOT NULL DEFAULT now(),
  last_computed_at timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_audience_segment_memberships_entity ON audience_segment_memberships (project_id, segment_key, entity_type, entity_id);
CREATE INDEX idx_audience_segment_memberships_tenant ON audience_segment_memberships (tenant_id);
CREATE INDEX idx_audience_segment_memberships_project_segment ON audience_segment_memberships (project_id, segment_key);
CREATE INDEX idx_audience_segment_memberships_entity_lookup ON audience_segment_memberships (project_id, entity_type, entity_id);

CREATE TRIGGER trg_audience_segment_memberships_set_updated_at
  BEFORE UPDATE ON audience_segment_memberships
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

ALTER TABLE audience_segment_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE audience_segment_memberships FORCE ROW LEVEL SECURITY;

CREATE POLICY audience_segment_memberships_isolation ON audience_segment_memberships
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS audience_segment_memberships_isolation ON audience_segment_memberships;
DROP TABLE IF EXISTS audience_segment_memberships;
