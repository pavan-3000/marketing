// Loads .env into process.env before anything else — same fix and same
// reasoning as apps/api/src/index.ts's own doc comment (this process had
// the identical gap: nothing anywhere ever called dotenv's loader).
//
// CORRECTION: the bare `"dotenv/config"` side-effect import only loads
// `${process.cwd()}/.env`, not the repo-root .env this process actually
// needs — confirmed as a real bug (see apps/api/src/index.ts's own doc
// comment for the full story). Fixed the same way: resolve the path
// explicitly, anchored to this compiled file's own location
// (apps/worker/dist/index.js), not cwd.
import { config as loadDotenv } from "dotenv";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: path.resolve(__dirname, "../../../.env") });
// Sentry must be initialized before any other import that could throw (same
// convention as apps/api/src/index.ts — see that file's doc comment).
// SENTRY_DSN is read directly from process.env, not via config/env.js, so
// this stays the very first thing this process does.
import * as Sentry from "@sentry/node";

if (process.env.SENTRY_DSN) {
  // Explicit, not implicit: Sentry.init() is only ever called when a real
  // DSN is configured. Without SENTRY_DSN set, this block is skipped and
  // Sentry.init() is never called for this process.
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV,
    tracesSampleRate: 0.1,
  });
}

import { Worker, type Job } from "bullmq";
import { AGENT_RUN_QUEUE_NAME, createRedisConnection, type AgentRunJobData } from "./queue.js";
import { withTenantContext, pool, assertDatabaseRoleRespectsRls } from "./db.js";
import { getExecutor } from "./agents/registry.js";
import { logger } from "./logger.js";
import { startReportWorker } from "./reports/reportWorker.js";
import { startScheduleLoop } from "./reports/scheduleLoop.js";
import { startSequenceSchedulerCron } from "./jobs/sequenceSchedulerCron.js";
import { startInboxPollingCron } from "./jobs/inboxPollingCron.js";
import { startStalledDealCron } from "./jobs/stalledDealCron.js";
import { startWorkflowTriggerCron } from "./cron/workflowTriggerCron.js";
import { startAudienceSegmentRecomputeCron } from "./cron/audienceSegmentRecomputeCron.js";
import { startWeeklyDiscoveryCron } from "./cron/weeklyDiscoveryCron.js";
import { startWebsiteIntelligenceSnapshotWorker } from "./jobs/websiteIntelligenceSnapshotJob.js";
import { startExperimentActionExecutor } from "./jobs/experimentActionExecutor.js";
import { startOutreachExperimentConversionSync } from "./jobs/outreachExperimentConversionSync.js";
import { startManualDiscoveryWorker } from "./jobs/manualDiscoveryJob.js";

const connection = createRedisConnection();

void assertDatabaseRoleRespectsRls().catch((err) => {
  logger.error({ err }, "database role RLS check failed");
  process.exit(1);
});

async function processAgentRun(job: Job<AgentRunJobData>): Promise<void> {
  const { executionId, tenantId, agentId, input } = job.data;
  const log = logger.child({ executionId, tenantId, agentId, jobId: job.id });

  const executor = getExecutor(agentId);
  if (!executor) {
    log.error("unknown agentId, no executor registered");
    await withTenantContext(tenantId, async (client) => {
      await client.query(
        `UPDATE agent_executions
         SET status = 'failed', error = $2, finished_at = now()
         WHERE id = $1 AND tenant_id = $3`,
        [executionId, `Unknown agentId: ${agentId}`, tenantId],
      );
    });
    throw new Error(`Unknown agentId: ${agentId}`);
  }

  await withTenantContext(tenantId, async (client) => {
    await client.query(
      `UPDATE agent_executions
       SET status = 'running', started_at = now()
       WHERE id = $1 AND tenant_id = $2`,
      [executionId, tenantId],
    );
  });
  log.info("execution started");

  try {
    const output = await executor(input);
    await withTenantContext(tenantId, async (client) => {
      await client.query(
        `UPDATE agent_executions
         SET status = 'succeeded', output = $2::jsonb, finished_at = now()
         WHERE id = $1 AND tenant_id = $3`,
        [executionId, JSON.stringify(output ?? {}), tenantId],
      );
    });
    log.info("execution succeeded");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await withTenantContext(tenantId, async (client) => {
      await client.query(
        `UPDATE agent_executions
         SET status = 'failed', error = $2, finished_at = now()
         WHERE id = $1 AND tenant_id = $3`,
        [executionId, message, tenantId],
      );
    });
    log.error({ err }, "execution failed");
    Sentry.captureException(err);
    throw err;
  }
}

