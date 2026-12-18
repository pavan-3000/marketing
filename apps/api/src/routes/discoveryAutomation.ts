/**
 * Stage 5 "Discovery Settings" API — per-project weekly discovery automation
 * config (discovery_automation_settings,
 * 719_create_weekly_discovery_automation.sql). This route only reads/writes
 * settings; the actual weekly run is performed by
 * apps/worker/src/cron/weeklyDiscoveryCron.ts, which reads this same table.
 */
import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { requireRole, GTM_ROLES } from "../middleware/rbac.js";
import { rateLimitMiddleware } from "../middleware/rateLimit.js";
import { Errors } from "../lib/httpError.js";
import { resolveApolloApiKey } from "../lib/providerCredentials.js";
import { resolveHunterApiKey } from "../lib/hunterProvider.js";
import { enqueueManualDiscoveryRun } from "../lib/manualDiscoveryQueue.js";
import { env } from "../config/env.js";
import { generateDiscoveryStrategy, type DiscoveryTargetIcp } from "../lib/discoveryStrategyGenerator.js";
import { setupRecommendedDiscoverySources } from "./discovery.js";
import {
  buildStageSummaries,
  currentStageId,
  computeCounters,
  buildSourceActivity,
  buildActivityFeed,
  isRunStale,
  type StageExecutionRow,
} from "../lib/discoveryRunProgress.js";

/** The Monday (UTC) of the current ISO week, as YYYY-MM-DD — MUST stay in
 * exact sync with apps/worker/src/cron/weeklyDiscoveryCron.ts's
 * currentIsoWeekStartUtc(), since both sides key off the same
 * weekly_discovery_runs (project_id, week_start_date) unique index. Kept
 * as a small, deliberate duplication across the apps/api <-> apps/worker
 * boundary (same convention this codebase already uses elsewhere — see
 * websiteIntelligenceSnapshotJob.ts's own doc comment), since apps/api has
 * no build-time dependency on apps/worker. */
function currentIsoWeekStartUtc(now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const isoDayOfWeek = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
  d.setUTCDate(d.getUTCDate() - (isoDayOfWeek - 1));
  return d.toISOString().slice(0, 10);
}

export const discoveryAutomationRouter = Router({ mergeParams: true });
discoveryAutomationRouter.use(requireAuth, requireTenantMembership);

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

/**
 * Live-derived "which ICPs are available to discovery right now" for a
 * project, plus an honest three-state readiness summary (spec section 4:
 * ICP targeting configured / discovery sources ready / weekly automation
 * enabled or disabled are kept as three SEPARATE facts, never collapsed
 * into one). Deliberately a plain SELECT against icp_profiles.status =
 * 'approved' rather than a synced join-table copy — approving/archiving/
 * editing an ICP (routes/icpProfiles.ts) already flips that one status
 * column, so this is always consistent by construction with zero sync code
 * to keep correct, which is what makes it trivially "transactional and
 * idempotent" (there is nothing to write, so nothing can go out of sync).
 */
