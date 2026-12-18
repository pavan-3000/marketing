import type { PoolClient } from "pg";
import { runOptional } from "./pgOptional.js";
import { emitWorkflowEvent } from "./workflowEvents.js";

/**
 * AI Audience Segmentation (spec section 6) — a fixed, code-defined set of
 * named segments (see migration 740's own doc comment for why there's no
 * per-tenant definitions table), each computed from real, already-persisted
 * evidence (site_sessions/site_events, leads, lead_scores, deals). Never
 * infers personal information or buying intent without that evidence — a
 * segment a project simply has no qualifying rows for returns an empty
 * array, never a guessed member.
 *
 * This is deliberately separate from behavioralSegmentation.ts (ad-hoc,
 * on-demand, rule-array based, no persistence) — that module is unchanged
 * and still used wherever a caller wants a custom one-off segment; this
 * module is for the fixed list of segments this spec names, persisted so
 * membership has history and a real "why" per member.
 */

export type SegmentKey =
  | "new_visitors"
  | "engaged_visitors"
  | "new_leads"
  | "high_intent_leads"
  | "returning_prospects"
  | "existing_customers"
  | "inactive_customers";

export const SEGMENT_KEYS: SegmentKey[] = [
  "new_visitors",
  "engaged_visitors",
  "new_leads",
  "high_intent_leads",
  "returning_prospects",
  "existing_customers",
  "inactive_customers",
];

export interface SegmentMemberDraft {
  entityType: "lead" | "visitor";
  entityId: string;
  reason: string;
  evidence: Record<string, unknown>;
}

const NEW_WINDOW_DAYS = 7;
const ENGAGED_EVENT_THRESHOLD = 3;
const ENGAGED_WINDOW_DAYS = 30;
const HIGH_INTENT_SCORE_THRESHOLD = 70;
const INACTIVE_WINDOW_DAYS = 90;

/** new_visitors: a visitor whose FIRST-EVER real session (site_sessions) started within the last 7 days, and who has not yet submitted a lead. */
async function computeNewVisitors(tenantDb: PoolClient, tenantId: string, projectId: string): Promise<SegmentMemberDraft[]> {
  const result = await runOptional<{ visitor_id: string; first_seen: string }>(
    tenantDb,
    `SELECT visitor_id, min(started_at) AS first_seen
     FROM site_sessions
     WHERE tenant_id = $1 AND project_id = $2 AND is_bot = false
     GROUP BY visitor_id
     HAVING min(started_at) >= now() - interval '${NEW_WINDOW_DAYS} days'
       AND NOT EXISTS (
         SELECT 1 FROM leads l WHERE l.tenant_id = $1 AND l.project_id = $2 AND l.visitor_id = site_sessions.visitor_id
       )`,
    [tenantId, projectId],
    "site_sessions",
  );
  if (result.degraded) return [];
  return result.rows.map((r) => ({
    entityType: "visitor" as const,
    entityId: r.visitor_id,
    reason: `First seen on this site on ${new Date(r.first_seen).toLocaleDateString()} — no lead captured yet.`,
    evidence: { firstSeenAt: r.first_seen },
  }));
}

/** engaged_visitors: a visitor with at least 3 real tracked events in the last 30 days, no lead captured yet. */
async function computeEngagedVisitors(tenantDb: PoolClient, tenantId: string, projectId: string): Promise<SegmentMemberDraft[]> {
  const result = await runOptional<{ visitor_id: string; event_count: number }>(
    tenantDb,
    `SELECT s.visitor_id, count(e.id)::int AS event_count
     FROM site_sessions s
     JOIN site_events e ON e.session_id = s.session_id AND e.tenant_id = s.tenant_id AND e.project_id = s.project_id
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false
       AND e.occurred_at >= now() - interval '${ENGAGED_WINDOW_DAYS} days'
     GROUP BY s.visitor_id
     HAVING count(e.id) >= ${ENGAGED_EVENT_THRESHOLD}
       AND NOT EXISTS (
         SELECT 1 FROM leads l WHERE l.tenant_id = $1 AND l.project_id = $2 AND l.visitor_id = s.visitor_id
       )`,
    [tenantId, projectId],
    "site_events",
  );
  if (result.degraded) return [];
  return result.rows.map((r) => ({
    entityType: "visitor" as const,
    entityId: r.visitor_id,
    reason: `${r.event_count} tracked event(s) in the last ${ENGAGED_WINDOW_DAYS} days — no lead captured yet.`,
    evidence: { eventCount: r.event_count, windowDays: ENGAGED_WINDOW_DAYS },
  }));
}

