import type { PoolClient } from "pg";
import { CONVERSION_EVENT_NAMES } from "./conversionEventNames.js";

/**
 * Milestone 2 (P1): real, tenant-scoped website-traffic aggregates, built
 * entirely from the new site_visitors/site_sessions/site_pageviews/
 * site_events tables (see packages/db/migrations/500-504 and
 * apps/api/src/routes/publicAnalytics.ts). Every number here is a real SQL
 * aggregate over rows an actual tracked pageview/event wrote — nothing
 * estimated or fabricated, same honesty convention as
 * apps/api/src/lib/growthRevenueAnalytics.ts.
 *
 * Bot handling: every query here filters `is_bot = false` (see
 * apps/api/src/lib/botDetection.ts) — bot sessions are stored for
 * transparency but never counted as real traffic. `botSessionsExcluded` is
 * reported alongside the real numbers so a tenant can see how much traffic
 * was filtered, rather than that filtering being invisible.
 *
 * Relationship to growthRevenueAnalytics.ts's "website traffic" field: that
 * field is explicitly labeled a UTM/lead-capture proxy (leads with a
 * referrer/UTM, not real pageview/session data — see its own doc comment).
 * This module is the real replacement data source; growthRevenueAnalytics.ts
 * itself is NOT edited this round (hot/out of scope — see this feature's
 * handback), so the two coexist until a follow-up round wires
 * growthRevenueAnalytics.ts's websiteTraffic field to read from here
 * instead.
 *
 * Device/browser/OS breakdowns: real GROUP BY counts over
 * site_sessions.device_type/browser/os (populated at ingestion time by
 * apps/api/src/lib/userAgentParser.ts — see
 * packages/db/migrations/654_add_device_geo_to_site_sessions.sql), same
 * bot-exclusion convention as every other aggregate here. No country/region
 * breakdown is reported: those columns exist but are honestly always NULL
 * until a real IP-geolocation provider is configured (see that migration's
 * comment) — grouping on an all-NULL column would be noise, not data.
 */
export interface SiteAnalyticsOptions {
  sinceDays?: number;
}

export interface SiteAnalytics {
  periodDays: number;
  uniqueVisitors: number;
  sessions: number;
  pageviews: number;
  /** Single-pageview-session ratio over total (non-bot) sessions — a real, if simple, bounce-rate proxy. */
  bounceRate: number | null;
  topReferrers: { referrer: string; count: number }[];
  topLandingPages: { landingUrl: string; count: number }[];
  botSessionsExcluded: number;
  deviceTypeBreakdown: { deviceType: string; count: number }[];
  browserBreakdown: { browser: string; count: number }[];
  osBreakdown: { os: string; count: number }[];
  /** Count of real form_submit/conversion custom events (see lib/conversionEventNames.ts), non-bot sessions only. */
  formSubmissions: number;
  /** Count of real leads created from this project's website-tracker conversion path (leads.source = 'website_tracker', see migration 653), in-period by leads.created_at. */
  leadsCaptured: number;
  /** leadsCaptured / sessions for the period — null when there were zero sessions (no denominator, not zero). */
  conversionRate: number | null;
  /** Top UTM campaigns by session count — same shape/limit convention as topReferrers. Sessions with no utm_campaign are excluded (nothing to report), not folded into a fake "none" bucket. */
  topCampaigns: { utmCampaign: string; count: number }[];
  /** Daily (UTC) non-bot session/pageview counts for the period, oldest first — a real day-bucketed time series, not a single aggregate. Capped at 90 buckets even if periodDays is larger, so this never becomes an unbounded response. */
  visitorTrends: { date: string; sessions: number; pageviews: number }[];
}