const worker = new Worker<AgentRunJobData>(AGENT_RUN_QUEUE_NAME, processAgentRun, {
  connection,
  concurrency: Number(process.env.WORKER_CONCURRENCY ?? 5),
});

worker.on("completed", (job) => {
  logger.info({ jobId: job.id }, "job completed");
});

worker.on("failed", (job, err) => {
  logger.error({ jobId: job?.id, err }, "job failed");
  Sentry.captureException(err);
});

logger.info({ queue: AGENT_RUN_QUEUE_NAME }, "worker started, waiting for jobs");

// Client PDF reports: a second BullMQ worker (its own queue, same process)
// for on-demand + scheduled report generation, plus the real periodic loop
// that finds due report_schedules rows and enqueues them. See
// apps/worker/src/reports/ for the full implementation and the explicit
// "no email is sent" limitation this environment has.
const reportWorker = startReportWorker();
const scheduleLoopHandle = startScheduleLoop(pool);
// Multi-channel campaign execution: a real recurring loop replacing the
// previous manual-trigger-only `POST /sequences/advance` limitation. See
// apps/worker/src/jobs/sequenceSchedulerCron.ts.
const sequenceSchedulerHandle = startSequenceSchedulerCron(pool);
// Stage 7 Phase 1 ("Outreach foundation"): real IMAP bounce/complaint
// detection + live reply ingestion, replacing the previous
// manual-paste-only reply path and the previously-nonexistent bounce
// detection. See apps/worker/src/jobs/inboxPollingCron.ts.
const inboxPollingCronHandle = startInboxPollingCron(pool);
// Sales pipeline follow-up automation: a real recurring loop replacing the
// previous manual-trigger-only `POST /deals/check-stalled` limitation. See
// apps/worker/src/jobs/stalledDealCron.ts.
const stalledDealCronHandle = startStalledDealCron(pool);
// Open-source-inspired upgrade round: native workflow automation trigger
// polling, async website-intelligence snapshot extraction, and deferred
// execution of approved growth-experiment winner actions. See
// docs/OPEN_SOURCE_IMPLEMENTATION_REPORT.md.
const workflowTriggerCronHandle = startWorkflowTriggerCron(pool);
// Strengthen-not-expand: scheduled audience-segment recomputation, reusing
// the existing on-demand recomputeAudienceSegments implementation. See
// apps/worker/src/cron/audienceSegmentRecomputeCron.ts.
const audienceSegmentRecomputeCronHandle = startAudienceSegmentRecomputeCron(pool);
// Stage 4/5 "Fully Automated Weekly Qualified Lead Generation" spec: weekly
// discovery scheduler for projects with automation enabled + an approved
// ICP. See apps/worker/src/cron/weeklyDiscoveryCron.ts.
const weeklyDiscoveryCronHandle = startWeeklyDiscoveryCron(pool);
const websiteIntelligenceSnapshotWorker = startWebsiteIntelligenceSnapshotWorker();
const experimentActionExecutorHandle = startExperimentActionExecutor(pool);
// Stage 7 Phase 4 ("Intelligence") section 15: correlates a real qualifying
// reply back to the email-subject-line experiment variant that was actually
// sent, recording the real conversion evaluateExperiment()/applyWinningVariant()
// need. See apps/worker/src/jobs/outreachExperimentConversionSync.ts.
const outreachExperimentConversionSyncHandle = startOutreachExperimentConversionSync(pool);
// Sprint 1 Task 3: on-demand single-project discovery trigger (POST
// .../discovery-automation/trigger), reusing the exact same pipeline as the
// scheduled weekly cron above. See apps/worker/src/jobs/manualDiscoveryJob.ts.
const manualDiscoveryWorker = startManualDiscoveryWorker();

async function shutdown(signal: string) {
  logger.info({ signal }, "shutting down worker");
  clearInterval(scheduleLoopHandle);
  clearInterval(sequenceSchedulerHandle);
  clearInterval(inboxPollingCronHandle);
  clearInterval(stalledDealCronHandle);
  clearInterval(workflowTriggerCronHandle);
  clearInterval(audienceSegmentRecomputeCronHandle);
  clearInterval(weeklyDiscoveryCronHandle);
  clearInterval(experimentActionExecutorHandle);
  clearInterval(outreachExperimentConversionSyncHandle);
  await worker.close();
  await reportWorker.close();
  await websiteIntelligenceSnapshotWorker.close();
  await manualDiscoveryWorker.close();
  await connection.quit().catch(() => undefined);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
