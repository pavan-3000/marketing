import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { getEmailProvider, NotConfiguredEmailProvider } from "../lib/emailProvider.js";
import { getWhatsAppProviderForTenant } from "../lib/channelProviders.js";
import { NotConfiguredWhatsAppCloudApiProvider } from "../lib/whatsAppProvider.js";

/**
 * Mounted at /api/v1/tenants/:tenantId/projects/:projectId/channels/status
 *
 * Campaigns UI/UX redesign ("Channels and distribution" step + Channels
 * tab): a single, honest read of real per-channel configuration state,
 * reusing each channel's OWN existing resolution logic verbatim rather
 * than inventing a parallel check — this never duplicates, it only
 * aggregates calls a caller would otherwise have to make separately
 * (confirmed by direct investigation: no such combined endpoint existed
 * before this file; Postiz has its own dedicated status route, WhatsApp
 * and Email had no status route at all).
 *
 *   - email: getEmailProvider() (emailProvider.ts) reads SMTP_HOST/PORT/
 *     USER/PASS/FROM fresh from process.env on every call — the exact
 *     same check advanceSequences.ts relies on for an actual send.
 *   - whatsapp: getWhatsAppProviderForTenant() (channelProviders.ts) — the
 *     exact same per-tenant credential resolution advanceSequences.ts and
 *     sequenceAutoConfig.ts already use.
 *   - social (Postiz): reads the same `integrations` table
 *     routes/postizIntegration.ts's own GET / already reads — never a
 *     second Postiz connection check.
 *
 * Never reports "configured" from a cached/stale flag — email/WhatsApp are
 * resolved fresh on every call (no live network probe, same as their own
 * real send-time checks); Postiz's row already reflects its own health
 * route's last real check (see postizIntegration.ts's GET /health).
 */
export const channelStatusRouter = Router({ mergeParams: true });
channelStatusRouter.use(requireAuth, requireTenantMembership);

function paramId(req: Request, name: string): string {
  return z.string().uuid().parse((req.params as Record<string, string>)[name]);
}

async function assertProjectInTenant(req: Request, projectId: string): Promise<void> {
  const result = await req.tenantDb!.query(`SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2`, [
    projectId,
    req.tenantId,
  ]);
  if (result.rowCount === 0) throw Errors.notFound("Project not found");
}

export interface ChannelStatusEntry {
  channel: "email" | "whatsapp" | "social";
  configured: boolean;
  status: string;
  detail: string | null;
}

channelStatusRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const emailConfigured = !(getEmailProvider() instanceof NotConfiguredEmailProvider);

    const whatsAppProvider = await getWhatsAppProviderForTenant(req.tenantDb!, req.tenantId!, projectId);
    const whatsAppConfigured = !(whatsAppProvider instanceof NotConfiguredWhatsAppCloudApiProvider);

    const postizResult = await req.tenantDb!.query<{ status: string }>(
      `SELECT status FROM integrations WHERE tenant_id = $1 AND project_id = $2 AND provider = 'postiz'`,
      [req.tenantId, projectId],
    );
    const postizStatus = postizResult.rows[0]?.status ?? "not_connected";

    const channels: ChannelStatusEntry[] = [
      {
        channel: "email",
        configured: emailConfigured,
        status: emailConfigured ? "configured" : "not_configured",
        detail: emailConfigured
          ? null
          : "SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/SMTP_FROM are not all set in this environment.",
      },
      {
        channel: "whatsapp",
        configured: whatsAppConfigured,
        status: whatsAppConfigured ? "configured" : "not_configured",
        detail: whatsAppConfigured
          ? null
          : "No WhatsApp Business credential is configured for this tenant/environment.",
      },
      {
        channel: "social",
        configured: postizStatus === "connected",
        status: postizStatus,
        detail: postizStatus === "connected" ? null : "Connect Postiz under Integrations to enable social publishing.",
      },
    ];

    res.json({ channels });
  } catch (err) {
    next(err);
  }
});
