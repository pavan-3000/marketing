-- Up Migration
--
-- communication_events: the real, persistent send-event ledger this schema
-- has never had. Per sequences.ts's own honest documentation (/overview,
-- /funnel), advanceSequences.ts's emailsSent/whatsappSent counters were
-- EPHEMERAL, per-tick-only numbers — no row survived past the HTTP response
-- that reported them, so "Contacted"/"Delivered" in the Outreach funnel were
-- always reported as `trackable: false` ("Not tracked").
--
-- This table is an append-only, immutable audit log of what a real provider
-- actually did with one real message, one event at a time. Rows are never
-- updated or deleted by application code — a later event (e.g. 'delivered'
-- arriving after 'provider_accepted') is a NEW row, not an update to the
-- earlier one, so the full lifecycle is always reconstructable.
--
-- event_type is intentionally narrow and maps only to signals this codebase
-- can ACTUALLY observe from a real provider:
--   - message_attempted:  advanceSequences.ts is about to call a real,
--     configured provider's send method for this enrollment/step. Never
--     written when no real provider is configured (NotConfiguredError) —
--     that path was never a real attempt and logging one would be
--     dishonest.
--   - provider_accepted:  the provider's API genuinely accepted the message
--     for delivery (nodemailer's SMTP `accepted` recipients array, or
--     WhatsApp Cloud API's `messages[0].id` in its 2xx response).
--   - delivered / opened:  so far only reachable for WhatsApp, via Meta's
--     real delivery-status webhook ('delivered' / 'read' Cloud API statuses
--     — see routes/whatsappWebhooks.ts). Plain SMTP has no delivery/open
--     confirmation in this codebase, so these event types are simply never
--     written for channel = 'email' — the funnel/overview routes must keep
--     reporting that honestly, not infer it.
--   - failed: the provider was reached but genuinely rejected/failed the
--     send (SMTP `rejected` recipients, a thrown non-NotConfiguredError, or
--     WhatsApp's 'failed' delivery-status webhook event).
--
-- provider_message_id is the provider's own id for the message (nodemailer's
-- messageId / WhatsApp's `messages[0].id`), used by whatsappWebhooks.ts to
-- correlate an inbound delivery-status update back to the row that recorded
-- 'provider_accepted' for the same message, without needing the tenant
-- context a webhook delivery doesn't carry. The partial unique index below
-- makes that correlation idempotent against retried webhook deliveries.
CREATE TABLE communication_events (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id              uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  lead_id                 uuid NOT NULL REFERENCES leads (id) ON DELETE CASCADE,
  sequence_enrollment_id  uuid REFERENCES sequence_enrollments (id) ON DELETE SET NULL,
  channel                 text NOT NULL CHECK (channel IN ('email', 'whatsapp')),
  event_type              text NOT NULL CHECK (event_type IN ('message_attempted', 'provider_accepted', 'delivered', 'opened', 'failed')),
  provider                text NOT NULL,
  provider_message_id     text,
  detail                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at             timestamptz NOT NULL DEFAULT now(),
  created_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_communication_events_tenant_id ON communication_events (tenant_id);
CREATE INDEX idx_communication_events_lead ON communication_events (tenant_id, lead_id);
CREATE INDEX idx_communication_events_enrollment ON communication_events (tenant_id, sequence_enrollment_id);
CREATE INDEX idx_communication_events_project_occurred ON communication_events (tenant_id, project_id, occurred_at);

-- Idempotent webhook correlation: the same provider_message_id can only
-- record one row per event_type (a retried webhook delivery for an
-- already-recorded 'delivered' status is a no-op, not a duplicate row).
CREATE UNIQUE INDEX idx_communication_events_provider_message_dedup
  ON communication_events (tenant_id, provider, provider_message_id, event_type)
  WHERE provider_message_id IS NOT NULL;

ALTER TABLE communication_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE communication_events FORCE ROW LEVEL SECURITY;

CREATE POLICY communication_events_isolation ON communication_events
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS communication_events_isolation ON communication_events;
DROP TABLE IF EXISTS communication_events;
