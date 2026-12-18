import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { generateOutreachStrategy } from "../lib/outreachStrategist.js";

/**
 * Stage 7 Phase 2a — AI Outreach Strategist read surface. Read-only: this
 * route NEVER enrolls, sends, or drafts anything on its own; it only
 * returns lib/outreachStrategist.ts's real, evidence-cited recommendations
 * (or its real-data deterministic ranking) for a human to act on — e.g. by
 * enrolling a recommended prospect into a sequence through the EXISTING
 * sequences.ts flow, which still requires the existing human approval gate
 * before anything is ever sent.
 */
export const outreachStrategyRouter = Router({ mergeParams: true });
outreachStrategyRouter.use(requireAuth, requireTenantMembership);

async function assertProjectInTenant(req: import("express").Request, projectId: string) {
  const r = await req.tenantDb!.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [projectId, req.tenantId]);
  if (r.rowCount === 0) throw Errors.notFound("Project not found");
}

/** GET /api/v1/tenants/:tenantId/projects/:projectId/outreach-strategy */
outreachStrategyRouter.get("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await assertProjectInTenant(req, projectId);

    const result = await generateOutreachStrategy(req.tenantDb!, req.tenantId!, projectId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});
