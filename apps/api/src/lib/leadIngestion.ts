import type { PoolClient } from "pg";
import { z } from "zod";
import { recordUsageEvent } from "./usageEvents.js";
import { notifyTenantOwnersAndAdmins } from "./notify.js";
import { syncLeadToChatwootContact } from "./chatwootSync.js";
import { emitWorkflowEvent } from "./workflowEvents.js";
import { logger } from "./logger.js";

/**
 * The single lead-ingestion path. Used by BOTH:
 *   - internal/authenticated lead creation (not wired to a dedicated route
 *     in Phase 1, but available for agents/future routes to call), and
 *   - the public, unauthenticated-by-design widget endpoint
 *     (src/routes/publicLeads.ts).
 *
 * The two differ only in how the caller is authenticated and in `source`;
 * the actual write — and therefore the tenant isolation it goes through
 * (the caller must already have set app.current_tenant_id on `client`,
 * exactly like any other tenant-scoped write) — is identical.
 */
// Roadmap item 6 ("Inbound lead capture"): UTM/source tracking + the one
// qualifying question answer, captured by packages/embed-widget/embed.js.
// This is an unauthenticated public endpoint's input (see
// src/routes/publicLeads.ts), so every new field is an optional string
// with a conservative max length to prevent abuse — none of them are
// trusted/parsed beyond that.
const widgetTrackingFieldSchema = z.string().trim().max(500).optional();

// Unrefined base: used as-is by the Website Lead Capture Studio's dynamic
// form submissions (publicLeads.ts), where name/email aren't top-level
// fields at all -- they arrive inside `values: {fieldId: value}` and get
// mapped server-side via widgetFormFields.mapSubmittedValues() against the
// project's OWN stored field config, with the "name or email present"
// identity check re-applied AFTER that mapping instead of here.
export const leadInputBaseSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  email: z.string().trim().email().max(320).optional(),
  company: z.string().trim().max(200).optional(),
  message: z.string().trim().max(5000).optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  utmSource: widgetTrackingFieldSchema,
  utmMedium: widgetTrackingFieldSchema,
  utmCampaign: widgetTrackingFieldSchema,
  utmTerm: widgetTrackingFieldSchema,
  utmContent: widgetTrackingFieldSchema,
  referrerUrl: widgetTrackingFieldSchema,
  qualifyingAnswer: widgetTrackingFieldSchema,
});

export const leadInputSchema = leadInputBaseSchema.refine((v) => Boolean(v.name || v.email), {
  message: "At least one of name or email is required",
});
export type LeadInput = z.infer<typeof leadInputBaseSchema>;

// 'website_tracker': a lead created from a real website visitor's
// form_submit/conversion event on the general-purpose site-wide tracking
// snippet (see src/routes/publicAnalytics.ts) — distinct from
// 'public_widget' (the separate lead-capture widget / landing-page builder
// form). Allowed by the DB CHECK constraint widened in
// packages/db/migrations/653_add_website_tracker_lead_source.sql.
export type LeadSource = "internal" | "public_widget" | "agent" | "import" | "discovery" | "website_tracker";

export interface IngestLeadParams {
  client: PoolClient;
  tenantId: string;
  projectId: string;
  input: LeadInput;
  source: LeadSource;
  origin?: string | null;
  ipHash?: string | null;
}

export interface IngestedLead {
  id: string;
  createdAt: string;
}

export async function ingestLead(params: IngestLeadParams): Promise<IngestedLead> {
  const { client, tenantId, projectId, input, source, origin, ipHash } = params;

  const result = await client.query<{ id: string; created_at: string }>(
    `INSERT INTO leads (
       tenant_id, project_id, name, email, company, message, custom_fields, source, origin, ip_hash,
       utm_source, utm_medium, utm_campaign, utm_term, utm_content, referrer_url, qualifying_answer
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     RETURNING id, created_at`,
    [
      tenantId,
      projectId,
      input.name ?? null,
      input.email ?? null,
      input.company ?? null,
      input.message ?? null,
      JSON.stringify(input.customFields ?? {}),
      source,
      origin ?? null,
      ipHash ?? null,
      input.utmSource ?? null,
      input.utmMedium ?? null,
      input.utmCampaign ?? null,
      input.utmTerm ?? null,
      input.utmContent ?? null,
      input.referrerUrl ?? null,
      input.qualifyingAnswer ?? null,
    ],
  );

  const row = result.rows[0];

  await client.query(
    `INSERT INTO audit_events (tenant_id, actor_type, action, entity_type, entity_id, metadata)
     VALUES ($1, 'system', 'lead.created', 'lead', $2, $3::jsonb)`,
    [
      tenantId,
      row.id,
      JSON.stringify({ source: source === "public_widget" ? "public_widget" : source, project_id: projectId, origin: origin ?? null }),
    ],
  );

  // Real usage tracking: one lead_captured event per lead actually
  // ingested through this single shared path (internal + public widget
  // both land here) — see src/lib/usageEvents.ts / src/routes/usage.ts.
  await recordUsageEvent({
    client,
    tenantId,
    projectId,
    eventType: "lead_captured",
    metadata: { source },
  });

  // Real in-app notification: tell the tenant's owners/admins a new lead
  // came in so it gets reviewed — never email/WhatsApp (no provider
  // credentials exist in this environment; see src/lib/notify.ts).
  const leadLabel = input.name || input.email || "A new lead";
  await notifyTenantOwnersAndAdmins({
    client,
    tenantId,
    type: "lead.captured",
    title: "New lead captured",
    body: `${leadLabel} was captured via ${source === "public_widget" ? "your website widget" : source}.`,
    linkUrl: `/tenants/${tenantId}/projects/${projectId}#leads-section`,
  });

  // Milestone 2: best-effort Chatwoot contact sync (see
  // src/lib/chatwootSync.ts's own doc comment) — never configured means a
  // silent no-op, and any real failure is logged and swallowed here too,
  // since syncing to an optional external inbox tool must never fail lead
  // capture itself.
  try {
    await syncLeadToChatwootContact(client, tenantId, projectId, { ...input, id: row.id });
  } catch (err) {
    logger.warn({ err, tenantId, projectId, leadId: row.id }, "chatwoot contact sync failed, continuing");
  }

  // Real event-driven marketing automation (spec: "new lead captured" is the
  // first trigger named in the wishlist) — fires any active
  // workflow_definitions row listening for this real event. Never fails
  // lead capture itself; a broken workflow definition is swallowed and
  // logged inside emitWorkflowEvent, same as the Chatwoot sync above.
  try {
    await emitWorkflowEvent(client, tenantId, projectId, "lead_captured", { leadId: row.id, source });
  } catch (err) {
    logger.warn({ err, tenantId, projectId, leadId: row.id }, "lead_captured workflow event dispatch failed, continuing");
  }

  return { id: row.id, createdAt: row.created_at };
}
