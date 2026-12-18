import type { PoolClient } from "pg";
import { CONVERSION_EVENT_NAMES } from "./conversionEventNames.js";

/**
 * Website Visitor Intelligence: the spec's "pages with high exits, pages
 * with strong engagement, traffic sources producing leads, conversion
 * bottlenecks, recommend website improvements" bullets. A NEW, additive
 * module — deliberately separate from lib/siteAnalytics.ts (which stays the
 * simple traffic-aggregate module) and from lib/funnelAnalytics.ts (which
 * is a generic, caller-defined-steps funnel builder already wired to
 * routes/growthExperimentsAnalytics.ts's /advanced-analytics/funnel — this
 * module is specifically about the four Website-Visitor-Intelligence
 * questions the spec calls out, which funnelAnalytics.ts does not answer on
 * its own because it requires the CALLER to already know which steps to
 * define).
 *
 * Honesty conventions (same as every other analytics module in this
 * codebase — see lib/siteAnalytics.ts's own doc comment and
 * lib/growthAdvisor.ts's "never an LLM call, never an invented number"):
 *   - Every number below is a real SQL aggregate over rows an actual
 *     tracked beacon wrote. Nothing is estimated, extrapolated, or
 *     fabricated.
 *   - "Engagement" (dwell time) is measured ONLY as the real time between
 *     two consecutive pageviews in the SAME session — a page that was the
 *     last pageview of its session has no measurable dwell time at all (the
 *     visitor could have read it for 10 seconds or 10 minutes before
 *     closing the tab) and is honestly excluded from the engagement ranking
 *     rather than guessed at.
 *   - Every ranking requires a real minimum sample size (MIN_SAMPLE) before
 *     it reports anything for a given page/source, so a brand-new project
 *     with two or three visitors never gets a noisy, statistically
 *     meaningless ranking — same convention as growthAdvisor.ts's rules.
 *   - Recommendations are a small set of DETERMINISTIC rules over the real
 *     aggregates computed below — never an LLM call, and never labeled
 *     "AI" (this module's own recommendations are plain rule-based
 *     heuristics; an LLM-backed version would need to call
 *     lib/llmProvider.ts explicitly and label itself as AI-generated, which
 *     this module deliberately does not do, to stay honest about what
 *     actually produced each recommendation).
 */

const MIN_PAGE_SAMPLE = 5;
const MIN_SOURCE_SAMPLE = 5;
const HIGH_EXIT_RATE_THRESHOLD = 0.6;
const LOW_SITEWIDE_SESSION_SAMPLE = 20;

export interface ExitPageStat {
  path: string;
  appearances: number;
  exits: number;
  exitRate: number;
}

export interface EngagementPageStat {
  path: string;
  sampleSize: number;
  avgDwellSeconds: number;
}

export interface LeadSourceStat {
  /** The session's utm_source, or "(no UTM source)" when absent — never folded into a fake "direct" guess. */
  utmSource: string;
  sessions: number;
  leads: number;
  conversionRate: number;
}

export interface ConversionFunnel {
  sessions: number;
  sessionsWithAnyEvent: number;
  sessionsWithConversionEvent: number;
  sessionsWithLead: number;
}

export type RecommendationSeverity = "low" | "medium" | "high";

export interface WebsiteRecommendation {
  ruleKey: string;
  severity: RecommendationSeverity;
  title: string;
  description: string;
  evidence: Record<string, unknown>;
}

export interface WebsiteVisitorIntelligence {
  periodDays: number;
  minSampleSize: number;
  sessionsInPeriod: number;
  insufficientData: boolean;
  topExitPages: ExitPageStat[];
  topEngagementPages: EngagementPageStat[];
  leadProducingSources: LeadSourceStat[];
  conversionFunnel: ConversionFunnel;
  recommendations: WebsiteRecommendation[];
}

export interface WebsiteVisitorIntelligenceOptions {
  sinceDays?: number;
}

