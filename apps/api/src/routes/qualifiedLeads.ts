/**
 * Stage 5 "Qualified Lead Queue" API surface — the route layer on top of
 * apps/api/src/lib/leadQualification.ts's evaluateLeadQualification. See
 * that file's header for the full 3-requirement qualification definition
 * this route evaluates/exposes; this file only handles HTTP concerns
 * (auth, tenant scoping, input validation) and never duplicates the
 * qualification logic itself.
 */
import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { evaluateLeadQualification } from "../lib/leadQualification.js";
import { computeAndPersistExplainableScores } from "../lib/explainableScoring.js";
import { logger } from "../lib/logger.js";

export const qualifiedLeadsRouter = Router({ mergeParams: true });
qualifiedLeadsRouter.use(requireAuth, requireTenantMembership);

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

const evaluateSchema = z.object({
  organizationId: z.string().uuid(),
  icpProfileId: z.string().uuid().optional(),
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/qualified-leads/evaluate
 *
 * Runs (or re-runs) the qualification check for one discovered organization.
 * Idempotent — see leadQualification.ts's upsert. Returns 404 if the
 * organization doesn't belong to this tenant/project (requireTenantMembership
 * + the organization_id/tenant_id/project_id WHERE clause inside
 * evaluateLeadQualification jointly enforce this — no cross-tenant read is
 * possible even if a caller guesses another tenant's organization id).
 */
qualifiedLeadsRouter.post("/evaluate", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = evaluateSchema.parse(req.body ?? {});

    const result = await evaluateLeadQualification(
      req.tenantDb!,
      req.tenantId!,
      projectId,
      body.organizationId,
      body.icpProfileId ?? null,
    );

    // Phase 2 (four-dimensional explainable scoring) — additive, computed
    // alongside the existing binary qualification gate. This NEVER feeds
    // back into `result`/qualified_leads.status: evaluateLeadQualification's
    // strict 3-requirement AND gate above is the sole, unchanged source of
    // truth for qualified/disqualified. A failure here (e.g. no ICP profile
    // configured yet) must not break the qualification response the rest of
    // the product already depends on.
    let explainableScores: Awaited<ReturnType<typeof computeAndPersistExplainableScores>> | null = null;
    try {
      explainableScores = await computeAndPersistExplainableScores(
        req.tenantDb!,
        req.tenantId!,
        projectId,
        body.organizationId,
        body.icpProfileId ?? null,
      );
    } catch (scoringErr) {
      logger.warn({ err: scoringErr, organizationId: body.organizationId }, "explainable scoring failed — qualification result is unaffected");
    }

    res.status(200).json({ qualification: result, explainableScores });
  } catch (err) {
    if (err instanceof Error && err.message.includes("not found for this tenant/project")) {
      return next(Errors.notFound("Discovered organization not found"));
    }
    next(err);
  }
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/qualified-leads
 *
 * Lists persisted qualification outcomes for this project (the Qualified
 * Lead Queue's data source), optionally filtered to status=qualified.
 * Reads straight from qualified_leads — RLS (qualified_leads_isolation,
 * 718_create_qualified_leads.sql) also enforces tenant scoping at the DB
 * layer, same defense-in-depth every other tenant-scoped table in this
 * codebase relies on.
 */
const listQuerySchema = z.object({
  status: z.enum(["pending", "qualified", "disqualified", "promoted"]).optional(),
});

qualifiedLeadsRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const query = listQuerySchema.parse(req.query ?? {});

    const params: unknown[] = [req.tenantId, projectId];
    // Confirmed live bug (Prospect Intelligence Pipeline sprint smoke test):
    // ql/o both have tenant_id/project_id columns once joined, so the
    // previously-unqualified WHERE clause failed every single request with
    // Postgres error 42702 "column reference is ambiguous" — this endpoint
    // had never actually been exercised against the real joined query before.
    let where = "ql.tenant_id = $1 AND ql.project_id = $2";
    if (query.status) {
      params.push(query.status);
      where += ` AND ql.status = $${params.length}`;
    }

    const result = await req.tenantDb!.query(
      `SELECT ql.*, o.name AS organization_name, o.domain AS organization_domain
       FROM qualified_leads ql
       JOIN discovered_organizations o ON o.id = ql.organization_id
       WHERE ${where}
       ORDER BY ql.evaluated_at DESC
       LIMIT 500`,
      params,
    );

    res.json({ qualifiedLeads: result.rows });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/qualified-leads/:organizationId/detail
 *
 * The Stage 5 "Prospect details" view's data source (spec section 11):
 * company overview + why-it-matches (company_icp_scores) + decision-maker
 * (decision_maker_cache) + contact details (discovered_contacts) +
 * verification evidence (company_verifications, latest + full history) +
 * qualification history (qualified_leads + pipeline_stage_executions).
 * Every section reads from an EXISTING real table — nothing here is
 * computed or fabricated for display.
 */
qualifiedLeadsRouter.get("/:organizationId/detail", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const organizationId = paramId(req, "organizationId");
    await assertProjectInTenant(req, projectId);

    const orgResult = await req.tenantDb!.query(
      `SELECT * FROM discovered_organizations WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
      [organizationId, req.tenantId, projectId],
    );
    if (orgResult.rowCount === 0) throw Errors.notFound("Discovered organization not found");

    const [qualification, icpScores, verifications, decisionMakers, contacts, stages, scoringDimensions] = await Promise.all([
      req.tenantDb!.query(`SELECT * FROM qualified_leads WHERE organization_id = $1 AND tenant_id = $2`, [
        organizationId,
        req.tenantId,
      ]),
      req.tenantDb!.query(
        `SELECT cis.*, icp.name AS icp_profile_name FROM company_icp_scores cis
         JOIN icp_profiles icp ON icp.id = cis.icp_profile_id
         WHERE cis.organization_id = $1 AND cis.tenant_id = $2 ORDER BY cis.score DESC`,
        [organizationId, req.tenantId],
      ),
      req.tenantDb!.query(
        `SELECT * FROM company_verifications WHERE organization_id = $1 AND tenant_id = $2 ORDER BY verified_at DESC`,
        [organizationId, req.tenantId],
      ),
      req.tenantDb!.query(`SELECT * FROM decision_maker_cache WHERE organization_id = $1 AND tenant_id = $2`, [
        organizationId,
        req.tenantId,
      ]),
      req.tenantDb!.query(`SELECT * FROM discovered_contacts WHERE organization_id = $1 AND tenant_id = $2 ORDER BY created_at ASC`, [
        organizationId,
        req.tenantId,
      ]),
      req.tenantDb!.query(
        `SELECT * FROM pipeline_stage_executions WHERE organization_id = $1 AND tenant_id = $2 ORDER BY completed_at DESC LIMIT 50`,
        [organizationId, req.tenantId],
      ),
      // Phase 2 four-dimensional explainable scoring — surfaced in this
      // EXISTING detail endpoint (Lead Intelligence / Qualified Leads
      // detail view's real data source) rather than a new screen. Null when
      // scoring has never run for this organization (e.g. /evaluate was
      // never called) — never fabricated here.
      req.tenantDb!.query(`SELECT * FROM lead_scoring_dimensions WHERE organization_id = $1 AND tenant_id = $2`, [
        organizationId,
        req.tenantId,
      ]),
    ]);

    res.json({
      organization: orgResult.rows[0],
      qualification: qualification.rows[0] ?? null,
      icpScores: icpScores.rows,
      verifications: verifications.rows,
      latestVerification: verifications.rows[0] ?? null,
      decisionMakers: decisionMakers.rows[0] ?? null,
      contacts: contacts.rows,
      stageHistory: stages.rows,
      explainableScores: scoringDimensions.rows[0] ?? null,
    });
  } catch (err) {
    next(err);
  }
});
