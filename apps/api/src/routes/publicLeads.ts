import { Router } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { Errors } from "../lib/httpError.js";
import { leadInputSchema, leadInputBaseSchema, ingestLead } from "../lib/leadIngestion.js";
import { rateLimitMiddleware } from "../middleware/rateLimit.js";
import { env } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { visitorCorrelationSchema, recordLeadVisitorCorrelation } from "../lib/visitorLeadCorrelation.js";
import { legacyFieldsFor, mapSubmittedValues } from "../lib/widgetFormFields.js";

export const publicLeadsRouter = Router();

function hashIp(ip: string): string {
  return createHash("sha256").update(ip).digest("hex").slice(0, 32);
}

// Per-IP limit: protects any single client from hammering this endpoint,
// regardless of which (valid or guessed) project key it uses.
const perIpLimiter = rateLimitMiddleware({
  windowMs: 60_000,
  max: env.publicLeadsRateLimitPerIpPerMin,
  name: "public-leads-ip",
  keyFn: (req) => hashIp(req.ip ?? "unknown"),
});

// Per-key limit: protects a single project's widget from being hammered
// from many different IPs using the same (possibly leaked) public key.
const perKeyLimiter = rateLimitMiddleware({
  windowMs: 60_000,
  max: env.publicLeadsRateLimitPerKeyPerMin,
  name: "public-leads-key",
  keyFn: (req) => req.params.projectPublicKey,
});

const publicKeyParamSchema = z.string().trim().min(8).max(200);

// Config fetch is cheap (single read) but still unauthenticated-by-design,
// so it shares the exact same per-IP/per-key rate limiters as the lead
// submission endpoint below.
const configPerIpLimiter = rateLimitMiddleware({
  windowMs: 60_000,
  max: env.publicLeadsRateLimitPerIpPerMin,
  name: "public-widget-config-ip",
  keyFn: (req) => hashIp(req.ip ?? "unknown"),
});

const configPerKeyLimiter = rateLimitMiddleware({
  windowMs: 60_000,
  max: env.publicLeadsRateLimitPerKeyPerMin,
  name: "public-widget-config-key",
  keyFn: (req) => req.params.projectPublicKey,
});

/**
 * GET /api/v1/public/projects/:projectPublicKey/config
 *
 * Roadmap item 6 ("Inbound lead capture"): lets the embeddable widget
 * (packages/embed-widget/embed.js) fetch a project's public-safe widget
 * config — the qualifying question to render, the post-submit booking
 * link, and the thank-you copy — before rendering, WITHOUT exposing
 * anything sensitive (no public_api_key, no allowed_origins, no tenant
 * id). Protected the exact same way as the POST endpoint below: an
 * unknown/disabled key is a 404, and the request must come from an
 * allowlisted Origin, enforced via the same
 * 019_public_project_lookup_rls.sql RLS policy (app.lookup_public_api_key).
 */
