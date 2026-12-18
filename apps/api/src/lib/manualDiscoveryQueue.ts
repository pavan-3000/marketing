/**
 * Sprint 1 Task 3 — manual single-project discovery trigger. BullMQ enqueue
 * side, following the EXACT same pattern as ../lib/websiteIntelligenceQueue.ts
 * (a dedicated Queue + enqueue* helper here in apps/api, consumed by a
 * Worker in apps/worker/src/jobs/manualDiscoveryJob.ts). Kept as a new,
 * dedicated queue name (not AGENT_RUN_QUEUE_NAME) for the same reason
 * websiteIntelligenceSnapshotQueue.ts gives: this is a different job shape
 * (a whole discovery+qualification pipeline run, not a single agent
 * execution), and it should be retryable/inspectable independently of
 * agent_executions.
 *
 * The actual pipeline work (discover -> verify -> ICP-match ->
 * decision-maker -> contact-enrich/verify -> qualify) is NOT duplicated
 * here — the worker-side job processor calls the exact same
 * runDiscoveryPipelineForProject() that apps/worker/src/cron/
 * weeklyDiscoveryCron.ts's scheduled tick calls. This file only enqueues.
 */
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { env } from "../config/env.js";

export const MANUAL_DISCOVERY_QUEUE_NAME = "manual-discovery-trigger";

export interface ManualDiscoveryJobData {
  tenantId: string;
  projectId: string;
  icpProfileId: string;
  weeklyTarget: number;
  runId: string;
  triggeredByUserId: string;
}

const connection = new Redis(env.redisUrl, { maxRetriesPerRequest: null });

export const manualDiscoveryQueue = new Queue<ManualDiscoveryJobData>(MANUAL_DISCOVERY_QUEUE_NAME, { connection });

export async function enqueueManualDiscoveryRun(data: ManualDiscoveryJobData): Promise<void> {
  await manualDiscoveryQueue.add("run", data, {
    jobId: data.runId, // one BullMQ job per weekly_discovery_runs row id — a duplicate enqueue for the same run is deduped by BullMQ itself as a second layer under the DB-level idempotency guard.
    removeOnComplete: 1000,
    removeOnFail: 1000,
    attempts: 1, // a failed run is recorded as weekly_discovery_runs.status='failed' with error_message set (see runDiscoveryPipelineForProject) — never silently auto-retried, same "a human can see exactly what happened" principle weeklyDiscoveryCron.ts documents for the scheduled path.
  });
}
