import type { PoolClient } from "pg";
import { computeCacRoi, type CacResult, type RoiResult } from "./growthRevenueAnalytics.js";

/**
 * outreachRevenueAttribution.ts: Stage 7 Phase 3 ("Conversion") section C —
 * CRM/deal association + revenue attribution. A SEPARATE module from
 * growthRevenueAnalytics.ts (which already owns generic ad-spend CAC/ROI,
 * scoped to campaigns.spend) and from visitorRevenueAttribution.ts (which
 * owns the first-touch VISITOR -> channel rollup) — this module answers a
 * different, narrower question: of the leads this tenant's OUTREACH
 * (real, recorded communication_events sends) actually touched, how many
 * replied, booked a meeting, became an opportunity, and ultimately paid —
 * and for revenue specifically, never crediting outreach for a deal it
 * never actually touched.
 *
 * What already exists and is reused here, verbatim, never rebuilt:
 *   - communication_events (742_create_communication_events.sql, extended
 *     756 with bounced/complaint): the one real, append-only send-event
 *     ledger. event_type = 'message_attempted' is the FIRST event this
 *     pipeline ever logs for a real send attempt (apps/api/src/lib/
 *     outreachSender.ts-equivalent code logs it before anything else can
 *     follow) — so "distinct leads with >=1 message_attempted event" and
 *     "distinct leads with >=1 communication_events row of ANY type" are,
 *     in this codebase's real send pipeline, the SAME set (every row
 *     implies a message_attempted row already exists for that lead). This
 *     module uses message_attempted explicitly (matching the spec's own
 *     definition of "prospects targeted") as its one canonical
 *     "genuinely outreach-contacted" lead set, reused everywhere a
 *     rate-formula denominator or a revenue-attribution inclusion test is
 *     needed — never re-derived differently in two places.
 *   - lead_replies (058_create_lead_replies.sql, extended by
 *     757_add_reply_intent_and_meeting_requested.sql with `intent`): a
 *     reply counts as "positive" when intent IN
 *     ('positive_interest','meeting_request'), OR — for a row recorded
 *     before the Phase 3 taxonomy existed, where intent is NULL — when the
 *     legacy classification = 'interested'. This is an honest, documented
 *     extension of coverage to pre-existing rows, never a double-count
 *     (a row only ever has ONE of the two conditions true: either intent
 *     is set, or it's null and classification is checked instead).
 *   - meetings (280_create_meetings.sql, extended by 757 with status
 *     'requested'): "meetings booked" counts a meeting only once it has a
 *     REAL scheduled time — status NOT IN ('requested', 'cancelled'). A
 *     bare meeting-request with no time yet (see replyIngestion.ts's new
 *     meeting workflow) is a real, trackable ask, but it is not yet an
 *     actual booking; it becomes one the moment a human sets a real time
 *     (PATCH .../meetings/:id/reschedule moves it out of 'requested').
 *   - deals (278_create_deals.sql) + the `customers` VIEW it defines: the
 *     single source of truth for "won, and for how much". Verified via a
 *     real grep of this codebase (routes/deals.ts is the ONLY place that
 *     ever INSERTs a deals row) that a deals row only ever exists because a
 *     human deliberately created one via POST /deals — there is no
 *     automatic/speculative deal-creation path anywhere in this codebase
 *     (and this module never adds one: it only ever READS deals/customers,
 *     consistent with the Phase 3 spec's "never auto-create a deal from a
 *     reply alone" rule). So "opportunity created" is defined here as a
 *     deals row's mere EXISTENCE for an outreach-contacted lead, regardless
 *     of its current stage (including the default 'new') — a deal only
 *     exists at all because a human already decided this lead is a real
 *     opportunity, there is no "not really an opportunity yet" stage to
 *     exclude.
 *
 * The one rule this entire module exists to enforce (Phase 3 spec, verbatim):
 * "Do not attribute revenue merely because a contact was included in a
 * campaign — a lead only counts as outreach-attributed revenue if it has
 * REAL communication_events rows showing actual contact, not just
 * enrollment/targeting." campaign_members/sequence_enrollments (mere
 * enrollment/targeting) are never consulted here for this test — only
 * communication_events (a real, attempted send) is.
 *
 * Metric formulas (Phase 3 spec, verbatim, unique-contact denominators,
 * never message counts):
 *   Reply rate            = contacts with qualifying replies / eligible contacted contacts
 *   Positive reply rate    = contacts with positive replies    / eligible contacted contacts
 *   Meeting conversion     = meetings booked                   / eligible contacted contacts
 * "eligible contacted contacts" = the message_attempted lead set above.
 * When that denominator is 0, every rate is reported `not_available` with
 * an honest reason — same convention as growthRevenueAnalytics.ts's
 * computeCacRoi — never a fabricated 0%/NaN.
 *
 * All-time, not period-bounded (same documented convention as
 * visitorRevenueAttribution.ts) — revenue/pipeline attribution is
 * inherently cumulative, not a rolling-window number.
 */

