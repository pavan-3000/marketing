import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Layout } from "../components/Layout";
import { ErrorBanner } from "../components/ErrorBanner";
import { StatCard, StatGrid } from "../components/StatCard";
import { IconChart, IconTarget, IconUsers, IconZap } from "../components/Icons";
import { api, ApiError } from "../api/client";
import type { Project } from "../api/types";

/**
 * Stage 9 "Growth Analytics & Optimization" journey entry point.
 *
 * Before this page existed, the Growth Journey's stage 9 CTA routed
 * straight to GrowthExperimentsPage (see journeyLogic.ts's old
 * STAGE_ROUTE_SEGMENT.growth_optimization), skipping the real
 * revenue/funnel analytics on GrowthAnalyticsPage entirely -- a customer
 * following the journey would land on an A/B-testing tool before ever
 * seeing whether they had anything worth testing. This page is the real
 * "central optimization overview": it shows the same genuine, already
 * -computed GET .../growth-analytics rollup GrowthAnalyticsPage shows
 * (no new backend call, no fabricated numbers -- same honest
 * "Not available" fallback for CAC/ROI when no spend has been recorded),
 * plus links out to both Growth Analytics (full rollups) and Growth
 * Experiments (the A/B-testing engine) as two of its features, same
 * convention as the other workspace-overview pages that only use cheap
 * existing GETs.
 */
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
}

interface GrowthExperimentSummary {
  id: string;
  status: "draft" | "running" | "concluded" | "abandoned";
}

function formatPercent(n: number | null): string {
  if (n === null) return "—";
  return `${Math.round(n * 1000) / 10}%`;
}

export function GrowthOptimizationOverviewPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();

  const [project, setProject] = useState<Project | null>(null);
  const [analytics, setAnalytics] = useState<GrowthAnalytics | null>(null);
  const [experiments, setExperiments] = useState<GrowthExperimentSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const [projectRes, analyticsRes, experimentsRes] = await Promise.all([
        api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
        api.get<{ growthAnalytics: GrowthAnalytics }>(`/tenants/${tenantId}/projects/${projectId}/growth-analytics`),
        api.get<{ experiments: GrowthExperimentSummary[] }>(
          `/tenants/${tenantId}/projects/${projectId}/growth-experiments`,
        ),
      ]);
      setProject(projectRes.project);
      setAnalytics(analyticsRes.growthAnalytics);
      setExperiments(experimentsRes.experiments);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load the growth optimization overview.");
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const activeCount = experiments?.filter((e) => e.status === "running").length ?? 0;
  const completedCount = experiments?.filter((e) => e.status === "concluded" || e.status === "abandoned").length ?? 0;

  const base = `/tenants/${tenantId}/projects/${projectId}`;

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: "Organization", to: `/tenants/${tenantId}` },
        { label: project?.name ?? "...", to: `/tenants/${tenantId}/projects/${projectId}` },
        { label: "Growth Analytics & Optimization" },
      ]}
      projectName={project?.name}
    >
      <ErrorBanner message={loadError} />

      <section className="panel">
        <h1>Growth Analytics &amp; Optimization</h1>
        <p className="muted">
          Measure what's working across the funnel, then run real, statistically-sound experiments to improve it.
          Every number below is a real aggregate over your leads, meetings, and deals -- nothing is estimated.
        </p>
      </section>

      {analytics === null ? (
        <section className="panel">
          <p className="muted">Loading...</p>
        </section>
      ) : (
        <StatGrid>
          <StatCard
            icon={<IconUsers />}
            label="Leads with traffic signal"
            value={analytics.websiteTraffic.leadsWithReferrer}
            hint={`of ${analytics.websiteTraffic.totalLeads} total leads`}
          />
          <StatCard
            icon={<IconTarget />}
            label="Qualified leads"
            value={analytics.leadQualification.qualifiedCount}
            hint={formatPercent(analytics.leadQualification.qualifiedRate)}
          />
          <StatCard
            icon={<IconZap />}
            label={`Meetings booked (last ${analytics.periodDays}d)`}
            value={analytics.meetingsBooked.totalInPeriod}
          />
          <StatCard
            icon={<IconChart />}
            label="Sales win rate"
            value={formatPercent(analytics.salesConversion.winRate)}
            hint={`${analytics.salesConversion.wonDeals} won / ${analytics.salesConversion.lostDeals} lost`}
          />
        </StatGrid>
      )}

      <section className="panel">
        <h2>Optimize further</h2>
        <div className="list">
          <article className="card">
            <header style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
              <IconChart />
              <strong>Growth &amp; Revenue Analytics</strong>
            </header>
            <p className="muted">
              Full rollups: customer acquisition cost, ROI, lead-to-deal conversion, and every stage of the funnel.
            </p>
            <Link to={`${base}/growth-analytics`}>Open Growth Analytics →</Link>
          </article>

          <article className="card">
            <header style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
              <IconZap />
              <strong>Growth Experiments</strong>
            </header>
            <p className="muted">
              A real A/B testing engine -- deterministic per-visitor variant assignment and a genuine statistical
              significance test, with approval-gated winner application. Create and run experiments on landing
              pages, CTAs, forms, email subject lines, and page content/messaging.
            </p>
            {experiments !== null ? (
              <p className="muted">
                {activeCount} active, {completedCount} completed
                {experiments.length === 0 ? " — none created yet." : "."}
              </p>
            ) : null}
            <Link to={`${base}/growth-experiments`}>Open Growth Experiments →</Link>
          </article>

          <article className="card">
            <header style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
              <IconTarget />
              <strong>Growth Advisor</strong>
            </header>
            <p className="muted">AI-generated recommendations for what to improve next, based on your real data.</p>
            <Link to={`${base}/growth-advisor`}>Open Growth Advisor →</Link>
          </article>
        </div>
      </section>
    </Layout>
  );
}

export default GrowthOptimizationOverviewPage;
