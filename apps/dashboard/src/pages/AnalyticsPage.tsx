import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { Users, Target, CalendarCheck, Trophy, DollarSign, MousePointerClick } from "lucide-react";
import { Layout } from "../components/Layout";
import { StatusBarChart } from "../components/charts/StatusBarChart";
import { LeadsTimeSeries } from "../components/charts/LeadsTimeSeries";
import { colorForExecutionStatus, colorForIndex } from "../lib/chartColors";
import { campaignStatusTone } from "../components/Badge";
import { api, ApiError } from "../api/client";
import { Card, CardContent, CardHeader, CardTitle, EmptyState, ErrorState, SkeletonCards } from "../ui";
import { AnalyticsPageHeader } from "../components/analytics/AnalyticsPageHeader";
import { MetricCard, MetricGrid } from "../components/analytics/MetricCard";
import { TimeSeriesChart } from "../components/analytics/TimeSeriesChart";
import { FunnelVisualization, type FunnelStep } from "../components/analytics/FunnelVisualization";
import { ChannelBreakdown } from "../components/analytics/ChannelBreakdown";
import { GrowthOpportunityCard } from "../components/analytics/GrowthOpportunityCard";
import type { AnalyticsOverview, Project } from "../api/types";

interface SiteAnalyticsSummary {
  periodDays: number;
  uniqueVisitors: number;
  sessions: number;
  pageviews: number;
  formSubmissions: number;
  leadsCaptured: number;
  conversionRate: number | null;
  topReferrers: { referrer: string; count: number }[];
  visitorTrends: { date: string; sessions: number; pageviews: number }[];
}

interface GrowthAnalyticsSummary {
  leadQualification: { qualifiedCount: number };
  meetingsBooked: { totalInPeriod: number };
  salesConversion: { wonDeals: number; lostDeals: number; winRate: number | null };
  customerAcquisitionCost: { value: number; currency: string } | { value: "not_available"; reason: string };
  roi: { value: number; totalRevenue: number; totalSpend: number } | { value: "not_available"; reason: string };
}

interface FunnelResponse {
  funnel: {
    discovered: { leads: { count: number } };
    qualified: { count: number };
    contacted: { count: number };
    replied: { count: number };
    demo: { count: number; note: string };
  };
}

interface GrowthRecommendation {
  id: string;
  title: string;
  description: string;
  suggested_action: string | null;
  severity: string;
}

function formatPercent(n: number | null): string {
  if (n === null) return "—";
  return `${Math.round(n * 1000) / 10}%`;
}

