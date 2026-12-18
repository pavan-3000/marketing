import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { runOptional } from "../lib/pgOptional.js";
import { getCompetitorSearchProviders, getAllCompetitorSearchProviderStatuses } from "../lib/searchProviderManager.js";
import { buildResearchQueries, runMarketResearch, type MarketResearchRunResult } from "../lib/marketResearchEngine.js";
import type { GrowthPlanIcpSuggestion } from "../lib/growthAnalyzer.js";

/**
 * Market Research Engine endpoints (spec section 3). Mounted project-scoped:
 *   /api/v1/tenants/:tenantId/projects/:projectId/market-research
 *
 * Reuses the real, already-extracted ICP signal from this project's latest
 * growth_analyses row (never a new, parallel extraction) and the existing
 * searchProviderManager (never a new provider integration). No background
 * job/queue is introduced here — like growth-analyses/analyze and
 * competitors' discovery endpoints, this runs synchronously with a bounded,
 * fixed-size query list, the same convention already used elsewhere in this
 * module.
 */
export const marketResearchRouter = Router({ mergeParams: true });
marketResearchRouter.use(requireAuth, requireTenantMembership);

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

/** GET /market-research — every persisted finding, most recent first, plus real provider status so the UI can honestly show "not configured" rather than guessing why the list is empty. */
marketResearchRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const findingsResult = await runOptional<{
      id: string;
      research_type: string;
      query: string;
      title: string | null;
      summary: string;
      source: string;
      source_url: string | null;
      confidence: string | null;
      created_at: string;
      updated_at: string;
    }>(
      req.tenantDb!,
      `SELECT id, research_type, query, title, summary, source, source_url, confidence, created_at, updated_at
       FROM market_research_findings
       WHERE tenant_id = $1 AND project_id = $2
       ORDER BY created_at DESC`,
      [req.tenantId, projectId],
      "market_research_findings",
    );

    res.json({
      findings: findingsResult.degraded ? [] : findingsResult.rows,
      providerStatuses: getAllCompetitorSearchProviderStatuses(),
    });
  } catch (err) {
    next(err);
  }
});

/** POST /market-research/run — runs the bounded ICP-derived query set through the real configured search provider(s) and upserts findings. */
marketResearchRouter.post("/run", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const tenantDb = req.tenantDb!;

    const analysisResult = await tenantDb.query<{ domain: string; recommended_icp: GrowthPlanIcpSuggestion }>(
      `SELECT domain, recommended_icp FROM growth_analyses
       WHERE tenant_id = $1 AND project_id = $2 AND status != 'failed'
       ORDER BY created_at DESC LIMIT 1`,
      [req.tenantId, projectId],
    );
    const latestAnalysis = analysisResult.rows[0] ?? null;
    const queries = buildResearchQueries(latestAnalysis?.recommended_icp ?? null);
    if (queries.length === 0) {
      throw Errors.badRequest(
        "Run a website analysis first — market research needs at least one real detected industry to build its research queries from.",
      );
    }

    const manager = getCompetitorSearchProviders();
    const run: MarketResearchRunResult = await runMarketResearch(manager, queries);

    let upserted = 0;
    for (const f of run.findings) {
      const result = await tenantDb.query(
        `INSERT INTO market_research_findings
           (tenant_id, project_id, research_type, query, title, summary, source, source_url, confidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (project_id, research_type, query, COALESCE(source_url, ''))
         DO UPDATE SET title = EXCLUDED.title, summary = EXCLUDED.summary, source = EXCLUDED.source,
                       confidence = EXCLUDED.confidence, updated_at = now()
         RETURNING id`,
        [req.tenantId, projectId, f.researchType, f.query, f.title, f.summary, f.source, f.sourceUrl, f.confidence],
      );
      if (result.rowCount && result.rowCount > 0) upserted++;
    }

    await tenantDb.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'market_research.run', 'project', $3, $4::jsonb)`,
      [
        req.tenantId,
        req.userId,
        projectId,
        JSON.stringify({ queriesRun: queries.length, findingsUpserted: upserted }),
      ],
    );

    res.status(200).json({
      domain: latestAnalysis?.domain ?? null,
      queriesRun: queries.map((q) => ({ researchType: q.researchType, query: q.query })),
      findingsUpserted: upserted,
      queryAttempts: run.queryAttempts,
    });
  } catch (err) {
    next(err);
  }
});
