import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { routeQuestion } from "../lib/growthAssistant.js";

/**
 * growthAssistantRouter: mounted at
 * /api/v1/tenants/:tenantId/projects/:projectId/growth-assistant
 *
 * The "AI Growth Assistant" unified workspace's intelligent-routing
 * endpoint. This does NOT replace marketingIntelligenceRouter (still used
 * directly for its reports/next-best-actions/qa-log endpoints, all reused
 * as-is) or agentPlatformRouter (still used directly to list/run/inspect
 * the 14 agents). It adds exactly one new real capability: routing a
 * free-text question to whichever of those two already-working services can
 * actually answer it, and logging the result to the SAME existing
 * marketing_qa_log table marketingIntelligence.ts's /ask already writes to
 * (no new table) — with the provenance folded into matched_intent as
 * "agent:<key>" when an LLM agent answered, so every existing qa-log reader
 * keeps working unchanged.
 */
export const growthAssistantRouter = Router({ mergeParams: true });
growthAssistantRouter.use(requireAuth, requireTenantMembership);

function getProjectId(req: import("express").Request): string {
  return z.string().uuid().parse((req.params as Record<string, string>).projectId);
}

async function loadProjectOr404(tenantDb: import("pg").PoolClient, tenantId: string, projectId: string) {
  const project = await tenantDb.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
    projectId,
    tenantId,
  ]);
  if (project.rowCount === 0) throw Errors.notFound("Project not found");
}

const askSchema = z.object({
  question: z.string().trim().min(1).max(2000),
});

/** POST /api/v1/tenants/:tenantId/projects/:projectId/growth-assistant/ask */
growthAssistantRouter.post("/ask", async (req, res, next) => {
  try {
    const projectId = getProjectId(req);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);
    const body = askSchema.parse(req.body);

    const result = await routeQuestion(req.tenantDb!, req.tenantId!, projectId, body.question);

    const loggedIntent = result.matchedIntent ?? (result.agentKey ? `agent:${result.agentKey}` : null);
    await req.tenantDb!.query(
      `INSERT INTO marketing_qa_log (tenant_id, project_id, user_id, question, matched_intent, answer_summary)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [req.tenantId, projectId, req.userId ?? null, body.question, loggedIntent, result.answer],
    );

    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});
