import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "../db.js";
import { logger } from "../logger.js";

/**
 * outreachExperimentConversionSync: Stage 7 Phase 4 ("Intelligence") section
 * 15 — the real, missing link between an 'email_subject' growth_experiments
 * row (apps/api/src/lib/experimentEngine.ts) and the fact that a reply is
 * the actual real-world "conversion" this kind of experiment cares about.
 *
 * advanceSequences.ts's resolveEmailSubjectOverride (see that file) already
 * assigns each lead a real, stable per-visitor variant via
 * experimentEngine.ts's assignVariant — which durably records the exposure
 * in experiment_exposures (visitor_id = the lead's own id, as text). What
 * was still missing: nothing ever called recordConversion() for an
 * email_subject experiment, so evaluateExperiment() could never see a real
 * conversion-rate difference between variants, no matter how many replies
 * came in.
 *
 * WHY A SEPARATE POLLING JOB, NOT A HOOK INSIDE REPLY INGESTION: this
 * round's scope explicitly keeps classifyReply.ts / replyIngestion.ts
 * untouched (their classification/side-effect logic is off-limits to
 * modify). Rather than reaching into either of those files, this job
 * follows the exact same "poll for the real state and call the existing
 * engine function" pattern apps/worker/src/jobs/experimentActionExecutor.ts
 * already established for growth_experiment_actions: it finds
 * experiment_exposures rows for an 'email_subject' experiment whose visitor
 * (lead) now has a REAL qualifying reply (lead_replies) recorded strictly
 * after the real exposure timestamp, with no experiment_conversions row for
 * that exact (experiment, visitor) pair yet, and calls the existing, real
 * recordConversion() — never a second, parallel conversion-recording path.
 *
 * "Qualifying reply" reuses the EXACT SAME positive-reply definition
 * outreachRevenueAttribution.ts's module doc already documents and
 * verifies: intent IN ('positive_interest', 'meeting_request'), OR (for a
 * row recorded before the Phase 3 intent taxonomy existed, where intent IS
 * NULL) legacy classification = 'interested'. Reusing this exact definition
 * (rather than inventing a second "what counts as a positive reply" rule)
 * is a deliberate choice: a positive reply is the real, meaningful signal
 * an email-subject-line test should optimize for -- not "any reply at all"
 * (which would reward a subject line that merely provokes an angry
 * unsubscribe equally to one that provokes genuine interest).
 *
 * CROSS-APP IMPORT NOTE: identical situation to experimentActionExecutor.ts
 * -- recordConversion is defined in apps/api/src/lib/experimentEngine.ts, a
 * different app/package than this one. This dynamically imports the real,
 * already-built function from apps/api's compiled output
 * (apps/api/dist/lib/experimentEngine.js) at runtime, requiring apps/api to
 * already be built before apps/worker starts -- already true for every
 * build/deploy path in this repo.
 */

export interface ExperimentConversionCandidate {
  tenant_id: string;
  experiment_id: string;
  visitor_id: string;
}

type RecordConversionFn = (
  tenantDb: PoolClient,
  tenantId: string,
  experimentId: string,
  visitorId: string,
  metricValue?: number | null,
) => Promise<void>;

const EXPERIMENT_ENGINE_MODULE_PATH = "../../../api/dist/lib/experimentEngine.js";

async function loadRecordConversion(): Promise<RecordConversionFn> {
  const mod = (await import(EXPERIMENT_ENGINE_MODULE_PATH)) as { recordConversion: RecordConversionFn };
  return mod.recordConversion;
}

