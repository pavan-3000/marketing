import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { requireRole, GTM_ROLES } from "../middleware/rbac.js";
import { Errors } from "../lib/httpError.js";
import {
  runGrowthAdvisor,
  RECOMMENDATION_COLUMNS,
  getBusinessArea,
  GROWTH_ADVISOR_AREAS,
  GROWTH_ADVISOR_AREA_LABELS,
  GROWTH_ADVISOR_AREA_LINKS,
  GROWTH_ADVISOR_RULE_METADATA,
  type GrowthRecommendationRow,
  type GrowthAdvisorArea,
} from "../lib/growthAdvisor.js";

/**
 * Mounted at /api/v1/tenants/:tenantId/projects/:projectId/growth-advisor
 *
 * AI Growth Advisor: a deterministic recommendation feed (never an LLM
 * call — see apps/api/src/lib/growthAdvisor.ts's header comment) over real
 * data already in this schema (prospecting campaigns' email-verification
 * results, unassigned leads, landing-page conversion tracking, stuck
 * qualified leads, unresolved SEO audit issues). The one consequential
 * action it can take (round-robin auto-assigning unassigned leads) is never
 * performed directly by this router — it only drafts a row in the existing
 * `approvals` table (see prepare-action below), which a human must approve
 * via the existing POST .../approvals/:approvalId/decision endpoint before
 * anything real happens, same human-in-the-loop convention as every other
 * consequential action in this codebase.
 *
 * Mounted in apps/api/src/app.ts at
 *   /api/v1/tenants/:tenantId/projects/:projectId/growth-advisor
 */
export const growthAdvisorRouter = Router({ mergeParams: true });
growthAdvisorRouter.use(requireAuth, requireTenantMembership);

function paramId(req: Request, name: string): string {
  return z.string().uuid().parse((req.params as Record<string, string>)[name]);
}

async function assertProjectInTenant(req: Request, projectId: string): Promise<void> {
  const r = await req.tenantDb!.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
    projectId,
    req.tenantId,
  ]);
  if (r.rowCount === 0) throw Errors.notFound("Project not found");
}

