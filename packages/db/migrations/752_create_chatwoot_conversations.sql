-- Up Migration
--
-- Stage 6 hardening (docs/STAGE_6_7_GAP_REPORT.md): routes/chatwootWebhooks.ts
-- previously only processed contact_created/conversation_created/
-- message_created (SYNCABLE_EVENTS) — a real `conversation_updated` event
-- (status changed to resolved/pending, or reassigned to a different agent)
-- was received, landed in integration_webhook_events, but was never acted
-- on: this platform had no real record of a Chatwoot conversation's current
-- status or assignee anywhere.
--
-- chatwoot_conversations: the real, synced mirror of one Chatwoot
-- conversation's current status/assignee, keyed the same way
-- chatwoot_contact_leads (295/296) keys contact->lead — by
-- (integration_id, chatwoot_conversation_id), since Chatwoot's conversation
-- ids are only unique within one Chatwoot account. lead_id is nullable:
-- a conversation_updated event can arrive before this platform has ever
-- synced a contact for it (visitor sent no message yet, an agent opened it
-- first) — never block on that, just record what's real and known.
CREATE TABLE chatwoot_conversations (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id              uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  integration_id          uuid NOT NULL REFERENCES integrations (id) ON DELETE CASCADE,
  chatwoot_conversation_id text NOT NULL,
  lead_id                 uuid REFERENCES leads (id) ON DELETE SET NULL,
  -- Chatwoot's own conversation status values (open/resolved/pending/snoozed)
  -- — copied verbatim from the webhook payload, never guessed; null until a
  -- conversation_updated/conversation_created event actually reports one.
  status                  text,
  assignee_chatwoot_id    text,
  assignee_name           text,
  last_event_type         text,
  last_synced_at          timestamptz NOT NULL DEFAULT now(),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chatwoot_conversations_dedup_key UNIQUE (integration_id, chatwoot_conversation_id)
);

CREATE TRIGGER trg_chatwoot_conversations_set_updated_at
  BEFORE UPDATE ON chatwoot_conversations
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE INDEX idx_chatwoot_conversations_tenant_id ON chatwoot_conversations (tenant_id);
CREATE INDEX idx_chatwoot_conversations_lead_id ON chatwoot_conversations (lead_id);
CREATE INDEX idx_chatwoot_conversations_project_status ON chatwoot_conversations (tenant_id, project_id, status);

ALTER TABLE chatwoot_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE chatwoot_conversations FORCE ROW LEVEL SECURITY;

CREATE POLICY chatwoot_conversations_isolation ON chatwoot_conversations
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS chatwoot_conversations_isolation ON chatwoot_conversations;
DROP TABLE IF EXISTS chatwoot_conversations;