export async function computeSiteAnalytics(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  opts: SiteAnalyticsOptions = {},
): Promise<SiteAnalytics> {
  const periodDays = opts.sinceDays ?? 30;
  // periodDays is always validated as a bounded integer by the route layer
  // (routes/siteAnalytics.ts) before reaching here, but this module
  // defensively re-coerces to an integer before string-interpolating it
  // into the interval literal below, since Postgres doesn't support a
  // parameterized `interval '$1 days'`.
  const safeDays = Math.max(1, Math.min(3650, Math.trunc(periodDays)));
  const since = `now() - interval '${safeDays} days'`;

  const visitorsResult = await tenantDb.query<{ count: number }>(
    `SELECT count(DISTINCT s.visitor_id)::int AS count
     FROM site_sessions s
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false AND s.started_at >= ${since}`,
    [tenantId, projectId],
  );

  const sessionsResult = await tenantDb.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM site_sessions s
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false AND s.started_at >= ${since}`,
    [tenantId, projectId],
  );

  const botSessionsResult = await tenantDb.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM site_sessions s
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = true AND s.started_at >= ${since}`,
    [tenantId, projectId],
  );

  const pageviewsResult = await tenantDb.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM site_pageviews p
     JOIN site_sessions s ON s.tenant_id = p.tenant_id AND s.project_id = p.project_id AND s.session_id = p.session_id
     WHERE p.tenant_id = $1 AND p.project_id = $2 AND s.is_bot = false AND p.viewed_at >= ${since}`,
    [tenantId, projectId],
  );

  // Bounce-rate-style ratio: sessions (non-bot, in period) whose pageview
  // count within the period is exactly 1, divided by total non-bot sessions
  // in the period. A real, simple proxy -- not a claim of matching any
  // particular analytics vendor's exact bounce definition.
  const singlePageviewSessionsResult = await tenantDb.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM (
       SELECT p.session_id
       FROM site_pageviews p
       JOIN site_sessions s ON s.tenant_id = p.tenant_id AND s.project_id = p.project_id AND s.session_id = p.session_id
       WHERE p.tenant_id = $1 AND p.project_id = $2 AND s.is_bot = false AND p.viewed_at >= ${since}
       GROUP BY p.session_id
       HAVING count(*) = 1
     ) one_pageview`,
    [tenantId, projectId],
  );

  const topReferrersResult = await tenantDb.query<{ referrer: string | null; count: number }>(
    `SELECT referrer, count(*)::int AS count
     FROM site_sessions s
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false AND s.started_at >= ${since}
       AND referrer IS NOT NULL AND referrer <> ''
     GROUP BY referrer ORDER BY count DESC LIMIT 20`,
    [tenantId, projectId],
  );

  const topLandingPagesResult = await tenantDb.query<{ landing_url: string | null; count: number }>(
    `SELECT landing_url, count(*)::int AS count
     FROM site_sessions s
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false AND s.started_at >= ${since}
       AND landing_url IS NOT NULL AND landing_url <> ''
     GROUP BY landing_url ORDER BY count DESC LIMIT 20`,
    [tenantId, projectId],
  );

  const deviceTypeBreakdownResult = await tenantDb.query<{ device_type: string | null; count: number }>(
    `SELECT coalesce(device_type, 'unknown') AS device_type, count(*)::int AS count
     FROM site_sessions s
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false AND s.started_at >= ${since}
     GROUP BY coalesce(device_type, 'unknown') ORDER BY count DESC`,
    [tenantId, projectId],
  );

  const browserBreakdownResult = await tenantDb.query<{ browser: string | null; count: number }>(
    `SELECT coalesce(browser, 'unknown') AS browser, count(*)::int AS count
     FROM site_sessions s
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false AND s.started_at >= ${since}
     GROUP BY coalesce(browser, 'unknown') ORDER BY count DESC`,
    [tenantId, projectId],
  );

  const osBreakdownResult = await tenantDb.query<{ os: string | null; count: number }>(
    `SELECT coalesce(os, 'unknown') AS os, count(*)::int AS count
     FROM site_sessions s
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false AND s.started_at >= ${since}
     GROUP BY coalesce(os, 'unknown') ORDER BY count DESC`,
    [tenantId, projectId],
  );

  // Form submissions: real site_events rows whose event_name is a known
  // conversion name (see lib/conversionEventNames.ts — the SAME set
  // routes/publicAnalytics.ts uses to decide whether to attempt a
  // lead-create), non-bot sessions only, in-period by occurred_at.
  const formSubmissionsResult = await tenantDb.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM site_events e
     JOIN site_sessions s ON s.tenant_id = e.tenant_id AND s.project_id = e.project_id AND s.session_id = e.session_id
     WHERE e.tenant_id = $1 AND e.project_id = $2 AND s.is_bot = false AND e.occurred_at >= ${since}
       AND lower(trim(e.event_name)) = ANY($3::text[])`,
    [tenantId, projectId, Array.from(CONVERSION_EVENT_NAMES)],
  );

  // Leads captured: real leads this project's website-tracker conversion
  // path (routes/publicAnalytics.ts's maybeCreateLeadFromConversionEvent)
  // actually created — leads.source = 'website_tracker' (migration 653),
  // never a guess at which leads "came from the website".
  const leadsCapturedResult = await tenantDb.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM leads l
     WHERE l.tenant_id = $1 AND l.project_id = $2 AND l.source = 'website_tracker' AND l.created_at >= ${since}`,
    [tenantId, projectId],
  );

  // Top UTM campaigns: same shape/limit convention as topReferrers. A
  // session with no utm_campaign is excluded entirely (nothing real to
  // report for it) rather than folded into a fake "none"/"direct" bucket.
  const topCampaignsResult = await tenantDb.query<{ utm_campaign: string | null; count: number }>(
    `SELECT utm_campaign, count(*)::int AS count
     FROM site_sessions s
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false AND s.started_at >= ${since}
       AND utm_campaign IS NOT NULL AND utm_campaign <> ''
     GROUP BY utm_campaign ORDER BY count DESC LIMIT 20`,
    [tenantId, projectId],
  );

  // Visitor trends: a real day-bucketed (UTC) time series, capped at 90 days
  // even when periodDays is larger, so this response stays bounded. Missing
  // days (zero activity) are filled in with 0s in JS below rather than
  // omitted, so a line chart over this data doesn't silently skip gaps.
  const trendDays = Math.min(safeDays, 90);
  const trendSince = `now() - interval '${trendDays} days'`;

  const sessionsByDayResult = await tenantDb.query<{ day: string; count: number }>(
    `SELECT to_char(date_trunc('day', started_at), 'YYYY-MM-DD') AS day, count(*)::int AS count
     FROM site_sessions s
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false AND s.started_at >= ${trendSince}
     GROUP BY day`,
    [tenantId, projectId],
  );

  const pageviewsByDayResult = await tenantDb.query<{ day: string; count: number }>(
    `SELECT to_char(date_trunc('day', p.viewed_at), 'YYYY-MM-DD') AS day, count(*)::int AS count
     FROM site_pageviews p
     JOIN site_sessions s ON s.tenant_id = p.tenant_id AND s.project_id = p.project_id AND s.session_id = p.session_id
     WHERE p.tenant_id = $1 AND p.project_id = $2 AND s.is_bot = false AND p.viewed_at >= ${trendSince}
     GROUP BY day`,
    [tenantId, projectId],
  );

  const sessionsByDay = new Map(sessionsByDayResult.rows.map((r) => [r.day, r.count]));
  const pageviewsByDay = new Map(pageviewsByDayResult.rows.map((r) => [r.day, r.count]));
  const visitorTrends: { date: string; sessions: number; pageviews: number }[] = [];
  for (let i = trendDays - 1; i >= 0; i--) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - i);
    const dayKey = d.toISOString().slice(0, 10);
    visitorTrends.push({
      date: dayKey,
      sessions: sessionsByDay.get(dayKey) ?? 0,
      pageviews: pageviewsByDay.get(dayKey) ?? 0,
    });
  }

  const sessions = sessionsResult.rows[0]?.count ?? 0;
  const bounceRate = sessions > 0 ? (singlePageviewSessionsResult.rows[0]?.count ?? 0) / sessions : null;
  const leadsCaptured = leadsCapturedResult.rows[0]?.count ?? 0;
  const conversionRate = sessions > 0 ? leadsCaptured / sessions : null;

  return {
    periodDays,
    uniqueVisitors: visitorsResult.rows[0]?.count ?? 0,
    sessions,
    pageviews: pageviewsResult.rows[0]?.count ?? 0,
    bounceRate,
    topReferrers: topReferrersResult.rows.map((r) => ({ referrer: r.referrer as string, count: r.count })),
    topLandingPages: topLandingPagesResult.rows.map((r) => ({ landingUrl: r.landing_url as string, count: r.count })),
    botSessionsExcluded: botSessionsResult.rows[0]?.count ?? 0,
    deviceTypeBreakdown: deviceTypeBreakdownResult.rows.map((r) => ({ deviceType: r.device_type as string, count: r.count })),
    browserBreakdown: browserBreakdownResult.rows.map((r) => ({ browser: r.browser as string, count: r.count })),
    osBreakdown: osBreakdownResult.rows.map((r) => ({ os: r.os as string, count: r.count })),
    formSubmissions: formSubmissionsResult.rows[0]?.count ?? 0,
    leadsCaptured,
    conversionRate,
    topCampaigns: topCampaignsResult.rows.map((r) => ({ utmCampaign: r.utm_campaign as string, count: r.count })),
    visitorTrends,
  };
}