async function loadRecommendationOr404(req: Request, projectId: string, recommendationId: string): Promise<GrowthRecommendationRow> {
  const r = await req.tenantDb!.query<GrowthRecommendationRow>(
    `SELECT ${RECOMMENDATION_COLUMNS} FROM growth_advisor_recommendations
     WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [recommendationId, req.tenantId, projectId],
  );
  if (r.rowCount === 0) throw Errors.notFound("Growth recommendation not found");
  return r.rows[0];
}

const listQuerySchema = z.object({
  status: z.enum(["new", "acknowledged", "dismissed", "actioned", "in_progress", "completed"]).optional(),
  severity: z.enum(["low", "medium", "high"]).optional(),
  area: z.enum(GROWTH_ADVISOR_AREAS as [GrowthAdvisorArea, ...GrowthAdvisorArea[]]).optional(),
  q: z.string().trim().min(1).optional(),
});

function withArea<T extends { rule_key: string }>(row: T): T & { area: GrowthAdvisorArea | null } {
  return { ...row, area: getBusinessArea(row.rule_key) };
}

/** GET /recommendations — list recommendations for this project, newest first, optional ?status=/?severity=/?area=/?q= filters. */
growthAdvisorRouter.get("/recommendations", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const query = listQuerySchema.parse(req.query);

    const result = await req.tenantDb!.query<GrowthRecommendationRow>(
      `SELECT ${RECOMMENDATION_COLUMNS} FROM growth_advisor_recommendations
       WHERE tenant_id = $1 AND project_id = $2
         AND ($3::text IS NULL OR status = $3)
         AND ($4::text IS NULL OR severity = $4)
         AND ($5::text IS NULL OR title ILIKE '%' || $5 || '%' OR description ILIKE '%' || $5 || '%')
       ORDER BY created_at DESC`,
      [req.tenantId, projectId, query.status ?? null, query.severity ?? null, query.q ?? null],
    );
    // area filtering happens in JS (area is derived from rule_key, not a stored column).
    const rows = result.rows.map(withArea).filter((r) => !query.area || r.area === query.area);
    res.json({ recommendations: rows });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /overview — real KPIs + per-business-area breakdown + last evaluation
 * run, all derived from growth_advisor_recommendations/growth_advisor_runs.
 * Placed before any parameterized sub-route so it can never be shadowed.
 */
growthAdvisorRouter.get("/overview", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const [recsResult, lastRunResult] = await Promise.all([
      req.tenantDb!.query<GrowthRecommendationRow>(
        `SELECT ${RECOMMENDATION_COLUMNS} FROM growth_advisor_recommendations
         WHERE tenant_id = $1 AND project_id = $2`,
        [req.tenantId, projectId],
      ),
      req.tenantDb!.query<{
        id: string;
        started_at: string;
        finished_at: string;
        rules_evaluated_count: number;
        rules_succeeded_count: number;
        recommendations_open_count: number;
        failed_rules: { key: string; label: string; area: string; error: string }[];
      }>(
        `SELECT id, started_at, finished_at, rules_evaluated_count, rules_succeeded_count,
                recommendations_open_count, failed_rules
         FROM growth_advisor_runs
         WHERE tenant_id = $1 AND project_id = $2
         ORDER BY started_at DESC
         LIMIT 1`,
        [req.tenantId, projectId],
      ),
    ]);

    const rows = recsResult.rows.map(withArea);
    const open = rows.filter((r) => r.status === "new" || r.status === "acknowledged");
    const lastRun = lastRunResult.rows[0] ?? null;
    const failedAreasThisRun = new Set((lastRun?.failed_rules ?? []).map((f) => f.area));

    const SEVERITY_RANK: Record<string, number> = { high: 3, medium: 2, low: 1 };
    const businessAreas = GROWTH_ADVISOR_AREAS.map((area) => {
      const areaOpen = open.filter((r) => r.area === area);
      const highestSeverity = areaOpen.reduce<string | null>(
        (best, r) => (best === null || SEVERITY_RANK[r.severity] > SEVERITY_RANK[best] ? r.severity : best),
        null,
      );
      return {
        area,
        label: GROWTH_ADVISOR_AREA_LABELS[area],
        link: GROWTH_ADVISOR_AREA_LINKS[area],
        // "Evaluated" means: this area has at least one rule, and the last
        // run (if any) didn't have every one of that area's rules fail.
        evaluated: lastRun !== null && !failedAreasThisRun.has(area),
        openRecommendationCount: areaOpen.length,
        highestSeverity,
      };
    });

    res.json({
      totalRecommendations: rows.length,
      highPriorityOpen: open.filter((r) => r.severity === "high").length,
      inProgress: rows.filter((r) => r.status === "in_progress").length,
      completed: rows.filter((r) => r.status === "completed").length,
      lastRun: lastRun
        ? {
            id: lastRun.id,
            startedAt: lastRun.started_at,
            finishedAt: lastRun.finished_at,
            rulesEvaluated: lastRun.rules_evaluated_count,
            rulesSucceeded: lastRun.rules_succeeded_count,
            rulesFailed: lastRun.failed_rules.length,
            recommendationsOpen: lastRun.recommendations_open_count,
          }
        : null,
      businessAreas,
    });
  } catch (err) {
    next(err);
  }
});

/** GET /runs — evaluation history, most recent first. */
growthAdvisorRouter.get("/runs", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const result = await req.tenantDb!.query<{
      id: string;
      started_at: string;
      finished_at: string;
      rules_evaluated_count: number;
      rules_succeeded_count: number;
      recommendations_open_count: number;
      failed_rules: { key: string; label: string; area: string; error: string }[];
    }>(
      `SELECT id, started_at, finished_at, rules_evaluated_count, rules_succeeded_count,
              recommendations_open_count, failed_rules
       FROM growth_advisor_runs
       WHERE tenant_id = $1 AND project_id = $2
       ORDER BY started_at DESC
       LIMIT 20`,
      [req.tenantId, projectId],
    );
    res.json({
      runs: result.rows.map((r) => ({
        id: r.id,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        rulesEvaluated: r.rules_evaluated_count,
        rulesSucceeded: r.rules_succeeded_count,
        recommendationsOpen: r.recommendations_open_count,
        failedRules: r.failed_rules,
      })),
    });
  } catch (err) {
    next(err);
  }
});

/** GET /rules — the static list of rules this engine evaluates (key/label/area), for the Business Health section's own reference. */
growthAdvisorRouter.get("/rules", async (_req, res) => {
  res.json({
    rules: GROWTH_ADVISOR_RULE_METADATA.map((m) => ({ key: m.key, label: m.label, area: m.area })),
  });
});

/**
 * POST /run — runs every real growth-advisor rule for this tenant/project
 * right now (no cron/background job exists for this yet — a real, on-demand
 * run, same "manual-trigger only, documented honestly" convention as
 * several other analytics endpoints in this codebase) and upserts the
 * results. Restricted to GTM roles, same as every other write in this
 * router, since this both creates data and (for the one actionable rule)
 * surfaces a path toward a real CRM mutation.
 */
growthAdvisorRouter.post("/run", requireRole(...GTM_ROLES), async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const startedAt = new Date();
    const result = await runGrowthAdvisor(req.tenantDb!, req.tenantId as string, projectId);

    const openCountResult = await req.tenantDb!.query<{ count: string }>(
      `SELECT count(*) FROM growth_advisor_recommendations
       WHERE tenant_id = $1 AND project_id = $2 AND status IN ('new', 'acknowledged')`,
      [req.tenantId, projectId],
    );
    const recommendationsOpenCount = Number(openCountResult.rows[0].count);

    const runResult = await req.tenantDb!.query<{
      id: string;
      started_at: string;
      finished_at: string;
      rules_evaluated_count: number;
      rules_succeeded_count: number;
      recommendations_open_count: number;
      failed_rules: unknown;
    }>(
      `INSERT INTO growth_advisor_runs
         (tenant_id, project_id, started_at, finished_at, rules_evaluated_count, rules_succeeded_count,
          recommendations_open_count, failed_rules, created_by)
       VALUES ($1, $2, $3, now(), $4, $5, $6, $7::jsonb, $8)
       RETURNING id, started_at, finished_at, rules_evaluated_count, rules_succeeded_count,
                 recommendations_open_count, failed_rules`,
      [
        req.tenantId,
        projectId,
        startedAt.toISOString(),
        result.rulesEvaluated,
        result.rulesSucceeded,
        recommendationsOpenCount,
        JSON.stringify(result.rulesFailed),
        req.userId,
      ],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'growth_advisor.run', 'project', $3, $4::jsonb)`,
      [
        req.tenantId,
        req.userId,
        projectId,
        JSON.stringify({
          recommendationCount: result.recommendations.length,
          rulesEvaluated: result.rulesEvaluated,
          rulesFailed: result.rulesFailed.length,
        }),
      ],
    );

    const run = runResult.rows[0];
    res.json({
      recommendations: result.recommendations,
      run: {
        id: run.id,
        startedAt: run.started_at,
        finishedAt: run.finished_at,
        rulesEvaluated: run.rules_evaluated_count,
        rulesSucceeded: run.rules_succeeded_count,
        recommendationsOpen: run.recommendations_open_count,
        failedRules: result.rulesFailed,
      },
    });
  } catch (err) {
    next(err);
  }
});

