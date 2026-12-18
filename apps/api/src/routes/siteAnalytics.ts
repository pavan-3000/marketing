import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { requireRole, ADMIN_ROLES } from "../middleware/rbac.js";
import { Errors } from "../lib/httpError.js";
import { computeSiteAnalytics } from "../lib/siteAnalytics.js";
import { computeInstallationStatus } from "../lib/siteInstallationStatus.js";
import { computeWebsiteVisitorIntelligence } from "../lib/websiteVisitorIntelligence.js";
import { computeTestConnectionResult } from "../lib/testWebsiteConnection.js";

/**
 * Mounted at /api/v1/tenants/:tenantId/projects/:projectId/site-analytics
 * (app.ts is off-limits this round — see this feature's handback for the
 * exact mount line, same convention as growthAnalyticsRouter).
 *
 * Milestone 2 (P1): real website-traffic numbers — unique visitors,
 * sessions, pageviews, a bounce-rate-style ratio, top referrers, top
 * landing pages — composed from the new site_visitors/site_sessions/
 * site_pageviews tables (see apps/api/src/lib/siteAnalytics.ts for the real
 * SQL behind every number, including the bot-exclusion logic). A separate,
 * new route from growthAnalytics.ts (kept untouched/out of scope this
 * round) — see this feature's handback for how the two relate.
 */
export const siteAnalyticsRouter = Router({ mergeParams: true });
siteAnalyticsRouter.use(requireAuth, requireTenantMembership);

async function loadProjectOr404(tenantDb: import("pg").PoolClient, tenantId: string, projectId: string) {
  const project = await tenantDb.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
    projectId,
    tenantId,
  ]);
  if (project.rowCount === 0) throw Errors.notFound("Project not found");
}

/** GET /site-analytics?sinceDays=30 */
siteAnalyticsRouter.get("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const sinceDaysRaw = typeof req.query.sinceDays === "string" ? req.query.sinceDays : undefined;
    const sinceDays = sinceDaysRaw ? z.coerce.number().int().min(1).max(3650).parse(sinceDaysRaw) : undefined;

    const analytics = await computeSiteAnalytics(req.tenantDb!, req.tenantId!, projectId, { sinceDays });
    res.json({ siteAnalytics: analytics });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /site-analytics/installation-status?thresholdHours=24
 *
 * Real installation-verification for the analytics tracking snippet — see
 * apps/api/src/lib/siteInstallationStatus.ts for the honesty rule this
 * exists to satisfy ("has a real event ever actually arrived", never a
 * guessed/assumed boolean). A separate, small, additive endpoint on this
 * same already-mounted router — kept out of lib/siteAnalytics.ts /
 * computeSiteAnalytics on purpose, to avoid colliding with a concurrent
 * change to that file.
 */
siteAnalyticsRouter.get("/installation-status", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const thresholdHoursRaw = typeof req.query.thresholdHours === "string" ? req.query.thresholdHours : undefined;
    const thresholdHours = thresholdHoursRaw
      ? z.coerce.number().int().min(1).max(24 * 30).parse(thresholdHoursRaw)
      : undefined;

    const status = await computeInstallationStatus(req.tenantDb!, req.tenantId!, projectId, { thresholdHours });
    res.json({ installationStatus: status });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /site-analytics/intelligence?sinceDays=30
 *
 * Website Visitor Intelligence: high-exit pages, high-engagement pages,
 * lead-producing traffic sources, a real conversion bottleneck funnel, and a
 * small set of deterministic, rule-based "recommend website improvements"
 * suggestions — see apps/api/src/lib/websiteVisitorIntelligence.ts for the
 * real SQL and the honesty conventions behind every number here. A separate
 * endpoint from the plain traffic aggregates above (GET /), kept out of
 * lib/siteAnalytics.ts on purpose to avoid colliding with any concurrent
 * change to that file.
 */
siteAnalyticsRouter.get("/intelligence", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const sinceDaysRaw = typeof req.query.sinceDays === "string" ? req.query.sinceDays : undefined;
    const sinceDays = sinceDaysRaw ? z.coerce.number().int().min(1).max(3650).parse(sinceDaysRaw) : undefined;

    const intelligence = await computeWebsiteVisitorIntelligence(req.tenantDb!, req.tenantId!, projectId, {
      sinceDays,
    });
    res.json({ visitorIntelligence: intelligence });
  } catch (err) {
    next(err);
  }
});