export type RateMetric =
  | { value: number; numerator: number; denominator: number }
  | { value: "not_available"; reason: string };

export interface MessageEventCounts {
  messageAttempted: number;
  providerAccepted: number;
  delivered: number;
  opened: number;
  bounced: number;
  failed: number;
  complaint: number;
}

export interface OutreachRevenueAttribution {
  /** Distinct leads with >=1 communication_events row of type 'message_attempted' — the denominator for every rate below. */
  prospectsTargeted: number;
  /** Raw per-event-type counts, grouped, never conflated (a provider_accepted row is never counted as delivered, etc). */
  messages: MessageEventCounts;
  /** Distinct outreach-contacted leads with >=1 real lead_replies row (any classification/intent). */
  repliesTotal: number;
  /** Distinct outreach-contacted leads with >=1 "positive" reply — see module doc for the exact intent/classification definition. */
  positiveReplies: number;
  /** Distinct outreach-contacted leads with >=1 meetings row that has a REAL scheduled time (status NOT IN ('requested','cancelled')). */
  meetingsBooked: number;
  /** Distinct outreach-contacted leads with >=1 deals row (any stage) — see module doc for why 'new' is not excluded. */
  opportunitiesCreated: number;
  /** Total won deals in this tenant/project, regardless of contact history (context only — NOT used for outreachAttributedRevenue below). */
  dealsWonTotal: number;
  /** Of dealsWonTotal, how many belong to an outreach-contacted lead. */
  dealsWonOutreachAttributed: number;
  /** Sum of value_amount across every won deal (context only). */
  totalWonRevenue: number;
  /** Sum of value_amount across won deals belonging to an outreach-contacted lead ONLY — the real, honest "outreach-attributed revenue" number. */
  outreachAttributedRevenue: number;
  /** totalWonRevenue - outreachAttributedRevenue: won revenue this module deliberately does NOT credit to outreach. */
  excludedWonRevenue: number;
  excludedWonRevenueReason: string;
  replyRate: RateMetric;
  positiveReplyRate: RateMetric;
  meetingConversion: RateMetric;
  /** Verbatim, exact definitions used for each metric above — so a caller/reviewer never has to guess what "positive reply" or "opportunity" meant here. */
  definitions: {
    prospectsTargeted: string;
    positiveReply: string;
    meetingsBooked: string;
    opportunitiesCreated: string;
    outreachAttributedRevenue: string;
  };
}

const DEFINITIONS = {
  prospectsTargeted:
    "Distinct leads with at least one real communication_events row of event_type = 'message_attempted' (a genuine attempted send, not mere campaign enrollment/targeting).",
  positiveReply:
    "A lead_replies row where intent IN ('positive_interest','meeting_request'), OR (for a row recorded before the Phase 3 intent taxonomy existed, where intent IS NULL) the legacy classification = 'interested'.",
  meetingsBooked:
    "A meetings row with a REAL scheduled time — status NOT IN ('requested','cancelled'). A meeting-request with no time yet is tracked but not counted as 'booked' until a human sets a real time.",
  opportunitiesCreated:
    "A deals row exists for the lead (any stage, including 'new'). Verified via a direct grep of this codebase: routes/deals.ts is the ONLY place a deals row is ever created, always by explicit human action — there is no automatic/speculative deal-creation path, so a deal's mere existence already represents a genuine opportunity.",
  outreachAttributedRevenue:
    "Sum of value_amount for every won deal (customers view) whose lead has >=1 real communication_events row. A won deal whose lead has ZERO communication_events rows is excluded, even if that lead was enrolled/targeted in a campaign — enrollment alone is never treated as contact.",
};

interface EligibleContactedResult {
  prospectsTargeted: number;
}

async function queryProspectsTargeted(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
): Promise<EligibleContactedResult> {
  const result = await tenantDb.query<{ count: number }>(
    `SELECT count(DISTINCT lead_id)::int AS count
     FROM communication_events
     WHERE tenant_id = $1 AND project_id = $2 AND event_type = 'message_attempted'`,
    [tenantId, projectId],
  );
  return { prospectsTargeted: result.rows[0]?.count ?? 0 };
}

