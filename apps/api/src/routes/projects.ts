import { Router } from "express";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { requireRole, ADMIN_ROLES } from "../middleware/rbac.js";
import { Errors } from "../lib/httpError.js";
import { enforceQuota } from "../lib/quota.js";
import { widgetFormFieldsSchema, widgetAppearanceSchema, WIDGET_TEMPLATES, mapSubmittedValues, legacyFieldsFor } from "../lib/widgetFormFields.js";
import { ingestLead } from "../lib/leadIngestion.js";
import { seedDefaultWorkflowTemplates } from "../lib/workflowTemplates.js";

export const projectsRouter = Router({ mergeParams: true });
projectsRouter.use(requireAuth, requireTenantMembership);

const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(200),
  slug: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  description: z.string().trim().max(2000).optional(),
});

// An absolute origin: scheme://host[:port], no path/query/fragment/trailing
// slash. Deliberately stricter than the WHATWG URL parser (which would
// normalize/accept things like a trailing slash) since these are compared
// byte-for-byte against the browser's Origin header in publicLeads.ts.
const originSchema = z
  .string()
  .trim()
  .max(500)
  .regex(
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s/?#]+$/,
    "Each origin must be an absolute origin like https://example.com (no path)",
  );

const patchProjectSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(2000).optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
  publicWidgetEnabled: z.boolean().optional(),
  allowedOrigins: z.array(originSchema).max(20).optional(),
  // Roadmap item 6 ("Inbound lead capture") widget config. Nullable (not
  // just optional) so a tenant admin can explicitly clear a previously-set
  // question/link/message back to "none" / the default, not just leave it
  // unchanged by omitting the field.
  widgetQualifyingQuestion: z.string().trim().max(500).nullable().optional(),
  widgetBookingLinkUrl: z.string().trim().max(500).nullable().optional(),
  widgetThankYouMessage: z.string().trim().max(2000).nullable().optional(),
  // Website Lead Capture Studio: the per-project form-field list,
  // appearance config, and which starter template was used. Also
  // nullable/clearable (same presence-flag pattern as the three fields
  // above) so a tenant can revert to the legacy hardcoded form by clearing
  // widgetFormFields.
  widgetFormFields: widgetFormFieldsSchema.nullable().optional(),
  widgetAppearance: widgetAppearanceSchema.nullable().optional(),
  widgetTemplate: z.enum(WIDGET_TEMPLATES).nullable().optional(),
});

