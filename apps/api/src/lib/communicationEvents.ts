import type { PoolClient } from "pg";

/**
 * communicationEvents: the single write path for communication_events
 * (742_create_communication_events.sql) — the real, persistent send-event
 * ledger. Both advanceSequences.ts (the sender) and whatsappWebhooks.ts (the
 * provider's own delivery-status callback) write through this one function
 * so the append-only/idempotent contract lives in exactly one place.
 */

export type CommunicationChannel = "email" | "whatsapp";
export type CommunicationEventType =
  | "message_attempted"
  | "provider_accepted"
  | "delivered"
  | "opened"
  | "failed"
  | "bounced"
  | "complaint";

export interface RecordCommunicationEventInput {
  tenantId: string;
  projectId: string;
  leadId: string;
  sequenceEnrollmentId?: string | null;
  channel: CommunicationChannel;
  eventType: CommunicationEventType;
  provider: string;
  providerMessageId?: string | null;
  detail?: Record<string, unknown>;
  occurredAt?: Date;
}

/**
 * Inserts one communication_events row. When `providerMessageId` is set,
 * this is idempotent per (tenant, provider, providerMessageId, eventType) —
 * a retried webhook delivery for a status already recorded is a silent
 * no-op (ON CONFLICT DO NOTHING), never a duplicate row or an error.
 */
export async function recordCommunicationEvent(
  tenantDb: Pick<PoolClient, "query">,
  input: RecordCommunicationEventInput,
): Promise<void> {
  await tenantDb.query(
    `INSERT INTO communication_events
       (tenant_id, project_id, lead_id, sequence_enrollment_id, channel, event_type, provider, provider_message_id, detail, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, COALESCE($10, now()))
     ON CONFLICT (tenant_id, provider, provider_message_id, event_type) WHERE provider_message_id IS NOT NULL DO NOTHING`,
    [
      input.tenantId,
      input.projectId,
      input.leadId,
      input.sequenceEnrollmentId ?? null,
      input.channel,
      input.eventType,
      input.provider,
      input.providerMessageId ?? null,
      JSON.stringify(input.detail ?? {}),
      input.occurredAt ?? null,
    ],
  );
}

/**
 * Looks up the lead/tenant/project/enrollment a provider_message_id belongs
 * to, by finding its 'provider_accepted' row — used by whatsappWebhooks.ts
 * to correlate an inbound delivery-status update (which carries only the
 * provider's own message id, no tenant context) back to a real send this
 * codebase made. Returns null when the message id is unrecognized (a
 * webhook for a message this environment never sent, or one sent before
 * this table existed) — the caller must accept the event with a 200 and
 * simply skip recording it, never guess or fabricate the association.
 */
export interface CommunicationEventLookup {
  tenantId: string;
  projectId: string;
  leadId: string;
  sequenceEnrollmentId: string | null;
}

export async function findCommunicationEventByProviderMessageId(
  tenantDb: Pick<PoolClient, "query">,
  provider: string,
  providerMessageId: string,
): Promise<CommunicationEventLookup | null> {
  const result = await tenantDb.query<{
    tenant_id: string;
    project_id: string;
    lead_id: string;
    sequence_enrollment_id: string | null;
  }>(
    `SELECT tenant_id, project_id, lead_id, sequence_enrollment_id
     FROM communication_events
     WHERE provider = $1 AND provider_message_id = $2 AND event_type = 'provider_accepted'
     LIMIT 1`,
    [provider, providerMessageId],
  );
  if (result.rowCount === 0) return null;
  const row = result.rows[0];
  return {
    tenantId: row.tenant_id,
    projectId: row.project_id,
    leadId: row.lead_id,
    sequenceEnrollmentId: row.sequence_enrollment_id,
  };
}
