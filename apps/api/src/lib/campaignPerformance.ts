import type { PoolClient } from "pg";

/**
 * campaignPerformance.ts — Campaigns UI/UX redesign: a real, project-wide
 * KPI summary + date-bucketed time series for the Campaigns overview page
 * (spec sections "KPI cards" and "Campaign performance chart").
 *
 * This is NEW plumbing (the existing campaign_attribution view has no date
 * dimension and no visitor/revenue columns — see campaignAttribution.ts's
 * own doc comment), but it deliberately reuses every existing real data
 * source rather than inventing a parallel one:
 *   - visitors: real landing_page_events rows (event_type='page_view'),
 *     scoped to landing pages that are actually linked to a campaign
 *     (landing_pages.campaign_id IS NOT NULL — migration 753).
 *   - leads/qualified leads: real `leads` rows, "campaign-linked" meaning
 *     either (a) a real campaign_members row (the existing outreach-style
 *     link), or (b) the lead's own custom_fields.landingPageId (set by
 *     routes/publicLandingPages.ts's ingestLead() call — the real,
 *     already-established way a lead's originating landing page is
 *     recorded) points at a landing page that has a campaign_id set.
 *   - revenue: the real `customers` view (278_create_deals.sql) — a won
 *     deal only counts here if its lead is campaign-linked by the same
 *     definition above, mirroring outreachRevenueAttribution.ts's "never
 *     attribute revenue merely because of enrollment/targeting, only real
 *     evidence" rule.
 *
 * Every rate is reported `not_available` with a reason when its
 * denominator is 0 — never a fabricated 0%/NaN, same convention as
 * outreachRevenueAttribution.ts/growthRevenueAnalytics.ts.
 */

export type RateMetric =
  | { value: number; numerator: number; denominator: number }
  | { value: "not_available"; reason: string };

export interface CampaignPerformanceSummary {
  totalCampaigns: number;
  /** status IN ('approved','queued','running','published','sent') — approved and either executing or ready to execute; see `definitions` below for the exact rule. */
  activeCampaigns: number;
  /** Real landing_page_events(page_view) rows for landing pages linked to ANY campaign in this project. */
  totalVisitors: number;
  /** Distinct campaign-linked leads (campaign_members OR landing-page-origin). */
  leadsGenerated: number;
  /** Of leadsGenerated, how many reached leads.status = 'qualified'. */
  qualifiedLeads: number;
  /** leadsGenerated / totalVisitors — the classic "visitors who became leads" rate. */
  conversionRate: RateMetric;
  /** Sum of value_amount for every won deal (customers view) whose lead is campaign-linked. */
  revenueAttributed: number;
  definitions: {
    activeCampaigns: string;
    campaignLinkedLead: string;
    conversionRate: string;
    revenueAttributed: string;
  };
}

export interface CampaignPerformanceTimeseriesPoint {
  date: string;
  visitors: number;
  leads: number;
  conversions: number;
}

const DEFINITIONS = {
  activeCampaigns:
    "Campaigns whose status is 'approved', 'queued', 'running', 'published', or 'sent' — approved and either executing or ready to execute. Excludes draft/pending_approval/rejected/archived/paused/completed/failed.",
  campaignLinkedLead:
    "A lead with either a real campaign_members row (outreach-style targeting) or whose custom_fields.landingPageId points at a landing page with a campaign_id set (captured through that campaign's own landing page).",
  conversionRate:
    "leadsGenerated / totalVisitors — the share of real landing-page visitors (page_view events) who became a real lead. Reported 'not_available' when totalVisitors is 0 (no landing page linked to any campaign has been visited yet).",
  revenueAttributed:
    "Sum of value_amount for every won deal (the real `customers` view) whose lead is campaign-linked by the definition above. A won deal whose lead has no campaign link at all (e.g. organic, referral) is never counted here.",
};

const ACTIVE_STATUSES = ["approved", "queued", "running", "published", "sent"];