/** POST /api/v1/tenants/:tenantId/projects */
projectsRouter.post("/", async (req, res, next) => {
  try {
    const body = createProjectSchema.parse(req.body);

    // Subscription-plan quota enforcement: a real COUNT(*) against the
    // tenant's current project count, checked before creating one more.
    await enforceQuota(req.tenantDb!, req.tenantId as string, "projects");

    const publicApiKey = `pk_${randomBytes(24).toString("hex")}`;

    const existing = await req.tenantDb!.query(
      "SELECT 1 FROM projects WHERE tenant_id = $1 AND slug = $2",
      [req.tenantId, body.slug],
    );
    if ((existing.rowCount ?? 0) > 0) {
      throw Errors.conflict("A project with this slug already exists in this tenant");
    }

    const result = await req.tenantDb!.query(
      `INSERT INTO projects (tenant_id, name, slug, description, created_by, public_api_key)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, tenant_id, name, slug, description, status, public_api_key, allowed_origins, public_widget_enabled, created_at`,
      [req.tenantId, body.name, body.slug, body.description ?? null, req.userId, publicApiKey],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'project.created', 'project', $3, '{}'::jsonb)`,
      [req.tenantId, req.userId, result.rows[0].id],
    );

    // Stage 6 Phase 7 "ready-made workflows": every new project starts with
    // the 3 default workflow templates (as real, active workflow_definitions
    // rows wired to real event triggers) rather than an empty automation
    // surface. Best-effort — never blocks project creation itself.
    await seedDefaultWorkflowTemplates(req.tenantDb!, req.tenantId as string, result.rows[0].id);

    res.status(201).json({ project: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/** GET /api/v1/tenants/:tenantId/projects */
projectsRouter.get("/", async (req, res, next) => {
  try {
    const result = await req.tenantDb!.query(
      `SELECT id, tenant_id, name, slug, description, status, created_at
       FROM projects WHERE tenant_id = $1 ORDER BY created_at ASC`,
      [req.tenantId],
    );
    res.json({ projects: result.rows });
  } catch (err) {
    next(err);
  }
});

/** GET /api/v1/tenants/:tenantId/projects/:projectId */
projectsRouter.get("/:projectId", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse(req.params.projectId);
    const result = await req.tenantDb!.query(
      `SELECT id, tenant_id, name, slug, description, status, public_api_key, allowed_origins, public_widget_enabled,
              widget_qualifying_question, widget_booking_link_url, widget_thank_you_message,
              widget_form_fields, widget_appearance, widget_template, created_at, updated_at
       FROM projects WHERE id = $1 AND tenant_id = $2`,
      [projectId, req.tenantId],
    );
    if (result.rowCount === 0) throw Errors.notFound("Project not found");
    res.json({ project: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/utm-sample-leads
 *
 * Roadmap item 6 ("Inbound lead capture"): read-only sample of leads that
 * actually carry UTM tracking data, so a tenant admin configuring the
 * widget (see apps/dashboard/src/pages/WidgetSettingsPage.tsx) can confirm
 * UTM/source tracking is really landing rows, without fabricating any
 * example data when there are none yet. Mirrors the tenant-isolated
 * read-only pattern in src/routes/leads.ts, scoped additionally to
 * utm_source IS NOT NULL.
 */
projectsRouter.get("/:projectId/utm-sample-leads", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse(req.params.projectId);

    const project = await req.tenantDb!.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
      projectId,
      req.tenantId,
    ]);
    if (project.rowCount === 0) throw Errors.notFound("Project not found");

    const result = await req.tenantDb!.query(
      `SELECT id, name, email, source, utm_source, utm_medium, utm_campaign, utm_term, utm_content,
              referrer_url, qualifying_answer, created_at
       FROM leads
       WHERE tenant_id = $1 AND project_id = $2 AND utm_source IS NOT NULL
       ORDER BY created_at DESC
       LIMIT 50`,
      [req.tenantId, projectId],
    );
    res.json({ leads: result.rows });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/v1/tenants/:tenantId/projects/:projectId
 *
 * Includes the project's public widget exposure settings
 * (publicWidgetEnabled/allowedOrigins) and other status/settings fields —
 * owner/admin only, since this controls a tenant-wide public surface.
 */
projectsRouter.patch("/:projectId", requireRole(...ADMIN_ROLES), async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse(req.params.projectId);
    const body = patchProjectSchema.parse(req.body);
    if (Object.keys(body).length === 0) {
      throw Errors.badRequest("At least one field is required");
    }

    // The three widget-config fields are nullable (clearable), so a plain
    // COALESCE($n, column) pattern — which treats a supplied null the same
    // as "field omitted" — can't express "set this back to null". Instead
    // each gets a presence flag ($n::boolean) alongside its value, and the
    // CASE only overwrites the column when the field was actually present
    // in the request body.
    const hasWidgetQualifyingQuestion = Object.prototype.hasOwnProperty.call(body, "widgetQualifyingQuestion");
    const hasWidgetBookingLinkUrl = Object.prototype.hasOwnProperty.call(body, "widgetBookingLinkUrl");
    const hasWidgetThankYouMessage = Object.prototype.hasOwnProperty.call(body, "widgetThankYouMessage");
    const hasWidgetFormFields = Object.prototype.hasOwnProperty.call(body, "widgetFormFields");
    const hasWidgetAppearance = Object.prototype.hasOwnProperty.call(body, "widgetAppearance");
    const hasWidgetTemplate = Object.prototype.hasOwnProperty.call(body, "widgetTemplate");

    const result = await req.tenantDb!.query(
      `UPDATE projects
       SET name = COALESCE($3, name),
           description = COALESCE($4, description),
           status = COALESCE($5, status),
           public_widget_enabled = COALESCE($6, public_widget_enabled),
           allowed_origins = COALESCE($7, allowed_origins),
           widget_qualifying_question = CASE WHEN $8::boolean THEN $9 ELSE widget_qualifying_question END,
           widget_booking_link_url = CASE WHEN $10::boolean THEN $11 ELSE widget_booking_link_url END,
           widget_thank_you_message = CASE WHEN $12::boolean THEN $13 ELSE widget_thank_you_message END,
           widget_form_fields = CASE WHEN $14::boolean THEN $15::jsonb ELSE widget_form_fields END,
           widget_appearance = CASE WHEN $16::boolean THEN $17::jsonb ELSE widget_appearance END,
           widget_template = CASE WHEN $18::boolean THEN $19 ELSE widget_template END
       WHERE id = $1 AND tenant_id = $2
       RETURNING id, tenant_id, name, slug, description, status, public_api_key, allowed_origins, public_widget_enabled,
                 widget_qualifying_question, widget_booking_link_url, widget_thank_you_message,
                 widget_form_fields, widget_appearance, widget_template, updated_at`,
      [
        projectId,
        req.tenantId,
        body.name ?? null,
        body.description ?? null,
        body.status ?? null,
        body.publicWidgetEnabled ?? null,
        body.allowedOrigins ?? null,
        hasWidgetQualifyingQuestion,
        body.widgetQualifyingQuestion ?? null,
        hasWidgetBookingLinkUrl,
        body.widgetBookingLinkUrl ?? null,
        hasWidgetThankYouMessage,
        body.widgetThankYouMessage ?? null,
        hasWidgetFormFields,
        body.widgetFormFields === undefined || body.widgetFormFields === null ? null : JSON.stringify(body.widgetFormFields),
        hasWidgetAppearance,
        body.widgetAppearance === undefined || body.widgetAppearance === null ? null : JSON.stringify(body.widgetAppearance),
        hasWidgetTemplate,
        body.widgetTemplate ?? null,
      ],
    );
    if (result.rowCount === 0) throw Errors.notFound("Project not found");

    // Use a distinct audit action when this request touched the public
    // widget's exposure surface, so audit-log readers can tell "a project
    // was renamed" apart from "this project's public lead-capture surface
    // (which origins/keys can submit leads) changed" at a glance.
    const touchesWidgetSettings =
      body.publicWidgetEnabled !== undefined ||
      body.allowedOrigins !== undefined ||
      hasWidgetFormFields ||
      hasWidgetAppearance ||
      hasWidgetTemplate ||
      hasWidgetQualifyingQuestion ||
      hasWidgetBookingLinkUrl ||
      hasWidgetThankYouMessage;
    const action = touchesWidgetSettings ? "project.widget_settings_updated" : "project.updated";

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, $3, 'project', $4, $5::jsonb)`,
      [req.tenantId, req.userId, action, projectId, JSON.stringify(body)],
    );

    res.json({ project: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

const testSubmitSchema = z.object({
  values: z.record(z.string(), z.unknown()).default({}),
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/widget/test-submit
 *
 * Website Lead Capture Studio Step 3 ("Preview and test"): lets the signed-in
 * tenant member who is configuring the form submit a REAL test lead through
 * the exact same ingestLead() path real public submissions use (so the
 * preview is honest, not a UI-only simulation), while marking it
 * `is_test = true` so it never counts toward conversion/new-lead analytics
 * (see widget/analytics below) and is clearly labelled wherever it's shown
 * in the CRM. Authenticated (not the public endpoint), so it bypasses the
 * origin allowlist deliberately -- this is the business owner testing their
 * own form from inside their own dashboard session, not a public visitor.
 */
projectsRouter.post("/:projectId/widget/test-submit", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse(req.params.projectId);
    const body = testSubmitSchema.parse(req.body);

    const projectResult = await req.tenantDb!.query(
      "SELECT id, tenant_id, widget_form_fields, widget_qualifying_question FROM projects WHERE id = $1 AND tenant_id = $2",
      [projectId, req.tenantId],
    );
    if (projectResult.rowCount === 0) throw Errors.notFound("Project not found");
    const project = projectResult.rows[0];

    const fields = project.widget_form_fields ?? legacyFieldsFor(project.widget_qualifying_question);
    const mapped = mapSubmittedValues(fields, body.values);

    if (!mapped.name && !mapped.email) {
      throw Errors.badRequest("Provide at least a name or email value to test with");
    }

    // ingestLead() runs its own queries against a real pg PoolClient (not
    // req.tenantDb, the tenant-scoped query helper) -- acquire one from the
    // pool and set app.current_tenant_id on it ourselves, exactly like
    // publicLeads.ts does for public submissions.
    const { pool } = await import("../db/pool.js");
    const pgClient = await pool.connect();
    try {
      await pgClient.query("SELECT set_config('app.current_tenant_id', $1, true)", [req.tenantId]);
      const lead = await ingestLead({
        client: pgClient,
        tenantId: req.tenantId as string,
        projectId,
        input: { ...mapped, customFields: mapped.customFields },
        source: "public_widget",
        origin: "studio-test-submit",
      });
      await pgClient.query("UPDATE leads SET is_test = true WHERE id = $1", [lead.id]);
      res.status(201).json({ lead: { id: lead.id, createdAt: lead.createdAt, isTest: true } });
    } finally {
      pgClient.release();
    }
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/widget/analytics
 *
 * Real metrics only (spec section 5): views come from `widget_events`
 * (732_create_widget_events.sql, populated by the public config-fetch
 * endpoint -- see publicLeads.ts), submissions/new-leads come from the
 * existing `leads` table filtered to this project's public-widget
 * submissions, excluding test submissions. If `widget_events` has no rows
 * for this project yet, views are honestly reported as "not tracked"
 * (`viewsTracked: false`) rather than a fabricated 0.
 */
projectsRouter.get("/:projectId/widget/analytics", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse(req.params.projectId);
    const project = await req.tenantDb!.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
      projectId,
      req.tenantId,
    ]);
    if (project.rowCount === 0) throw Errors.notFound("Project not found");

    const [viewsResult, leadsResult] = await Promise.all([
      req.tenantDb!.query(
        `SELECT COUNT(*)::int AS views FROM widget_events
         WHERE tenant_id = $1 AND project_id = $2 AND event_type = 'view'`,
        [req.tenantId, projectId],
      ),
      req.tenantDb!.query(
        `SELECT
           COUNT(*) FILTER (WHERE is_test = false)::int AS real_submissions,
           COUNT(*) FILTER (WHERE is_test = true)::int AS test_submissions
         FROM leads
         WHERE tenant_id = $1 AND project_id = $2 AND source = 'public_widget'`,
        [req.tenantId, projectId],
      ),
    ]);

    const viewsTracked = Number(viewsResult.rows[0]?.views ?? 0) > 0;
    const views = viewsTracked ? Number(viewsResult.rows[0].views) : 0;
    const submissions = Number(leadsResult.rows[0]?.real_submissions ?? 0);
    const testSubmissions = Number(leadsResult.rows[0]?.test_submissions ?? 0);
    const conversionRate = viewsTracked && views > 0 ? submissions / views : null;

    // Step 4's "honest install status" (spec section 3): three real,
    // evidence-based states, never a fabricated "Installed".
    //   - not_installed: this project's public config endpoint has never
    //     been fetched from an allowlisted origin (see widget_events
    //     'view' rows, written by publicLeads.ts's GET /config handler).
    //   - detected: at least one such real fetch happened, but no real
    //     (non-test) lead has ever actually been submitted through it yet.
    //   - verified: at least one real visitor completed the form -- the
    //     strongest evidence this environment can produce honestly.
    const installationStatus: "not_installed" | "detected" | "verified" = !viewsTracked
      ? "not_installed"
      : submissions > 0
        ? "verified"
        : "detected";

    res.json({
      analytics: {
        viewsTracked,
        views,
        submissions,
        testSubmissions,
        conversionRate,
        installationStatus,
      },
    });
  } catch (err) {
    next(err);
  }
});
