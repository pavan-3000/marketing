import { Worker, type Job } from "bullmq";
import { createRedisConnection } from "../queue.js";
import { withTenantContext } from "../db.js";
import { logger } from "../logger.js";
import {
  runDiscoveryPipelineForProject,
  loadDiscoveryRunModule,
  loadLeadQualificationModule,
  loadCompanyIcpMatchingModule,
  loadHunterContactDiscoveryModule,
  loadContactCorrespondenceVerificationModule,
} from "../cron/weeklyDiscoveryCron.js";

/**
 * Consumer side of the Sprint 1 Task 3 manual discovery trigger. Enqueued by
 * apps/api/src/lib/manualDiscoveryQueue.ts (POST .../discovery-automation/
 * trigger — see apps/api/src/routes/discoveryAutomation.ts). The route has
 * ALREADY done the idempotent `INSERT INTO weekly_discovery_runs ...
 * ON CONFLICT (project_id, week_start_date) DO NOTHING RETURNING id` before
 * ever enqueuing this job — this worker only runs the pipeline for a run
 * row that is guaranteed to already exist and be in 'running' status.
 *
 * This deliberately calls runDiscoveryPipelineForProject() — the EXACT same
 * function apps/worker/src/cron/weeklyDiscoveryCron.ts's scheduled tick
 * calls — so a manually-triggered run can never skip company verification,
 * decision-maker discovery, contact verification, or the centralized
 * qualification engine; there is only one pipeline implementation.
 */
export const MANUAL_DISCOVERY_QUEUE_NAME = "manual-discovery-trigger";

export interface ManualDiscoveryJobData {
  tenantId: string;
  projectId: string;
  icpProfileId: string;
  weeklyTarget: number;
  runId: string;
  triggeredByUserId: string;
}

export async function processManualDiscoveryJob(job: Job<ManualDiscoveryJobData>): Promise<void> {
  const { tenantId, projectId, icpProfileId, weeklyTarget, runId, triggeredByUserId } = job.data;
  const log = logger.child({ tenantId, projectId, runId, jobId: job.id });

  // Live Discovery Progress Center fix: runDiscoveryPipelineForProject
  // already catches and records its OWN failures (marks the run 'failed'
  // with a real error_message before returning), but nothing previously
  // caught a failure in THIS function's own setup — the module loads, the
  // audit INSERT, or withTenantContext acquiring/rolling back its
  // connection. Any of those throwing left the run stuck on 'running'
  // forever with no row ever updated (confirmed gap). This try/catch
  // closes it: on any error reaching here, mark the run failed in a fresh
  // transaction (the original one may already be aborted) before
  // re-throwing, so BullMQ's own 'failed' event/logging below is unchanged.
  try {
    const [discoveryRun, leadQualification, companyIcpMatching, hunterContactDiscovery, contactCorrespondenceVerification] =
      await Promise.all([
        loadDiscoveryRunModule(),
        loadLeadQualificationModule(),
        loadCompanyIcpMatchingModule(),
        loadHunterContactDiscoveryModule(),
        loadContactCorrespondenceVerificationModule(),
      ]);

    await withTenantContext(tenantId, async (tenantDb) => {
      // Audit trail for "who triggered this and why" (Sprint 1 Task 4's
      // run-history needs to be able to tell a manual run apart from a
      // scheduled one) — recorded via the EXISTING pipeline_stage_executions
      // table rather than a new audit table or a new weekly_discovery_runs
      // column, per the task's "reuse existing job/audit infrastructure"
      // instruction.
      await tenantDb.query(
        `INSERT INTO pipeline_stage_executions
           (tenant_id, project_id, organization_id, weekly_discovery_run_id, stage, status, detail, started_at, completed_at)
         VALUES ($1, $2, NULL, $3, 'discovery', 'succeeded', $4::jsonb, now(), now())`,
        [
          tenantId,
          projectId,
          runId,
          JSON.stringify({ triggerSource: "manual", triggeredByUserId }),
        ],
      );

      const outcome = await runDiscoveryPipelineForProject(
        tenantDb,
        {
          tenant_id: tenantId,
          project_id: projectId,
          icp_profile_id: icpProfileId,
          weekly_target: weeklyTarget,
          // schedule_day_of_week/schedule_hour_utc/timezone only drive
          // isScheduledSlotDue() — the SCHEDULED cron's own "is it this
          // project's weekly slot right now" gate (weeklyDiscoveryCron.ts).
          // This manual trigger deliberately bypasses that gate entirely (it
          // runs on-demand, not on a schedule) and runDiscoveryPipelineForProject
          // itself never reads these three fields, so the table's own real
          // column defaults (719_create_weekly_discovery_automation.sql) are
          // honest, inert placeholders here, not a fabricated schedule.
          schedule_day_of_week: 1,
          schedule_hour_utc: 6,
          timezone: "UTC",
        },
        runId,
        { discoveryRun, leadQualification, companyIcpMatching, hunterContactDiscovery, contactCorrespondenceVerification },
      );

      log.info(outcome, "manual discovery trigger: pipeline run finished");
    });
  } catch (err) {
    log.error({ err }, "manual discovery trigger: job failed — marking run failed so it never stays stuck on 'running'");
    await withTenantContext(tenantId, (tenantDb) =>
      tenantDb.query(
        `UPDATE weekly_discovery_runs SET status = 'failed', error_message = $2, completed_at = now()
         WHERE id = $1 AND status NOT IN ('completed', 'failed', 'partial')`,
        [runId, err instanceof Error ? err.message : "Manual discovery run failed unexpectedly."],
      ),
    ).catch((updateErr) => {
      log.error({ err: updateErr }, "manual discovery trigger: also failed to mark the run as failed after the original crash");
    });
    throw err;
  }
}

export function startManualDiscoveryWorker(): Worker<ManualDiscoveryJobData> {
  const worker = new Worker<ManualDiscoveryJobData>(MANUAL_DISCOVERY_QUEUE_NAME, processManualDiscoveryJob, {
    connection: createRedisConnection(),
    concurrency: 2,
  });

  worker.on("completed", (job) => {
    logger.info({ jobId: job.id, runId: job.data.runId }, "manual discovery trigger job completed");
  });
  worker.on("failed", (job, err) => {
    logger.error({ jobId: job?.id, runId: job?.data.runId, err }, "manual discovery trigger job failed");
  });

  return worker;
}