async function loadDiscoveryReadiness(req: Request, projectId: string) {
  const [approvedIcps, sourceCount] = await Promise.all([
    req.tenantDb!.query<{ id: string; name: string }>(
      // Core Hardening Sprint Priority 2: is_primary DESC first — matches
      // explainableScoring.ts/discoveryRun.ts/campaignIntelligence.ts/
      // competitors.ts's existing convention. Previously this path alone
      // picked the OLDEST approved ICP with no regard for is_primary at
      // all, so this feature and those others could silently select two
      // different "the approved ICP"s for the same project.
      `SELECT id, name FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2 AND status = 'approved' ORDER BY is_primary DESC, approved_at ASC NULLS LAST, created_at ASC`,
      [projectId, req.tenantId],
    ),
    req.tenantDb!.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM discovery_sources WHERE tenant_id = $1 AND project_id = $2 AND enabled = true`,
      [req.tenantId, projectId],
    ),
  ]);

  const hasApprovedIcp = (approvedIcps.rowCount ?? 0) > 0;
  const hasSource = (sourceCount.rows[0]?.n ?? 0) > 0;

  let message: string;
  if (!hasApprovedIcp) {
    message = "Approve an ICP to start finding customers.";
  } else if (!hasSource) {
    message = "Your customer profile is ready. Configure a discovery source to continue.";
  } else {
    message = "Your targeting is ready. Start discovering customers.";
  }

  return {
    approvedIcps: approvedIcps.rows,
    icpTargetingConfigured: hasApprovedIcp,
    discoverySourcesReady: hasSource,
    canRunManualDiscovery: hasApprovedIcp && hasSource,
    message,
  };
}

/** GET /api/v1/tenants/:tenantId/projects/:projectId/discovery-automation
 * Returns the project's WEEKLY AUTOMATION settings row (or an honest "never
 * configured" default shape when none exists yet — never fabricates a row
 * that was never actually saved), plus `readiness`: the live-derived set of
 * approved ICPs and the honest discovery-readiness state described above.
 * `enabled`/`icp_profile_id` here describe ONLY the opt-in weekly scheduler
 * (discovery_automation_settings) — they are intentionally a separate
 * concept from `readiness.approvedIcps`, which is what manual/general
 * discovery uses and is never affected by `enabled`. */
discoveryAutomationRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const [result, readiness] = await Promise.all([
      req.tenantDb!.query(
        `SELECT * FROM discovery_automation_settings WHERE project_id = $1 AND tenant_id = $2`,
        [projectId, req.tenantId],
      ),
      loadDiscoveryReadiness(req, projectId),
    ]);

    if (result.rowCount === 0) {
      return res.json({
        settings: {
          project_id: projectId,
          enabled: false,
          icp_profile_id: null,
          weekly_target: 10,
          schedule_day_of_week: 1,
          schedule_hour_utc: 6,
          timezone: "UTC",
          configured: false,
        },
        readiness,
      });
    }

    res.json({ settings: { ...result.rows[0], configured: true }, readiness });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/discovery-automation/trigger
 *
 * Sprint 1 Task 3 — manual, on-demand, single-project discovery run.
 * Reuses the EXACT SAME pipeline as the weekly scheduled cron
 * (runDiscoveryPipelineForProject, apps/worker/src/cron/
 * weeklyDiscoveryCron.ts) via a BullMQ job (manualDiscoveryQueue.ts) a
 * worker process consumes — it can never bypass company verification,
 * decision-maker discovery, contact verification or the centralized
 * qualification engine, because it is literally the same function call.
 *
 * Gates, in order:
 *   1. requireAuth + requireTenantMembership (real tenant/project context).
 *   2. requireRole(GTM_ROLES) — RBAC: only owner/admin/marketer may trigger
 *      spend-incurring provider calls on demand (same role set the other
 *      GTM-run endpoints — growthAdvisorRouter's POST /run,
 *      growthExperimentsRouter's POST / — already require).
 *   3. rateLimitMiddleware: 3 manual triggers per rolling 10 minutes per
 *      project (keyed on tenantId:projectId, not per-user, so sharing a
 *      project across teammates can't be used to bypass the project-level
 *      limit) — real provider calls (Apollo/Hunter/Crawl4AI) cost money and
 *      have their own rate limits; this prevents a client from hammering
 *      "Run now" into a thundering herd of real external API calls.
 *   4. A lightweight daily cap (10/day per project) as the "usage/quota
 *      enforcement" the spec asks for — a real COUNT(*) against
 *      weekly_discovery_runs created today, same "real COUNT, never an
 *      estimate" convention apps/api/src/lib/quota.ts already follows.
 *      Deliberately NOT wired into quota.ts's own plan-tier QuotaResource
 *      enum/PLAN_LIMITS (that system is billing-plan-scoped per tenant, not
 *      per-project, and extending its shape is a separate, larger change
 *      outside this task's scope) — this is an honest, narrower, explicitly
 *      documented cap instead of silently reusing a differently-scoped gate.
 *   5. Requires an APPROVED ICP — either the project's saved
 *      discovery_automation_settings.icp_profile_id, or an explicit
 *      icpProfileId in the request body (re-validated as APPROVED either
 *      way; never trusts a caller-supplied id without checking status).
 *   6. Requires at least one enabled discovery_sources row (same gate
 *      weeklyDiscoveryCron.ts's scheduled tick already enforces) — fails
 *      fast with a clear 400 rather than silently enqueuing a job that can
 *      only ever produce a zero-organizations "completed" run.
 *   7. IDEMPOTENCY: the exact same `INSERT ... ON CONFLICT (project_id,
 *      week_start_date) DO NOTHING RETURNING id` the scheduled cron uses.
 *      If this project already has a run (scheduled OR manual) for the
 *      current ISO week, this endpoint returns the EXISTING run
 *      (200, `{ run, alreadyRunning: true }`) instead of creating a
 *      duplicate discovery/qualification pass — satisfies "no duplicate
 *      discovery/qualification records" exactly.
 */
const triggerSchema = z.object({
  icpProfileId: z.string().uuid().optional(),
});

const MANUAL_TRIGGER_DAILY_CAP = 10;

discoveryAutomationRouter.post(
  "/trigger",
  requireRole(...GTM_ROLES),
  rateLimitMiddleware({
    windowMs: 10 * 60 * 1000,
    max: 3,
    name: "discovery-manual-trigger",
    keyFn: (req) => `${req.tenantId}:${(req.params as Record<string, string>).projectId}`,
  }),
  async (req, res, next) => {
    try {
      const projectId = paramId(req, "projectId");
      await assertProjectInTenant(req, projectId);
      const body = triggerSchema.parse(req.body ?? {});

      // Gate 4: lightweight daily cap, real COUNT(*) against weekly_discovery_runs.
      const dailyCount = await req.tenantDb!.query(
        `SELECT count(*)::int AS n FROM weekly_discovery_runs
         WHERE tenant_id = $1 AND project_id = $2 AND created_at >= date_trunc('day', now())`,
        [req.tenantId, projectId],
      );
      if ((dailyCount.rows[0]?.n ?? 0) >= MANUAL_TRIGGER_DAILY_CAP) {
        throw Errors.tooManyRequests(
          `This project has already started ${MANUAL_TRIGGER_DAILY_CAP} discovery run(s) today (scheduled + manual combined). Try again tomorrow.`,
        );
      }

      // Gate 5: resolve + validate an APPROVED ICP. Auto-assignment (spec
      // section 1): a manual run no longer requires discovery-automation
      // settings to have been separately saved with an icp_profile_id —
      // approving an ICP already makes it eligible for discovery
      // immediately. With no explicit icpProfileId in the request body
      // (the "advanced targeting" override, still fully supported), we
      // auto-pick the project's approved ICPs directly: the single
      // approved ICP when there's exactly one, or the earliest-approved
      // one as the "primary"/driving ICP (used below for query generation
      // and decision-maker targeting) when several are approved — every
      // currently-approved ICP is still scored for attribution during the
      // run itself (see weeklyDiscoveryCron.ts's runDiscoveryPipelineForProject,
      // which re-derives the full approved set rather than trusting this
      // single id).
      let icpProfileId = body.icpProfileId;
      if (!icpProfileId) {
        const approved = await req.tenantDb!.query<{ id: string; name: string }>(
          // Core Hardening Sprint Priority 2: is_primary DESC first, matching
          // the convention fixed at loadDiscoveryReadiness above.
          `SELECT id, name FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2 AND status = 'approved' ORDER BY is_primary DESC, approved_at ASC NULLS LAST, created_at ASC`,
          [projectId, req.tenantId],
        );
        icpProfileId = approved.rows[0]?.id;
      }
      if (!icpProfileId) {
        throw Errors.badRequest("Approve an ICP to start finding customers.");
      }
      const icp = await req.tenantDb!.query(
        `SELECT status, name FROM icp_profiles WHERE id = $1 AND project_id = $2 AND tenant_id = $3`,
        [icpProfileId, projectId, req.tenantId],
      );
      if (icp.rowCount === 0) throw Errors.badRequest("icpProfileId does not belong to this project.");
      if (icp.rows[0].status !== "approved") {
        throw Errors.badRequest(
          `A manual discovery run requires an APPROVED ICP profile — "${icp.rows[0].name}" is "${icp.rows[0].status}". Approve it first.`,
        );
      }

      // Gate 6: at least one enabled discovery source.
      const sources = await req.tenantDb!.query(
        `SELECT count(*)::int AS n FROM discovery_sources WHERE tenant_id = $1 AND project_id = $2 AND enabled = true`,
        [req.tenantId, projectId],
      );
      if ((sources.rows[0]?.n ?? 0) === 0) {
        throw Errors.badRequest("Your customer profile is ready. Configure a discovery source to continue.");
      }

      const weeklyTargetRow = await req.tenantDb!.query(
        `SELECT weekly_target FROM discovery_automation_settings WHERE project_id = $1 AND tenant_id = $2`,
        [projectId, req.tenantId],
      );
      const weeklyTarget: number = weeklyTargetRow.rows[0]?.weekly_target ?? 10;
      const weekStartDate = currentIsoWeekStartUtc();

      // Gate 7: idempotent create — identical statement/key to the
      // scheduled cron's own INSERT, so a manual trigger and a scheduled
      // tick for the same project/week can never both succeed.
      const created = await req.tenantDb!.query<{ id: string }>(
        `INSERT INTO weekly_discovery_runs (tenant_id, project_id, icp_profile_id, week_start_date, status, started_at, last_heartbeat_at)
         VALUES ($1, $2, $3, $4, 'running', now(), now())
         ON CONFLICT (project_id, week_start_date) DO NOTHING
         RETURNING *`,
        [req.tenantId, projectId, icpProfileId, weekStartDate],
      );

      if ((created.rowCount ?? 0) === 0) {
        const existing = await req.tenantDb!.query(
          `SELECT * FROM weekly_discovery_runs WHERE project_id = $1 AND week_start_date = $2`,
          [projectId, weekStartDate],
        );
        return res.status(200).json({ run: existing.rows[0], alreadyRunning: true });
      }

      const run = created.rows[0];
      await enqueueManualDiscoveryRun({
        tenantId: req.tenantId!,
        projectId,
        icpProfileId,
        weeklyTarget,
        runId: run.id,
        triggeredByUserId: req.userId!,
      });

      res.status(202).json({ run, alreadyRunning: false });
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/discovery-automation/runs
 *
 * Sprint 1 Task 4 — customer-facing discovery run history. Reads straight
 * from the EXISTING weekly_discovery_runs + pipeline_stage_executions
 * tables (no new job/history system) — this lists every real run, scheduled
 * or manual, for this project. Every number is a real stored/derived value;
 * nothing here is invented. `triggerSource` is derived from whether a
 * 'discovery' stage execution tagged detail.triggerSource = 'manual' exists
 * for that run (see manualDiscoveryJob.ts) — absence means it was the
 * scheduled cron.
 */
discoveryAutomationRouter.get("/runs", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 200);

    const runs = await req.tenantDb!.query(
      `SELECT wdr.*, icp.name AS icp_profile_name,
              EXISTS (
                SELECT 1 FROM pipeline_stage_executions pse
                WHERE pse.weekly_discovery_run_id = wdr.id
                  AND pse.stage = 'discovery' AND pse.detail->>'triggerSource' = 'manual'
              ) AS triggered_manually
       FROM weekly_discovery_runs wdr
       LEFT JOIN icp_profiles icp ON icp.id = wdr.icp_profile_id
       WHERE wdr.tenant_id = $1 AND wdr.project_id = $2
       ORDER BY wdr.created_at DESC
       LIMIT $3`,
      [req.tenantId, projectId, limit],
    );

    res.json({
      runs: runs.rows.map((r) => ({ ...r, triggerSource: r.triggered_manually ? "manual" : "scheduled" })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/discovery-automation/runs/:runId
 *
 * One run's full detail: the weekly_discovery_runs row itself, every
 * pipeline_stage_executions row it produced (grouped by stage so the UI can
 * show real per-stage pass/fail/skip counts and error summaries), and the
 * qualified_leads that trace back to it via organization_id membership in
 * this run's stage executions — a true join on what this run actually
 * touched, never a project-wide qualified-leads count mislabeled as this
 * run's output.
 */
discoveryAutomationRouter.get("/runs/:runId", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const runId = paramId(req, "runId");
    await assertProjectInTenant(req, projectId);

    const runResult = await req.tenantDb!.query(
      `SELECT wdr.*, icp.name AS icp_profile_name
       FROM weekly_discovery_runs wdr
       LEFT JOIN icp_profiles icp ON icp.id = wdr.icp_profile_id
       WHERE wdr.id = $1 AND wdr.tenant_id = $2 AND wdr.project_id = $3`,
      [runId, req.tenantId, projectId],
    );
    if (runResult.rowCount === 0) throw Errors.notFound("Discovery run not found");

    const [stages, qualifiedLeads, errors] = await Promise.all([
      req.tenantDb!.query(
        `SELECT stage, status, count(*)::int AS n
         FROM pipeline_stage_executions
         WHERE weekly_discovery_run_id = $1 AND tenant_id = $2
         GROUP BY stage, status
         ORDER BY stage`,
        [runId, req.tenantId],
      ),
      req.tenantDb!.query(
        `SELECT ql.* FROM qualified_leads ql
         WHERE ql.tenant_id = $1 AND ql.project_id = $2
           AND ql.organization_id IN (
             SELECT DISTINCT organization_id FROM pipeline_stage_executions
             WHERE weekly_discovery_run_id = $3 AND organization_id IS NOT NULL
           )`,
        [req.tenantId, projectId, runId],
      ),
      req.tenantDb!.query(
        `SELECT error_message, stage, organization_id, completed_at
         FROM pipeline_stage_executions
         WHERE weekly_discovery_run_id = $1 AND tenant_id = $2 AND status = 'failed'
         ORDER BY completed_at DESC LIMIT 100`,
        [runId, req.tenantId],
      ),
    ]);

    res.json({
      run: runResult.rows[0],
      stageBreakdown: stages.rows,
      qualifiedLeads: qualifiedLeads.rows,
      errors: errors.rows,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/discovery-automation/runs/:runId/progress
 *
 * Live Discovery Progress Center — the dedicated run-status endpoint the
 * dashboard polls while a run is active (spec section 3: "lightweight
 * polling of a dedicated run-status endpoint" — no SSE/WebSocket
 * infrastructure exists anywhere in this codebase, confirmed before
 * building this). Everything here is derived from pipeline_stage_executions
 * rows the pipeline already writes (lib/discoveryRunProgress.ts does the
 * actual, unit-tested aggregation) — this handler only reads.
 */
discoveryAutomationRouter.get("/runs/:runId/progress", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const runId = paramId(req, "runId");
    await assertProjectInTenant(req, projectId);

    const runResult = await req.tenantDb!.query(
      `SELECT wdr.*, icp.name AS icp_profile_name
       FROM weekly_discovery_runs wdr
       LEFT JOIN icp_profiles icp ON icp.id = wdr.icp_profile_id
       WHERE wdr.id = $1 AND wdr.tenant_id = $2 AND wdr.project_id = $3`,
      [runId, req.tenantId, projectId],
    );
    if (runResult.rowCount === 0) throw Errors.notFound("Discovery run not found");
    const run = runResult.rows[0];

    const stageRowsResult = await req.tenantDb!.query<StageExecutionRow>(
      `SELECT stage, status, organization_id, detail, error_message, started_at, completed_at
       FROM pipeline_stage_executions
       WHERE weekly_discovery_run_id = $1 AND tenant_id = $2
       ORDER BY completed_at ASC`,
      [runId, req.tenantId],
    );
    const stageRows = stageRowsResult.rows;

    const orgIds = Array.from(new Set(stageRows.map((r) => r.organization_id).filter((id): id is string => !!id)));
    const orgNamesResult =
      orgIds.length > 0
        ? await req.tenantDb!.query<{ id: string; name: string }>(
            `SELECT id, name FROM discovered_organizations WHERE id = ANY($1::uuid[]) AND tenant_id = $2`,
            [orgIds, req.tenantId],
          )
        : { rows: [] as { id: string; name: string }[] };
    const organizationNames = new Map(orgNamesResult.rows.map((r) => [r.id, r.name]));

    const stages = buildStageSummaries(stageRows, run.status);
    const counters = computeCounters(stageRows);

    res.json({
      run: {
        id: run.id,
        status: run.status,
        icpProfileId: run.icp_profile_id,
        icpProfileName: run.icp_profile_name,
        weekStartDate: run.week_start_date,
        organizationsDiscovered: run.organizations_discovered,
        organizationsQualified: run.organizations_qualified,
        errorMessage: run.error_message,
        startedAt: run.started_at,
        updatedAt: run.updated_at,
        completedAt: run.completed_at,
        lastHeartbeatAt: run.last_heartbeat_at,
      },
      stale: isRunStale(run.status, run.last_heartbeat_at),
      currentStage: currentStageId(stages),
      stages,
      counters,
      sources: buildSourceActivity(stageRows),
      activity: buildActivityFeed(stageRows, organizationNames),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/discovery-automation/overview
 *
 * Stage 5 workspace overview metrics (spec section 11) — every number here
 * is a real COUNT(*) against an existing table, never an estimate.
 * Provider health distinguishes not_configured from configured (this is a
 * resolvability check, not a live network call — same convention
 * hunterContactsRouter's GET /credential/status already uses).
 */
discoveryAutomationRouter.get("/overview", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const [orgCounts, verificationCounts, decisionMakerCounts, contactCounts, qualifiedCounts, lastRun] = await Promise.all([
      req.tenantDb!.query(
        `SELECT count(*)::int AS total FROM discovered_organizations WHERE tenant_id = $1 AND project_id = $2`,
        [req.tenantId, projectId],
      ),
      req.tenantDb!.query(
        `SELECT status, count(*)::int AS n FROM (
           SELECT DISTINCT ON (organization_id) organization_id, status
           FROM company_verifications WHERE tenant_id = $1 AND project_id = $2
           ORDER BY organization_id, verified_at DESC
         ) latest GROUP BY status`,
        [req.tenantId, projectId],
      ),
      req.tenantDb!.query(
        `SELECT count(*)::int AS total FROM decision_maker_cache dmc
         JOIN discovered_organizations o ON o.id = dmc.organization_id
         WHERE dmc.tenant_id = $1 AND o.project_id = $2 AND dmc.status = 'found'`,
        [req.tenantId, projectId],
      ),
      req.tenantDb!.query(
        `SELECT count(*)::int AS total FROM discovered_contacts dc
         JOIN discovered_organizations o ON o.id = dc.organization_id
         WHERE dc.tenant_id = $1 AND o.project_id = $2 AND dc.verification_status = 'verified'`,
        [req.tenantId, projectId],
      ),
      req.tenantDb!.query(
        `SELECT status, count(*)::int AS n FROM qualified_leads WHERE tenant_id = $1 AND project_id = $2 GROUP BY status`,
        [req.tenantId, projectId],
      ),
      req.tenantDb!.query(
        `SELECT * FROM weekly_discovery_runs WHERE tenant_id = $1 AND project_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [req.tenantId, projectId],
      ),
    ]);

    const verificationByStatus = Object.fromEntries(
      (verificationCounts.rows as { status: string; n: number }[]).map((r) => [r.status, r.n]),
    );
    const qualifiedByStatus = Object.fromEntries(
      (qualifiedCounts.rows as { status: string; n: number }[]).map((r) => [r.status, r.n]),
    );

    const [apolloKey, hunterKey] = await Promise.all([
      resolveApolloApiKey(req.tenantDb!, req.tenantId!, projectId),
      resolveHunterApiKey(req.tenantDb!, req.tenantId!, projectId),
    ]);

    res.json({
      companiesDiscovered: orgCounts.rows[0]?.total ?? 0,
      companiesVerified: verificationByStatus.verified ?? 0,
      companiesPendingVerification: orgCounts.rows[0]?.total - Object.values(verificationByStatus).reduce((a, b) => a + b, 0),
      companiesNeedingReview: verificationByStatus.needs_review ?? 0,
      decisionMakersIdentified: decisionMakerCounts.rows[0]?.total ?? 0,
      contactsVerified: contactCounts.rows[0]?.total ?? 0,
      qualifiedLeads: qualifiedByStatus.qualified ?? 0,
      disqualifiedLeads: qualifiedByStatus.disqualified ?? 0,
      promotedLeads: qualifiedByStatus.promoted ?? 0,
      lastRun: lastRun.rows[0] ?? null,
      providerHealth: {
        apollo: apolloKey ? "configured" : "not_configured",
        hunter: hunterKey ? "configured" : "not_configured",
        crawl4ai: process.env.CRAWL4AI_BASE_URL ? "configured" : "not_configured",
      },
    });
  } catch (err) {
    next(err);
  }
});

