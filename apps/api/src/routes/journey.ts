import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import {
  JOURNEY_STAGE_KEYS,
  JOURNEY_STAGE_ROUTES,
  computeAllJourneyStageSignals,
  type JourneyStageKey,
} from "../lib/journeyStages.js";

/**
 * Mounted at /api/v1/tenants/:tenantId/projects/:projectId/journey
 *
 * Growth Journey: the 9-stage guided onboarding/growth flow (Business
 * Setup, Market Intelligence, Visitor Analytics, ICP, Lead Generation &
 * Prospect Discovery, Marketing Campaigns, Outreach, CRM & Conversations,
 * Growth Optimization — see apps/api/src/lib/journeyStages.ts for the full
 * reasoning behind this 9-stage mapping). Every stage's
 * `status` is computed LIVE from real data each request (see
 * apps/api/src/lib/journeyStages.ts) — never a cached/stored boolean that
 * could drift from the underlying tables. The only thing this router
 * actually persists is the per-user `dismissed`/`lastViewedAt`
 * preferences in the new `journey_progress` table.
 */
export const journeyRouter = Router({ mergeParams: true });
journeyRouter.use(requireAuth, requireTenantMembership);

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

const stageKeySchema = z.enum(JOURNEY_STAGE_KEYS);

interface JourneyProgressRow {
  stage_key: JourneyStageKey;
  dismissed_at: string | null;
  last_viewed_at: string | null;
}

/** GET / — the 9 stages with live-computed status + this user's dismiss/view state. */
journeyRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const signals = await computeAllJourneyStageSignals(req.tenantDb!, req.tenantId as string, projectId);

    const progressResult = await req.tenantDb!.query<JourneyProgressRow>(
      `SELECT stage_key, dismissed_at, last_viewed_at FROM journey_progress
       WHERE tenant_id = $1 AND project_id = $2 AND user_id = $3`,
      [req.tenantId, projectId, req.userId],
    );
    const progressByStage = new Map(progressResult.rows.map((r) => [r.stage_key, r]));

    const stages = signals.map((signal) => {
      const progress = progressByStage.get(signal.key);
      return {
        key: signal.key,
        status: signal.status,
        evidence: signal.evidence,
        dismissed: progress?.dismissed_at != null,
        lastViewedAt: progress?.last_viewed_at ?? null,
        route: JOURNEY_STAGE_ROUTES[signal.key],
      };
    });

    const completedCount = stages.filter((s) => s.status === "completed").length;
    const inProgressCount = stages.filter((s) => s.status === "in_progress").length;
    const notStartedCount = stages.filter((s) => s.status === "not_started").length;
    const firstIncomplete = stages.find((s) => s.status !== "completed" && !s.dismissed);
    const currentStage = firstIncomplete?.key ?? stages[stages.length - 1].key;
    const overallProgressPct = Math.round((completedCount / stages.length) * 100);

    res.json({ stages, currentStage, overallProgressPct, completedCount, inProgressCount, notStartedCount });
  } catch (err) {
    next(err);
  }
});

/** POST /:stageKey/dismiss — a human says "I've seen this, stop showing it." */
journeyRouter.post("/:stageKey/dismiss", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const stageKey = stageKeySchema.parse(req.params.stageKey);
    await assertProjectInTenant(req, projectId);

    await req.tenantDb!.query(
      `INSERT INTO journey_progress (tenant_id, project_id, user_id, stage_key, dismissed_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (tenant_id, project_id, user_id, stage_key)
       DO UPDATE SET dismissed_at = now(), updated_at = now()`,
      [req.tenantId, projectId, req.userId, stageKey],
    );

    res.json({ stageKey, dismissed: true });
  } catch (err) {
    next(err);
  }
});

/** POST /:stageKey/view — records that this user viewed this stage, without touching any prior dismissal. */
journeyRouter.post("/:stageKey/view", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const stageKey = stageKeySchema.parse(req.params.stageKey);
    await assertProjectInTenant(req, projectId);

    const result = await req.tenantDb!.query<JourneyProgressRow>(
      `INSERT INTO journey_progress (tenant_id, project_id, user_id, stage_key, last_viewed_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (tenant_id, project_id, user_id, stage_key)
       DO UPDATE SET last_viewed_at = now(), updated_at = now()
       RETURNING stage_key, dismissed_at, last_viewed_at`,
      [req.tenantId, projectId, req.userId, stageKey],
    );

    res.json({
      stageKey,
      lastViewedAt: result.rows[0].last_viewed_at,
      dismissed: result.rows[0].dismissed_at != null,
    });
  } catch (err) {
    next(err);
  }
});

export default journeyRouter;