/** POST /recommendations/:id/acknowledge — a human says "seen, I'll deal with this" without dismissing or acting on it yet. */
growthAdvisorRouter.post("/recommendations/:id/acknowledge", requireRole(...GTM_ROLES), async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const recommendationId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    const recommendation = await loadRecommendationOr404(req, projectId, recommendationId);

    if (recommendation.status !== "new") {
      throw Errors.conflict(`Only a "new" recommendation can be acknowledged (this one is "${recommendation.status}").`);
    }

    const result = await req.tenantDb!.query<GrowthRecommendationRow>(
      `UPDATE growth_advisor_recommendations SET status = 'acknowledged'
       WHERE id = $1 AND tenant_id = $2 AND project_id = $3
       RETURNING ${RECOMMENDATION_COLUMNS}`,
      [recommendationId, req.tenantId, projectId],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'growth_advisor.recommendation.acknowledged', 'growth_advisor_recommendation', $3, '{}'::jsonb)`,
      [req.tenantId, req.userId, recommendationId],
    );

    res.json({ recommendation: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/** POST /recommendations/:id/dismiss — a human says "not actionable right now." */
growthAdvisorRouter.post("/recommendations/:id/dismiss", requireRole(...GTM_ROLES), async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const recommendationId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    await loadRecommendationOr404(req, projectId, recommendationId);

    const result = await req.tenantDb!.query<GrowthRecommendationRow>(
      `UPDATE growth_advisor_recommendations SET status = 'dismissed'
       WHERE id = $1 AND tenant_id = $2 AND project_id = $3
       RETURNING ${RECOMMENDATION_COLUMNS}`,
      [recommendationId, req.tenantId, projectId],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'growth_advisor.recommendation.dismissed', 'growth_advisor_recommendation', $3, '{}'::jsonb)`,
      [req.tenantId, req.userId, recommendationId],
    );

    res.json({ recommendation: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /recommendations/:id/prepare-action
 *
 * The ONE approval-gated action this advisor can prepare: for a
 * 'too_many_unassigned_leads' recommendation, drafts a real round-robin
 * auto-assign action (apps/api/src/lib/leadPromotion.ts's
 * autoAssignLeadRoundRobin is reused — not reimplemented — at execution
 * time, by the existing POST .../approvals/:approvalId/decision endpoint,
 * extended to resolve this one new approval subject type the same way it
 * already resolves campaign_id). This endpoint itself never assigns
 * anything — it only creates a `growth_advisor_actions` row (status
 * 'pending_approval') and a paired `approvals` row (status 'pending'),
 * reusing the exact INSERT INTO approvals pattern already used by
 * routes/campaigns.ts / routes/messaging.ts / routes/postizIntegration.ts.
 *
 * The lead id list is re-verified as still-unassigned right now (not
 * blindly trusted from the recommendation's possibly-stale evidence), so
 * the action that eventually executes always reflects live data.
 */
growthAdvisorRouter.post(
  "/recommendations/:id/prepare-action",
  requireRole(...GTM_ROLES),
  async (req, res, next) => {
    try {
      const projectId = paramId(req, "projectId");
      const recommendationId = paramId(req, "id");
      await assertProjectInTenant(req, projectId);
      const recommendation = await loadRecommendationOr404(req, projectId, recommendationId);

      if (recommendation.rule_key !== "too_many_unassigned_leads") {
        throw Errors.badRequest(
          `No approval-gated action is defined for rule "${recommendation.rule_key}". ` +
            `Only "too_many_unassigned_leads" has a prepared action today.`,
        );
      }
      if (recommendation.status === "dismissed") {
        throw Errors.conflict("This recommendation was dismissed — cannot prepare an action for it.");
      }
      if (recommendation.status === "in_progress" || recommendation.status === "completed" || recommendation.status === "actioned") {
        throw Errors.conflict("An action has already been prepared or completed for this recommendation.");
      }

      // Re-verify live, not the recommendation's possibly-stale evidence.
      const freshUnassigned = await req.tenantDb!.query<{ lead_id: string }>(
        `SELECT l.id AS lead_id
         FROM leads l
         WHERE l.tenant_id = $1 AND l.project_id = $2
           AND l.status NOT IN ('rejected', 'archived')
           AND NOT EXISTS (SELECT 1 FROM lead_assignments la WHERE la.lead_id = l.id)
         ORDER BY l.created_at ASC
         LIMIT 50`,
        [req.tenantId, projectId],
      );
      const leadIds = freshUnassigned.rows.map((r) => r.lead_id);
      if (leadIds.length === 0) {
        throw Errors.conflict("No unassigned leads remain — nothing to prepare.");
      }

      const actionResult = await req.tenantDb!.query<{ id: string }>(
        `INSERT INTO growth_advisor_actions (tenant_id, project_id, recommendation_id, action_type, payload, created_by)
         VALUES ($1, $2, $3, 'auto_assign_leads', $4::jsonb, $5)
         RETURNING id, tenant_id, project_id, recommendation_id, action_type, payload, status, created_at`,
        [req.tenantId, projectId, recommendationId, JSON.stringify({ leadIds }), req.userId],
      );
      const action = actionResult.rows[0];

      const approvalResult = await req.tenantDb!.query<{ id: string }>(
        `INSERT INTO approvals (tenant_id, growth_advisor_action_id, requested_by, reason)
         VALUES ($1, $2, $3, $4)
         RETURNING id, growth_advisor_action_id, status, requested_by, requested_at`,
        [
          req.tenantId,
          action.id,
          req.userId,
          `Round-robin auto-assign ${leadIds.length} unassigned lead(s) (growth advisor recommendation ${recommendationId})`,
        ],
      );

      // 'in_progress', NOT 'completed' — nothing has actually been assigned
      // yet, only drafted and sent to the Approvals queue. The recommendation
      // is only ever marked 'completed' once the approvals decision endpoint
      // (routes/approvals.ts) has actually executed and verified the action
      // (see its growth_advisor_action_id handling) — never here.
      const updatedRecommendation = await req.tenantDb!.query<GrowthRecommendationRow>(
        `UPDATE growth_advisor_recommendations SET status = 'in_progress'
         WHERE id = $1 AND tenant_id = $2 AND project_id = $3
         RETURNING ${RECOMMENDATION_COLUMNS}`,
        [recommendationId, req.tenantId, projectId],
      );

      await req.tenantDb!.query(
        `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1, 'user', $2, 'growth_advisor.action.prepared', 'growth_advisor_action', $3, $4::jsonb)`,
        [req.tenantId, req.userId, action.id, JSON.stringify({ recommendationId, leadCount: leadIds.length, approvalId: approvalResult.rows[0].id })],
      );

      res.status(201).json({
        action,
        approval: approvalResult.rows[0],
        recommendation: updatedRecommendation.rows[0],
      });
    } catch (err) {
      next(err);
    }
  },
);

export default growthAdvisorRouter;
