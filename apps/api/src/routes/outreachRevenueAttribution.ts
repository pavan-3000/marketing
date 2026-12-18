import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { computeOutreachRevenueAttribution } from "../lib/outreachRevenueAttribution.js";

/**
 * Mounted at /api/v1/tenants/:tenantId/projects/:projectId/outreach-revenue-attribution
 *
 * Stage 7 Phase 3 ("Conversion") section C — real prospects -> replies ->
 * meetings -> opportunities -> won revenue rollup for outreach specifically.
 * See apps/api/src/lib/outreachRevenueAttribution.ts for exactly which
 * existing tables this composes and the honest include/exclude rule for
 * revenue attribution.
 */
export const outreachRevenueAttributionRouter = Router({ mergeParams: true });
outreachRevenueAttributionRouter.use(requireAuth, requireTenantMembership);

async function loadProjectOr404(tenantDb: import("pg").PoolClient, tenantId: string, projectId: string) {
  const project = await tenantDb.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
    projectId,
    tenantId,
  ]);
  if (project.rowCount === 0) throw Errors.notFound("Project not found");
}

/** GET /api/v1/tenants/:tenantId/projects/:projectId/outreach-revenue-attribution */
outreachRevenueAttributionRouter.get("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const outreachRevenueAttribution = await computeOutreachRevenueAttribution(req.tenantDb!, req.tenantId!, projectId);
    res.json({ outreachRevenueAttribution });
  } catch (err) {
    next(err);
  }
});