publicLeadsRouter.get(
  "/projects/:projectPublicKey/config",
  configPerIpLimiter,
  configPerKeyLimiter,
  async (req, res, next) => {
    const client = await pool.connect();
    let settled = false;
    let rollbackFailed = false;
    try {
      const projectPublicKey = publicKeyParamSchema.parse(req.params.projectPublicKey);
      const origin = req.header("origin") ?? null;

      await client.query("BEGIN");
      await client.query("SELECT set_config('app.lookup_public_api_key', $1, true)", [projectPublicKey]);

      const projectResult = await client.query(
        `SELECT id, tenant_id, allowed_origins, public_widget_enabled,
                widget_qualifying_question, widget_booking_link_url, widget_thank_you_message,
                widget_form_fields, widget_appearance, widget_template
         FROM projects
         WHERE public_api_key = $1`,
        [projectPublicKey],
      );

      if (projectResult.rowCount === 0 || !projectResult.rows[0].public_widget_enabled) {
        await client.query("ROLLBACK");
        settled = true;
        client.release();
        next(Errors.notFound("Unknown or disabled project key"));
        return;
      }

      const project = projectResult.rows[0];
      const allowedOrigins: string[] = project.allowed_origins ?? [];

      if (allowedOrigins.length === 0 || !origin || !allowedOrigins.includes(origin)) {
        await client.query("ROLLBACK");
        settled = true;
        client.release();
        next(Errors.forbidden("Origin not allowed for this project"));
        return;
      }

      // Website Lead Capture Studio analytics (732_create_widget_events.sql):
      // a config fetch from an allowlisted origin is the one real "view"
      // signal this endpoint can honestly record -- not a guess, an actual
      // request from a page that has the widget embedded. Best-effort: a
      // failure here must never block the widget from rendering.
      try {
        await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [project.tenant_id]);
        await client.query(
          `INSERT INTO widget_events (tenant_id, project_id, event_type, origin) VALUES ($1, $2, 'view', $3)`,
          [project.tenant_id, project.id, origin],
        );
      } catch (viewErr) {
        logger.warn({ err: viewErr, projectPublicKey }, "widget view event recording failed, continuing");
      }

      await client.query("COMMIT");
      settled = true;
      client.release();

      const formFields = project.widget_form_fields ?? legacyFieldsFor(project.widget_qualifying_question);

      res.json({
        config: {
          widgetQualifyingQuestion: project.widget_qualifying_question ?? null,
          widgetBookingLinkUrl: project.widget_booking_link_url ?? null,
          widgetThankYouMessage: project.widget_thank_you_message ?? null,
          widgetFormFields: formFields,
          widgetAppearance: project.widget_appearance ?? null,
          widgetTemplate: project.widget_template ?? null,
        },
      });
    } catch (err) {
      if (!settled) {
        await client.query("ROLLBACK").catch(() => {
          rollbackFailed = true;
        });
        client.release(rollbackFailed);
      }
      next(err);
    }
  },
);

/**
 * POST /api/v1/public/projects/:projectPublicKey/leads
 *
 * Unauthenticated-by-design (no user session / JWT / X-Dev-User-Id
 * required) so ANY external website can embed the widget
 * (packages/embed-widget) and submit leads. Protected instead by:
 *
 *   1. The project's own public_api_key (random token, NOT a tenant id or
 *      DB credential — see packages/db migration 016) in the URL.
 *   2. An Origin allowlist checked against the project's allowed_origins.
 *   3. Rate limiting, per IP and per key (above).
 *   4. Input validation (packages/api/src/lib/leadIngestion.ts).
 *
 * Every submission is written through ingestLead() — the exact same
 * tenant-isolated path used for any other lead — and tagged
 * source=public_widget on both the leads row and its audit_events row.
 * This endpoint ONLY ever inserts a `leads` row: it never sends email, never
 * triggers outreach, and never auto-approves anything. A captured lead must
 * still go through the existing agent + approval flow
 * (GET/POST /api/v1/tenants/:tenantId/approvals) before any outbound action.
 */