const trackingConfigDefaults = { trackingEnabled: true, respectDnt: true };

/**
 * GET /site-analytics/tracking-config
 *
 * Per-project SERVER-SIDE tracking config (see
 * packages/db/migrations/655_create_website_tracking_configs.sql) — NOT the
 * same as the unrelated consent_records table (outbound-email compliance).
 * A project with no row yet reports the honest defaults
 * (trackingEnabled: true, respectDnt: true — matching the column DEFAULTs
 * apps/api/src/routes/publicAnalytics.ts also falls back to), with
 * `configured: false` so the UI can tell "using the default" apart from
 * "explicitly set to true".
 */
siteAnalyticsRouter.get("/tracking-config", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const result = await req.tenantDb!.query<{ tracking_enabled: boolean; respect_dnt: boolean }>(
      `SELECT tracking_enabled, respect_dnt FROM website_tracking_configs WHERE tenant_id = $1 AND project_id = $2`,
      [req.tenantId, projectId],
    );
    const row = result.rows[0];
    res.json({
      trackingConfig: row
        ? { trackingEnabled: row.tracking_enabled, respectDnt: row.respect_dnt, configured: true }
        : { ...trackingConfigDefaults, configured: false },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /site-analytics/test-connection
 *
 * Real "Test Website Connection" diagnostics (checks A-E: website
 * reachable, tracking script installed on the customer's page, tracking
 * script endpoint itself reachable, project key/widget configuration, and
 * whether a real visitor event has ever arrived) — see
 * apps/api/src/lib/testWebsiteConnection.ts for the full honesty contract.
 * A read-only diagnostic action: it never writes to site_sessions/
 * site_pageviews/site_events, so running it can never fabricate a
 * "visitor event" of its own. POST (not GET) because it performs real
 * outbound HTTP requests on each call, not a cached read.
 */
siteAnalyticsRouter.post("/test-connection", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const requestOrigin = `${req.protocol}://${req.get("host")}`;
    const result = await computeTestConnectionResult(req.tenantDb!, req.tenantId!, projectId, { requestOrigin });
    res.json({ testConnection: result });
  } catch (err) {
    next(err);
  }
});

const putTrackingConfigSchema = z.object({
  trackingEnabled: z.boolean().optional(),
  respectDnt: z.boolean().optional(),
});

/**
 * PATCH /site-analytics/tracking-config
 *
 * Owner/admin only, same posture (and same HTTP verb convention) as
 * PATCH /projects/:projectId's publicWidgetEnabled/allowedOrigins — this
 * controls another tenant-wide public-surface behavior. Upserts the
 * project's row; any field omitted from the body keeps its current (or
 * default) value rather than being reset.
 */
siteAnalyticsRouter.patch("/tracking-config", requireRole(...ADMIN_ROLES), async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const body = putTrackingConfigSchema.parse(req.body);
    const trackingEnabled = body.trackingEnabled ?? trackingConfigDefaults.trackingEnabled;
    const respectDnt = body.respectDnt ?? trackingConfigDefaults.respectDnt;

    const result = await req.tenantDb!.query<{ tracking_enabled: boolean; respect_dnt: boolean }>(
      `INSERT INTO website_tracking_configs (tenant_id, project_id, tracking_enabled, respect_dnt)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, project_id) DO UPDATE SET
         tracking_enabled = CASE WHEN $5::boolean THEN $3 ELSE website_tracking_configs.tracking_enabled END,
         respect_dnt = CASE WHEN $6::boolean THEN $4 ELSE website_tracking_configs.respect_dnt END,
         updated_at = now()
       RETURNING tracking_enabled, respect_dnt`,
      [
        req.tenantId,
        projectId,
        trackingEnabled,
        respectDnt,
        Object.prototype.hasOwnProperty.call(body, "trackingEnabled"),
        Object.prototype.hasOwnProperty.call(body, "respectDnt"),
      ],
    );

    const row = result.rows[0];
    res.json({ trackingConfig: { trackingEnabled: row.tracking_enabled, respectDnt: row.respect_dnt, configured: true } });
  } catch (err) {
    next(err);
  }
});