/**
 * Finds every (tenant, experiment, visitor) pair where:
 *   - the experiment is a real 'email_subject' experiment that has been (or
 *     still is) running -- 'running' or 'concluded' only; a 'draft'/
 *     'abandoned' experiment never had real exposures assigned by
 *     advanceSequences.ts, so there is nothing real to correlate.
 *   - a real experiment_exposures row exists for that visitor (this lead was
 *     genuinely sent a variant-assigned subject for this experiment).
 *   - a real lead_replies row exists for that same lead, received at or
 *     after the real exposed_at timestamp, classified as a qualifying
 *     positive reply (see module doc for the exact definition).
 *   - no experiment_conversions row has been recorded yet for this exact
 *     (experiment, visitor) pair -- recordConversion() itself has no
 *     uniqueness constraint (a visitor can convert more than once, see
 *     644_create_experiment_conversions.sql), so this NOT EXISTS guard is
 *     what keeps this poller idempotent across ticks: a reply already
 *     credited once is never re-recorded as a second conversion.
 *
 * Deliberately a cross-tenant raw scan (same documented pattern/rationale
 * as experimentActionExecutor.ts's findPendingExperimentActions /
 * stalledDealCron.ts's findProjectsWithNonTerminalDeals): this read-only
 * query only identifies WHICH rows have real work pending; the actual
 * recordConversion() write for each one still goes through a real
 * withTenantContext(tenantId, ...) below, same tenant-isolation guarantee
 * as every other write in this codebase.
 */
export async function findExperimentConversionCandidates(
  pool: Pick<Pool, "query">,
): Promise<ExperimentConversionCandidate[]> {
  const result = await pool.query<ExperimentConversionCandidate>(
    `SELECT DISTINCT ee.tenant_id, ee.experiment_id, ee.visitor_id
     FROM experiment_exposures ee
     JOIN growth_experiments ge ON ge.id = ee.experiment_id AND ge.tenant_id = ee.tenant_id
     JOIN lead_replies lr ON lr.tenant_id = ee.tenant_id
       AND lr.lead_id::text = ee.visitor_id
       AND lr.received_at >= ee.exposed_at
       AND (
         lr.intent IN ('positive_interest', 'meeting_request')
         OR (lr.intent IS NULL AND lr.classification = 'interested')
       )
     WHERE ge.target_entity_type = 'email_subject'
       AND ge.status IN ('running', 'concluded')
       AND NOT EXISTS (
         SELECT 1 FROM experiment_conversions ec
         WHERE ec.tenant_id = ee.tenant_id AND ec.experiment_id = ee.experiment_id AND ec.visitor_id = ee.visitor_id
       )`,
  );
  return result.rows;
}

/**
 * Runs one tick: finds every real pending (experiment, visitor) conversion
 * candidate and records it via the existing, real recordConversion(). One
 * candidate's failure never blocks the rest of the batch -- same "never
 * fail the whole batch" principle every other cross-tenant worker loop in
 * this codebase follows.
 */
export async function runOutreachExperimentConversionSyncTick(
  pool: Pick<Pool, "query">,
): Promise<{ candidatesFound: number; recorded: number }> {
  const recordConversion = await loadRecordConversion();
  const candidates = await findExperimentConversionCandidates(pool);

  let recorded = 0;
  for (const { tenant_id: tenantId, experiment_id: experimentId, visitor_id: visitorId } of candidates) {
    try {
      await withTenantContext(tenantId, (client) => recordConversion(client, tenantId, experimentId, visitorId));
      recorded += 1;
    } catch (err) {
      logger.error(
        { err, tenantId, experimentId, visitorId },
        "outreach experiment conversion sync: recordConversion failed for this candidate",
      );
    }
  }

  return { candidatesFound: candidates.length, recorded };
}

// Not time-sensitive in the way a send or an approval-decided action is --
// a reply being correlated to its experiment a few minutes late changes
// nothing about correctness. Every 5 minutes (same cadence as the IMAP
// inbox poller, since a real reply is the upstream signal this job is
// chained off of) is frequent enough without adding meaningful load.
const DEFAULT_INTERVAL_MS = Number(process.env.OUTREACH_EXPERIMENT_CONVERSION_SYNC_INTERVAL_MS ?? 5 * 60 * 1000);

export function startOutreachExperimentConversionSync(pool: Pick<Pool, "query">): ReturnType<typeof setInterval> {
  const run = (): void => {
    runOutreachExperimentConversionSyncTick(pool)
      .then(({ candidatesFound, recorded }) => {
        if (candidatesFound > 0) {
          logger.info({ candidatesFound, recorded }, "outreach experiment conversion sync tick processed candidates");
        }
      })
      .catch((err) => logger.error({ err }, "outreach experiment conversion sync tick failed"));
  };

  run();
  return setInterval(run, DEFAULT_INTERVAL_MS);
}