async function queryMessageEventCounts(tenantDb: PoolClient, tenantId: string, projectId: string): Promise<MessageEventCounts> {
  const result = await tenantDb.query<{ event_type: string; count: number }>(
    `SELECT event_type, count(*)::int AS count
     FROM communication_events
     WHERE tenant_id = $1 AND project_id = $2
     GROUP BY event_type`,
    [tenantId, projectId],
  );
  const byType = new Map(result.rows.map((r) => [r.event_type, Number(r.count)]));
  return {
    messageAttempted: byType.get("message_attempted") ?? 0,
    providerAccepted: byType.get("provider_accepted") ?? 0,
    delivered: byType.get("delivered") ?? 0,
    opened: byType.get("opened") ?? 0,
    bounced: byType.get("bounced") ?? 0,
    failed: byType.get("failed") ?? 0,
    complaint: byType.get("complaint") ?? 0,
  };
}

interface ReplyCounts {
  repliesTotal: number;
  positiveReplies: number;
}

async function queryReplyCounts(tenantDb: PoolClient, tenantId: string, projectId: string): Promise<ReplyCounts> {
  const result = await tenantDb.query<{ replies_total: number; positive_replies: number }>(
    `WITH eligible_contacted AS (
       SELECT DISTINCT lead_id FROM communication_events
       WHERE tenant_id = $1 AND project_id = $2 AND event_type = 'message_attempted'
     )
     SELECT
       count(DISTINCT lr.lead_id)::int AS replies_total,
       count(DISTINCT lr.lead_id) FILTER (
         WHERE lr.intent IN ('positive_interest', 'meeting_request')
            OR (lr.intent IS NULL AND lr.classification = 'interested')
       )::int AS positive_replies
     FROM lead_replies lr
     JOIN eligible_contacted ec ON ec.lead_id = lr.lead_id
     WHERE lr.tenant_id = $1 AND lr.project_id = $2`,
    [tenantId, projectId],
  );
  const row = result.rows[0];
  return {
    repliesTotal: Number(row?.replies_total ?? 0),
    positiveReplies: Number(row?.positive_replies ?? 0),
  };
}

async function queryMeetingsBooked(tenantDb: PoolClient, tenantId: string, projectId: string): Promise<number> {
  const result = await tenantDb.query<{ count: number }>(
    `WITH eligible_contacted AS (
       SELECT DISTINCT lead_id FROM communication_events
       WHERE tenant_id = $1 AND project_id = $2 AND event_type = 'message_attempted'
     )
     SELECT count(DISTINCT m.lead_id)::int AS count
     FROM meetings m
     JOIN eligible_contacted ec ON ec.lead_id = m.lead_id
     WHERE m.tenant_id = $1 AND m.project_id = $2 AND m.status NOT IN ('requested', 'cancelled')`,
    [tenantId, projectId],
  );
  return result.rows[0]?.count ?? 0;
}

async function queryOpportunitiesCreated(tenantDb: PoolClient, tenantId: string, projectId: string): Promise<number> {
  const result = await tenantDb.query<{ count: number }>(
    `WITH eligible_contacted AS (
       SELECT DISTINCT lead_id FROM communication_events
       WHERE tenant_id = $1 AND project_id = $2 AND event_type = 'message_attempted'
     )
     SELECT count(DISTINCT d.lead_id)::int AS count
     FROM deals d
     JOIN eligible_contacted ec ON ec.lead_id = d.lead_id
     WHERE d.tenant_id = $1 AND d.project_id = $2`,
    [tenantId, projectId],
  );
  return result.rows[0]?.count ?? 0;
}

interface WonDealRollup {
  dealsWonTotal: number;
  dealsWonOutreachAttributed: number;
  totalWonRevenue: number;
  outreachAttributedRevenue: number;
}

/**
 * The one query that actually proves the include/exclude rule: a won deal
 * (via the real `customers` view) is LEFT JOINed against the
 * message_attempted lead set — `ec.lead_id IS NULL` means "this won deal's
 * lead has ZERO real communication_events rows", excluded from
 * outreachAttributedRevenue (but still counted in the *Total context
 * figures, which are never filtered).
 */
