import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { Users, Target, Trophy, DollarSign } from "lucide-react";
import { Layout } from "../components/Layout";
import { api, ApiError } from "../api/client";
import { DataTable, type ColumnDef, EmptyState, ErrorState, SkeletonCards } from "../ui";
import { AnalyticsPageHeader } from "../components/analytics/AnalyticsPageHeader";
import { MetricCard, MetricGrid } from "../components/analytics/MetricCard";
import type { Project } from "../api/types";

// Visitor-to-revenue attribution: the closing hop of the attribution chain,
// extending RevenueIntelligencePage's per-campaign rollup one step further
// back, to the anonymous website visitor who started the journey. Every
// number here comes straight from GET .../visitor-attribution
// (apps/api/src/lib/visitorRevenueAttribution.ts) — a real first-touch-
// channel -> visitor -> lead -> deal-won -> revenue rollup. CAC/ROI render
// as "Not available" exactly when the API reports them that way — never a
// guessed number. This endpoint has no date-range parameter (an all-time
// rollup), so this page has no date-range control — never a decorative one.
type CacResult = { value: number; currency: string; customersWon: number; totalSpend: number } | {
  value: "not_available";
  reason: string;
};
type RoiResult = { value: number; totalRevenue: number; totalSpend: number } | { value: "not_available"; reason: string };

interface VisitorChannelRow {
  channelSource: string;
  channelMedium: string | null;
  channelCampaignOrLandingPage: string;
  visitorCount: number;
  leadCount: number;
  qualifiedLeadCount: number;
  dealsWon: number;
  customersWon: number;
  revenue: number;
  spend: number | null;
  cac: CacResult;
  roi: RoiResult;
}

interface VisitorRevenueAttribution {
  channels: VisitorChannelRow[];
  totals: {
    visitorCount: number;
    leadCount: number;
    qualifiedLeadCount: number;
    dealsWon: number;
    customersWon: number;
    revenue: number;
    recordedSpend: number;
  };
  degraded: boolean;
  degradedNote?: string;
  unattributedLeadCount: number;
}

function formatMoney(n: number): string {
  return `$${n.toFixed(2)}`;
}

function formatCac(cac: CacResult): string {
  if (cac.value === "not_available") return "Not available";
  return `${formatMoney(cac.value)} / customer`;
}

function formatRoi(roi: RoiResult): string {
  if (roi.value === "not_available") return "Not available";
  return `${(roi.value * 100).toFixed(0)}%`;
}

export function VisitorRevenueAttributionPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();

  const [project, setProject] = useState<Project | null>(null);
  const [data, setData] = useState<VisitorRevenueAttribution | null>(null);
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
        const [projectRes, attributionRes] = await Promise.all([
          api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
          api.get<{ visitorRevenueAttribution: VisitorRevenueAttribution }>(
            `/tenants/${tenantId}/projects/${projectId}/visitor-attribution`,
          ),
        ]);
        setProject(projectRes.project);
        setData(attributionRes.visitorRevenueAttribution);
        setLastUpdated(new Date());
      } catch (err) {
        setLoadError(err instanceof ApiError ? err.message : "Could not load visitor-to-revenue attribution for this project.");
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

  const columns = useMemo<ColumnDef<VisitorChannelRow, unknown>[]>(
    () => [
      {
        id: "channel",
        header: "Channel",
        accessorFn: (c) => `${c.channelSource}${c.channelMedium ? ` / ${c.channelMedium}` : ""}`,
        cell: ({ getValue }) => <span className="font-medium text-foreground">{getValue<string>()}</span>,
      },
      { accessorKey: "channelCampaignOrLandingPage", header: "Campaign / landing page" },
      {
        accessorKey: "visitorCount",
        header: () => <div className="text-right">Visitors</div>,
        cell: ({ getValue }) => <div className="text-right tabular-nums">{getValue<number>().toLocaleString()}</div>,
      },
      {
        accessorKey: "leadCount",
        header: () => <div className="text-right">Leads</div>,
        cell: ({ getValue }) => <div className="text-right tabular-nums">{getValue<number>().toLocaleString()}</div>,
      },
      {
        accessorKey: "qualifiedLeadCount",
        header: () => <div className="text-right">Qualified</div>,
        cell: ({ getValue }) => <div className="text-right tabular-nums">{getValue<number>().toLocaleString()}</div>,
      },
      {
        accessorKey: "customersWon",
        header: () => <div className="text-right">Customers won</div>,
        cell: ({ getValue }) => <div className="text-right tabular-nums">{getValue<number>().toLocaleString()}</div>,
      },
      {
        accessorKey: "revenue",
        header: () => <div className="text-right">Revenue</div>,
        cell: ({ getValue }) => <div className="text-right font-medium tabular-nums text-foreground">{formatMoney(getValue<number>())}</div>,
      },
      {
        accessorKey: "spend",
        header: () => <div className="text-right">Spend</div>,
        cell: ({ getValue }) => {
          const spend = getValue<number | null>();
          return <div className="text-right tabular-nums text-muted-foreground">{spend === null ? "Not recorded" : formatMoney(spend)}</div>;
        },
      },
      {
        id: "cac",
        header: () => <div className="text-right">CAC</div>,
        accessorFn: (c) => (c.cac.value === "not_available" ? Number.NaN : c.cac.value),
        cell: ({ row }) => <div className="text-right tabular-nums">{formatCac(row.original.cac)}</div>,
      },
      {
        id: "roi",
        header: () => <div className="text-right">ROI</div>,
        accessorFn: (c) => (c.roi.value === "not_available" ? Number.NaN : c.roi.value),
        cell: ({ row }) => <div className="text-right tabular-nums">{formatRoi(row.original.roi)}</div>,
      },
    ],
    [],
  );

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: "Organization", to: `/tenants/${tenantId}` },
        { label: project?.name ?? "...", to: `/tenants/${tenantId}/projects/${projectId}` },
        { label: "Visitor-to-Revenue Attribution" },
      ]}
      projectName={project?.name}
    >
      <div className="flex flex-col gap-5">
        <AnalyticsPageHeader
          title="Attribution"
          description="Real first-touch channel rollup: anonymous website visitors, grouped by the UTM source/medium/campaign of their earliest tracked session (or landing page when no UTM was captured), joined through to leads, deals won, and real recorded revenue. All-time — this rollup has no date range."
          onRefresh={() => load(true)}
          refreshing={refreshing}
          lastUpdated={lastUpdated}
        />

        {loadError ? (
          <ErrorState message={loadError} onRetry={() => load(false)} />
        ) : loading ? (
          <SkeletonCards count={4} />
        ) : data!.degraded ? (
          <EmptyState title="Not available yet" description={data!.degradedNote ?? "Visitor analytics data is not available yet for this project."} />
        ) : (
          <>
            <MetricGrid>
              <MetricCard
                label="Visitors (first-touch attributed)"
                value={data!.totals.visitorCount.toLocaleString()}
                definition="Distinct website visitors whose first-touch channel could be identified."
                icon={<Users />}
              />
              <MetricCard
                label="Leads from tracked visitors"
                value={data!.totals.leadCount.toLocaleString()}
                definition="Leads that originated from a visitor session with a known first-touch channel."
                icon={<Target />}
              />
              <MetricCard
                label="Customers won"
                value={data!.totals.customersWon.toLocaleString()}
                hint={`${data!.totals.dealsWon} deals won`}
                definition="Distinct customers whose deal(s) were won, attributed back to a first-touch channel."
                icon={<Trophy />}
              />
              <MetricCard
                label="Real revenue"
                value={formatMoney(data!.totals.revenue)}
                definition="Total revenue from won deals attributed to a first-touch channel."
                icon={<DollarSign />}
              />
            </MetricGrid>

            {data!.unattributedLeadCount > 0 ? (
              <p className="text-body-sm text-muted-foreground">
                {data!.unattributedLeadCount} lead{data!.unattributedLeadCount === 1 ? "" : "s"} in this project{" "}
                {data!.unattributedLeadCount === 1 ? "has" : "have"} no visitor/session id recorded — excluded above,
                honestly, rather than guessed into a channel.
              </p>
            ) : null}

            <DataTable
              label="Per-channel visitors, leads, revenue & ROI"
              columns={columns}
              data={data!.channels}
              getRowId={(c) => `${c.channelSource}-${c.channelMedium ?? ""}-${c.channelCampaignOrLandingPage}`}
              searchPlaceholder="Search channels…"
              empty={<EmptyState title="No tracked visitors yet" description="This will populate once visitors with a known first-touch channel are recorded." />}
            />
          </>
        )}
      </div>
    </Layout>
  );
}

export default VisitorRevenueAttributionPage;
