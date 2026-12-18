import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { Users, Target, Percent } from "lucide-react";
import { Layout } from "../components/Layout";
import { api, ApiError } from "../api/client";
import { ErrorState, SkeletonCards } from "../ui";
import { AnalyticsPageHeader } from "../components/analytics/AnalyticsPageHeader";
import { MetricCard, MetricGrid } from "../components/analytics/MetricCard";
import { FunnelVisualization, type FunnelStep } from "../components/analytics/FunnelVisualization";
import { CohortRetentionTable } from "../components/analytics/CohortRetentionTable";
import type { Project } from "../api/types";

// Advanced Analytics (Workstream C1): funnel visualization, cohort
// retention, and behavioral segmentation, all composed by
// GET/POST .../advanced-analytics/* (apps/api/src/routes/
// growthExperimentsAnalytics.ts) from the EXISTING site_visitors/
// site_sessions/site_pageviews/site_events tables — same real-data source
// as SiteAnalyticsPage.tsx. Restyled onto the shared Analytics Center
// component library this round -- same 3 endpoints, same fixed real
// periods per section (funnel: 30d, cohorts: 90d, segment: all-time), so
// there is deliberately no single page-wide date-range control here (the
// three sections have genuinely different real scopes; a shared selector
// would misrepresent at least two of them).
interface FunnelStepResult {
  stepIndex: number;
  eventName: string;
  sessionCount: number;
  conversionRateFromPrevious: number | null;
  conversionRateFromFirst: number | null;
}

interface FunnelResult {
  periodDays: number;
  totalSessionsInRange: number;
  steps: FunnelStepResult[];
}

interface CohortTable {
  cohortBy: string;
  periodDays: number;
  maxWeekOffset: number;
  cohorts: import("../components/analytics/CohortRetentionTable").CohortRow[];
}

interface SegmentResult {
  totalVisitors: number;
  matchedVisitors: number;
  matchRate: number;
  sampleVisitorIds: string[];
}

// A default, always-available funnel: visited any page -> fired any custom
// event. Deliberately generic (not tied to a tenant-specific event name we
// cannot assume exists) so the chart renders something real for every
// project the moment it has ANY tracked traffic, rather than requiring
// pre-configuration before this page shows anything.
const DEFAULT_FUNNEL_STEPS = [{ eventName: "page_view" }, { eventName: "cta_click" }, { eventName: "form_submitted" }];

function formatPercent(n: number | null): string {
  if (n === null) return "—";
  return `${Math.round(n * 1000) / 10}%`;
}

export function AdvancedAnalyticsPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();

  const [project, setProject] = useState<Project | null>(null);
  const [funnel, setFunnel] = useState<FunnelResult | null>(null);
  const [cohortTable, setCohortTable] = useState<CohortTable | null>(null);
  const [segment, setSegment] = useState<SegmentResult | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const load = useCallback(
    async (isRefresh: boolean) => {
      if (!tenantId || !projectId) return;
      isRefresh ? setRefreshing(true) : setLoading(true);
      setLoadError(null);
      try {
        const base = `/tenants/${tenantId}/projects/${projectId}`;
        const [projectRes, funnelRes, cohortRes, segmentRes] = await Promise.all([
          api.get<{ project: Project }>(base),
          api.post<{ funnel: FunnelResult }>(`${base}/advanced-analytics/funnel`, {
            steps: DEFAULT_FUNNEL_STEPS,
            sinceDays: 30,
          }),
          api.get<{ cohortTable: CohortTable }>(`${base}/advanced-analytics/cohort-retention?sinceDays=90&maxWeekOffset=6`),
          api.post<{ segment: SegmentResult }>(`${base}/advanced-analytics/segment`, {
            rules: [{ type: "event_count_at_least", eventName: "cta_click", minCount: 1 }],
          }),
        ]);
        setProject(projectRes.project);
        setFunnel(funnelRes.funnel);
        setCohortTable(cohortRes.cohortTable);
        setSegment(segmentRes.segment);
        setLastUpdated(new Date());
      } catch (err) {
        setLoadError(err instanceof ApiError ? err.message : "Could not load advanced analytics for this project.");
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [tenantId, projectId],
  );

  useEffect(() => {
    load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId]);

  const funnelSteps: FunnelStep[] =
    funnel?.steps.map((s) => ({ label: `${s.stepIndex + 1}. ${s.eventName}`, count: s.sessionCount })) ?? [];

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: "Organization", to: `/tenants/${tenantId}` },
        { label: project?.name ?? "...", to: `/tenants/${tenantId}/projects/${projectId}` },
        { label: "Advanced Analytics" },
      ]}
      projectName={project?.name}
    >
      <div className="flex flex-col gap-5">
        <AnalyticsPageHeader
          title="Funnel & Retention"
          description="Visitor-behavior funnels, cohort retention, and behavioral segmentation — built on the same real site tracking tables as Website Intelligence, not a separate pipeline."
          onRefresh={() => load(true)}
          refreshing={refreshing}
          lastUpdated={lastUpdated}
        />

        {loadError ? (
          <ErrorState message={loadError} onRetry={() => load(false)} />
        ) : loading ? (
          <SkeletonCards count={3} />
        ) : (
          <>
            <FunnelVisualization
              title="Funnel: pageview → CTA click → form submitted"
              steps={funnelSteps}
              scopeNote={funnel ? `${funnel.totalSessionsInRange} sessions, last ${funnel.periodDays}d` : undefined}
            />

            <CohortRetentionTable title="Cohort retention (first-visit week)" cohorts={cohortTable?.cohorts ?? []} />

            <div>
              <h2 className="mb-2 font-heading text-title-sm font-semibold text-foreground">
                Behavioral segment: clicked a CTA at least once
              </h2>
              <MetricGrid>
                <MetricCard
                  label="Total visitors"
                  value={segment?.totalVisitors.toLocaleString() ?? null}
                  definition="Total tracked visitors considered for this segment."
                  icon={<Users />}
                />
                <MetricCard
                  label="Matched this segment"
                  value={segment?.matchedVisitors.toLocaleString() ?? null}
                  definition="Visitors who clicked a CTA at least once."
                  icon={<Target />}
                />
                <MetricCard
                  label="Match rate"
                  value={segment ? formatPercent(segment.matchRate) : null}
                  definition="Matched visitors as a share of total visitors."
                  icon={<Percent />}
                />
              </MetricGrid>
            </div>
          </>
        )}
      </div>
    </Layout>
  );
}

export default AdvancedAnalyticsPage;
