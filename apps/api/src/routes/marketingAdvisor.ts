import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { getMarketingAdvisorResponse } from "../lib/marketingAdvisor.js";

/**
 * AI Marketing Advisor (spec section 8). Mounted project-scoped:
 *   /api/v1/tenants/:tenantId/projects/:projectId/marketing-advisor
 *
 * Single read-only GET — no new extraction logic, purely an aggregation +
 * optional LLM-polish layer over apps/api/src/lib/marketingAdvisor.ts.
 */
export const marketingAdvisorRouter = Router({ mergeParams: true });
marketingAdvisorRouter.use(requireAuth, requireTenantMembership);

function paramId(req: Request, name: string): string {
  return z.string().uuid().parse((req.params as Record<string, string>)[name]);
}

async function assertProjectInTenant(req: Request, projectId: string) {
  const r = await req.tenantDb!.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
    projectId,
    req.tenantId,
  ]);
  if (r.rowCount === 0) throw Errors.notFound("Project not found");
}

marketingAdvisorRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const response = await getMarketingAdvisorResponse(req.tenantDb!, req.tenantId as string, projectId);
    res.json(response);
  } catch (err) {
    next(err);
  }
});
