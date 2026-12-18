import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { Users, Target, CalendarCheck, Trophy, DollarSign, TrendingUp } from "lucide-react";
import { Layout } from "../components/Layout";
import { api, ApiError } from "../api/client";
import { Card, CardContent, CardHeader, CardTitle, ErrorState, SkeletonCards } from "../ui";
import { AnalyticsPageHeader } from "../components/analytics/AnalyticsPageHeader";
import { MetricCard, MetricGrid } from "../components/analytics/MetricCard";
import type { Project } from "../api/types";

// Growth/Revenue Analytics (roadmap item 7). Every number here comes
// straight from GET .../growth-analytics?sinceDays=N
// (apps/api/src/lib/growthRevenueAnalytics.ts) — a real SQL composition
// over leads/meetings/deals/campaigns. CAC and ROI are rendered as
// "Not available" (never a guessed number) whenever the API reports them
// that way, which it does honestly whenever no campaign spend has been
// recorded yet. Restyled onto the shared Analytics Center component
// library (components/analytics/*) -- same endpoint, same fields, same
// "never fabricate CAC/ROI" guarantee as before this round.
interface GrowthAnalytics {
  periodDays: number;
  websiteTraffic: { totalLeads: number; leadsWithReferrer: number; note: string };
  leadQualification: { totalLeads: number; qualifiedCount: number; qualifiedRate: number; averageScore: number | null };
  meetingsBooked: { totalInPeriod: number };
  salesConversion: {
    totalDeals: number;
    wonDeals: number;
    lostDeals: number;
    openDeals: number;
    winRate: number | null;
    leadToDealRate: number | null;
  };
  customerAcquisitionCost: { value: number; currency: string; customersWon: number; totalSpend: number } | {
    value: "not_available";
    reason: string;
  };
  roi: { value: number; totalRevenue: number; totalSpend: number } | { value: "not_available"; reason: string };
}

function formatPercent(n: number | null): string {
  if (n === null) return "—";
  return `${Math.round(n * 1000) / 10}%`;
}

export function GrowthAnalyticsPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();

  const [project, setProject] = useState<Project | null>(null);
  const [analytics, setAnalytics] = useState<GrowthAnalytics | null>(null);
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
        const [projectRes, analyticsRes] = await Promise.all([
          api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
          api.get<{ growthAnalytics: GrowthAnalytics }>(
            `/tenants/${tenantId}/projects/${projectId}/growth-analytics?sinceDays=${sinceDays}`,
          ),
        ]);
        setProject(projectRes.project);
        setAnalytics(analyticsRes.growthAnalytics);
        setLastUpdated(new Date());
      } catch (err) {
        setLoadError(err instanceof ApiError ? err.message : "Could not load growth analytics for this project.");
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

  const cacText =
    analytics && analytics.customerAcquisitionCost.value !== "not_available"
      ? `$${analytics.customerAcquisitionCost.value.toFixed(2)}`
      : null;
  const roiText =
    analytics && analytics.roi.value !== "not_available" ? `${(analytics.roi.value * 100).toFixed(0)}%` : null;

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: "Organization", to: `/tenants/${tenantId}` },
        { label: project?.name ?? "...", to: `/tenants/${tenantId}/projects/${projectId}` },
        { label: "Growth Analytics" },
      ]}
      projectName={project?.name}
    >
      <div className="flex flex-col gap-5">
        <AnalyticsPageHeader
          title="Growth & Revenue Analytics"
          description="Real aggregates over leads, meetings, deals, and manually-entered campaign spend — nothing here is estimated."
          sinceDays={sinceDays}
          onSinceDaysChange={setSinceDays}
          onRefresh={() => load(true)}
          refreshing={refreshing}
          lastUpdated={lastUpdated}
        />

        {loadError ? (
          <ErrorState message={loadError} onRetry={() => load(false)} />
        ) : loading ? (
          <SkeletonCards count={4} />
        ) : (
          <>
            <MetricGrid>
              <MetricCard
                label="Leads with traffic signal"
                value={analytics!.websiteTraffic.leadsWithReferrer.toLocaleString()}
                definition="Leads whose source could be traced to a referrer, in the selected period."
                icon={<Users />}
              />
              <MetricCard
                label="Qualified leads"
                value={analytics!.leadQualification.qualifiedCount.toLocaleString()}
                hint={formatPercent(analytics!.leadQualification.qualifiedRate) + " of total leads"}
                definition="Leads marked qualified, or scored above the qualification threshold, in the selected period."
                icon={<Target />}
              />
              <MetricCard
                label="Meetings booked"
                value={analytics!.meetingsBooked.totalInPeriod.toLocaleString()}
                definition={`Meetings booked in the last ${analytics!.periodDays} days.`}
                icon={<CalendarCheck />}
              />
              <MetricCard
                label="Sales win rate"
                value={formatPercent(analytics!.salesConversion.winRate)}
                definition="Won deals as a share of won + lost deals in the selected period."
                icon={<Trophy />}
              />
            </MetricGrid>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <DollarSign className="size-4 text-subtle-foreground" aria-hidden="true" />
                    Customer acquisition cost
                  </CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-1">
                  {cacText ? (
                    <>
                      <span className="font-heading text-page-title font-semibold text-foreground">{cacText}</span>
                      <span className="text-body-sm text-muted-foreground">
                        per customer ({(analytics!.customerAcquisitionCost as { customersWon: number }).customersWon} won, $
                        {(analytics!.customerAcquisitionCost as { totalSpend: number }).totalSpend.toFixed(2)} spend)
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="text-body text-subtle-foreground">Not available</span>
                      <span className="text-caption text-subtle-foreground">
                        {(analytics!.customerAcquisitionCost as { reason: string }).reason}
                      </span>
                    </>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <TrendingUp className="size-4 text-subtle-foreground" aria-hidden="true" />
                    Return on investment
                  </CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-1">
                  {roiText ? (
                    <>
                      <span className="font-heading text-page-title font-semibold text-foreground">{roiText}</span>
                      <span className="text-body-sm text-muted-foreground">
                        ${(analytics!.roi as { totalRevenue: number }).totalRevenue.toFixed(2)} revenue vs. $
                        {(analytics!.roi as { totalSpend: number }).totalSpend.toFixed(2)} spend
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="text-body text-subtle-foreground">Not available</span>
                      <span className="text-caption text-subtle-foreground">
                        {(analytics!.roi as { reason: string }).reason}
                      </span>
                    </>
                  )}
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader>
                <CardTitle>Sales conversion</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                  <div className="flex flex-col gap-1">
                    <span className="text-body-sm text-muted-foreground">Won</span>
                    <span className="text-title font-heading font-semibold text-foreground">{analytics!.salesConversion.wonDeals}</span>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-body-sm text-muted-foreground">Lost</span>
                    <span className="text-title font-heading font-semibold text-foreground">{analytics!.salesConversion.lostDeals}</span>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-body-sm text-muted-foreground">Open</span>
                    <span className="text-title font-heading font-semibold text-foreground">{analytics!.salesConversion.openDeals}</span>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-body-sm text-muted-foreground">Lead → deal rate</span>
                    <span className="text-title font-heading font-semibold text-foreground">
                      {formatPercent(analytics!.salesConversion.leadToDealRate)}
                    </span>
                  </div>
                </div>
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </Layout>
  );
}

export default GrowthAnalyticsPage;
