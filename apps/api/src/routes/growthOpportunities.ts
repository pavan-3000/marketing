import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { runOptional } from "../lib/pgOptional.js";
import {
  fromContentGaps,
  fromConversionOpportunities,
  fromMarketResearch,
  type GrowthOpportunityDraft,
} from "../lib/growthOpportunityGenerator.js";
import type { GrowthPlanIcpSuggestion } from "../lib/growthAnalyzer.js";
import type { SiteAuditIssue } from "../lib/siteAudit.js";

/**
 * Growth Opportunities (spec section 7). Mounted project-scoped:
 *   /api/v1/tenants/:tenantId/projects/:projectId/growth-opportunities
 *
 * POST /generate maps already-computed real data (growth_analyses'
 * content_gaps/conversion_opportunities, market_research_findings) into
 * persisted opportunity records, upserting on a stable dedupe key so
 * re-running never creates duplicates for the same real finding.
 */
export const growthOpportunitiesRouter = Router({ mergeParams: true });
growthOpportunitiesRouter.use(requireAuth, requireTenantMembership);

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

interface GrowthOpportunityRow {
  id: string;
  dedupe_key: string;
  title: string;
  description: string;
  category: string;
  evidence: string;
  source_references: Array<{ type: string; label: string; url?: string | null }>;
  confidence: string | null;
  estimated_impact: string | null;
  effort: string | null;
  priority: string;
  recommended_action: string;
  status: string;
  created_at: string;
  updated_at: string;
}

/** GET / — every opportunity for this project, optionally filtered by status. */
growthOpportunitiesRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const statusFilter = typeof req.query.status === "string" ? req.query.status : null;

    const result = await runOptional<GrowthOpportunityRow>(
      req.tenantDb!,
      statusFilter
        ? `SELECT * FROM growth_opportunities WHERE tenant_id = $1 AND project_id = $2 AND status = $3 ORDER BY priority DESC, created_at DESC`
        : `SELECT * FROM growth_opportunities WHERE tenant_id = $1 AND project_id = $2 ORDER BY priority DESC, created_at DESC`,
      statusFilter ? [req.tenantId, projectId, statusFilter] : [req.tenantId, projectId],
      "growth_opportunities",
    );

    res.json({ opportunities: result.degraded ? [] : result.rows });
  } catch (err) {
    next(err);
  }
});

/** POST /generate — (re)computes opportunities from already-persisted real data and upserts, never duplicating. */
growthOpportunitiesRouter.post("/generate", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const tenantDb = req.tenantDb!;

    const analysisResult = await tenantDb.query<{
      content_gaps: Array<{ competitorName: string; gapKeywords: string[] }>;
      conversion_opportunities: SiteAuditIssue[];
      recommended_icp: GrowthPlanIcpSuggestion;
    }>(
      `SELECT content_gaps, conversion_opportunities, recommended_icp FROM growth_analyses
       WHERE tenant_id = $1 AND project_id = $2 AND status != 'failed'
       ORDER BY created_at DESC LIMIT 1`,
      [req.tenantId, projectId],
    );
    const latest = analysisResult.rows[0] ?? null;

    const findingsResult = await runOptional<{
      research_type: string;
      query: string;
      title: string | null;
      summary: string;
      source_url: string | null;
    }>(
      tenantDb,
      `SELECT research_type, query, title, summary, source_url FROM market_research_findings
       WHERE tenant_id = $1 AND project_id = $2`,
      [req.tenantId, projectId],
      "market_research_findings",
    );

    const drafts: GrowthOpportunityDraft[] = [
      ...(latest ? fromContentGaps(latest.content_gaps ?? []) : []),
      ...(latest ? fromConversionOpportunities(latest.conversion_opportunities ?? []) : []),
      ...fromMarketResearch(
        (findingsResult.degraded ? [] : findingsResult.rows).map((r) => ({
          researchType: r.research_type,
          query: r.query,
          title: r.title,
          summary: r.summary,
          sourceUrl: r.source_url,
        })),
      ),
    ];

    if (drafts.length === 0) {
      return res.status(200).json({
        opportunitiesUpserted: 0,
        message:
          "No real content gaps, conversion issues or market research findings exist yet for this project — run a website analysis, track/analyze a competitor, or run market research first.",
      });
    }

    let upserted = 0;
    for (const d of drafts) {
      await tenantDb.query(
        `INSERT INTO growth_opportunities
           (tenant_id, project_id, dedupe_key, title, description, category, evidence, source_references,
            confidence, estimated_impact, effort, priority, recommended_action)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13)
         ON CONFLICT (project_id, dedupe_key)
         DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description, evidence = EXCLUDED.evidence,
                       source_references = EXCLUDED.source_references, confidence = EXCLUDED.confidence,
                       estimated_impact = EXCLUDED.estimated_impact, effort = EXCLUDED.effort,
                       priority = EXCLUDED.priority, recommended_action = EXCLUDED.recommended_action,
                       updated_at = now()`,
        [
          req.tenantId,
          projectId,
          d.dedupeKey,
          d.title,
          d.description,
          d.category,
          d.evidence,
          JSON.stringify(d.sourceReferences),
          d.confidence,
          d.estimatedImpact,
          d.effort,
          d.priority,
          d.recommendedAction,
        ],
      );
      upserted++;
    }

    await tenantDb.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'growth_opportunities.generate', 'project', $3, $4::jsonb)`,
      [req.tenantId, req.userId, projectId, JSON.stringify({ opportunitiesUpserted: upserted })],
    );

    res.status(200).json({ opportunitiesUpserted: upserted });
  } catch (err) {
    next(err);
  }
});

const statusUpdateSchema = z.object({
  status: z.enum(["pending", "accepted", "dismissed", "completed"]),
});

/** PATCH /:id — accept/dismiss/complete. Never auto-transitions; always an explicit human action. */
growthOpportunitiesRouter.patch("/:id", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const id = paramId(req, "id");
    const body = statusUpdateSchema.parse(req.body);

    const result = await req.tenantDb!.query(
      `UPDATE growth_opportunities
       SET status = $1, status_updated_at = now(), status_updated_by = $2
       WHERE id = $3 AND tenant_id = $4 AND project_id = $5
       RETURNING *`,
      [body.status, req.userId, id, req.tenantId, projectId],
    );
    if (result.rowCount === 0) throw Errors.notFound("Growth opportunity not found");

    res.json({ opportunity: result.rows[0] });
  } catch (err) {
    next(err);
  }
});
