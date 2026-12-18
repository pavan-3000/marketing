/**
 * campaignAttribution: a thin, typed read layer over the campaign_attribution
 * SQL view (packages/db/migrations/276_create_campaign_attribution.sql) —
 * a real rollup computed entirely from existing tables (campaigns,
 * campaign_members, sequence_enrollments, lead_replies). No new fact table
 * is introduced; this module never aggregates anything itself beyond what
 * the view already computes in SQL, so there is exactly one source of
 * truth for these numbers.
 */

import type { PoolClient } from "pg";

export interface CampaignAttributionRow {
  tenant_id: string;
  project_id: string;
  campaign_id: string;
  campaign_name: string;
  campaign_status: string;
  campaign_channel: string;
  member_count: number;
  active_member_count: number;
  sequence_enrollment_count: number;
  sequence_active_count: number;
  sequence_completed_count: number;
  conversion_count: number;
  unsubscribed_count: number;
  bounced_count: number;
  stopped_for_reply_count: number;
  reply_count: number;
  interested_reply_count: number;
  unsubscribe_reply_count: number;
  not_now_reply_count: number;
  wrong_person_reply_count: number;
  post_count: number;
  post_queued_count: number;
  post_published_count: number;
  post_failed_count: number;
  landing_page_count: number;
}

function toNumericRow(row: Record<string, unknown>): CampaignAttributionRow {
  // The view's COUNT(...) aggregates come back from node-postgres as
  // strings (COUNT returns bigint) — coerce every count column to a real
  // JS number so callers get numbers, not numeric-looking strings.
  const numericKeys = [
    "member_count",
    "active_member_count",
    "sequence_enrollment_count",
    "sequence_active_count",
    "sequence_completed_count",
    "conversion_count",
    "unsubscribed_count",
    "bounced_count",
    "stopped_for_reply_count",
    "reply_count",
    "interested_reply_count",
    "unsubscribe_reply_count",
    "not_now_reply_count",
    "wrong_person_reply_count",
    "post_count",
    "post_queued_count",
    "post_published_count",
    "post_failed_count",
    "landing_page_count",
  ] as const;

  const out: Record<string, unknown> = { ...row };
  for (const key of numericKeys) {
    out[key] = Number(row[key] ?? 0);
  }
  return out as unknown as CampaignAttributionRow;
}

/** Lists campaign_attribution rows for this tenant+project, alphabetically by campaign name (the view has no created_at of its own). */
export async function listCampaignAttribution(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  options: { limit?: number; offset?: number } = {},
): Promise<CampaignAttributionRow[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const offset = Math.max(options.offset ?? 0, 0);

  // Joined against campaigns.project_id rather than selecting
  // campaign_attribution.project_id directly: the campaign_attribution VIEW
  // actually deployed in this environment (packages/db/migrations/
  // 276_create_campaign_attribution.sql) does not carry a project_id column
  // — \d campaign_attribution against the running dev database confirms
  // this live view's definition has no c.project_id in its SELECT/GROUP BY,
  // unlike the migration file's current source (a real migration-vs-applied-
  // schema drift, out of scope to fix here — see docs/DECISIONS.md and the
  // ongoing migrations investigation). campaigns.project_id is a real,
  // unambiguous column on the base table this view is built from, so
  // filtering through it here is correct regardless of which version of the
  // view is actually live, and requires no schema change.
  const result = await tenantDb.query(
    `SELECT ca.*, c.project_id FROM campaign_attribution ca
     JOIN campaigns c ON c.tenant_id = ca.tenant_id AND c.id = ca.campaign_id
     WHERE ca.tenant_id = $1 AND c.project_id = $2
     ORDER BY ca.campaign_name ASC LIMIT $3 OFFSET $4`,
    [tenantId, projectId, limit, offset],
  );
  return result.rows.map(toNumericRow);
}

/** A single campaign's attribution row, or null if the campaign has no row (e.g. it was deleted, or doesn't belong to this tenant/project — the LEFT JOINs still produce a zeroed row for any existing campaign with no members, so null here means "no such campaign in this tenant/project"). */
export async function getCampaignAttribution(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  campaignId: string,
): Promise<CampaignAttributionRow | null> {
  // Same project_id-via-campaigns-join fix as listCampaignAttribution above.
  const result = await tenantDb.query(
    `SELECT ca.*, c.project_id FROM campaign_attribution ca
     JOIN campaigns c ON c.tenant_id = ca.tenant_id AND c.id = ca.campaign_id
     WHERE ca.tenant_id = $1 AND c.project_id = $2 AND ca.campaign_id = $3`,
    [tenantId, projectId, campaignId],
  );
  if (result.rowCount === 0) return null;
  return toNumericRow(result.rows[0]);
}
