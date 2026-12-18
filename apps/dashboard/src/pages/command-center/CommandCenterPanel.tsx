// The Growth Command Center's data widgets — the project's real-time KPIs,
// funnel, Growth Advisor preview, acquisition channels, sales pipeline and
// recent activity. Originally TenantPage's inline content; extracted so the
// Growth Journey page's "condensed mode" (once a project has completed its
// guided stages) can render the exact same widgets without duplicating them.
import { useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowRight,
  Bot,
  CalendarCheck,
  CircleDollarSign,
  Eye,
  Lightbulb,
  RefreshCw,
  Target,
  UserCheck,
  Users,
  Workflow,
} from "lucide-react";
import { api } from "../../api/client";
import type {
  AnalyticsOverview,
  Approval,
  AuditEvent,
  Campaign,
  GrowthAdvisorRecommendation,
} from "../../api/types";
import { Badge, SampleDataBadge, StatusPill, type BadgeTone } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { SkeletonText } from "../../ui/Skeleton";
import { cn } from "../../ui/cn";
import {
  bucketByDate,
  buildFunnel,
  formatCount,
  formatMoney,
  formatPercent,
  humanizeAction,
  percentChange,
  percentOf,
  splitWindows,
  stalledDeals,
} from "./metrics";
import type {
  AgentExecutionRow,
  CrmDashboard,
  DealRow,
  GrowthAnalytics,
  SiteAnalytics,
  VisitorAttribution,
  WonCustomer,
  WorkflowRunRow,
} from "./types";
import { dataOf, useSource, type Source } from "./useSource";
import { BarList, Empty, Funnel, InlineError, KpiCard, MiniStat, RevenueBars, Section, SectionLink } from "./widgets";

const RANGES = [7, 30, 90] as const;
type Range = (typeof RANGES)[number];
const RANGE_KEY = "devlauch.commandCenterRange";

function timeAgo(iso: string): string {
  const diff = Date.now() - Date.parse(iso);
  if (Number.isNaN(diff)) return "";
  const m = Math.round(diff / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d < 30 ? `${d}d ago` : new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Fetches a period report for this window and a double-length window, so the previous period can be derived. */
function withPrevious<T>(get: (days: number) => Promise<T>, days: number): Promise<{ cur: T; both: T }> {
  return Promise.all([get(days), get(days * 2)]).then(([cur, both]) => ({ cur, both }));
}
/** previous = (2N window) − (N window), for additive counts only. */
function prevOf(cur: number | undefined, both: number | undefined): number | null {
  if (cur == null || both == null) return null;
  const prev = both - cur;
  return prev > 0 ? prev : null;
}

const severityTone: Record<string, BadgeTone> = { high: "danger", medium: "warning", low: "info" };
const severityRank: Record<string, number> = { high: 0, medium: 1, low: 2 };

// "Your Next Best Growth Action" (master spec Section 5B): a direct link to
// the real module a growth_advisor_recommendations row is actually about,
// keyed off the real rule_key values growthAdvisor.ts produces (see that
// file's `ruleKey` assignments) — never a guess. rule_key for per-entity
// rules includes a ":<id>" suffix, so this matches by prefix.
// "incomplete_journey_stage" is deliberately excluded: that nudge is already
// shown by the Growth Journey progress strip directly above this panel.
const NEXT_ACTION_ROUTE_BY_RULE_PREFIX: [prefix: string, route: string][] = [
  ["high_invalid_email_rate", "prospecting-campaigns"],
  ["too_many_unassigned_leads", "priority-queue"],
  ["weak_landing_page_conversion", "landing-pages"],
  ["qualified_leads_not_converting_to_deals", "sales-pipeline"],
  ["unresolved_high_severity_seo_issues", "seo"],
  ["late_stage_deal_poor_health", "sales-pipeline"],
  ["rep_high_stalled_deal_ratio", "sales-pipeline"],
  ["qualified_lead_no_meeting_scheduled", "sales-pipeline"],
];

function nextActionRoute(ruleKey: string, P: string): string {
  const match = NEXT_ACTION_ROUTE_BY_RULE_PREFIX.find(([prefix]) => ruleKey === prefix || ruleKey.startsWith(`${prefix}:`));
  return match ? `${P}/${match[1]}` : `${P}/growth-advisor`;
}

function NextBestActionBanner({ P, advisor }: { P: string; advisor: Source<GrowthAdvisorRecommendation[]> }) {
  const candidates = (dataOf(advisor) ?? [])
    .filter((r) => r.rule_key !== "incomplete_journey_stage")
    .slice()
    .sort((a, b) => (severityRank[a.severity] ?? 3) - (severityRank[b.severity] ?? 3));
  const top = candidates[0] ?? null;

  if (advisor.status === "loading" && !dataOf(advisor)) {
    return (
      <section data-ui className="rounded-card border border-border bg-surface p-5 shadow-card">
        <SkeletonText lines={2} />
      </section>
    );
  }

  return (
    <section data-ui className="flex flex-wrap items-center justify-between gap-4 rounded-card border border-primary/30 bg-primary-soft px-5 py-4 shadow-card">
      <div className="min-w-0">
        <p className="flex items-center gap-1.5 text-caption font-semibold tracking-wide text-primary uppercase">
          <Target className="size-3.5" aria-hidden="true" /> Your next best growth action
        </p>
        {top ? (
          <>
            <p className="mt-1 text-body font-medium text-foreground">{top.title}</p>
            <p className="mt-0.5 text-body-sm text-muted-foreground">{top.description}</p>
          </>
        ) : (
          <p className="mt-1 text-body-sm text-muted-foreground">
            No urgent growth issue is flagged right now — the AI Growth Advisor checks your real leads, deals and campaigns for one.
          </p>
        )}
      </div>
      <Button asChild className="shrink-0">
        <Link to={top ? nextActionRoute(top.rule_key, P) : `${P}/growth-advisor`} className="no-underline">
          {top ? "Review this" : "Open Growth Advisor"}
          <ArrowRight aria-hidden="true" className="size-4" />
        </Link>
      </Button>
    </section>
  );
}
const runTone: Record<string, BadgeTone> = {
  running: "info",
  queued: "info",
  pending: "neutral",
  awaiting_approval: "warning",
  needs_approval: "warning",
  completed: "success",
  succeeded: "success",
  failed: "danger",
};

function primitiveEntries(obj: Record<string, unknown> | null | undefined, max = 2): [string, string][] {
  if (!obj) return [];
  return Object.entries(obj)
    .filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))
    .slice(0, max)
    .map(([k, v]) => [humanizeAction(k), typeof v === "number" ? formatCount(v) : String(v)]);
}

