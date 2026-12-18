import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "../db.js";
import { logger } from "../logger.js";

/**
 * audienceSegmentRecomputeCron: the real recurring caller for
 * apps/api/src/lib/audienceSegments.ts's recomputeAudienceSegments — the
 * same function POST .../audience-segments/recompute calls on demand.
 * Closes the "scheduled recomputation should use existing workers" gap
 * called out when persisted audience segmentation was first built (it was
 * on-demand only). No new recompute logic lives here — one real
 * implementation, reused.
 *
 * Follows the EXACT SAME real worker-side periodic-loop + cross-app
 * dynamic-import pattern as sequenceSchedulerCron.ts and
 * workflowTriggerCron.ts (see either's header comment for the full
 * reasoning): no BullMQ repeatable-job infra exists for this kind of
 * cross-tenant periodic scan, and there's no shared-package convention for
 * one app importing another app's own /lib code at the TypeScript level,
 * so the REAL, already-built recomputeAudienceSegments is loaded straight
 * from apps/api's compiled output at runtime. Requires apps/api to have
 * been built before apps/worker starts (already true for every
 * deploy/build path in this repo).
 *
 * INTERVAL CHOICE: every 30 minutes by default — segment membership (new
 * visitor/lead/score/deal state) changes far less often than sequence due
 * steps, so a coarser tick than the 15-minute sequence scheduler is
 * appropriate; still frequent enough that a "segment_joined" workflow
 * trigger (e.g. notifying a rep when a lead becomes high-intent) fires
 * within a reasonable window of the real underlying change.
 */

export interface SegmentRecomputeSummaryLike {
  segmentKey: string;
  joined: number;
  left: number;
  total: number;
}

type RecomputeAudienceSegmentsFn = (
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
) => Promise<SegmentRecomputeSummaryLike[]>;

const AUDIENCE_SEGMENTS_MODULE_PATH = "../../../api/dist/lib/audienceSegments.js";

async function loadRecomputeAudienceSegments(): Promise<RecomputeAudienceSegmentsFn> {
  const mod = (await import(AUDIENCE_SEGMENTS_MODULE_PATH)) as { recomputeAudienceSegments: RecomputeAudienceSegmentsFn };
  return mod.recomputeAudienceSegments;
}

export interface SegmentableProjectRow {
  tenant_id: string;
  project_id: string;
}

/**
 * Finds every distinct (tenant_id, project_id) pair with at least one real
 * lead — i.e. every project where segment membership could plausibly have
 * something to say. A project with zero leads ever captured has nothing
 * for new_leads/high_intent_leads/returning_prospects/existing_customers/
 * inactive_customers to compute (new_visitors/engaged_visitors need real
 * site_sessions, not leads, but a project tracking visitors without ever
 * capturing a lead is the rare case this coarse, cheap scope intentionally
 * doesn't chase on every tick — it is still reachable via the on-demand
 * POST /audience-segments/recompute route).
 *
 * First Customer Production Readiness audit (P0.3) finding: this used to
 * run a raw `SELECT ... FROM leads` directly against the pool, under the
 * documented assumption that apps/worker connects as a superuser that
 * bypasses RLS. That assumption was already false — apps/worker connects
 * as `devlaunch_app` (migration 321_create_app_role.sql, NOSUPERUSER/
 * NOBYPASSRLS, a deliberate prior security fix) — so this query silently
 * returned zero rows on every tick (confirmed live: 83 real leads existed,
 * 0 segment memberships were ever produced by this cron). Fixed by calling
 * `find_projects_with_leads()` (migration
 * 748_add_rls_safe_cross_tenant_scan_functions.sql), a narrowly-scoped
 * SECURITY DEFINER function that correctly crosses RLS for exactly this
 * one "which tenant/project pairs have work" scan, without granting
 * `devlaunch_app` any broader bypass.
 */
export async function findProjectsWithLeads(pool: Pick<Pool, "query">): Promise<SegmentableProjectRow[]> {
  const result = await pool.query<SegmentableProjectRow>(`SELECT * FROM find_projects_with_leads()`);
  return result.rows;
}

export async function runAudienceSegmentRecomputeTick(
  pool: Pick<Pool, "query">,
): Promise<{ projectsChecked: number; totalJoined: number; totalLeft: number }> {
  const recomputeAudienceSegments = await loadRecomputeAudienceSegments();
  const projects = await findProjectsWithLeads(pool);

  let totalJoined = 0;
  let totalLeft = 0;

  for (const { tenant_id: tenantId, project_id: projectId } of projects) {
    try {
      const summary = await withTenantContext(tenantId, (client) => recomputeAudienceSegments(client, tenantId, projectId));
      for (const s of summary) {
        totalJoined += s.joined;
        totalLeft += s.left;
      }
    } catch (err) {
      // One tenant/project's failure must never stop the rest of the batch
      // — same "never fail the whole batch" principle every other cron in
      // this file's family (sequenceSchedulerCron, stalledDealCron,
      // workflowTriggerCron) already follows.
      logger.error({ err, tenantId, projectId }, "audience segment recompute: failed for this project");
    }
  }

  return { projectsChecked: projects.length, totalJoined, totalLeft };
}

const DEFAULT_INTERVAL_MS = Number(process.env.AUDIENCE_SEGMENT_RECOMPUTE_INTERVAL_MS ?? 30 * 60 * 1000); // every 30 minutes

export function startAudienceSegmentRecomputeCron(pool: Pick<Pool, "query">): ReturnType<typeof setInterval> {
  const run = (): void => {
    runAudienceSegmentRecomputeTick(pool)
      .then(({ projectsChecked, totalJoined, totalLeft }) => {
        if (totalJoined > 0 || totalLeft > 0) {
          logger.info({ projectsChecked, totalJoined, totalLeft }, "audience segment recompute tick updated segment membership");
        }
      })
      .catch((err) => logger.error({ err }, "audience segment recompute tick failed"));
  };

  run();
  return setInterval(run, DEFAULT_INTERVAL_MS);
}
