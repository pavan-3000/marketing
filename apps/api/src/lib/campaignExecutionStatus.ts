import type { PoolClient } from "pg";
import { logger } from "./logger.js";

/**
 * campaignExecutionStatus.ts — Stage 6 "campaign lifecycle" hardening.
 *
 * campaigns.status already had a real, human-decided approval lifecycle
 * (draft -> pending_approval -> approved | rejected -> archived, enforced by
 * routes/campaigns.ts's own SQL WHERE guards). Migration
 * 762_add_execution_states_to_campaigns.sql adds the missing EXECUTION
 * states (queued/running/published/sent/failed/paused/completed) this
 * module is the only writer of — never set from mere approval, only from
 * real evidence already recorded elsewhere:
 *   - social: postiz_social_posts.status (draft/pending_approval/approved/
 *     scheduled/queued/published/failed — postizIntegration.ts's own real
 *     publish/sync cycle, untouched by this module).
 *   - email: sequence_enrollments linked via sequences.campaign_id (the
 *     real advanceSequences.ts send engine, untouched by this module).
 *
 * Reuses the existing campaign_attribution SQL view (migration 276) for
 * these counts rather than re-deriving them — one source of truth, see
 * campaignAttribution.ts's own doc comment for why a join-around is needed
 * for this view's project_id drift.
 *
 * Forward-only and approval-respecting: a campaign not yet in 'approved' (or
 * a later execution state) is left untouched — this module never approves
 * anything itself. A 'paused' campaign (an explicit human action, see
 * routes/campaigns.ts's /pause) is also left untouched until resumed, so an
 * in-flight sync tick can never silently un-pause a campaign a human
 * deliberately stopped.
 */

const SYNCABLE_STATUSES = new Set(["approved", "queued", "running", "published", "sent", "failed", "completed"]);

interface CampaignExecutionRow {
  id: string;
  channel: string;
  status: string;
  post_count: number;
  post_queued_count: number;
  post_published_count: number;
  post_failed_count: number;
  sequence_enrollment_count: number;
  sequence_active_count: number;
  sequence_completed_count: number;
  bounced_count: number;
}

function deriveNextStatus(row: CampaignExecutionRow): string | null {
  if (row.channel === "social") {
    if (row.post_count === 0) return null; // approved, nothing created yet — stay as-is
    const terminalCount = row.post_published_count + row.post_failed_count;
    if (terminalCount < row.post_count) {
      // Something has been created but not everything has reached a real
      // terminal Postiz state yet.
      return row.post_count > terminalCount && (row.post_queued_count > 0 || terminalCount > 0) ? "running" : "queued";
    }
    if (row.post_failed_count === row.post_count) return "failed";
    if (row.post_published_count === row.post_count) return "published";
    return "completed"; // mixed published+failed outcome — honest, not a clean "published"
  }

  if (row.channel === "email" || row.channel === "other") {
    if (row.sequence_enrollment_count === 0) return null; // approved, no real enrollment evidence yet
    if (row.sequence_active_count > 0) return "running";
    // All enrollments this campaign's sequence(s) produced have finished.
    return row.bounced_count === 0 ? "sent" : "completed";
  }

  return null; // content/event/other channels: no real per-unit execution evidence exists yet to sync from
}

/**
 * Syncs every non-terminal, non-paused campaign in this tenant/project
 * against its own real linked execution evidence. Never throws — a
 * malformed row or query hiccup is logged and skipped, same "one tenant's
 * failure never stops the batch" convention as advanceSequences.ts/
 * checkStalledDeals.ts, since this is always called from inside an
 * already-running cron tick or request that must not be aborted by it.
 */
export async function syncCampaignExecutionStatusForProject(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
): Promise<{ synced: number; updated: number }> {
  let rows: CampaignExecutionRow[];
  try {
    const result = await tenantDb.query<CampaignExecutionRow>(
      `SELECT c.id, c.channel, c.status,
              COALESCE(ca.post_count, 0) AS post_count,
              COALESCE(ca.post_queued_count, 0) AS post_queued_count,
              COALESCE(ca.post_published_count, 0) AS post_published_count,
              COALESCE(ca.post_failed_count, 0) AS post_failed_count,
              COALESCE(ca.sequence_enrollment_count, 0) AS sequence_enrollment_count,
              COALESCE(ca.sequence_active_count, 0) AS sequence_active_count,
              COALESCE(ca.sequence_completed_count, 0) AS sequence_completed_count,
              COALESCE(ca.bounced_count, 0) AS bounced_count
       FROM campaigns c
       LEFT JOIN campaign_attribution ca ON ca.campaign_id = c.id
       WHERE c.tenant_id = $1 AND c.project_id = $2
         AND c.status = ANY($3::text[])`,
      [tenantId, projectId, Array.from(SYNCABLE_STATUSES)],
    );
    rows = result.rows.map((r) => ({
      ...r,
      post_count: Number(r.post_count),
      post_queued_count: Number(r.post_queued_count),
      post_published_count: Number(r.post_published_count),
      post_failed_count: Number(r.post_failed_count),
      sequence_enrollment_count: Number(r.sequence_enrollment_count),
      sequence_active_count: Number(r.sequence_active_count),
      sequence_completed_count: Number(r.sequence_completed_count),
      bounced_count: Number(r.bounced_count),
    }));
  } catch (err) {
    logger.warn({ err, tenantId, projectId }, "syncCampaignExecutionStatusForProject: failed to load campaigns");
    return { synced: 0, updated: 0 };
  }

  let updated = 0;
  for (const row of rows) {
    try {
      const next = deriveNextStatus(row);
      if (!next || next === row.status) continue;

      const result = await tenantDb.query(
        `UPDATE campaigns SET status = $3, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND status = $4 RETURNING id`,
        [row.id, tenantId, next, row.status],
      );
      if ((result.rowCount ?? 0) > 0) {
        updated++;
        await tenantDb.query(
          `INSERT INTO audit_events (tenant_id, actor_type, action, entity_type, entity_id, metadata)
           VALUES ($1, 'system', 'campaign.execution_status_synced', 'campaign', $2, $3::jsonb)`,
          [tenantId, row.id, JSON.stringify({ from: row.status, to: next })],
        );
      }
    } catch (err) {
      logger.warn({ err, tenantId, projectId, campaignId: row.id }, "syncCampaignExecutionStatusForProject: failed to sync one campaign, continuing");
    }
  }

  return { synced: rows.length, updated };
}