function actionLabel(action: Record<string, unknown> | null): string | null {
  if (!action) return null;
  for (const key of ["label", "title", "description", "action", "type"]) {
    const v = action[key];
    if (typeof v === "string" && v.trim()) return humanizeAction(v);
  }
  return null;
}

export function CommandCenterPanel({ tenantId, projectId }: { tenantId: string; projectId: string }) {
  const [range, setRange] = useState<Range>(() => {
    const v = Number(typeof localStorage !== "undefined" ? localStorage.getItem(RANGE_KEY) : 30);
    return (RANGES as readonly number[]).includes(v) ? (v as Range) : 30;
  });
  const [refreshKey, setRefreshKey] = useState(0);

  function chooseRange(r: Range) {
    setRange(r);
    try {
      localStorage.setItem(RANGE_KEY, String(r));
    } catch {
      /* not remembered */
    }
  }

  const T = `/tenants/${tenantId}`;
  const P = `${T}/projects/${projectId}`;
  const deps = [P, range, refreshKey];

  const [site, reloadSite] = useSource(
    () => withPrevious((d) => api.get<{ siteAnalytics: SiteAnalytics }>(`${P}/site-analytics?sinceDays=${d}`).then((r) => r.siteAnalytics), range),
    deps,
  );
  const [growth, reloadGrowth] = useSource(
    () => withPrevious((d) => api.get<{ growthAnalytics: GrowthAnalytics }>(`${P}/growth-analytics?sinceDays=${d}`).then((r) => r.growthAnalytics), range),
    deps,
  );
  const [crm, reloadCrm] = useSource(
    () => withPrevious((d) => api.get<{ crmDashboard: CrmDashboard }>(`${P}/crm-dashboard?sinceDays=${d}`).then((r) => r.crmDashboard), range),
    deps,
  );
  const [overview] = useSource(() => api.get<AnalyticsOverview>(`${P}/analytics/overview`), [P, refreshKey]);
  const [attribution, reloadAttribution] = useSource(
    () => api.get<{ visitorRevenueAttribution: VisitorAttribution }>(`${P}/visitor-attribution`).then((r) => r.visitorRevenueAttribution),
    [P, refreshKey],
  );
  const [advisor, reloadAdvisor] = useSource(
    () => api.get<{ recommendations: GrowthAdvisorRecommendation[] }>(`${P}/growth-advisor/recommendations?status=new`).then((r) => r.recommendations),
    [P, refreshKey],
  );
  const [customers] = useSource(() => api.get<{ customers: WonCustomer[] }>(`${P}/deals/customers`).then((r) => r.customers), [P, refreshKey]);
  const [deals] = useSource(() => api.get<{ deals: DealRow[] }>(`${P}/deals`).then((r) => r.deals), [P, refreshKey]);
  const [workflows, reloadWorkflows] = useSource(
    () => api.get<{ workflowRuns: WorkflowRunRow[] }>(`${P}/workflows`).then((r) => r.workflowRuns),
    [P, refreshKey],
  );
  const [executions] = useSource(
    () => api.get<{ agentExecutions: AgentExecutionRow[] }>(`${P}/agent-executions`).then((r) => r.agentExecutions),
    [P, refreshKey],
  );
  const [campaigns] = useSource(() => api.get<{ campaigns: Campaign[] }>(`${P}/campaigns`).then((r) => r.campaigns), [P, refreshKey]);
  const [approvals] = useSource(() => api.get<{ approvals: Approval[] }>(`${T}/approvals?status=pending`).then((r) => r.approvals), [tenantId, refreshKey]);
  const [audit, reloadAudit] = useSource(() => api.get<{ auditEvents: AuditEvent[] }>(`${T}/audit-events?limit=8`).then((r) => r.auditEvents), [tenantId, refreshKey]);

  return (
    <div data-ui className="flex flex-col gap-5 font-sans">
      <NextBestActionBanner P={P} advisor={advisor} />

      <div className="flex flex-wrap items-center justify-end gap-2">
        <div role="group" aria-label="Date range" className="flex rounded-control bg-surface-sunken p-1">
          {RANGES.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => chooseRange(r)}
              aria-pressed={range === r}
              className={cn(
                "focus-ring h-8 rounded-[6px] px-3 text-body-sm font-medium transition-colors",
                range === r ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {r} days
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setRefreshKey((k) => k + 1)}
          aria-label="Refresh"
          title="Refresh"
          className="focus-ring grid size-9 place-items-center rounded-control bg-surface-sunken text-muted-foreground hover:text-foreground"
        >
          <RefreshCw className="size-4" />
        </button>
      </div>

      <KpiGrid P={P} range={range} site={site} growth={growth} crm={crm} overview={overview} />

      <div className="grid gap-5 xl:grid-cols-3">
        <FunnelSection
          className="xl:col-span-2"
          P={P}
          range={range}
          site={site}
          growth={growth}
          crm={crm}
          onRetry={() => {
            reloadSite();
            reloadGrowth();
            reloadCrm();
          }}
        />
        <AdvisorSection P={P} advisor={advisor} onRetry={reloadAdvisor} />
      </div>

      <div className="grid items-start gap-5 xl:grid-cols-3">
        <ChannelsSection className="xl:col-span-2" P={P} attribution={attribution} onRetry={reloadAttribution} />
        <SalesSection P={P} range={range} crm={crm} deals={deals} customers={customers} onRetry={reloadCrm} />
      </div>

      <div className="grid gap-5 xl:grid-cols-3">
        <OperationsSection
          className="xl:col-span-2"
          P={P}
          T={T}
          workflows={workflows}
          executions={executions}
          campaigns={campaigns}
          approvals={approvals}
          onRetry={reloadWorkflows}
        />
        <ActivitySection T={T} audit={audit} onRetry={reloadAudit} />
      </div>
    </div>
  );
}

/* ================================================================== */
/* KPIs                                                               */

function KpiGrid({
  P,
  range,
  site,
  growth,
  crm,
  overview,
}: {
  P: string;
  range: Range;
  site: Source<{ cur: SiteAnalytics; both: SiteAnalytics }>;
  growth: Source<{ cur: GrowthAnalytics; both: GrowthAnalytics }>;
  crm: Source<{ cur: CrmDashboard; both: CrmDashboard }>;
  overview: Source<AnalyticsOverview>;
}) {
  const s = dataOf(site);
  const g = dataOf(growth);
  const c = dataOf(crm);
  const o = dataOf(overview);
  const loading = (x: Source<unknown>) => x.status === "loading" && dataOf(x) === null;

  const leadsSeries = o && range <= 30 ? splitWindows(o.leads.perDay, range, (r) => r.count).daily : null;
  const leads = g?.cur.websiteTraffic.totalLeads;
  const qualified = g?.cur.leadQualification.qualifiedCount;
  const meetings = g?.cur.meetingsBooked?.totalInPeriod;
  const won = c?.cur.dealsThisPeriod.won;
  const wonBoth = c?.both.dealsThisPeriod.won;

  return (
    <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-3">
      <KpiCard
        label="Website visitors"
        icon={<Eye />}
        value={s ? formatCount(s.cur.uniqueVisitors) : null}
        help={s ? `${formatCount(s.cur.sessions)} sessions · ${formatCount(s.cur.pageviews)} page views` : "Install the website widget to count visitors"}
        change={s ? percentChange(s.cur.sessions, prevOf(s.cur.sessions, s.both.sessions)) : null}
        loading={loading(site)}
        error={site.status === "error"}
        to={`${P}/site-analytics`}
      />
      <KpiCard
        label="Total leads"
        icon={<Users />}
        value={leads != null ? formatCount(leads) : null}
        change={g ? percentChange(leads, prevOf(leads, g.both.websiteTraffic.totalLeads)) : null}
        series={leadsSeries}
        loading={loading(growth)}
        error={growth.status === "error"}
        to={`${P}#leads-section`}
      />
      <KpiCard
        label="Qualified leads"
        icon={<UserCheck />}
        value={qualified != null ? formatCount(qualified) : null}
        change={g ? percentChange(qualified, prevOf(qualified, g.both.leadQualification.qualifiedCount)) : null}
        help={leads ? `${formatPercent(percentOf(qualified, leads))} of leads` : undefined}
        loading={loading(growth)}
        error={growth.status === "error"}
        to={`${P}/priority-queue`}
      />
      <KpiCard
        label="Meetings booked"
        icon={<CalendarCheck />}
        value={meetings != null ? formatCount(meetings) : null}
        change={g ? percentChange(meetings, prevOf(meetings, g.both.meetingsBooked?.totalInPeriod)) : null}
        loading={loading(growth)}
        error={growth.status === "error"}
        to={`${P}/sales-pipeline`}
      />
      <KpiCard
        label="Customers acquired"
        icon={<Target />}
        value={won ? formatCount(won.count) : null}
        change={won ? percentChange(won.count, prevOf(won.count, wonBoth?.count)) : null}
        help="Deals won"
        loading={loading(crm)}
        error={crm.status === "error"}
        to={`${P}/crm-dashboard`}
      />
      <KpiCard
        label="Total revenue"
        icon={<CircleDollarSign />}
        value={won ? formatMoney(won.totalValue) : null}
        change={won ? percentChange(won.totalValue, prevOf(won.totalValue, wonBoth?.totalValue)) : null}
        help="From won deals"
        loading={loading(crm)}
        error={crm.status === "error"}
        to={`${P}/revenue-intelligence`}
      />
    </div>
  );
}

/* ================================================================== */
/* Funnel                                                             */

function FunnelSection({
  className,
  P,
  range,
  site,
  growth,
  crm,
  onRetry,
}: {
  className?: string;
  P: string;
  range: Range;
  site: Source<{ cur: SiteAnalytics }>;
  growth: Source<{ cur: GrowthAnalytics }>;
  crm: Source<{ cur: CrmDashboard }>;
  onRetry: () => void;
}) {
  const s = dataOf(site)?.cur;
  const g = dataOf(growth)?.cur;
  const c = dataOf(crm)?.cur;
  const srcs = [site, growth, crm] as Source<unknown>[];
  const loading = srcs.some((x) => x.status === "loading" && dataOf(x) === null);
  const failed = srcs.every((x) => x.status === "error");

  const stages = buildFunnel([
    { key: "visitors", label: "Visitors", value: s && s.uniqueVisitors > 0 ? s.uniqueVisitors : null },
    { key: "leads", label: "Leads", value: g?.websiteTraffic.totalLeads ?? null },
    { key: "qualified", label: "Qualified leads", value: g?.leadQualification.qualifiedCount ?? null },
    { key: "meetings", label: "Meetings", value: g?.meetingsBooked?.totalInPeriod ?? null },
    { key: "customers", label: "Customers", value: c?.dealsThisPeriod.won.count ?? null },
  ]);
  const allZero = stages.every((x) => !x.value);
  const revenue = c?.dealsThisPeriod.won.totalValue;
  const overall = percentOf(c?.dealsThisPeriod.won.count, s?.uniqueVisitors || g?.websiteTraffic.totalLeads);

  return (
    <Section
      className={className}
      title="Growth funnel"
      description={`Visitors to revenue, last ${range} days`}
      action={<SectionLink to={`${P}/growth-analytics`}>Growth analytics</SectionLink>}
    >
      {loading ? (
        <SkeletonText lines={5} />
      ) : failed ? (
        <InlineError message="Couldn't load the funnel reports." onRetry={onRetry} />
      ) : allZero ? (
        <Empty hint="Your funnel fills in as visitors arrive and leads come in." action={<SectionLink to={`${P}/widget-settings`}>Set up the website widget</SectionLink>} />
      ) : (
        <>
          <Funnel stages={stages} formatValue={(st) => formatCount(st.value ?? 0)} />
          <div className="mt-5 grid grid-cols-2 gap-3 border-t border-border pt-4 sm:grid-cols-3">
            <MiniStat label="Revenue won" value={revenue != null ? formatMoney(revenue) : null} tone="success" />
            <MiniStat label="Visitor → customer" value={overall != null ? formatPercent(overall, 2) : null} />
            <MiniStat label="Lost deals" value={c ? formatCount(c.dealsThisPeriod.lost.count) : null} />
          </div>
          <p className="mt-3 text-caption text-subtle-foreground">Each stage counts records in this period, so stages are not a single tracked group of people.</p>
        </>
      )}
    </Section>
  );
}

/* ================================================================== */
/* Growth Advisor (rule-based — no LLM involved; see growthAdvisor.ts) */

function AdvisorSection({ P, advisor, onRetry }: { P: string; advisor: Source<GrowthAdvisorRecommendation[]>; onRetry: () => void }) {
  const recs = (dataOf(advisor) ?? [])
    .slice()
    .sort((a, b) => (severityRank[a.severity] ?? 3) - (severityRank[b.severity] ?? 3))
    .slice(0, 3);
  const total = dataOf(advisor)?.length ?? 0;
  return (
    <Section
      className="relative overflow-hidden"
      title="Growth Advisor"
      badge={
        total > 0 ? (
          <Badge tone="brand">
            <Lightbulb /> {total} new
          </Badge>
        ) : null
      }
      description="Based on your real leads, deals and campaigns"
      action={<SectionLink to={`${P}/growth-advisor`}>All</SectionLink>}
    >
      {advisor.status === "loading" && !dataOf(advisor) ? (
        <SkeletonText lines={6} />
      ) : advisor.status === "error" ? (
        <InlineError message={advisor.message} onRetry={onRetry} />
      ) : recs.length === 0 ? (
        <Empty
          title="No recommendations yet"
          hint="Open the Growth Advisor and run a check. It looks at your data and suggests next steps — nothing runs automatically."
          action={
            <Button asChild size="sm" variant="secondary">
              <Link to={`${P}/growth-advisor`} className="no-underline">
                <Lightbulb /> Open Growth Advisor
              </Link>
            </Button>
          }
        />
      ) : (
        <ul className="flex flex-col gap-3">
          {recs.map((r) => {
            const evidence = primitiveEntries(r.evidence);
            const next = actionLabel(r.suggested_action);
            return (
              <li key={r.id} className="rounded-control border border-border bg-surface-muted p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-body-sm font-semibold text-foreground">{r.title}</p>
                  <StatusPill tone={severityTone[r.severity] ?? "neutral"}>{r.severity}</StatusPill>
                </div>
                <p className="mt-1 line-clamp-2 text-body-sm text-muted-foreground">{r.description}</p>
                {evidence.length > 0 ? (
                  <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-caption">
                    {evidence.map(([k, v]) => (
                      <div key={k} className="flex gap-1">
                        <dt className="text-subtle-foreground">{k}:</dt>
                        <dd className="m-0 font-medium text-foreground tabular-nums">{v}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
                <div className="mt-2.5 flex items-center justify-between gap-2">
                  <span className="truncate text-caption text-primary-text">{next ? `Next: ${next}` : ""}</span>
                  <SectionLink to={`${P}/growth-advisor`}>View details</SectionLink>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

/* ================================================================== */
/* Channels                                                           */

function cacText(cac: VisitorAttribution["channels"][number]["cac"]): string {
  const v = (cac as { value?: unknown }).value;
  return typeof v === "number" ? formatMoney(v) : "—";
}

function ChannelsSection({ className, P, attribution, onRetry }: { className?: string; P: string; attribution: Source<VisitorAttribution>; onRetry: () => void }) {
  const a = dataOf(attribution);
  const rows = (a?.channels ?? []).slice().sort((x, y) => y.visitorCount - x.visitorCount || y.leadCount - x.leadCount).slice(0, 6);
  return (
    <Section
      className={className}
      title="Acquisition channels"
      description="Where visitors and leads come from (first touch)"
      action={<SectionLink to={`${P}/visitor-attribution`}>Full attribution</SectionLink>}
      bodyClassName="px-0 pb-2"
    >
      {attribution.status === "loading" && !a ? (
        <div className="px-5 pb-3">
          <SkeletonText lines={5} />
        </div>
      ) : attribution.status === "error" ? (
        <div className="px-5 pb-3">
          <InlineError message={attribution.message} onRetry={onRetry} />
        </div>
      ) : rows.length === 0 ? (
        <div className="px-5 pb-3">
          <Empty
            hint={a?.degradedNote ?? "Channels appear once tracked visitors arrive through your website widget or tagged links."}
            action={<SectionLink to={`${P}/widget-settings`}>Set up tracking</SectionLink>}
          />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-body-sm">
            <thead>
              <tr className="border-b border-border text-left text-caption font-semibold tracking-wide text-subtle-foreground uppercase">
                <th className="px-5 py-2 font-semibold">Channel</th>
                <th className="px-3 py-2 text-right font-semibold">Visitors</th>
                <th className="px-3 py-2 text-right font-semibold">Leads</th>
                <th className="px-3 py-2 text-right font-semibold">Conversion</th>
                <th className="px-3 py-2 text-right font-semibold">Revenue</th>
                <th className="px-5 py-2 text-right font-semibold">Cost / customer</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const share = percentOf(r.visitorCount, a?.totals.visitorCount) ?? 0;
                return (
                  <tr key={`${r.channelSource}-${r.channelMedium}-${r.channelCampaignOrLandingPage}-${i}`} className="border-b border-border last:border-0 hover:bg-surface-muted">
                    <td className="px-5 py-2.5">
                      <div className="font-medium text-foreground capitalize">{r.channelSource || "Direct"}</div>
                      <div className="mt-1 flex items-center gap-2">
                        <div className="h-1 w-20 overflow-hidden rounded-full bg-surface-sunken">
                          <div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(3, share)}%` }} />
                        </div>
                        <span className="truncate text-caption text-subtle-foreground">{r.channelMedium ?? r.channelCampaignOrLandingPage}</span>
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{formatCount(r.visitorCount)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{formatCount(r.leadCount)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{formatPercent(percentOf(r.leadCount, r.visitorCount))}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{formatMoney(r.revenue)}</td>
                    <td className="px-5 py-2.5 text-right text-muted-foreground tabular-nums">{cacText(r.cac)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {a && a.unattributedLeadCount > 0 ? (
            <p className="px-5 pt-2 text-caption text-subtle-foreground">{formatCount(a.unattributedLeadCount)} leads have no tracked source.</p>
          ) : null}
        </div>
      )}
    </Section>
  );
}

/* ================================================================== */
/* Sales                                                              */

function SalesSection({
  P,
  range,
  crm,
  deals,
  customers,
  onRetry,
}: {
  P: string;
  range: Range;
  crm: Source<{ cur: CrmDashboard }>;
  deals: Source<DealRow[]>;
  customers: Source<WonCustomer[]>;
  onRetry: () => void;
}) {
  const c = dataOf(crm)?.cur;
  const d = dataOf(deals);
  const cust = dataOf(customers);
  const open = c?.pipelineByStage.filter((s) => s.stage !== "won" && s.stage !== "lost") ?? [];
  const openValue = c ? open.reduce((sum, s) => sum + (Number(s.totalValue) || 0), 0) : null;
  const stalled = d ? stalledDeals(d).length : null;
  const buckets = range === 7 ? 7 : range === 30 ? 6 : 12;
  const trend = cust
    ? bucketByDate(cust, range, buckets, (r) => r.won_at, (r) => Number(r.won_deal_value) || 0).map((b) => ({
        label: b.start.toLocaleDateString(undefined, { month: "short", day: "numeric" }),
        value: b.value,
      }))
    : null;
  const hasTrend = trend?.some((t) => t.value > 0);

  return (
    <Section title="Sales performance" description="Pipeline and revenue" action={<SectionLink to={`${P}/sales-pipeline`}>Pipeline</SectionLink>}>
      {crm.status === "loading" && !c ? (
        <SkeletonText lines={6} />
      ) : crm.status === "error" ? (
        <InlineError message={crm.message} onRetry={onRetry} />
      ) : (
        <div className="flex flex-col gap-4">
          <div>
            <p className="text-caption text-muted-foreground">Open pipeline value</p>
            <p className="font-heading text-[1.75rem] leading-tight font-semibold tabular-nums">{openValue != null ? formatMoney(openValue) : "No data yet"}</p>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <MiniStat label="Won" value={c ? formatCount(c.dealsThisPeriod.won.count) : null} tone="success" />
            <MiniStat label="Lost" value={c ? formatCount(c.dealsThisPeriod.lost.count) : null} />
            <MiniStat label="Upcoming meetings" value={c ? formatCount(c.upcomingMeetings.length) : null} to={`${P}/sales-pipeline`} />
            <MiniStat label="Stalled 7+ days" value={stalled != null ? formatCount(stalled) : null} tone="warning" to={`${P}/sales-pipeline`} />
            <MiniStat
              label="Follow-ups overdue"
              value={c ? formatCount(c.overdueFollowUpTasks.length) : null}
              tone={c && c.overdueFollowUpTasks.length > 0 ? "warning" : undefined}
              to={`${P}/crm-dashboard`}
            />
          </div>
          {open.some((s) => s.dealCount > 0) ? (
            <BarList
              rows={open.map((s) => ({ key: s.stage, label: s.stage, value: s.dealCount, display: `${s.dealCount} deals`, sub: formatMoney(Number(s.totalValue) || 0) }))}
            />
          ) : null}
          <div>
            <p className="mb-1 text-caption font-medium text-muted-foreground">Revenue won, last {range} days</p>
            {hasTrend && trend ? (
              <RevenueBars data={trend} format={formatMoney} />
            ) : (
              <p className="rounded-control bg-surface-muted px-3 py-4 text-center text-body-sm text-subtle-foreground">No deals won in this period yet.</p>
            )}
          </div>
        </div>
      )}
    </Section>
  );
}

/* ================================================================== */
/* Operations                                                         */

function OperationsSection({
  className,
  P,
  T,
  workflows,
  executions,
  campaigns,
  approvals,
  onRetry,
}: {
  className?: string;
  P: string;
  T: string;
  workflows: Source<WorkflowRunRow[]>;
  executions: Source<AgentExecutionRow[]>;
  campaigns: Source<Campaign[]>;
  approvals: Source<Approval[]>;
  onRetry: () => void;
}) {
  const w = dataOf(workflows);
  const e = dataOf(executions);
  const camp = dataOf(campaigns);
  const appr = dataOf(approvals);
  const count = <X,>(rows: X[] | null, pred: (x: X) => boolean) => (rows ? formatCount(rows.filter(pred).length) : null);
  const failed = (w?.filter((r) => r.status === "failed").length ?? 0) + (e?.filter((r) => r.status === "failed").length ?? 0);

  type Item = { id: string; kind: "agent" | "workflow"; title: string; status: string; at: string; to: string; sample: boolean };
  const items: Item[] = [
    ...(e ?? []).map((x) => ({
      id: `e-${x.id}`,
      kind: "agent" as const,
      title: x.agent_instance_name,
      status: x.status,
      at: x.finished_at ?? x.created_at,
      to: `${T}/executions/${x.id}`,
      sample: Boolean(x.output && typeof x.output === "object" && (x.output as { mock?: unknown }).mock === true),
    })),
    ...(w ?? []).map((x) => ({
      id: `w-${x.id}`,
      kind: "workflow" as const,
      title: `Autonomous pipeline · ${humanizeAction(x.current_stage)}`,
      status: x.status,
      at: x.updated_at,
      to: `${P}/workflows`,
      sample: false,
    })),
  ]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 6);

  const loading = ([workflows, executions] as Source<unknown>[]).every((x) => x.status === "loading" && dataOf(x) === null);

  return (
    <Section
      className={className}
      title="Active operations"
      description="AI agents, workflows and campaigns"
      action={<SectionLink to={`${P}/agents`}>AI Agent Center</SectionLink>}
    >
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <MiniStat label="Running workflows" value={count(w, (r) => r.status === "running")} to={`${P}/workflows`} />
        <MiniStat label="Running agents" value={count(e, (r) => r.status === "running" || r.status === "queued")} to={`${P}/agents`} />
        <MiniStat label="Pending approvals" value={appr ? formatCount(appr.length) : null} tone="warning" to={`${P}/campaigns`} />
        <MiniStat label="Active campaigns" value={count(camp, (c) => c.status === "approved")} to={`${P}/campaigns`} />
      </div>
      {failed > 0 ? (
        <div className="mt-3 flex items-center justify-between gap-2 rounded-control bg-danger-bg px-3 py-2 text-body-sm text-danger-fg">
          <span>{failed} failed {failed === 1 ? "operation needs" : "operations need"} attention</span>
          <SectionLink to={`${P}#agents-section`}>Review</SectionLink>
        </div>
      ) : null}
      <div className="mt-4">
        <p className="mb-2 text-caption font-semibold tracking-wide text-subtle-foreground uppercase">Recent runs</p>
        {loading ? (
          <SkeletonText lines={4} />
        ) : workflows.status === "error" && executions.status === "error" ? (
          <InlineError message="Couldn't load agent and workflow runs." onRetry={onRetry} />
        ) : items.length === 0 ? (
          <Empty
            title="No runs yet"
            hint="Agent runs and workflows you start will show here, with their status."
            action={<SectionLink to={`${P}/agents`}>Open AI Agent Center</SectionLink>}
          />
        ) : (
          <ul className="divide-y divide-border">
            {items.map((it) => (
              <li key={it.id}>
                <Link to={it.to} className="focus-ring -mx-2 flex items-center gap-3 rounded-control px-2 py-2.5 no-underline hover:bg-surface-muted">
                  <span className="grid size-8 shrink-0 place-items-center rounded-[6px] bg-surface-sunken text-muted-foreground">
                    {it.kind === "agent" ? <Bot className="size-4" /> : <Workflow className="size-4" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body-sm font-medium text-foreground">{it.title}</span>
                    <span className="block text-caption text-subtle-foreground">{timeAgo(it.at)}</span>
                  </span>
                  {it.sample ? <SampleDataBadge /> : null}
                  <StatusPill tone={runTone[it.status] ?? "neutral"}>{humanizeAction(it.status)}</StatusPill>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}

/* ================================================================== */
/* Activity                                                           */

function ActivitySection({ T, audit, onRetry }: { T: string; audit: Source<AuditEvent[]>; onRetry: () => void }) {
  const rows = dataOf(audit) ?? [];
  const actor = (a: AuditEvent["actor_type"]) => (a === "agent" ? "AI agent" : a === "system" ? "System" : "Team member");
  return (
    <Section title="Recent activity" description="Across your workspace" action={<SectionLink to={`${T}/audit-log`}>Audit log</SectionLink>}>
      {audit.status === "loading" && rows.length === 0 ? (
        <SkeletonText lines={6} />
      ) : audit.status === "error" ? (
        <InlineError message={audit.message} onRetry={onRetry} />
      ) : rows.length === 0 ? (
        <Empty title="No activity yet" hint="New leads, campaign changes and agent runs will appear here." />
      ) : (
        <ol className="relative flex flex-col gap-4 before:absolute before:top-1 before:bottom-1 before:left-[7px] before:w-px before:bg-border">
          {rows.map((ev) => (
            <li key={ev.id} className="relative flex gap-3 pl-6">
              <span
                aria-hidden="true"
                className={cn(
                  "absolute top-1 left-0 size-[15px] rounded-full border-[3px] border-surface",
                  ev.actor_type === "agent" ? "bg-info" : ev.actor_type === "system" ? "bg-neutral-fg" : "bg-primary",
                )}
              />
              <div className="min-w-0">
                <p className="text-body-sm text-foreground">
                  <span className="font-medium">{humanizeAction(ev.action)}</span>
                  {ev.entity_type ? <span className="text-muted-foreground"> · {humanizeAction(ev.entity_type)}</span> : null}
                </p>
                <p className="text-caption text-subtle-foreground">
                  {actor(ev.actor_type)} · {timeAgo(ev.created_at)}
                </p>
              </div>
            </li>
          ))}
        </ol>
      )}
    </Section>
  );
}
