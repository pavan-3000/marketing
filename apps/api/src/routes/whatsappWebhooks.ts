import { Router } from "express";
import { pool } from "../db/pool.js";
import { logger } from "../lib/logger.js";
import { env } from "../config/env.js";
import {
  verifyWhatsAppWebhookSignature,
  verifyWhatsAppWebhookSubscription,
  parseWhatsAppDeliveryStatusEvents,
  type WhatsAppDeliveryStatusEvent,
} from "../lib/whatsAppProvider.js";
import { recordCommunicationEvent, findCommunicationEventByProviderMessageId } from "../lib/communicationEvents.js";

/**
 * Real WhatsApp Cloud API delivery-status webhook receiver — the consumer
 * this codebase's own parseWhatsAppDeliveryStatusEvents/
 * verifyWhatsAppWebhookSignature/verifyWhatsAppWebhookSubscription
 * (apps/api/src/lib/whatsAppProvider.ts) never had: genuine, documented
 * client-side parsing/verification logic that no route ever called. This is
 * the "delivered"/"opened" half of 742_create_communication_events.sql's
 * execution-tracking work — advanceSequences.ts can only ever observe
 * `message_attempted`/`provider_accepted` at send time; Meta's own webhook
 * is the only source for what happened after that.
 *
 * Unlike Listmonk/Chatwoot's webhook URLs (which embed that integration's
 * own random uuid), Meta's Cloud API posts every delivery-status update for
 * a WhatsApp Business Account to ONE static, dashboard-configured URL with
 * no tenant/project/integration id in the path — the only tenant signal is
 * `value.metadata.phone_number_id` in the payload itself, which is resolved
 * against `integrations.config->>'phoneNumberId'` via the
 * app.lookup_whatsapp_phone_number_id RLS escape hatch added by
 * 743_add_whatsapp_webhook_lookup_rls_integrations.sql — same "verify first,
 * then set tenant context" shape as listmonkWebhooks.ts.
 *
 * The signature secret (WHATSAPP_BUSINESS_APP_SECRET) and the dashboard
 * verification token (WHATSAPP_BUSINESS_WEBHOOK_VERIFY_TOKEN) are single
 * GLOBAL env vars, matching CHATWOOT_WEBHOOK_SECRET/LISTMONK_WEBHOOK_SECRET's
 * existing convention — one Meta App (and so one app secret / verify token)
 * typically serves every tenant's WhatsApp Business phone number in this
 * deployment model.
 */
export const whatsappWebhooksRouter = Router();

function extractPhoneNumberId(body: unknown): string | null {
  const entries = (body as { entry?: Array<{ changes?: Array<{ value?: { metadata?: { phone_number_id?: string } } }> }> })?.entry ?? [];
  for (const entry of entries) {
    for (const change of entry.changes ?? []) {
      const id = change.value?.metadata?.phone_number_id;
      if (typeof id === "string" && id) return id;
    }
  }
  return null;
}

function mapStatusToEventType(status: WhatsAppDeliveryStatusEvent["status"]): "delivered" | "opened" | "failed" | null {
  if (status === "delivered") return "delivered";
  if (status === "read") return "opened";
  if (status === "failed") return "failed";
  // "sent" is already recorded synchronously as `provider_accepted` by
  // advanceSequences.ts at send time — re-recording it here from the
  // webhook would be a redundant, not a new, signal.
  return null;
}

/**
 * GET /api/v1/webhooks/whatsapp — Meta's dashboard-configured webhook
 * subscription handshake. Must be registered and verified before Meta will
 * ever POST a real event to this URL.
 */