publicLeadsRouter.post("/projects/:projectPublicKey/leads", perIpLimiter, perKeyLimiter, async (req, res, next) => {
  const client = await pool.connect();
  let settled = false;
  let rollbackFailed = false;
  try {
    const projectPublicKey = publicKeyParamSchema.parse(req.params.projectPublicKey);
    // Website Lead Capture Studio: the new dynamic form posts its answers as
    // `values: { fieldId: value }` (validated below against this PROJECT'S
    // OWN stored field config, never trusted as-is). Old installs of
    // embed.js (or any site still using the legacy hardcoded fields) keep
    // posting name/email/company/message/qualifyingAnswer directly, which
    // leadInputSchema below still accepts unchanged.
    const dynamicValuesSchema = z.record(z.string(), z.unknown()).optional();
    const dynamicValues = dynamicValuesSchema.parse((req.body as Record<string, unknown>)?.values);
    // The identity check ("name or email required") is skipped at parse
    // time when `values` is present -- it's re-applied below, AFTER
    // mapping `values` through the project's own field config, since
    // name/email live inside `values` for the dynamic form, not top-level.
    const body = dynamicValues ? leadInputBaseSchema.parse(req.body) : leadInputSchema.parse(req.body);
    // Milestone 2: optional visitor/session correlation (see
    // src/lib/visitorLeadCorrelation.ts) -- parsed separately since
    // leadInputSchema (owned by leadIngestion.ts, hot this round) doesn't
    // carry these fields; sent by analytics.js via embed.js's "graceful
    // if-present" pickup, never required.
    const correlation = visitorCorrelationSchema.parse(req.body);
    const origin = req.header("origin") ?? null;

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.lookup_public_api_key', $1, true)", [projectPublicKey]);

    const projectResult = await client.query(
      `SELECT id, tenant_id, allowed_origins, public_widget_enabled, widget_form_fields, widget_qualifying_question
       FROM projects
       WHERE public_api_key = $1`,
      [projectPublicKey],
    );

    if (projectResult.rowCount === 0 || !projectResult.rows[0].public_widget_enabled) {
      await client.query("ROLLBACK");
      settled = true;
      client.release();
      logger.warn({ projectPublicKey }, "public lead submission rejected: unknown/disabled project public key");
      next(Errors.notFound("Unknown or disabled project key"));
      return;
    }

    const project = projectResult.rows[0];
    const allowedOrigins: string[] = project.allowed_origins ?? [];

    if (allowedOrigins.length === 0 || !origin || !allowedOrigins.includes(origin)) {
      await client.query("ROLLBACK");
      settled = true;
      client.release();
      logger.warn({ projectPublicKey, origin }, "public lead submission rejected: origin not allowlisted");
      next(Errors.forbidden("Origin not allowed for this project"));
      return;
    }

    // Switch the session into this project's tenant context so the actual
    // insert goes through the normal tenant-isolated leads/audit_events RLS
    // policies, exactly like any internal lead write.
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [project.tenant_id]);

    // When the new dynamic form sent `values`, re-derive name/email/company/
    // message/customFields from THIS project's own stored field config
    // (never from client-asserted mapping) and let that take precedence
    // over any legacy top-level fields in the same request.
    let input = body;
    if (dynamicValues) {
      const fields = project.widget_form_fields ?? legacyFieldsFor(project.widget_qualifying_question);
      const mapped = mapSubmittedValues(fields, dynamicValues);
      input = {
        ...body,
        name: mapped.name ?? body.name,
        email: mapped.email ?? body.email,
        company: mapped.company ?? body.company,
        message: mapped.message ?? body.message,
        customFields: { ...(body.customFields ?? {}), ...mapped.customFields },
      };
      if (!input.name && !input.email) {
        await client.query("ROLLBACK");
        settled = true;
        client.release();
        next(Errors.badRequest("At least one of name or email is required"));
        return;
      }
    }

    const lead = await ingestLead({
      client,
      tenantId: project.tenant_id,
      projectId: project.id,
      input,
      source: "public_widget",
      origin,
      ipHash: hashIp(req.ip ?? "unknown"),
    });

    await recordLeadVisitorCorrelation(client, project.tenant_id, lead.id, correlation.visitorId, correlation.sessionId);

    // Mirror the submission as a widget_event too (best-effort), so Step 4's
    // analytics panel can report submissions/conversion from one consistent
    // source alongside views, without changing how `leads` itself works.
    try {
      await client.query(
        `INSERT INTO widget_events (tenant_id, project_id, event_type, origin, utm_source) VALUES ($1, $2, 'submission', $3, $4)`,
        [project.tenant_id, project.id, origin, body.utmSource ?? null],
      );
    } catch (eventErr) {
      logger.warn({ err: eventErr, projectPublicKey }, "widget submission event recording failed, continuing");
    }

    await client.query("COMMIT");
    settled = true;
    client.release();

    res.status(201).json({ lead: { id: lead.id, createdAt: lead.createdAt } });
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