function formatCurrency(value: { value: number; currency?: string } | { value: "not_available" }): string | null {
  if (value.value === "not_available") return null;
  return `$${value.value.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
}

/**
 * Analytics Center — Overview. Real data only, from four already-existing
 * endpoints (no new backend work):
 *   - GET .../analytics/overview — leads/campaigns/agent-execution totals,
 *     status breakdowns, and a fixed 30-day leads-per-day series (preserved
 *     from the pre-redesign page, unchanged scope).
 *   - GET .../site-analytics?sinceDays=N — unique visitors, sessions,
 *     pageviews, a real daily sessions/pageviews trend, and top referrers
 *     (the one real "channel" signal this codebase has — there is no
 *     direct/organic/paid/social/email classification anywhere in the
 *     backend, so this is labeled by real referrer, never bucketed into an
 *     invented taxonomy).
 *   - GET .../growth-analytics?sinceDays=N — qualified leads, meetings,
 *     sales conversion, CAC, ROI (same data GrowthAnalyticsPage shows).
 *   - GET .../analytics/funnel — the real 5-stage CRM funnel (leads →
 *     qualified → contacted → replied → demo-booked proxy). The backend's
 *     own 6th stage, "won", is hardcoded to 0 with a note that no 'won'
 *     lead status exists yet — deliberately excluded from the funnel bars
 *     here rather than shown as a fabricated zero.
 *   - GET .../growth-advisor/recommendations?status=new — up to 3 open,
 *     evidence-backed recommendations.
 *
 * `sinceDays` only controls the two endpoints that actually accept it
 * (site-analytics, growth-analytics). The funnel and leads-per-day sections
 * have their own fixed real scope (all-time / last 30 days respectively)
 * and are labeled as such — never silently reinterpreted to match the
 * selected range. There is no "compare previous period" control: no
 * endpoint here returns a prior-period figure to compare against, and this
 * page never fabricates one.
 */
export function AnalyticsPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();

  const [project, setProject] = useState<Project | null>(null);
  const [overview, setOverview] = useState<AnalyticsOverview | null>(null);
  const [siteAnalytics, setSiteAnalytics] = useState<SiteAnalyticsSummary | null>(null);
  const [growthAnalytics, setGrowthAnalytics] = useState<GrowthAnalyticsSummary | null>(null);
  const [funnel, setFunnel] = useState<FunnelResponse["funnel"] | null>(null);
  const [recommendations, setRecommendations] = useState<GrowthRecommendation[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [sinceDays, setSinceDays] = useState("30");

  const load = useCallback(
    async (isRefresh: boolean) => {
      if (!tenantId || !projectId) return;
      isRefresh ? setRefreshing(true) : setLoading(true);
      setLoadError(null);
      try {
        const [projectRes, overviewRes, siteRes, growthRes, funnelRes, recsRes] = await Promise.all([
          api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
          api.get<AnalyticsOverview>(`/tenants/${tenantId}/projects/${projectId}/analytics/overview`),
          api.get<{ siteAnalytics: SiteAnalyticsSummary }>(
            `/tenants/${tenantId}/projects/${projectId}/site-analytics?sinceDays=${sinceDays}`,
          ),
          api.get<{ growthAnalytics: GrowthAnalyticsSummary }>(
            `/tenants/${tenantId}/projects/${projectId}/growth-analytics?sinceDays=${sinceDays}`,
          ),
          api.get<FunnelResponse>(`/tenants/${tenantId}/projects/${projectId}/analytics/funnel`),
          api.get<{ recommendations: GrowthRecommendation[] }>(
            `/tenants/${tenantId}/projects/${projectId}/growth-advisor/recommendations?status=new`,
          ),
        ]);
        setProject(projectRes.project);
        setOverview(overviewRes);
        setSiteAnalytics(siteRes.siteAnalytics);
        setGrowthAnalytics(growthRes.growthAnalytics);
        setFunnel(funnelRes.funnel);
        setRecommendations(recsRes.recommendations);
        setLastUpdated(new Date());
      } catch (err) {
        setLoadError(err instanceof ApiError ? err.message : "Could not load the Analytics Center overview.");
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [tenantId, projectId, sinceDays],
  );

  useEffect(() => {
    load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId, sinceDays]);

  const campaignTotal = overview?.campaigns.byStatus.reduce((sum, s) => sum + s.count, 0) ?? 0;
  const executionTotal = overview?.agentExecutions.byStatus.reduce((sum, s) => sum + s.count, 0) ?? 0;

  const funnelSteps: FunnelStep[] = funnel
    ? [
        { label: "Leads", count: funnel.discovered.leads.count },
        { label: "Qualified", count: funnel.qualified.count },
        { label: "Contacted", count: funnel.contacted.count },
        { label: "Replied", count: funnel.replied.count },
        { label: "Demo booked (proxy)", count: funnel.demo.count },
      ]
    : [];

  const cac = growthAnalytics ? formatCurrency(growthAnalytics.customerAcquisitionCost) : null;
  const revenue =
    growthAnalytics && growthAnalytics.roi.value !== "not_available"
      ? `$${growthAnalytics.roi.totalRevenue.toLocaleString(undefined, { maximumFractionDigits: 0 })}`
      : null;

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: "Organization", to: `/tenants/${tenantId}` },
        { label: project?.name ?? "...", to: `/tenants/${tenantId}/projects/${projectId}` },
        { label: "Analytics" },
      ]}
      projectName={project?.name}
    >
      <div className="flex flex-col gap-5">
        <AnalyticsPageHeader
          title="Analytics Center"
          description="Real, aggregate numbers across visitors, leads, pipeline, and revenue — nothing here is estimated or sampled."
          sinceDays={sinceDays}
          onSinceDaysChange={setSinceDays}
          onRefresh={() => load(true)}
          refreshing={refreshing}
          lastUpdated={lastUpdated}
        />

        {loadError ? (
          <ErrorState message={loadError} onRetry={() => load(false)} />
        ) : loading ? (
          <SkeletonCards count={7} />
        ) : (
          <>
            <MetricGrid>
              <MetricCard
                label="Unique visitors"
                value={siteAnalytics?.uniqueVisitors.toLocaleString() ?? null}
                definition="Distinct visitors tracked on your website in the selected period."
                icon={<Users />}
              />
              <MetricCard
                label="Sessions"
                value={siteAnalytics?.sessions.toLocaleString() ?? null}
                definition="Total browsing sessions recorded in the selected period."
                icon={<MousePointerClick />}
              />
              <MetricCard
                label="Leads captured"
                value={siteAnalytics?.leadsCaptured.toLocaleString() ?? null}
                definition="Leads created through your website or lead-capture widget in the selected period."
                icon={<Target />}
              />
              <MetricCard
                label="Qualified leads"
                value={growthAnalytics?.leadQualification.qualifiedCount.toLocaleString() ?? null}
                definition="Leads marked qualified, or scored above the qualification threshold, in the selected period."
                icon={<Target />}
              />
              <MetricCard
                label="Meetings booked"
                value={growthAnalytics?.meetingsBooked.totalInPeriod.toLocaleString() ?? null}
                definition="Meetings booked in the selected period."
                icon={<CalendarCheck />}
              />
              <MetricCard
                label="Customers won"
                value={growthAnalytics?.salesConversion.wonDeals.toLocaleString() ?? null}
                definition="Deals marked won in the selected period."
                icon={<Trophy />}
              />
              <MetricCard
                label="Revenue"
                value={revenue}
                definition="Revenue from won deals in the selected period. Shown as Not available until deal values are recorded."
                icon={<DollarSign />}
              />
            </MetricGrid>

            <TimeSeriesChart
              title="Website activity"
              data={siteAnalytics?.visitorTrends.map((t) => ({ date: t.date, sessions: t.sessions, pageviews: t.pageviews })) ?? []}
              series={[
                { key: "sessions", label: "Sessions" },
                { key: "pageviews", label: "Pageviews" },
              ]}
              emptyHint="This will populate once your website tracking snippet starts recording real visits."
            />

            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              <FunnelVisualization title="Conversion funnel" steps={funnelSteps} scopeNote="All-time" />
              <ChannelBreakdown
                title="Top referrers"
                items={(siteAnalytics?.topReferrers ?? []).map((r) => ({ label: r.referrer, count: r.count }))}
                emptyHint="This will populate once visits with a real referrer are recorded."
              />
            </div>

            <Card>
              <CardHeader>
                <CardTitle>Revenue performance</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div className="flex flex-col gap-1">
                    <span className="text-body-sm text-muted-foreground">Win rate</span>
                    <span className="text-title font-heading font-semibold text-foreground">
                      {formatPercent(growthAnalytics?.salesConversion.winRate ?? null)}
                    </span>
                    <span className="text-caption text-subtle-foreground">
                      {growthAnalytics?.salesConversion.wonDeals ?? 0} won / {growthAnalytics?.salesConversion.lostDeals ?? 0} lost
                    </span>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-body-sm text-muted-foreground">Customer acquisition cost</span>
                    <span className="text-title font-heading font-semibold text-foreground">{cac ?? "Not available"}</span>
                    {!cac ? (
                      <span className="text-caption text-subtle-foreground">No campaign spend recorded yet.</span>
                    ) : null}
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-body-sm text-muted-foreground">Return on investment</span>
                    <span className="text-title font-heading font-semibold text-foreground">{revenue ? formatPercentRoi(growthAnalytics) : "Not available"}</span>
                    {!revenue ? (
                      <span className="text-caption text-subtle-foreground">No campaign spend recorded yet.</span>
                    ) : null}
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Growth opportunities</CardTitle>
              </CardHeader>
              <CardContent>
                {recommendations === null || recommendations.length === 0 ? (
                  <EmptyState
                    title="No open recommendations"
                    description="Growth Advisor hasn't surfaced any new recommendations for this project yet."
                  />
                ) : (
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
                    {recommendations.slice(0, 3).map((r) => (
                      <GrowthOpportunityCard
                        key={r.id}
                        title={r.title}
                        description={r.description}
                        suggestedAction={r.suggested_action}
                        severity={r.severity}
                        linkTo={`/tenants/${tenantId}/projects/${projectId}/growth-advisor`}
                      />
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>

            <section className="panel">
              <h2>Leads over time</h2>
              <LeadsTimeSeries data={overview?.leads.perDay ?? []} />
            </section>

            <section className="panel">
              <h2>Breakdown by status</h2>
              {overview && overview.leads.byStatus.length === 0 && overview.campaigns.byStatus.length === 0 && overview.agentExecutions.byStatus.length === 0 ? (
                <EmptyState title="No data yet" description="Charts will appear here once there's real activity in this project." />
              ) : (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
                  <StatusBarChart
                    title="Leads by status"
                    segments={(overview?.leads.byStatus ?? []).map((s, i) => ({
                      key: s.status,
                      label: s.status,
                      value: s.count,
                      color: colorForIndex(i),
                    }))}
                  />
                  <StatusBarChart
                    title="Campaigns by status"
                    segments={(overview?.campaigns.byStatus ?? []).map((s) => ({
                      key: s.status,
                      label: s.status.replace("_", " "),
                      value: s.count,
                      color:
                        campaignStatusTone(s.status) === "success"
                          ? "#0ca30c"
                          : campaignStatusTone(s.status) === "danger"
                            ? "#d03b3b"
                            : campaignStatusTone(s.status) === "warn"
                              ? "#fab219"
                              : "#3987e5",
                    }))}
                  />
                  <StatusBarChart
                    title="Agent executions by status"
                    segments={(overview?.agentExecutions.byStatus ?? []).map((s) => ({
                      key: s.status,
                      label: s.status,
                      value: s.count,
                      color: colorForExecutionStatus(s.status),
                    }))}
                  />
                </div>
              )}
            </section>

            <p className="text-caption text-subtle-foreground">
              {(overview?.leads.total ?? 0).toLocaleString()} total leads · {campaignTotal.toLocaleString()} total campaigns ·{" "}
              {executionTotal.toLocaleString()} total agent executions (all-time)
            </p>
          </>
        )}
      </div>
    </Layout>
  );
}

function formatPercentRoi(growthAnalytics: GrowthAnalyticsSummary | null): string {
  if (!growthAnalytics || growthAnalytics.roi.value === "not_available") return "Not available";
  return `${Math.round(growthAnalytics.roi.value * 100)}%`;
}

export default AnalyticsPage;