/** new_leads: a lead captured within the last 7 days, still in its initial 'new' status. */
async function computeNewLeads(tenantDb: PoolClient, tenantId: string, projectId: string): Promise<SegmentMemberDraft[]> {
  const result = await runOptional<{ id: string; created_at: string }>(
    tenantDb,
    `SELECT id, created_at FROM leads
     WHERE tenant_id = $1 AND project_id = $2 AND status = 'new' AND created_at >= now() - interval '${NEW_WINDOW_DAYS} days'`,
    [tenantId, projectId],
    "leads",
  );
  if (result.degraded) return [];
  return result.rows.map((r) => ({
    entityType: "lead" as const,
    entityId: r.id,
    reason: `Captured on ${new Date(r.created_at).toLocaleDateString()}, not yet qualified.`,
    evidence: { createdAt: r.created_at },
  }));
}

/** high_intent_leads: a lead with a real computed lead_scores row at or above the threshold — never a guessed score. */
async function computeHighIntentLeads(tenantDb: PoolClient, tenantId: string, projectId: string): Promise<SegmentMemberDraft[]> {
  const result = await runOptional<{ lead_id: string; total_score: string; why_summary: string }>(
    tenantDb,
    `SELECT lead_id, total_score, why_summary FROM lead_scores
     WHERE tenant_id = $1 AND project_id = $2 AND total_score >= ${HIGH_INTENT_SCORE_THRESHOLD}`,
    [tenantId, projectId],
    "lead_scores",
  );
  if (result.degraded) return [];
  return result.rows.map((r) => ({
    entityType: "lead" as const,
    entityId: r.lead_id,
    reason: `Lead score ${Math.round(Number(r.total_score))}/100${r.why_summary ? `: ${r.why_summary}` : ""}`,
    evidence: { totalScore: Number(r.total_score) },
  }));
}

/** returning_prospects: a still-active lead (new/qualified) correlated to more than one distinct real session — i.e. came back after first contact. */
async function computeReturningProspects(tenantDb: PoolClient, tenantId: string, projectId: string): Promise<SegmentMemberDraft[]> {
  const result = await runOptional<{ id: string; session_count: number }>(
    tenantDb,
    `SELECT l.id, count(DISTINCT s.session_id)::int AS session_count
     FROM leads l
     JOIN site_sessions s ON s.tenant_id = l.tenant_id AND s.project_id = l.project_id AND s.visitor_id = l.visitor_id
     WHERE l.tenant_id = $1 AND l.project_id = $2 AND l.status IN ('new', 'qualified') AND l.visitor_id IS NOT NULL
     GROUP BY l.id
     HAVING count(DISTINCT s.session_id) > 1`,
    [tenantId, projectId],
    "site_sessions",
  );
  if (result.degraded) return [];
  return result.rows.map((r) => ({
    entityType: "lead" as const,
    entityId: r.id,
    reason: `Returned across ${r.session_count} real tracked session(s) since being captured.`,
    evidence: { sessionCount: r.session_count },
  }));
}

/** existing_customers: a lead with at least one real 'won' deal. */
async function computeExistingCustomers(tenantDb: PoolClient, tenantId: string, projectId: string): Promise<SegmentMemberDraft[]> {
  const result = await runOptional<{ lead_id: string; won_at: string }>(
    tenantDb,
    `SELECT DISTINCT ON (lead_id) lead_id, stage_changed_at AS won_at
     FROM deals WHERE tenant_id = $1 AND project_id = $2 AND stage = 'won'
     ORDER BY lead_id, stage_changed_at DESC`,
    [tenantId, projectId],
    "deals",
  );
  if (result.degraded) return [];
  return result.rows.map((r) => ({
    entityType: "lead" as const,
    entityId: r.lead_id,
    reason: `A deal was won on ${new Date(r.won_at).toLocaleDateString()}.`,
    evidence: { wonAt: r.won_at },
  }));
}

