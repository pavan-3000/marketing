-- Up Migration
--
-- Stage 7 Phase 1 (Outreach foundation) hardening: this environment's raw
-- SMTP sending (apps/api/src/lib/emailProvider.ts's SmtpEmailProvider) has
-- no native bounce/complaint webhook the way a transactional email API
-- (SendGrid/Postmark/SES) would -- a hard bounce comes back as an NDR/DSN
-- report delivered to the sending mailbox itself, not an HTTP callback. The
-- real ingestion path for that is IMAP polling of the sending mailbox (see
-- apps/api/src/lib/imapMailboxProvider.ts and
-- apps/worker/src/jobs/inboxPollingCron.ts), which classifies each new
-- message as a bounce/DSN report, a genuine human reply, or unclassifiable.
--
-- Two additive, non-breaking schema changes:
--
-- 1. communication_events.event_type's CHECK constraint gains 'bounced' and
--    'complaint' -- the two outcomes a bounce-classified inbound message can
--    now genuinely record (a hard-bounce NDR, or a spam-complaint-shaped
--    auto-reply). This does NOT touch or remove any existing allowed value
--    (message_attempted/provider_accepted/delivered/opened/failed) and does
--    NOT touch the existing idempotent dedup unique index
--    (idx_communication_events_provider_message_dedup) -- a retried poll of
--    the same inbox message still writes at most one row per
--    (tenant, provider, provider_message_id, event_type).
--
-- 2. inbox_poll_cursors: a small, durable "last seen UID" cursor per
--    mailbox, so a worker restart does not reprocess already-handled
--    messages (re-processing a bounce would be a silent no-op thanks to the
--    dedup index above, but re-processing a genuine reply would NOT be
--    idempotent -- it would re-run classifyReply.ts's side effects, e.g.
--    creating a second crm_task for the same reply) and does not SKIP
--    messages that arrived between two polls either. This table is
--    deliberately NOT tenant-scoped and has NO row-level security: an IMAP
--    UID high-water-mark for one shared operational mailbox is not tenant
--    data (no tenant_id, lead_id, or message content lives here) -- the
--    same category of "operational/infra state, not tenant content" as the
--    pre-existing `pgmigrations` table, which also carries no RLS.
ALTER TABLE communication_events DROP CONSTRAINT communication_events_event_type_check;
ALTER TABLE communication_events ADD CONSTRAINT communication_events_event_type_check CHECK (
  event_type IN ('message_attempted', 'provider_accepted', 'delivered', 'opened', 'failed', 'bounced', 'complaint')
);

CREATE TABLE inbox_poll_cursors (
  mailbox         text PRIMARY KEY,
  last_seen_uid   bigint NOT NULL DEFAULT 0,
  last_polled_at  timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Cross-tenant correlation function (same SECURITY DEFINER pattern as
-- migration 748_add_rls_safe_cross_tenant_scan_functions.sql's five
-- functions -- see that migration's header comment for the full
-- rationale): the inbox poller receives one inbound message with no tenant
-- context at all (an IMAP mailbox is not tenant-scoped), and must look up
-- which tenant/project/lead/enrollment a real provider_message_id
-- (matched from the inbound message's In-Reply-To/References headers)
-- belongs to BEFORE it can open a tenant-scoped client to act on it. A
-- plain query run as `devlaunch_app` against communication_events's FORCE
-- ROW LEVEL SECURITY would return zero rows with no
-- app.current_tenant_id set (exactly migration 748's finding) -- this
-- function crosses that boundary for exactly this one narrow lookup, and
-- returns none of the lead/message content, only the four ids the caller
-- needs to then open the correct withTenantContext(tenantId, ...) and
-- proceed through ordinary RLS-respecting reads/writes for everything
-- else.
CREATE FUNCTION find_communication_event_by_provider_message_id_cross_tenant(p_provider text, p_provider_message_id text)
RETURNS TABLE(tenant_id uuid, project_id uuid, lead_id uuid, sequence_enrollment_id uuid)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT tenant_id, project_id, lead_id, sequence_enrollment_id
  FROM communication_events
  WHERE provider = p_provider
    AND provider_message_id = p_provider_message_id
    AND event_type = 'provider_accepted'
  ORDER BY occurred_at DESC
  LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION find_communication_event_by_provider_message_id_cross_tenant(text, text) TO devlaunch_app;

-- Down Migration

REVOKE EXECUTE ON FUNCTION find_communication_event_by_provider_message_id_cross_tenant(text, text) FROM devlaunch_app;
DROP FUNCTION IF EXISTS find_communication_event_by_provider_message_id_cross_tenant(text, text);

DROP TABLE IF EXISTS inbox_poll_cursors;

ALTER TABLE communication_events DROP CONSTRAINT communication_events_event_type_check;
ALTER TABLE communication_events ADD CONSTRAINT communication_events_event_type_check CHECK (
  event_type IN ('message_attempted', 'provider_accepted', 'delivered', 'opened', 'failed')
);