async function queryWonDealRollup(tenantDb: PoolClient, tenantId: string, projectId: string): Promise<WonDealRollup> {
  const result = await tenantDb.query<{
    deals_won_total: number;
    deals_won_attributed: number;
    revenue_total: string | null;
    revenue_attributed: string | null;
  }>(
    `WITH eligible_contacted AS (
       SELECT DISTINCT lead_id FROM communication_events
       WHERE tenant_id = $1 AND project_id = $2 AND event_type = 'message_attempted'
     )
     SELECT
       count(*)::int AS deals_won_total,
       count(*) FILTER (WHERE ec.lead_id IS NOT NULL)::int AS deals_won_attributed,
       coalesce(sum(c.won_deal_value), 0) AS revenue_total,
       coalesce(sum(c.won_deal_value) FILTER (WHERE ec.lead_id IS NOT NULL), 0) AS revenue_attributed
     FROM customers c
     LEFT JOIN eligible_contacted ec ON ec.lead_id = c.lead_id
     WHERE c.tenant_id = $1 AND c.project_id = $2`,
    [tenantId, projectId],
  );
  const row = result.rows[0];
  return {
    dealsWonTotal: Number(row?.deals_won_total ?? 0),
    dealsWonOutreachAttributed: Number(row?.deals_won_attributed ?? 0),
    totalWonRevenue: Number(row?.revenue_total ?? 0),
    outreachAttributedRevenue: Number(row?.revenue_attributed ?? 0),
  };
}

function computeRate(numerator: number, denominator: number, metricLabel: string): RateMetric {
  if (denominator === 0) {
    return {
      value: "not_available",
      reason: `insufficient_data: 0 eligible contacted contacts (no communication_events row with event_type='message_attempted' for this tenant/project) — ${metricLabel} cannot be computed without a real denominator.`,
    };
  }
  return { value: Math.round((numerator / denominator) * 10000) / 10000, numerator, denominator };
}

/**
 * computeOutreachRevenueAttribution: the real, honest prospects -> replies
 * -> meetings -> opportunities -> won revenue rollup for outreach
 * specifically (not ad-spend, not visitor first-touch — see module doc).
 * Every number is a real query computed fresh; when the eligible-contacted
 * denominator is 0, every rate is reported `not_available` with a reason,
 * never a fabricated 0%/NaN (same convention as
 * growthRevenueAnalytics.ts's computeCacRoi).
 */
export async function computeOutreachRevenueAttribution(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
): Promise<OutreachRevenueAttribution> {
  const { prospectsTargeted } = await queryProspectsTargeted(tenantDb, tenantId, projectId);
  const messages = await queryMessageEventCounts(tenantDb, tenantId, projectId);
  const { repliesTotal, positiveReplies } = await queryReplyCounts(tenantDb, tenantId, projectId);
  const meetingsBooked = await queryMeetingsBooked(tenantDb, tenantId, projectId);
  const opportunitiesCreated = await queryOpportunitiesCreated(tenantDb, tenantId, projectId);
  const wonDeals = await queryWonDealRollup(tenantDb, tenantId, projectId);

  const excludedWonRevenue = Math.round((wonDeals.totalWonRevenue - wonDeals.outreachAttributedRevenue) * 100) / 100;

  return {
    prospectsTargeted,
    messages,
    repliesTotal,
    positiveReplies,
    meetingsBooked,
    opportunitiesCreated,
    dealsWonTotal: wonDeals.dealsWonTotal,
    dealsWonOutreachAttributed: wonDeals.dealsWonOutreachAttributed,
    totalWonRevenue: wonDeals.totalWonRevenue,
    outreachAttributedRevenue: wonDeals.outreachAttributedRevenue,
    excludedWonRevenue,
    excludedWonRevenueReason:
      "Won without any recorded outreach contact for that lead (zero communication_events rows) — e.g. organic, referral, or a channel other than this platform's outreach sends. Never attributed merely because the lead was enrolled/targeted in a campaign.",
    replyRate: computeRate(repliesTotal, prospectsTargeted, "Reply rate"),
    positiveReplyRate: computeRate(positiveReplies, prospectsTargeted, "Positive reply rate"),
    meetingConversion: computeRate(meetingsBooked, prospectsTargeted, "Meeting conversion"),
    definitions: DEFINITIONS,
  };
}

// Re-exported purely so a future per-campaign or per-channel extension of
// this module (symmetrical to how visitorRevenueAttribution.ts reuses
// growthRevenueAnalytics.ts's computeCacRoi) can compute CAC/ROI against
// outreachAttributedRevenue with byte-identical "not_available" rules,
// without this file needing to redefine that math a third time.
export { computeCacRoi, type CacResult, type RoiResult };