/** inactive_customers: an existing customer (won deal) whose visitor/session activity has had nothing for 90+ days — degrades honestly to an empty result if no session correlation exists for a won-deal lead (never guesses inactivity without real evidence of absence). */
async function computeInactiveCustomers(tenantDb: PoolClient, tenantId: string, projectId: string): Promise<SegmentMemberDraft[]> {
  const result = await runOptional<{ lead_id: string; last_seen: string | null }>(
    tenantDb,
    `SELECT DISTINCT ON (d.lead_id) d.lead_id, max(s.started_at) OVER (PARTITION BY d.lead_id) AS last_seen
     FROM deals d
     LEFT JOIN leads l ON l.id = d.lead_id AND l.tenant_id = d.tenant_id
     LEFT JOIN site_sessions s ON s.tenant_id = d.tenant_id AND s.project_id = d.project_id AND s.visitor_id = l.visitor_id
     WHERE d.tenant_id = $1 AND d.project_id = $2 AND d.stage = 'won'`,
    [tenantId, projectId],
    "deals",
  );
  if (result.degraded) return [];
  const cutoff = Date.now() - INACTIVE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  return result.rows
    .filter((r) => !r.last_seen || new Date(r.last_seen).getTime() < cutoff)
    .map((r) => ({
      entityType: "lead" as const,
      entityId: r.lead_id,
      reason: r.last_seen
        ? `No real tracked activity since ${new Date(r.last_seen).toLocaleDateString()} (90+ days).`
        : `No real tracked site activity has ever been correlated to this customer.`,
      evidence: { lastSeenAt: r.last_seen },
    }));
}

const SEGMENT_COMPUTERS: Record<SegmentKey, (tenantDb: PoolClient, tenantId: string, projectId: string) => Promise<SegmentMemberDraft[]>> = {
  new_visitors: computeNewVisitors,
  engaged_visitors: computeEngagedVisitors,
  new_leads: computeNewLeads,
  high_intent_leads: computeHighIntentLeads,
  returning_prospects: computeReturningProspects,
  existing_customers: computeExistingCustomers,
  inactive_customers: computeInactiveCustomers,
};

export async function computeSegment(
  segmentKey: SegmentKey,
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
): Promise<SegmentMemberDraft[]> {
  return SEGMENT_COMPUTERS[segmentKey](tenantDb, tenantId, projectId);
}

export interface SegmentRecomputeSummary {
  segmentKey: SegmentKey;
  joined: number;
  left: number;
  total: number;
}

/**
 * The one real recompute implementation — diffs a freshly-computed
 * membership set against the persisted rows and upserts/deletes
 * accordingly, firing a real "segment_joined" workflow event for every
 * genuinely NEW lead membership (never on an unchanged refresh). Shared by
 * both the on-demand POST /audience-segments/recompute route and the
 * scheduled apps/worker/src/cron/audienceSegmentRecomputeCron.ts — one real
 * implementation, not two.
 */
export async function recomputeAudienceSegments(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
): Promise<SegmentRecomputeSummary[]> {
  const summary: SegmentRecomputeSummary[] = [];

  for (const segmentKey of SEGMENT_KEYS) {
    const fresh = await computeSegment(segmentKey, tenantDb, tenantId, projectId);
    const freshIds = new Set(fresh.map((m) => m.entityId));

    const existingResult = await tenantDb.query<{ entity_id: string }>(
      `SELECT entity_id FROM audience_segment_memberships WHERE tenant_id = $1 AND project_id = $2 AND segment_key = $3`,
      [tenantId, projectId, segmentKey],
    );
    const existingIds = new Set(existingResult.rows.map((r) => r.entity_id));

    const toRemove = [...existingIds].filter((id) => !freshIds.has(id));
    if (toRemove.length > 0) {
      await tenantDb.query(
        `DELETE FROM audience_segment_memberships WHERE tenant_id = $1 AND project_id = $2 AND segment_key = $3 AND entity_id = ANY($4::text[])`,
        [tenantId, projectId, segmentKey, toRemove],
      );
    }

    let joined = 0;
    for (const member of fresh) {
      const isNew = !existingIds.has(member.entityId);
      await tenantDb.query(
        `INSERT INTO audience_segment_memberships (tenant_id, project_id, segment_key, entity_type, entity_id, reason, evidence, last_computed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, now())
         ON CONFLICT (project_id, segment_key, entity_type, entity_id)
         DO UPDATE SET reason = EXCLUDED.reason, evidence = EXCLUDED.evidence, last_computed_at = now()`,
        [tenantId, projectId, segmentKey, member.entityType, member.entityId, member.reason, JSON.stringify(member.evidence)],
      );
      if (isNew) {
        joined++;
        if (member.entityType === "lead") {
          await emitWorkflowEvent(tenantDb, tenantId, projectId, "segment_joined", {
            leadId: member.entityId,
            segmentKey,
          });
        }
      }
    }

    summary.push({ segmentKey, joined, left: toRemove.length, total: fresh.length });
  }

  return summary;
}