const settingsSchema = z.object({
  enabled: z.boolean(),
  icpProfileId: z.string().uuid().nullable(),
  weeklyTarget: z.number().int().min(1).max(500).optional(),
  scheduleDayOfWeek: z.number().int().min(0).max(6).optional(),
  scheduleHourUtc: z.number().int().min(0).max(23).optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
});

/** PUT /api/v1/tenants/:tenantId/projects/:projectId/discovery-automation
 *
 * Enabling automation requires icpProfileId to point at a real, currently
 * APPROVED icp_profiles row for this project — this is the one place that
 * gate is enforced at write time (the scheduler re-checks it again at run
 * time too, since a profile can be archived after this was saved — see
 * weeklyDiscoveryCron.ts). Disabling (enabled: false) never requires an ICP.
 */
discoveryAutomationRouter.put("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = settingsSchema.parse(req.body ?? {});

    if (body.enabled) {
      if (!body.icpProfileId) {
        throw Errors.badRequest("icpProfileId is required to enable weekly discovery automation.");
      }
      const icp = await req.tenantDb!.query(
        `SELECT status FROM icp_profiles WHERE id = $1 AND project_id = $2 AND tenant_id = $3`,
        [body.icpProfileId, projectId, req.tenantId],
      );
      if (icp.rowCount === 0) throw Errors.badRequest("icpProfileId does not belong to this project.");
      if (icp.rows[0].status !== "approved") {
        throw Errors.badRequest(
          `Weekly discovery automation requires an APPROVED ICP profile — this one is "${icp.rows[0].status}". Approve it first.`,
        );
      }
    }

    const result = await req.tenantDb!.query(
      `INSERT INTO discovery_automation_settings
         (tenant_id, project_id, enabled, icp_profile_id, weekly_target, schedule_day_of_week, schedule_hour_utc, timezone)
       VALUES ($1, $2, $3, $4, COALESCE($5, 10), COALESCE($6, 1), COALESCE($7, 6), COALESCE($8, 'UTC'))
       ON CONFLICT (project_id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         icp_profile_id = EXCLUDED.icp_profile_id,
         weekly_target = EXCLUDED.weekly_target,
         schedule_day_of_week = EXCLUDED.schedule_day_of_week,
         schedule_hour_utc = EXCLUDED.schedule_hour_utc,
         timezone = EXCLUDED.timezone
       RETURNING *`,
      [
        req.tenantId,
        projectId,
        body.enabled,
        body.icpProfileId,
        body.weeklyTarget ?? null,
        body.scheduleDayOfWeek ?? null,
        body.scheduleHourUtc ?? null,
        body.timezone ?? null,
      ],
    );

    res.json({ settings: { ...result.rows[0], configured: true } });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Prospect Discovery AI Strategy (discovery_strategies,
// 735_create_discovery_strategies.sql) — replaces asking the customer to
// manually re-enter industry/geography/company type: AI (or a deterministic
// fallback — see lib/discoveryStrategyGenerator.ts) prepares a reviewable
// targeting configuration from the project's own saved business profile and
// ONE approved ICP's own saved firmographics. The customer can accept it as
// -is (which creates real discovery_sources rows via the exact same,
// already-tested logic as POST /discovery-sources/setup-recommended), edit
// it first, or ignore it and use the manual "Advanced settings" form —
// nothing here removes manual control, it only supplies a grounded default.
// ---------------------------------------------------------------------------

interface DiscoveryStrategyIcpRow {
  id: string;
  name: string;
  status: string;
  segment: string | null;
  description: string | null;
  firmographics: Record<string, unknown> | null;
  decision_maker_titles: string[] | null;
  pain_points: string[] | null;
  buying_signals: string[] | null;
  exclusions: string[] | null;
}

async function resolveApprovedIcpForStrategy(
  req: Request,
  projectId: string,
  requestedIcpProfileId: string | undefined,
): Promise<DiscoveryStrategyIcpRow> {
  let icpProfileId = requestedIcpProfileId;
  if (!icpProfileId) {
    const approved = await req.tenantDb!.query<{ id: string }>(
      // Core Hardening Sprint Priority 2: is_primary DESC first.
      `SELECT id FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2 AND status = 'approved'
       ORDER BY is_primary DESC, approved_at ASC NULLS LAST, created_at ASC`,
      [projectId, req.tenantId],
    );
    icpProfileId = approved.rows[0]?.id;
  }
  if (!icpProfileId) {
    throw Errors.badRequest("Approve an ICP to start finding customers.");
  }
  const icpResult = await req.tenantDb!.query<DiscoveryStrategyIcpRow>(
    `SELECT id, name, status, segment, description, firmographics, decision_maker_titles, pain_points, buying_signals, exclusions
     FROM icp_profiles WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [icpProfileId, req.tenantId, projectId],
  );
  if (icpResult.rowCount === 0) throw Errors.badRequest("icpProfileId does not belong to this project.");
  const icp = icpResult.rows[0];
  if (icp.status !== "approved") {
    throw Errors.badRequest(`A discovery strategy requires an APPROVED ICP profile — "${icp.name}" is "${icp.status}". Approve it first.`);
  }
  return icp;
}

function mapStrategyRow(row: Record<string, unknown>) {
  return {
    id: row.id,
    icpProfileId: row.icp_profile_id,
    status: row.status,
    source: row.source,
    targetCompanyTypes: row.target_company_types,
    industry: row.industry,
    subIndustry: row.sub_industry,
    geography: row.geography,
    companyCharacteristics: row.company_characteristics,
    companySize: row.company_size,
    decisionMakerTitles: row.decision_maker_titles,
    searchKeywords: row.search_keywords,
    recommendedSources: row.recommended_sources,
    exclusions: row.exclusions,
    icpFitCriteria: row.icp_fit_criteria,
    rationale: row.rationale,
    contextSummary: row.context_summary,
    customerEdited: row.customer_edited,
    generatedAt: row.generated_at,
    acceptedAt: row.accepted_at,
    acceptedBy: row.accepted_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** GET /api/v1/tenants/:tenantId/projects/:projectId/discovery-automation/strategy?icpProfileId=...
 * Read-only fetch of the saved strategy for an approved ICP (defaults to the
 * earliest-approved one). Returns `strategy: null` — never a fabricated
 * default — when none has been generated yet, so the frontend can show its
 * own "Generate a strategy" action instead of blank/guessed fields. */
discoveryAutomationRouter.get("/strategy", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const requestedIcpProfileId = req.query.icpProfileId ? z.string().uuid().parse(req.query.icpProfileId) : undefined;

    let icpProfileId = requestedIcpProfileId;
    if (!icpProfileId) {
      const approved = await req.tenantDb!.query<{ id: string }>(
        // Core Hardening Sprint Priority 2: is_primary DESC first.
        `SELECT id FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2 AND status = 'approved'
         ORDER BY is_primary DESC, approved_at ASC NULLS LAST, created_at ASC`,
        [projectId, req.tenantId],
      );
      icpProfileId = approved.rows[0]?.id;
    }
    if (!icpProfileId) {
      return res.json({ strategy: null, icpProfileId: null });
    }

    const result = await req.tenantDb!.query(
      `SELECT * FROM discovery_strategies WHERE project_id = $1 AND tenant_id = $2 AND icp_profile_id = $3`,
      [projectId, req.tenantId, icpProfileId],
    );
    res.json({ strategy: result.rows[0] ? mapStrategyRow(result.rows[0]) : null, icpProfileId });
  } catch (err) {
    next(err);
  }
});

const generateStrategySchema = z.object({
  icpProfileId: z.string().uuid().optional(),
  force: z.boolean().optional(),
});

/** POST /api/v1/tenants/:tenantId/projects/:projectId/discovery-automation/strategy/generate
 *
 * Generates (or refreshes) the discovery strategy for an approved ICP.
 * Idempotent in the sense that matters here: if the saved strategy already
 * has customer edits (`customer_edited`) and the caller didn't pass
 * `force: true`, this returns the EXISTING strategy unchanged
 * (`regenerated: false`) rather than silently discarding a human's edits —
 * the customer must explicitly ask to overwrite them. */
discoveryAutomationRouter.post("/strategy/generate", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = generateStrategySchema.parse(req.body ?? {});
    const icp = await resolveApprovedIcpForStrategy(req, projectId, body.icpProfileId);

    const existing = await req.tenantDb!.query(
      `SELECT * FROM discovery_strategies WHERE project_id = $1 AND tenant_id = $2 AND icp_profile_id = $3`,
      [projectId, req.tenantId, icp.id],
    );
    if (existing.rowCount! > 0 && existing.rows[0].customer_edited && !body.force) {
      return res.json({
        strategy: mapStrategyRow(existing.rows[0]),
        icpProfileId: icp.id,
        regenerated: false,
        message: "This strategy has customer edits that would be overwritten. Pass force:true to regenerate anyway.",
      });
    }

    const target: DiscoveryTargetIcp = {
      id: icp.id,
      name: icp.name,
      segment: icp.segment,
      description: icp.description,
      firmographics: icp.firmographics,
      decision_maker_titles: icp.decision_maker_titles,
      pain_points: icp.pain_points,
      buying_signals: icp.buying_signals,
      exclusions: icp.exclusions,
    };
    const generation = await generateDiscoveryStrategy(req.tenantDb!, req.tenantId as string, projectId, target);
    const f = generation.fields;

    const saved = await req.tenantDb!.query(
      `INSERT INTO discovery_strategies
         (tenant_id, project_id, icp_profile_id, status, source, target_company_types, industry, sub_industry,
          geography, company_characteristics, company_size, decision_maker_titles, search_keywords,
          recommended_sources, exclusions, icp_fit_criteria, rationale, context_summary, customer_edited,
          generated_at, accepted_at, accepted_by)
       VALUES ($1, $2, $3, 'draft', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $17, false, now(), NULL, NULL)
       ON CONFLICT (project_id, icp_profile_id) DO UPDATE SET
         status = 'draft', source = EXCLUDED.source, target_company_types = EXCLUDED.target_company_types,
         industry = EXCLUDED.industry, sub_industry = EXCLUDED.sub_industry, geography = EXCLUDED.geography,
         company_characteristics = EXCLUDED.company_characteristics, company_size = EXCLUDED.company_size,
         decision_maker_titles = EXCLUDED.decision_maker_titles, search_keywords = EXCLUDED.search_keywords,
         recommended_sources = EXCLUDED.recommended_sources, exclusions = EXCLUDED.exclusions,
         icp_fit_criteria = EXCLUDED.icp_fit_criteria, rationale = EXCLUDED.rationale,
         context_summary = EXCLUDED.context_summary, customer_edited = false,
         generated_at = now(), accepted_at = NULL, accepted_by = NULL
       RETURNING *`,
      [
        req.tenantId,
        projectId,
        icp.id,
        generation.source,
        f.targetCompanyTypes,
        f.industry,
        f.subIndustry,
        f.geography,
        f.companyCharacteristics,
        f.companySize,
        f.decisionMakerTitles,
        f.searchKeywords,
        JSON.stringify(f.recommendedSources),
        f.exclusions,
        f.icpFitCriteria,
        f.rationale,
        generation.contextSummary,
      ],
    );

    res.json({
      strategy: mapStrategyRow(saved.rows[0]),
      icpProfileId: icp.id,
      regenerated: true,
      status: generation.status,
      message: generation.message,
    });
  } catch (err) {
    next(err);
  }
});

const strategyEditSchema = z.object({
  targetCompanyTypes: z.array(z.string().trim().min(1).max(200)).max(8).optional(),
  industry: z.string().trim().max(200).nullable().optional(),
  subIndustry: z.string().trim().max(200).nullable().optional(),
  geography: z.string().trim().max(200).nullable().optional(),
  companyCharacteristics: z.array(z.string().trim().max(300)).max(8).optional(),
  companySize: z.string().trim().max(200).nullable().optional(),
  decisionMakerTitles: z.array(z.string().trim().min(1).max(200)).max(8).optional(),
  searchKeywords: z.array(z.string().trim().min(1).max(200)).max(12).optional(),
  exclusions: z.array(z.string().trim().max(300)).max(8).optional(),
  icpFitCriteria: z.string().trim().max(1000).nullable().optional(),
});

/** PATCH /api/v1/tenants/:tenantId/projects/:projectId/discovery-automation/strategy/:id
 * Customer edits to a generated strategy ("Edit targeting"). Marks
 * `customer_edited = true` so a later AI refresh never silently overwrites
 * this row again without an explicit force. `recommendedSources`/`rationale`
 * are system-authored and not editable here. */
discoveryAutomationRouter.patch("/strategy/:id", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const strategyId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    const body = strategyEditSchema.parse(req.body ?? {});

    const existing = await req.tenantDb!.query(
      `SELECT id FROM discovery_strategies WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
      [strategyId, req.tenantId, projectId],
    );
    if (existing.rowCount === 0) throw Errors.notFound("Discovery strategy not found");

    const result = await req.tenantDb!.query(
      `UPDATE discovery_strategies SET
         target_company_types = COALESCE($1, target_company_types),
         industry = CASE WHEN $2::boolean THEN $3 ELSE industry END,
         sub_industry = CASE WHEN $4::boolean THEN $5 ELSE sub_industry END,
         geography = CASE WHEN $6::boolean THEN $7 ELSE geography END,
         company_characteristics = COALESCE($8, company_characteristics),
         company_size = CASE WHEN $9::boolean THEN $10 ELSE company_size END,
         decision_maker_titles = COALESCE($11, decision_maker_titles),
         search_keywords = COALESCE($12, search_keywords),
         exclusions = COALESCE($13, exclusions),
         icp_fit_criteria = CASE WHEN $14::boolean THEN $15 ELSE icp_fit_criteria END,
         customer_edited = true
       WHERE id = $16 AND tenant_id = $17 AND project_id = $18
       RETURNING *`,
      [
        body.targetCompanyTypes ?? null,
        "industry" in body,
        body.industry ?? null,
        "subIndustry" in body,
        body.subIndustry ?? null,
        "geography" in body,
        body.geography ?? null,
        body.companyCharacteristics ?? null,
        "companySize" in body,
        body.companySize ?? null,
        body.decisionMakerTitles ?? null,
        body.searchKeywords ?? null,
        body.exclusions ?? null,
        "icpFitCriteria" in body,
        body.icpFitCriteria ?? null,
        strategyId,
        req.tenantId,
        projectId,
      ],
    );

    res.json({ strategy: mapStrategyRow(result.rows[0]) });
  } catch (err) {
    next(err);
  }
});