export async function computeWebsiteVisitorIntelligence(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  opts: WebsiteVisitorIntelligenceOptions = {},
): Promise<WebsiteVisitorIntelligence> {
  const periodDays = opts.sinceDays ?? 30;
  const safeDays = Math.max(1, Math.min(3650, Math.trunc(periodDays)));
  const since = `now() - interval '${safeDays} days'`;

  const sessionsResult = await tenantDb.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM site_sessions s
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false AND s.started_at >= ${since}`,
    [tenantId, projectId],
  );
  const sessionsInPeriod = sessionsResult.rows[0]?.count ?? 0;

  // Exit-page / engagement computation: one row per (session, pageview),
  // ordered by viewed_at within the session, with the session's total
  // pageview count and the NEXT pageview's timestamp alongside it. A
  // pageview is an "exit" for its session when it's the last one
  // (rn = session_pageview_count); its dwell time (next_viewed_at - viewed_at)
  // is only knowable for non-exit pageviews, which is exactly what the
  // `next_viewed_at IS NOT NULL` filters below select on.
  const orderedPageviewsResult = await tenantDb.query<{
    path: string;
    is_exit: boolean;
    dwell_seconds: number | null;
  }>(
    `WITH ordered AS (
       SELECT p.path,
              row_number() OVER (PARTITION BY p.session_id ORDER BY p.viewed_at) AS rn,
              count(*) OVER (PARTITION BY p.session_id) AS session_pageview_count,
              extract(epoch FROM (
                lead(p.viewed_at) OVER (PARTITION BY p.session_id ORDER BY p.viewed_at) - p.viewed_at
              )) AS dwell_seconds
       FROM site_pageviews p
       JOIN site_sessions s ON s.tenant_id = p.tenant_id AND s.project_id = p.project_id AND s.session_id = p.session_id
       WHERE p.tenant_id = $1 AND p.project_id = $2 AND s.is_bot = false AND p.viewed_at >= ${since}
         AND p.path IS NOT NULL AND p.path <> ''
     )
     SELECT path, (rn = session_pageview_count) AS is_exit, dwell_seconds
     FROM ordered`,
    [tenantId, projectId],
  );

  const exitStats = new Map<string, { appearances: number; exits: number }>();
  const engagementStats = new Map<string, { sampleSize: number; totalDwell: number }>();
  for (const row of orderedPageviewsResult.rows) {
    const path = row.path;
    const exitEntry = exitStats.get(path) ?? { appearances: 0, exits: 0 };
    exitEntry.appearances += 1;
    if (row.is_exit) exitEntry.exits += 1;
    exitStats.set(path, exitEntry);

    // Only pageviews with a real, measurable dwell time (i.e. NOT the last
    // pageview of their session, and a sane upper bound to exclude an
    // abandoned-tab outlier from skewing the average) count toward
    // engagement — same "honest gap over a guess" convention as the rest of
    // this module.
    if (row.dwell_seconds !== null && row.dwell_seconds >= 0 && row.dwell_seconds <= 3600) {
      const engagementEntry = engagementStats.get(path) ?? { sampleSize: 0, totalDwell: 0 };
      engagementEntry.sampleSize += 1;
      engagementEntry.totalDwell += row.dwell_seconds;
      engagementStats.set(path, engagementEntry);
    }
  }

  const topExitPages: ExitPageStat[] = Array.from(exitStats.entries())
    .filter(([, stat]) => stat.appearances >= MIN_PAGE_SAMPLE)
    .map(([path, stat]) => ({
      path,
      appearances: stat.appearances,
      exits: stat.exits,
      exitRate: stat.exits / stat.appearances,
    }))
    .sort((a, b) => b.exitRate - a.exitRate)
    .slice(0, 10);

  const topEngagementPages: EngagementPageStat[] = Array.from(engagementStats.entries())
    .filter(([, stat]) => stat.sampleSize >= MIN_PAGE_SAMPLE)
    .map(([path, stat]) => ({
      path,
      sampleSize: stat.sampleSize,
      avgDwellSeconds: stat.totalDwell / stat.sampleSize,
    }))
    .sort((a, b) => b.avgDwellSeconds - a.avgDwellSeconds)
    .slice(0, 10);

  // Lead-producing traffic sources: real sessions grouped by utm_source,
  // left-joined to leads via leads.session_id (505_add_visitor_session_to_
  // leads.sql) to count how many of each source's sessions actually produced
  // a lead — real correlation, not an assumed/estimated attribution model.
  const leadSourceResult = await tenantDb.query<{
    utm_source: string | null;
    sessions: number;
    leads: number;
  }>(
    `SELECT s.utm_source,
            count(DISTINCT s.session_id)::int AS sessions,
            count(DISTINCT l.id)::int AS leads
     FROM site_sessions s
     LEFT JOIN leads l ON l.tenant_id = s.tenant_id AND l.project_id = s.project_id AND l.session_id = s.session_id
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false AND s.started_at >= ${since}
     GROUP BY s.utm_source`,
    [tenantId, projectId],
  );

  const leadProducingSources: LeadSourceStat[] = leadSourceResult.rows
    .filter((r) => r.sessions >= MIN_SOURCE_SAMPLE)
    .map((r) => ({
      utmSource: r.utm_source && r.utm_source.trim() ? r.utm_source : "(no UTM source)",
      sessions: r.sessions,
      leads: r.leads,
      conversionRate: r.sessions > 0 ? r.leads / r.sessions : 0,
    }))
    .sort((a, b) => b.leads - a.leads || b.conversionRate - a.conversionRate);

  // Conversion bottleneck funnel: a real, coarse funnel over the SAME
  // session population — sessions -> sessions with ANY custom event ->
  // sessions with a conversion-named event -> sessions that produced a real
  // lead. Each stage is a real count; the UI can see WHERE the steepest
  // relative drop is (the honest, visible form of "bottleneck detection"
  // this spec bullet asks for, without inventing a funnel-step taxonomy this
  // codebase doesn't actually have evidence for).
  const funnelResult = await tenantDb.query<{
    sessions_with_any_event: number;
    sessions_with_conversion_event: number;
  }>(
    `SELECT
       count(DISTINCT e.session_id) FILTER (WHERE true)::int AS sessions_with_any_event,
       count(DISTINCT e.session_id) FILTER (WHERE lower(trim(e.event_name)) = ANY($3::text[]))::int AS sessions_with_conversion_event
     FROM site_events e
     JOIN site_sessions s ON s.tenant_id = e.tenant_id AND s.project_id = e.project_id AND s.session_id = e.session_id
     WHERE e.tenant_id = $1 AND e.project_id = $2 AND s.is_bot = false AND e.occurred_at >= ${since}`,
    [tenantId, projectId, Array.from(CONVERSION_EVENT_NAMES)],
  );

  const sessionsWithLeadResult = await tenantDb.query<{ count: number }>(
    `SELECT count(DISTINCT l.session_id)::int AS count
     FROM leads l
     JOIN site_sessions s ON s.tenant_id = l.tenant_id AND s.project_id = l.project_id AND s.session_id = l.session_id
     WHERE l.tenant_id = $1 AND l.project_id = $2 AND l.source = 'website_tracker' AND s.started_at >= ${since}`,
    [tenantId, projectId],
  );

  const conversionFunnel: ConversionFunnel = {
    sessions: sessionsInPeriod,
    sessionsWithAnyEvent: funnelResult.rows[0]?.sessions_with_any_event ?? 0,
    sessionsWithConversionEvent: funnelResult.rows[0]?.sessions_with_conversion_event ?? 0,
    sessionsWithLead: sessionsWithLeadResult.rows[0]?.count ?? 0,
  };

  const insufficientData = sessionsInPeriod < LOW_SITEWIDE_SESSION_SAMPLE;
  const recommendations = buildRecommendations({
    sessionsInPeriod,
    topExitPages,
    leadProducingSources,
    conversionFunnel,
  });

  return {
    periodDays,
    minSampleSize: MIN_PAGE_SAMPLE,
    sessionsInPeriod,
    insufficientData,
    topExitPages,
    topEngagementPages,
    leadProducingSources,
    conversionFunnel,
    recommendations,
  };
}

function buildRecommendations(input: {
  sessionsInPeriod: number;
  topExitPages: ExitPageStat[];
  leadProducingSources: LeadSourceStat[];
  conversionFunnel: ConversionFunnel;
}): WebsiteRecommendation[] {
  const recommendations: WebsiteRecommendation[] = [];

  if (input.sessionsInPeriod < LOW_SITEWIDE_SESSION_SAMPLE) {
    // Honest early-exit: every rule below needs a real sample size to mean
    // anything (same convention as growthAdvisor.ts) — a project with under
    // LOW_SITEWIDE_SESSION_SAMPLE real sessions in the period gets no
    // recommendations rather than noisy ones.
    return recommendations;
  }

  // Rule: a real high-traffic page with an exit rate at/above threshold is a
  // concrete "optimize this page first" candidate — exactly the spec's
  // "recommend which pages to optimize first".
  const worstExitPage = input.topExitPages[0];
  if (worstExitPage && worstExitPage.exitRate >= HIGH_EXIT_RATE_THRESHOLD) {
    recommendations.push({
      ruleKey: `high_exit_page:${worstExitPage.path}`,
      severity: worstExitPage.exitRate >= 0.8 ? "high" : "medium",
      title: `"${worstExitPage.path}" has a high exit rate`,
      description:
        `${worstExitPage.exits} of ${worstExitPage.appearances} visits to "${worstExitPage.path}" ` +
        `(${(worstExitPage.exitRate * 100).toFixed(0)}%) were the last page the visitor viewed in their session. ` +
        `Consider this page first for improvements (clearer next step, stronger call-to-action, faster load).`,
      evidence: { path: worstExitPage.path, appearances: worstExitPage.appearances, exits: worstExitPage.exits, exitRate: worstExitPage.exitRate },
    });
  }

  // Rule: no real custom-event instrumentation at all beyond pageviews — the
  // site owner likely hasn't wired up window.devlaunchAnalytics.track() on
  // their forms yet, so conversion tracking/lead-capture from this channel
  // is effectively blind. A real, actionable setup gap, not a traffic rule.
  if (input.conversionFunnel.sessionsWithAnyEvent === 0) {
    recommendations.push({
      ruleKey: "no_custom_event_tracking",
      severity: "medium",
      title: "No custom events are being tracked on this site yet",
      description:
        "Real pageviews are arriving, but no form_submit/conversion (or any other custom) event has ever been sent " +
        "via window.devlaunchAnalytics.track(). Wiring up the tracking snippet's track() call on key forms and " +
        "signup buttons is required before this dashboard can report form submissions, leads captured, or a real " +
        "conversion rate for this site.",
      evidence: { sessionsInPeriod: input.sessionsInPeriod, sessionsWithAnyEvent: input.conversionFunnel.sessionsWithAnyEvent },
    });
  } else if (input.conversionFunnel.sessionsWithConversionEvent === 0) {
    recommendations.push({
      ruleKey: "custom_events_but_no_conversion_event",
      severity: "low",
      title: "Custom events are tracked, but none are tagged as a conversion",
      description:
        "Custom events are arriving, but none use the conventional 'form_submit' or 'conversion' event name this " +
        "platform recognizes as a real conversion (see track('form_submit', { contact: { email } }) in the tracking " +
        "snippet's docs). Leads captured and conversion rate will stay at zero until a real conversion event is sent.",
      evidence: { sessionsWithAnyEvent: input.conversionFunnel.sessionsWithAnyEvent },
    });
  }

  // Rule: one UTM source clearly outperforms the others on real lead
  // conversion rate — "which traffic sources produce leads" turned into an
  // actionable "invest more here" recommendation, backed by a real
  // minimum-sample comparison (never a two-session fluke).
  const bestSource = input.leadProducingSources.find((s) => s.leads > 0);
  if (bestSource && input.leadProducingSources.length > 1) {
    const others = input.leadProducingSources.filter((s) => s.utmSource !== bestSource.utmSource);
    const othersAvgRate =
      others.length > 0 ? others.reduce((sum, s) => sum + s.conversionRate, 0) / others.length : 0;
    if (bestSource.conversionRate > 0 && bestSource.conversionRate >= othersAvgRate * 2 && othersAvgRate >= 0) {
      recommendations.push({
        ruleKey: `high_converting_source:${bestSource.utmSource}`,
        severity: "low",
        title: `"${bestSource.utmSource}" converts well above your other tracked sources`,
        description:
          `${bestSource.utmSource} sessions convert to a lead at ${(bestSource.conversionRate * 100).toFixed(1)}%, ` +
          `vs. an average of ${(othersAvgRate * 100).toFixed(1)}% across your other tracked UTM sources. ` +
          `Consider shifting more campaign budget toward this source.`,
        evidence: {
          utmSource: bestSource.utmSource,
          sessions: bestSource.sessions,
          leads: bestSource.leads,
          conversionRate: bestSource.conversionRate,
          othersAvgRate,
        },
      });
    }
  }

  return recommendations;
}