export async function computeCampaignPerformanceSummary(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
): Promise<CampaignPerformanceSummary> {
  const [campaignCounts, visitorsResult, leadsResult, revenueResult] = await Promise.all([
    tenantDb.query<{ total: number; active: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = ANY($3::text[]))::int AS active
       FROM campaigns WHERE tenant_id = $1 AND project_id = $2`,
      [tenantId, projectId, ACTIVE_STATUSES],
    ),
    tenantDb.query<{ count: number }>(
      `SELECT count(*)::int AS count
       FROM landing_page_events e
       JOIN landing_pages lp ON lp.id = e.landing_page_id
       WHERE lp.tenant_id = $1 AND lp.project_id = $2 AND lp.campaign_id IS NOT NULL AND e.event_type = 'page_view'`,
      [tenantId, projectId],
    ),
    tenantDb.query<{ total: number; qualified: number }>(
      `WITH campaign_linked_leads AS (
         SELECT DISTINCT l.id, l.status
         FROM leads l
         WHERE l.tenant_id = $1 AND l.project_id = $2
           AND (
             EXISTS (SELECT 1 FROM campaign_members cm WHERE cm.tenant_id = $1 AND cm.lead_id = l.id)
             OR EXISTS (
               SELECT 1 FROM landing_pages lp
               WHERE lp.tenant_id = $1 AND lp.project_id = $2 AND lp.campaign_id IS NOT NULL
                 AND lp.id::text = l.custom_fields->>'landingPageId'
             )
           )
       )
       SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'qualified')::int AS qualified
       FROM campaign_linked_leads`,
      [tenantId, projectId],
    ),
    tenantDb.query<{ revenue: string | null }>(
      `WITH campaign_linked_leads AS (
         SELECT DISTINCT l.id
         FROM leads l
         WHERE l.tenant_id = $1 AND l.project_id = $2
           AND (
             EXISTS (SELECT 1 FROM campaign_members cm WHERE cm.tenant_id = $1 AND cm.lead_id = l.id)
             OR EXISTS (
               SELECT 1 FROM landing_pages lp
               WHERE lp.tenant_id = $1 AND lp.project_id = $2 AND lp.campaign_id IS NOT NULL
                 AND lp.id::text = l.custom_fields->>'landingPageId'
             )
           )
       )
       SELECT coalesce(sum(c.won_deal_value), 0) AS revenue
       FROM customers c
       JOIN campaign_linked_leads cll ON cll.id = c.lead_id
       WHERE c.tenant_id = $1 AND c.project_id = $2`,
      [tenantId, projectId],
    ),
  ]);

  const totalVisitors = visitorsResult.rows[0]?.count ?? 0;
  const leadsGenerated = leadsResult.rows[0]?.total ?? 0;
  const qualifiedLeads = leadsResult.rows[0]?.qualified ?? 0;

  const conversionRate: RateMetric =
    totalVisitors === 0
      ? {
          value: "not_available",
          reason: "No landing-page visitor activity recorded yet for any campaign-linked landing page in this project.",
        }
      : { value: Math.round((leadsGenerated / totalVisitors) * 10000) / 10000, numerator: leadsGenerated, denominator: totalVisitors };

  return {
    totalCampaigns: campaignCounts.rows[0]?.total ?? 0,
    activeCampaigns: campaignCounts.rows[0]?.active ?? 0,
    totalVisitors,
    leadsGenerated,
    qualifiedLeads,
    conversionRate,
    revenueAttributed: Number(revenueResult.rows[0]?.revenue ?? 0),
    definitions: DEFINITIONS,
  };
}

export interface CampaignPerformanceByCampaignRow {
  campaignId: string;
  visitors: number;
  leads: number;
  conversionRate: RateMetric;
}

/**
 * Per-campaign breakdown (for the Campaigns list's visitors/leads/conversion-
 * rate columns) using the exact same definitions as the project-wide summary
 * above — one GROUP BY query each, never N queries for N campaigns.
 */
export async function computeCampaignPerformanceByCampaign(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
): Promise<CampaignPerformanceByCampaignRow[]> {
  const [visitorsResult, leadsResult] = await Promise.all([
    tenantDb.query<{ campaign_id: string; count: number }>(
      `SELECT lp.campaign_id, count(*)::int AS count
       FROM landing_page_events e
       JOIN landing_pages lp ON lp.id = e.landing_page_id
       WHERE lp.tenant_id = $1 AND lp.project_id = $2 AND lp.campaign_id IS NOT NULL AND e.event_type = 'page_view'
       GROUP BY lp.campaign_id`,
      [tenantId, projectId],
    ),
    tenantDb.query<{ campaign_id: string; count: number }>(
      `WITH campaign_linked_leads AS (
         SELECT l.id, cm.campaign_id AS member_campaign_id, lp.campaign_id AS landing_page_campaign_id
         FROM leads l
         LEFT JOIN campaign_members cm ON cm.tenant_id = $1 AND cm.lead_id = l.id
         LEFT JOIN landing_pages lp ON lp.tenant_id = $1 AND lp.project_id = $2 AND lp.campaign_id IS NOT NULL
           AND lp.id::text = l.custom_fields->>'landingPageId'
         WHERE l.tenant_id = $1 AND l.project_id = $2
           AND (cm.campaign_id IS NOT NULL OR lp.campaign_id IS NOT NULL)
       ),
       per_campaign AS (
         SELECT DISTINCT id, coalesce(member_campaign_id, landing_page_campaign_id) AS campaign_id
         FROM campaign_linked_leads
       )
       SELECT campaign_id, count(*)::int AS count FROM per_campaign GROUP BY campaign_id`,
      [tenantId, projectId],
    ),
  ]);

  const visitorsByCampaign = new Map(visitorsResult.rows.map((r) => [r.campaign_id, Number(r.count)]));
  const leadsByCampaign = new Map(leadsResult.rows.map((r) => [r.campaign_id, Number(r.count)]));
  const campaignIds = new Set([...visitorsByCampaign.keys(), ...leadsByCampaign.keys()]);

  return Array.from(campaignIds).map((campaignId) => {
    const visitors = visitorsByCampaign.get(campaignId) ?? 0;
    const leads = leadsByCampaign.get(campaignId) ?? 0;
    const conversionRate: RateMetric =
      visitors === 0
        ? { value: "not_available", reason: "No landing-page visitor activity recorded yet for this campaign." }
        : { value: Math.round((leads / visitors) * 10000) / 10000, numerator: leads, denominator: visitors };
    return { campaignId, visitors, leads, conversionRate };
  });
}

export interface CampaignPerformanceTimeseriesOptions {
  /** YYYY-MM-DD, inclusive. Defaults to 29 days before `to`. */
  from?: string;
  /** YYYY-MM-DD, inclusive. Defaults to today (server date). */
  to?: string;
}

const DEFAULT_RANGE_DAYS = 30;

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export async function computeCampaignPerformanceTimeseries(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  options: CampaignPerformanceTimeseriesOptions = {},
): Promise<CampaignPerformanceTimeseriesPoint[]> {
  const to = options.to ?? isoDate(new Date());
  const from =
    options.from ?? isoDate(new Date(new Date(to).getTime() - (DEFAULT_RANGE_DAYS - 1) * 24 * 60 * 60 * 1000));

  // "conversions" here is bucketed by leads.updated_at (the only timestamp
  // this schema tracks for a status change — there is no separate
  // qualified_at column) — an honest approximation, documented rather than
  // silently assumed precise.
  const result = await tenantDb.query<{
    day: string;
    visitors: number;
    leads: number;
    conversions: number;
  }>(
    `WITH days AS (
       SELECT generate_series($3::date, $4::date, interval '1 day')::date AS day
     ),
     campaign_linked_leads AS (
       SELECT DISTINCT l.id, l.created_at, l.updated_at, l.status
       FROM leads l
       WHERE l.tenant_id = $1 AND l.project_id = $2
         AND (
           EXISTS (SELECT 1 FROM campaign_members cm WHERE cm.tenant_id = $1 AND cm.lead_id = l.id)
           OR EXISTS (
             SELECT 1 FROM landing_pages lp
             WHERE lp.tenant_id = $1 AND lp.project_id = $2 AND lp.campaign_id IS NOT NULL
               AND lp.id::text = l.custom_fields->>'landingPageId'
           )
         )
     ),
     visits AS (
       SELECT e.occurred_at::date AS day, count(*)::int AS c
       FROM landing_page_events e
       JOIN landing_pages lp ON lp.id = e.landing_page_id
       WHERE lp.tenant_id = $1 AND lp.project_id = $2 AND lp.campaign_id IS NOT NULL
         AND e.event_type = 'page_view' AND e.occurred_at::date BETWEEN $3 AND $4
       GROUP BY 1
     ),
     leads_by_day AS (
       SELECT created_at::date AS day, count(*)::int AS c
       FROM campaign_linked_leads
       WHERE created_at::date BETWEEN $3 AND $4
       GROUP BY 1
     ),
     conversions_by_day AS (
       SELECT updated_at::date AS day, count(*)::int AS c
       FROM campaign_linked_leads
       WHERE status = 'qualified' AND updated_at::date BETWEEN $3 AND $4
       GROUP BY 1
     )
     SELECT
       days.day::text AS day,
       coalesce(visits.c, 0) AS visitors,
       coalesce(leads_by_day.c, 0) AS leads,
       coalesce(conversions_by_day.c, 0) AS conversions
     FROM days
     LEFT JOIN visits ON visits.day = days.day
     LEFT JOIN leads_by_day ON leads_by_day.day = days.day
     LEFT JOIN conversions_by_day ON conversions_by_day.day = days.day
     ORDER BY days.day ASC`,
    [tenantId, projectId, from, to],
  );

  return result.rows.map((r) => ({
    date: r.day,
    visitors: Number(r.visitors),
    leads: Number(r.leads),
    conversions: Number(r.conversions),
  }));
}