/** POST /api/v1/tenants/:tenantId/projects/:projectId/discovery-automation/strategy/:id/accept
 *
 * "Use AI recommendations": accepts the saved strategy and creates the real
 * discovery_sources rows for its ICP via the EXACT SAME, already-tested
 * logic as POST /discovery-sources/setup-recommended (never a second,
 * divergent source-creation path) — so acceptance only ever creates sources
 * that are genuinely usable right now (real category match, real
 * credentials), and never spends a paid-provider credit itself (that stays
 * the separate, explicit "Run Discovery" action). */
discoveryAutomationRouter.post("/strategy/:id/accept", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const strategyId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);

    const existing = await req.tenantDb!.query(
      `SELECT * FROM discovery_strategies WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
      [strategyId, req.tenantId, projectId],
    );
    if (existing.rowCount === 0) throw Errors.notFound("Discovery strategy not found");
    const strategyRow = existing.rows[0];

    const sourceSetup = await setupRecommendedDiscoverySources(
      req.tenantDb!,
      req.tenantId as string,
      req.userId,
      projectId,
      strategyRow.icp_profile_id,
    );

    const accepted = await req.tenantDb!.query(
      `UPDATE discovery_strategies SET status = 'accepted', accepted_at = now(), accepted_by = $1
       WHERE id = $2 AND tenant_id = $3 AND project_id = $4 RETURNING *`,
      [req.userId, strategyId, req.tenantId, projectId],
    );

    res.json({ strategy: mapStrategyRow(accepted.rows[0]), sourceSetup });
  } catch (err) {
    next(err);
  }
});
