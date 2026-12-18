-- Up Migration
--
-- Extends 293_add_public_lookup_rls_integrations.sql's "verify first, then
-- set tenant context" shape to the new real WhatsApp delivery-status webhook
-- (routes/whatsappWebhooks.ts, part of 742_create_communication_events.sql's
-- Outreach execution-tracking work). Unlike Listmonk's webhook URL (which
-- embeds the integration's own random uuid), Meta's WhatsApp Cloud API posts
-- every delivery-status update for a WABA to ONE static, globally-configured
-- webhook URL with no tenant/integration id in the path — the only tenant
-- signal in the payload itself is `value.metadata.phone_number_id`, which is
-- exactly the non-secret config this codebase already stores per tenant at
-- integrations.config->>'phoneNumberId' (see
-- apps/api/src/lib/whatsAppProvider.ts's resolveWhatsAppCredential).
--
-- Same narrowly-scoped session-variable convention as
-- app.lookup_integration_id: app.lookup_whatsapp_phone_number_id is set only
-- for the duration of resolving the webhook's target tenant, and this
-- policy only ever reveals a single row for provider = 'whatsapp_business'
-- matching that exact phone_number_id — nothing else, and no write access
-- (WITH CHECK is unchanged).
ALTER TABLE integrations DISABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS integrations_isolation ON integrations;

CREATE POLICY integrations_isolation ON integrations
  USING (
    tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR (
      provider = 'listmonk'
      AND id::text = current_setting('app.lookup_integration_id', true)
    )
    OR (
      provider = 'whatsapp_business'
      AND config->>'phoneNumberId' = NULLIF(current_setting('app.lookup_whatsapp_phone_number_id', true), '')
    )
  )
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE integrations FORCE ROW LEVEL SECURITY;

-- Down Migration

ALTER TABLE integrations DISABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS integrations_isolation ON integrations;

CREATE POLICY integrations_isolation ON integrations
  USING (
    tenant_id = current_setting('app.current_tenant_id', true)::uuid
    OR (
      provider = 'listmonk'
      AND id::text = current_setting('app.lookup_integration_id', true)
    )
  )
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

ALTER TABLE integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE integrations FORCE ROW LEVEL SECURITY;