whatsappWebhooksRouter.get("/", (req, res) => {
  if (!env.whatsappBusinessWebhookVerifyToken) {
    res.status(503).json({
      error: "not_configured",
      message: "WHATSAPP_BUSINESS_WEBHOOK_VERIFY_TOKEN is not configured on this server.",
    });
    return;
  }
  const challenge = verifyWhatsAppWebhookSubscription(
    req.query as { "hub.mode"?: string; "hub.verify_token"?: string; "hub.challenge"?: string },
    env.whatsappBusinessWebhookVerifyToken,
  );
  if (challenge === null) {
    res.status(403).end();
    return;
  }
  res.status(200).send(challenge);
});

/**
 * POST /api/v1/webhooks/whatsapp — real delivery-status events.
 *
 * Always responds 200 once the signature itself is valid, even when there
 * is nothing to do (unknown phone_number_id, unknown message id, a 'sent'
 * status this codebase already recorded) — none of those are a transient
 * failure on our side, and Meta retries a non-2xx response, which would
 * only ever repeat the same no-op.
 */
whatsappWebhooksRouter.post("/", async (req, res, next) => {
  if (!env.whatsappBusinessAppSecret) {
    res.status(503).json({
      error: "not_configured",
      message: "WHATSAPP_BUSINESS_APP_SECRET is not configured on this server — refusing to accept webhook events.",
    });
    return;
  }

  const rawBody = req.rawBody ? req.rawBody.toString("utf8") : JSON.stringify(req.body ?? {});
  const signature = req.header("X-Hub-Signature-256");
  if (!verifyWhatsAppWebhookSignature(rawBody, signature, env.whatsappBusinessAppSecret)) {
    logger.warn("whatsapp webhook rejected: missing, invalid signature");
    res.status(401).json({ error: "unauthorized", message: "Invalid or missing webhook signature" });
    return;
  }

  const payload = req.body ?? {};
  const phoneNumberId = extractPhoneNumberId(payload);
  const statusEvents = parseWhatsAppDeliveryStatusEvents(payload as Parameters<typeof parseWhatsAppDeliveryStatusEvents>[0]);

  if (!phoneNumberId || statusEvents.length === 0) {
    res.status(200).json({ received: true, processed: 0 });
    return;
  }

  const client = await pool.connect();
  let settled = false;
  let rollbackFailed = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.lookup_whatsapp_phone_number_id', $1, true)", [phoneNumberId]);

    const integrationResult = await client.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM integrations WHERE provider = 'whatsapp_business' AND config->>'phoneNumberId' = $1`,
      [phoneNumberId],
    );
    if (integrationResult.rowCount === 0) {
      await client.query("ROLLBACK");
      settled = true;
      client.release();
      res.status(200).json({ received: true, processed: 0, reason: "unknown_phone_number_id" });
      return;
    }
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [integrationResult.rows[0].tenant_id]);

    let processed = 0;
    for (const event of statusEvents) {
      const eventType = mapStatusToEventType(event.status);
      if (!eventType) continue;

      // Correlates back to the real `provider_accepted` row advanceSequences.ts
      // wrote at send time — a message id this environment never sent (or
      // sent before this feature existed) is skipped, never guessed.
      const lookup = await findCommunicationEventByProviderMessageId(client, "whatsapp_business", event.messageId);
      if (!lookup) continue;

      await recordCommunicationEvent(client, {
        tenantId: lookup.tenantId,
        projectId: lookup.projectId,
        leadId: lookup.leadId,
        sequenceEnrollmentId: lookup.sequenceEnrollmentId,
        channel: "whatsapp",
        eventType,
        provider: "whatsapp_business",
        providerMessageId: event.messageId,
        detail: event.errorMessage ? { error: event.errorMessage } : undefined,
        occurredAt: event.timestamp ? new Date(Number(event.timestamp) * 1000) : undefined,
      });
      processed += 1;
    }

    await client.query("COMMIT");
    settled = true;
    client.release();
    res.status(200).json({ received: true, processed });
  } catch (err) {
    if (!settled) {
      await client.query("ROLLBACK").catch(() => {
        rollbackFailed = true;
      });
      client.release(rollbackFailed);
    }
    next(err);
  }
});
