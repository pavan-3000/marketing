// The four My Workspace overview pages (Acquisition, Marketing, Engagement,
// Sales & CRM). Each one explains what the area is for, shows real counts
// from existing GET endpoints, walks through the area's step-by-step flow
// with a live status per step, suggests the next steps still open, and lists
// every page in that sidebar section. Read-only: nothing here creates,
// sends, connects or approves anything.
import type { ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  CalendarClock,
  CalendarDays,
  CheckCircle2,
  ClipboardList,
  Clock,
  Compass,
  Contact,
  Handshake,
  Mail,
  MousePointerClick,
  Radar,
  Rocket,
  Search,
  Send,
  ShieldCheck,
  Star,
  Swords,
  Target,
  TrendingUp,
  Trophy,
  Users,
  Wallet,
} from "lucide-react";
import { Layout } from "../components/Layout";
import { WorkspaceTabs } from "../components/page/WorkspaceTabs";
import { acquisitionTabs } from "./acquisition/acquisitionTabs";
import { marketingTabs } from "./marketing/marketingTabs";
import { engagementTabs } from "./engagement/engagementTabs";
import { salesTabs } from "./sales/salesTabs";
import { api } from "../api/client";
import type { Campaign, DiscoverySource, IntegrationEntry, Project, ProspectingCampaign } from "../api/types";
import { buildNavGroups, flattenNavItems } from "../components/shell/navConfig";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { ProgressBar } from "../ui/ProgressBar";
import { cn } from "../ui/cn";
import { dataOf, useSource, type Source } from "./command-center/useSource";
import { BarList, Empty, InlineError, KpiCard, Section, SectionLink } from "./command-center/widgets";
import { formatCount, formatMoney, formatPercent, stalledDeals } from "./command-center/metrics";
import type { CrmDashboard, DealRow } from "./command-center/types";
import { AREA_COPY, AREA_WORKFLOWS, type AreaId, type WorkflowStepCopy } from "./workspace/areaConfig";
import {
  approvalStatus,
  campaignCounts,
  cappedCount,
  channelStatus,
  ENGAGEMENT_PROVIDERS,
  nextActions,
  sendingStatus,
  type DomainChecks,
  type StepStatus,
} from "./workspace/areaLogic";

type Statuses = Record<string, StepStatus>;

interface Ctx {
  P: string;
  T: string;
  tenantId: string;
  projectId: string;
  nav: Map<string, { to: string }>;
}

export function WorkspaceOverviewPage({ area }: { area: AreaId }) {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  if (!tenantId || !projectId) return null;
  const T = `/tenants/${tenantId}`;
  const P = `${T}/projects/${projectId}`;
  const groups = buildNavGroups(tenantId, projectId);
  const nav = new globalThis.Map<string, { to: string }>(flattenNavItems(groups).map((i) => [i.id, { to: i.to }] as const));
  const ctx: Ctx = { P, T, tenantId, projectId, nav };

  return (
    <Layout
      crumbs={[{ label: "Workspace", to: T }, { label: AREA_COPY[area].title }]}
      secondaryNav={
        area === "acquisition" ? (
          <WorkspaceTabs items={acquisitionTabs(tenantId, projectId)} activeId="overview" />
        ) : area === "marketing" ? (
          <WorkspaceTabs items={marketingTabs(tenantId, projectId)} activeId="overview" />
        ) : area === "engagement" ? (
          <WorkspaceTabs items={engagementTabs(tenantId, projectId)} activeId="overview" />
        ) : (
          <WorkspaceTabs items={salesTabs(tenantId, projectId)} activeId="overview" />
        )
      }
    >
      <div data-ui className="flex flex-col gap-4 font-sans">
        {area === "acquisition" ? <AcquisitionOverview ctx={ctx} /> : null}
        {area === "marketing" ? <MarketingOverview ctx={ctx} /> : null}
        {area === "engagement" ? <EngagementOverview ctx={ctx} /> : null}
        {area === "sales" ? <SalesOverview ctx={ctx} /> : null}
      </div>
    </Layout>
  );
}

/* ================================================================== */
/* Shared pieces                                                      */

function list<T>(fn: () => Promise<T>): () => Promise<T> {
  return fn;
}

function AreaHeader({ area, steps, statuses, aside }: { area: AreaId; steps: WorkflowStepCopy[]; statuses: Statuses; aside?: ReactNode }) {
  const copy = AREA_COPY[area];
  const done = steps.filter((s) => statuses[s.key]?.state === "done").length;
  return (
    <section className="flex flex-col gap-4 rounded-card border border-border bg-surface p-5 shadow-card sm:p-6 lg:flex-row lg:items-end lg:justify-between">
      <div className="min-w-0 max-w-2xl">
        <p className="text-caption font-semibold tracking-wide text-primary-text uppercase">My Workspace</p>
        <h1 className="mt-1 font-heading text-title-lg font-semibold text-foreground">{copy.title}</h1>
        <p className="mt-1.5 text-body text-muted-foreground">{copy.purpose}</p>
      </div>
      {steps.length ? (
        <div className="w-full shrink-0 lg:w-72">
          <ProgressBar value={done} max={steps.length} label={`${done} of ${steps.length} steps done`} />
        </div>
      ) : (
        <div className="shrink-0 self-start lg:self-end">{aside ?? null}</div>
      )}
    </section>
  );
}

function stepTarget(ctx: Ctx, moduleId: string): string | null {
  return ctx.nav.get(moduleId)?.to ?? null;
}

function NextActions({ ctx, steps, statuses, extra }: { ctx: Ctx; steps: WorkflowStepCopy[]; statuses: Statuses; extra?: { key: string; title: string; note: string; to: string; cta: string }[] }) {
  const fromSteps = nextActions(steps, statuses).map((s) => ({ key: s.key, title: s.title, note: statuses[s.key]?.note ?? "", to: stepTarget(ctx, s.moduleId) ?? ctx.P, cta: s.cta }));
  const actions = [...(extra ?? []), ...fromSteps].slice(0, 2);
  return (
    <Section title="Recommended next steps" description="Nothing runs until you start it.">
      {actions.length === 0 ? (
        <Empty title="You're all set here" hint="Every step in this area has what it needs. Open any page below to keep going." />
      ) : (
        <ul className="flex flex-col gap-2.5">
          {actions.map((a, i) => (
            <li key={a.key} className="flex flex-col gap-3 rounded-control bg-surface-muted p-3.5">
              <div className="flex min-w-0 items-start gap-3">
                <span className="grid size-6 shrink-0 place-items-center rounded-full bg-primary-soft text-caption font-semibold text-primary-text" aria-hidden="true">
                  {i + 1}
                </span>
                <div className="min-w-0">
                  <p className="text-body font-medium text-foreground">{a.title}</p>
                  <p className="text-body-sm text-muted-foreground">{a.note}</p>
                </div>
              </div>
              <Button asChild size="sm" variant={i === 0 ? "primary" : "secondary"} className="self-start sm:ml-9">
                <Link to={a.to} className="no-underline">
                  {a.cta} <ArrowRight className="size-3.5" aria-hidden="true" />
                </Link>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function SourceErrors({ sources }: { sources: { label: string; source: Source<unknown>; reload: () => void }[] }) {
  const failed = sources.filter((s) => s.source.status === "error");
  if (!failed.length) return null;
  return (
    <div className="flex flex-col gap-2">
      {failed.map((s) => (
        <InlineError key={s.label} message={`${s.label}: ${s.source.status === "error" ? s.source.message : ""}`} onRetry={s.reload} />
      ))}
    </div>
  );
}

function num(n: number | null | undefined): string | null {
  return n == null ? null : formatCount(n);
}

const kpiGrid = "grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6";

/* ================================================================== */
/* Acquisition                                                        */

interface Paged {
  total: number;
}

interface RecentLead {
  id: string;
  name: string;
  company: string | null;
  source: string;
  status: string;
  createdAt: string;
}

function AcquisitionOverview({ ctx }: { ctx: Ctx }) {
  const { P } = ctx;
  const [all, rAll] = useSource(list(() => api.get<Paged>(`${P}/priority-queue?page=1&pageSize=1`).then((r) => r.total)), [P]);
  const [fresh, rFresh] = useSource(list(() => api.get<Paged>(`${P}/priority-queue?status=new&page=1&pageSize=1`).then((r) => r.total)), [P]);
  const [qualified, rQualified] = useSource(list(() => api.get<Paged>(`${P}/priority-queue?status=qualified&page=1&pageSize=1`).then((r) => r.total)), [P]);
  const [today, rToday] = useSource(list(() => api.get<{ leads: unknown[] }>(`${P}/priority-queue/today`).then((r) => r.leads)), [P]);
  const [sources, rSources] = useSource(list(() => api.get<{ discoverySources: DiscoverySource[] }>(`${P}/discovery-sources`).then((r) => r.discoverySources)), [P]);
  const [prospecting, rProspecting] = useSource(list(() => api.get<{ prospectingCampaigns: ProspectingCampaign[] }>(`${P}/prospecting-campaigns`).then((r) => r.prospectingCampaigns)), [P]);
  const [recent, rRecent] = useSource(list(() => api.get<{ leads: RecentLead[] }>(`${P}/priority-queue?page=1&pageSize=6`).then((r) => r.leads)), [P]);

  const running = dataOf(prospecting)?.filter((c) => c.status === "running").length;
  const sourcesOn = dataOf(sources)?.filter((s) => s.enabled).length;
  const sourcesTotal = dataOf(sources)?.length;
  const leadsTo = ctx.nav.get("priority-queue")?.to;
  const discoveryTo = ctx.nav.get("discovery")?.to ?? P;
  const load = (s: Source<unknown>) => s.status === "loading" && dataOf(s) == null;

  const totalN = dataOf(all);
  const freshN = dataOf(fresh);
  const qualifiedN = dataOf(qualified);
  const todayN = dataOf(today)?.length ?? null;
  const funnelReady = totalN != null && freshN != null && qualifiedN != null;

  const actions: { key: string; title: string; note: string; to: string; cta: string }[] = [];
  if (totalN === 0) {
    actions.push({ key: "discover", title: "Discover your first businesses", note: "No leads yet — run a search to start building your pipeline.", to: discoveryTo, cta: "Open Discovery" });
  } else {
    if (todayN && todayN > 0) {
      actions.push({ key: "queue", title: "Work the priority queue", note: `${todayN} high-priority lead${todayN === 1 ? "" : "s"} ready for outreach today.`, to: leadsTo ?? P, cta: "Open queue" });
    }
    if (qualifiedN === 0 && totalN && totalN > 0) {
      actions.push({ key: "quality", title: "Review discovery quality", note: "No leads have qualified yet — check your ICP and scoring rules.", to: discoveryTo, cta: "Review Discovery" });
    }
  }
  const recommended = actions.slice(0, 2);

  return (
    <>
      <AreaHeader area="acquisition" steps={[]} statuses={{}} />
      <SourceErrors
        sources={[
          { label: "Lead totals", source: all, reload: rAll },
          { label: "New leads", source: fresh, reload: rFresh },
          { label: "Qualified leads", source: qualified, reload: rQualified },
          { label: "Today's queue", source: today, reload: rToday },
          { label: "Search sources", source: sources, reload: rSources },
          { label: "Prospecting campaigns", source: prospecting, reload: rProspecting },
          { label: "Recently added leads", source: recent, reload: rRecent },
        ]}
      />
      <div className={kpiGrid}>
        <KpiCard label="Total leads" icon={<Users />} value={num(totalN)} loading={load(all)} error={all.status === "error"} to={leadsTo} help="All prospects and leads" />
        <KpiCard label="Qualified leads" icon={<CheckCircle2 />} value={num(qualifiedN)} loading={load(qualified)} error={qualified.status === "error"} to={leadsTo} help="Marked as a good fit" />
        <KpiCard label="Needs review" icon={<Star />} value={num(freshN)} loading={load(fresh)} error={fresh.status === "error"} to={leadsTo} help="Not reviewed yet" />
        <KpiCard label="Discovery sources on" icon={<Compass />} value={sourcesTotal == null ? null : `${sourcesOn ?? 0} of ${sourcesTotal}`} loading={load(sources)} error={sources.status === "error"} to={discoveryTo} help="Enabled search sources" />
        <KpiCard label="High priority today" icon={<Target />} value={num(todayN)} loading={load(today)} error={today.status === "error"} to={leadsTo} help="In today's queue" />
        <KpiCard label="Prospecting running" icon={<Radar />} value={num(running)} loading={load(prospecting)} error={prospecting.status === "error"} to={ctx.nav.get("prospecting")?.to} help={dataOf(prospecting) ? `${dataOf(prospecting)!.length} saved search(es)` : undefined} />
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <Section title="Discovery & qualification funnel" description="Leads by how far they've moved through qualification." className="xl:col-span-2">
          {funnelReady ? (
            <BarList
              rows={[
                { key: "total", label: "Total leads", value: totalN!, display: formatCount(totalN!) },
                { key: "new", label: "Needs review", value: freshN!, display: formatCount(freshN!) },
                { key: "qualified", label: "Qualified", value: qualifiedN!, display: formatCount(qualifiedN!) },
              ]}
            />
          ) : load(all) || load(fresh) || load(qualified) ? (
            <p className="text-body-sm text-muted-foreground">Loading…</p>
          ) : (
            <Empty hint="Discover businesses to start building this funnel." action={<SectionLink to={discoveryTo}>Open Discovery</SectionLink>} />
          )}
        </Section>
        <Section title="Discovery sources" description="Search sources currently enabled vs. disabled.">
          {sourcesTotal ? (
            <BarList
              rows={[
                { key: "on", label: "Enabled", value: sourcesOn ?? 0, display: formatCount(sourcesOn ?? 0) },
                { key: "off", label: "Disabled", value: sourcesTotal - (sourcesOn ?? 0), display: formatCount(sourcesTotal - (sourcesOn ?? 0)) },
              ]}
            />
          ) : load(sources) ? (
            <p className="text-body-sm text-muted-foreground">Loading…</p>
          ) : (
            <Empty hint="No discovery sources configured yet." action={<SectionLink to={discoveryTo}>Set up sources</SectionLink>} />
          )}
        </Section>
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <Section title="Recently added leads" description="Newest leads in your pipeline, most recent first." className="xl:col-span-2">
          {dataOf(recent) == null ? (
            load(recent) ? <p className="text-body-sm text-muted-foreground">Loading…</p> : <Empty hint="Leads you discover or add will show up here." />
          ) : dataOf(recent)!.length === 0 ? (
            <Empty hint="No leads yet. Discover businesses to start your pipeline." action={<SectionLink to={discoveryTo}>Open Discovery</SectionLink>} />
          ) : (
            <ul className="flex flex-col gap-2">
              {dataOf(recent)!.map((lead) => (
                <li key={lead.id} className="flex items-center justify-between gap-3 rounded-control bg-surface-muted px-3 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-body-sm font-medium text-foreground">{lead.name}</p>
                    <p className="truncate text-caption text-muted-foreground">{lead.company ?? "No company"} · {lead.source}</p>
                  </div>
                  <span className="shrink-0 text-caption text-subtle-foreground">{new Date(lead.createdAt).toLocaleDateString()}</span>
                </li>
              ))}
            </ul>
          )}
        </Section>
        <Section title="Recommended next steps" description="At most the most relevant actions right now.">
          {recommended.length === 0 ? (
            <Empty title="You're all set here" hint="Keep working the priority queue to stay ahead." />
          ) : (
            <ul className="flex flex-col gap-2.5">
              {recommended.map((a, i) => (
                <li key={a.key} className="flex flex-col gap-2 rounded-control bg-surface-muted p-3.5">
                  <div>
                    <p className="text-body font-medium text-foreground">{a.title}</p>
                    <p className="text-body-sm text-muted-foreground">{a.note}</p>
                  </div>
                  <Button asChild size="sm" variant={i === 0 ? "primary" : "secondary"} className="self-start">
                    <Link to={a.to} className="no-underline">
                      {a.cta} <ArrowRight className="size-3.5" aria-hidden="true" />
                    </Link>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
    </>
  );
}

/* ================================================================== */
/* Marketing                                                          */

interface LandingPageRow {
  id: string;
  name: string;
  status: string;
  created_at: string;
}
interface SeoAuditRow {
  id: string;
  domain: string;
  audited_at: string;
  pages_checked: number;
  broken_links_count: number;
}
interface SocialRow {
  id: string;
  platform: string;
  approval_status: string;
  published_status: string;
  scheduled_at: string | null;
  created_at: string;
}

type MarketingActivity = { key: string; label: string; detail: string; at: string };

interface AudienceSegmentSummary {
  segmentKey: string;
  memberCount: number;
  lastComputedAt: string | null;
}

interface MarketingAdvisorNarrative {
  text: string;
  source: "ai_generated" | "deterministic_fallback";
}

function MarketingOverview({ ctx }: { ctx: Ctx }) {
  const { P } = ctx;
  const [competitors, rC] = useSource(list(() => api.get<{ competitors: { is_active: boolean }[] }>(`${P}/competitors`).then((r) => r.competitors)), [P]);
  const [calendars, rCal] = useSource(list(() => api.get<{ contentCalendars: unknown[] }>(`${P}/content-calendars`).then((r) => r.contentCalendars)), [P]);
  const [audits, rA] = useSource(list(() => api.get<{ audits: SeoAuditRow[] }>(`${P}/seo/audits`).then((r) => r.audits)), [P]);
  const [pages, rL] = useSource(list(() => api.get<{ landingPages: LandingPageRow[] }>(`${P}/landing-pages`).then((r) => r.landingPages)), [P]);
  const [social, rS] = useSource(list(() => api.get<{ items: SocialRow[] }>(`${P}/social-communication-intelligence/calendar`).then((r) => r.items)), [P]);
  const [reviews, rR] = useSource(list(() => api.get<{ audits: unknown[] }>(`${P}/conversion-optimization/landing-page-audits`).then((r) => r.audits)), [P]);
  const [segments, rSeg] = useSource(list(() => api.get<{ segments: AudienceSegmentSummary[] }>(`${P}/audience-segments`).then((r) => r.segments)), [P]);
  const [advisor, rAdv] = useSource(list(() => api.get<{ narrative: MarketingAdvisorNarrative }>(`${P}/marketing-advisor`).then((r) => r.narrative)), [P]);

  const lastAudit = dataOf(audits)?.map((a) => a.audited_at).sort().at(-1);
  const socialRows = dataOf(social);
  const scheduled = socialRows?.filter((s) => s.published_status === "scheduled").length;
  const awaiting = socialRows?.filter((s) => s.approval_status === "pending").length;
  const landingPages = dataOf(pages);
  const live = landingPages?.filter((p) => p.status === "published").length;
  const load = (s: Source<unknown>) => s.status === "loading" && dataOf(s) == null;

  const landingTo = ctx.nav.get("landing-pages")?.to ?? P;
  const seoTo = ctx.nav.get("seo")?.to ?? P;
  const socialTo = ctx.nav.get("social-calendar")?.to ?? P;
  const marketTo = ctx.nav.get("market-intelligence")?.to ?? P;

  const segmentRows = dataOf(segments);
  const totalSegmentMembers = segmentRows?.reduce((sum, s) => sum + s.memberCount, 0);
  const topSegment = segmentRows ? [...segmentRows].sort((a, b) => b.memberCount - a.memberCount)[0] : undefined;
  const advisorNarrative = dataOf(advisor);

  const landingReady = landingPages != null;
  const landingByStatus = landingReady
    ? Object.entries(
        landingPages!.reduce<Record<string, number>>((acc, p) => {
          acc[p.status] = (acc[p.status] ?? 0) + 1;
          return acc;
        }, {}),
      )
    : [];

  const socialReady = socialRows != null;
  const socialByStatus = socialReady
    ? Object.entries(
        socialRows!.reduce<Record<string, number>>((acc, s) => {
          acc[s.published_status] = (acc[s.published_status] ?? 0) + 1;
          return acc;
        }, {}),
      )
    : [];

  const activity: MarketingActivity[] = [
    ...(dataOf(audits) ?? []).slice(0, 5).map((a) => ({ key: `audit-${a.id}`, label: "SEO audit run", detail: `${a.domain} · ${a.pages_checked} page(s) checked, ${a.broken_links_count} broken link(s)`, at: a.audited_at })),
    ...(socialRows ?? []).slice(0, 5).map((s) => ({ key: `social-${s.id}`, label: `Social post ${s.published_status}`, detail: `${s.platform} · ${s.approval_status}`, at: s.scheduled_at ?? s.created_at })),
    ...(landingPages ?? []).slice(0, 5).map((p) => ({ key: `page-${p.id}`, label: `Landing page ${p.status}`, detail: p.name, at: p.created_at })),
  ]
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, 6);

  const actions: { key: string; title: string; note: string; to: string; cta: string }[] = [];
  if (landingReady && landingPages!.length === 0) {
    actions.push({ key: "capture", title: "Publish your first landing page", note: "No landing pages yet — capture visitors with a sign-up form.", to: landingTo, cta: "Build a landing page" });
  }
  if (awaiting && awaiting > 0) {
    actions.push({ key: "approve", title: "Review posts waiting for approval", note: `${awaiting} social post${awaiting === 1 ? " is" : "s are"} waiting for your decision.`, to: socialTo, cta: "Review posts" });
  }
  if (dataOf(audits) != null && dataOf(audits)!.length === 0) {
    actions.push({ key: "seo", title: "Run your first SEO check", note: "No SEO audits yet — find issues hiding you from search.", to: seoTo, cta: "Check SEO" });
  }
  const recommended = actions.slice(0, 2);

  return (
    <>
      <AreaHeader area="marketing" steps={[]} statuses={{}} />
      <SourceErrors
        sources={[
          { label: "Competitors", source: competitors, reload: rC },
          { label: "Content plans", source: calendars, reload: rCal },
          { label: "SEO checks", source: audits, reload: rA },
          { label: "Landing pages", source: pages, reload: rL },
          { label: "Social calendar", source: social, reload: rS },
          { label: "Page reviews", source: reviews, reload: rR },
          { label: "Audience segments", source: segments, reload: rSeg },
          { label: "Marketing advisor", source: advisor, reload: rAdv },
        ]}
      />
      <div className={kpiGrid}>
        <KpiCard label="Competitors tracked" icon={<Swords />} value={num(dataOf(competitors)?.length)} loading={load(competitors)} error={competitors.status === "error"} to={marketTo} />
        <KpiCard
          label="Audience segment members"
          icon={<Users />}
          value={num(totalSegmentMembers)}
          loading={load(segments)}
          error={segments.status === "error"}
          help={topSegment && topSegment.memberCount > 0 ? `Largest: ${topSegment.segmentKey.replace(/_/g, " ")} (${topSegment.memberCount})` : undefined}
        />
        <KpiCard label="Content plans" icon={<ClipboardList />} value={num(dataOf(calendars)?.length)} loading={load(calendars)} error={calendars.status === "error"} to={ctx.nav.get("content-strategy")?.to} />
        <KpiCard
          label="SEO checks"
          icon={<Search />}
          value={num(dataOf(audits)?.length)}
          loading={load(audits)}
          error={audits.status === "error"}
          to={seoTo}
          help={lastAudit ? `Last on ${new Date(lastAudit).toLocaleDateString()}` : undefined}
        />
        <KpiCard label="Landing pages live" icon={<MousePointerClick />} value={num(live)} loading={load(pages)} error={pages.status === "error"} to={landingTo} help={landingPages ? `${landingPages.length} in total` : undefined} />
        <KpiCard label="Social posts scheduled" icon={<CalendarDays />} value={num(scheduled)} loading={load(social)} error={social.status === "error"} to={socialTo} help={awaiting ? `${awaiting} waiting for approval` : undefined} />
        <KpiCard label="Pages reviewed" icon={<TrendingUp />} value={num(dataOf(reviews)?.length)} loading={load(reviews)} error={reviews.status === "error"} to={ctx.nav.get("conversion")?.to} />
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <Section title="Landing pages by status" description="Draft vs. published pages.">
          {landingReady && landingByStatus.length > 0 ? (
            <BarList rows={landingByStatus.map(([status, count]) => ({ key: status, label: status, value: count, display: formatCount(count) }))} />
          ) : landingReady ? (
            <Empty hint="No landing pages yet." action={<SectionLink to={landingTo}>Build a landing page</SectionLink>} />
          ) : (
            <p className="text-body-sm text-muted-foreground">Loading…</p>
          )}
        </Section>
        <Section title="Social publishing status" description="Where your scheduled posts stand.">
          {socialReady && socialByStatus.length > 0 ? (
            <BarList rows={socialByStatus.map(([status, count]) => ({ key: status, label: status.replace("_", " "), value: count, display: formatCount(count) }))} />
          ) : socialReady ? (
            <Empty hint="No social posts planned yet." action={<SectionLink to={socialTo}>Plan social posts</SectionLink>} />
          ) : (
            <p className="text-body-sm text-muted-foreground">Loading…</p>
          )}
        </Section>
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <Section title="Recent activity" description="Latest SEO audits, social posts and landing pages." className="xl:col-span-2">
          {activity.length === 0 ? (
            <Empty hint="Activity from SEO checks, content and social will show up here." />
          ) : (
            <ul className="flex flex-col gap-2">
              {activity.map((a) => (
                <li key={a.key} className="flex items-center justify-between gap-3 rounded-control bg-surface-muted px-3 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-body-sm font-medium text-foreground">{a.label}</p>
                    <p className="truncate text-caption text-muted-foreground">{a.detail}</p>
                  </div>
                  <span className="shrink-0 text-caption text-subtle-foreground">{new Date(a.at).toLocaleDateString()}</span>
                </li>
              ))}
            </ul>
          )}
        </Section>
        <Section title="Recommended next steps" description="At most the most relevant actions right now.">
          {recommended.length === 0 ? (
            <Empty title="You're all set here" hint="Keep an eye on SEO checks and social approvals." />
          ) : (
            <ul className="flex flex-col gap-2.5">
              {recommended.map((a, i) => (
                <li key={a.key} className="flex flex-col gap-2 rounded-control bg-surface-muted p-3.5">
                  <div>
                    <p className="text-body font-medium text-foreground">{a.title}</p>
                    <p className="text-body-sm text-muted-foreground">{a.note}</p>
                  </div>
                  <Button asChild size="sm" variant={i === 0 ? "primary" : "secondary"} className="self-start">
                    <Link to={a.to} className="no-underline">
                      {a.cta} <ArrowRight className="size-3.5" aria-hidden="true" />
                    </Link>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
      <Section
        title="AI Marketing Advisor"
        description="Real recommendations from your current marketing data — never fabricated."
      >
        {load(advisor) ? (
          <p className="text-body-sm text-muted-foreground">Loading…</p>
        ) : advisor.status === "error" ? null : advisorNarrative ? (
          <div className="flex flex-col gap-2">
            <Badge tone={advisorNarrative.source === "ai_generated" ? "brand" : "outline"}>
              {advisorNarrative.source === "ai_generated" ? "AI-generated" : "Deterministic summary"}
            </Badge>
            <p className="text-body-sm text-foreground">{advisorNarrative.text}</p>
          </div>
        ) : (
          <Empty hint="Recommendations will appear here once this project has marketing activity." />
        )}
      </Section>
    </>
  );
}

/* ================================================================== */
/* Engagement                                                         */

// Engagement here means outbound campaigns + the channels/domains/widget
// they go out through (Listmonk, Chatwoot, Postiz, sending domains, the
// website widget) — this area has no cheap, DB-backed "conversation" entity
// of its own. The only conversation data in this codebase is Chatwoot's own
// live inbox (chatwootIntegrationRouter's GET .../conversations), which
// calls out to Chatwoot's real API on every request; AGENTS.md explicitly
// forbids workspace overview pages from calling GETs that hit external
// services, so "conversations" KPIs are intentionally not shown here.
type CampaignActivity = { key: string; label: string; detail: string; at: string };

function EngagementOverview({ ctx }: { ctx: Ctx }) {
  const { P } = ctx;
  const [campaigns, rC] = useSource(list(() => api.get<{ campaigns: Campaign[] }>(`${P}/campaigns`).then((r) => r.campaigns)), [P]);
  const [integrations, rI] = useSource(list(() => api.get<{ integrations: IntegrationEntry[] }>(`${P}/integrations`).then((r) => r.integrations)), [P]);
  const [domains, rD] = useSource(list(() => api.get<{ sendingDomains: DomainChecks[] }>(`${P}/sending-domains`).then((r) => r.sendingDomains)), [P]);
  const [project, rP] = useSource(list(() => api.get<{ project: Project }>(P).then((r) => r.project)), [P]);

  const campaignRows = dataOf(campaigns);
  const counts = campaignCounts(campaignRows);
  const steps = AREA_WORKFLOWS.engagement;
  const statuses: Statuses = {
    sending: sendingStatus(dataOf(domains)),
    channels: channelStatus(dataOf(integrations)),
    create: counts ? (counts.total > 0 ? { state: "done", note: `${counts.total} campaign${counts.total === 1 ? "" : "s"} created` } : { state: "todo", note: "No campaigns yet" }) : { state: "unknown", note: "Couldn't check yet" },
    approve: approvalStatus(counts),
    send: { state: "unknown", note: "" },
  };
  const engagementIntegrations = (dataOf(integrations) ?? []).filter((i) => (ENGAGEMENT_PROVIDERS as readonly string[]).includes(i.provider));
  const connectedCount = dataOf(integrations) ? engagementIntegrations.filter((i) => i.status === "connected").length : null;
  const passingDomains = dataOf(domains)?.filter((d) => d.spf_status === "pass" && d.dkim_status === "pass").length;
  const widgetOn = dataOf(project)?.public_widget_enabled;
  const load = (s: Source<unknown>) => s.status === "loading" && dataOf(s) == null;

  const statusReady = campaignRows != null;
  const byStatus = statusReady
    ? Object.entries(
        campaignRows!.reduce<Record<string, number>>((acc, c) => {
          acc[c.status] = (acc[c.status] ?? 0) + 1;
          return acc;
        }, {}),
      )
    : [];
  const byChannel = statusReady
    ? Object.entries(
        campaignRows!.reduce<Record<string, number>>((acc, c) => {
          acc[c.channel] = (acc[c.channel] ?? 0) + 1;
          return acc;
        }, {}),
      )
    : [];

  const activity: CampaignActivity[] = (campaignRows ?? [])
    .map((c) => ({ key: c.id, label: `Campaign ${c.status.replace("_", " ")}`, detail: `${c.name} · ${c.channel}`, at: c.updated_at }))
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, 6);

  const pendingExtra =
    counts && counts.pending > 0 && ctx.nav.get("campaigns")
      ? [{ key: "pending", title: "Review campaigns waiting for approval", note: `${counts.pending} campaign${counts.pending === 1 ? " is" : "s are"} waiting for your decision.`, to: ctx.nav.get("campaigns")!.to, cta: "Review now" }]
      : [];

  return (
    <>
      <AreaHeader area="engagement" steps={[]} statuses={{}} />
      <div className="flex items-start gap-3 rounded-card border border-border bg-info-bg px-4 py-3 text-body-sm text-info-fg">
        <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <p>Nothing on this page sends, publishes or connects anything. Those steps always open a final check showing the content, recipients, channel and sender first.</p>
      </div>
      <SourceErrors
        sources={[
          { label: "Campaigns", source: campaigns, reload: rC },
          { label: "Connections", source: integrations, reload: rI },
          { label: "Sending domains", source: domains, reload: rD },
          { label: "Website widget", source: project, reload: rP },
        ]}
      />
      <div className={kpiGrid}>
        <KpiCard label="Campaigns" icon={<Send />} value={num(counts?.total)} loading={load(campaigns)} error={campaigns.status === "error"} to={ctx.nav.get("campaigns")?.to} help={counts ? `${counts.draft} draft` : undefined} />
        <KpiCard label="Waiting for approval" icon={<Clock />} value={num(counts?.pending)} loading={load(campaigns)} error={campaigns.status === "error"} to={ctx.nav.get("campaigns")?.to} />
        <KpiCard label="Approved" icon={<CheckCircle2 />} value={num(counts?.approved)} loading={load(campaigns)} error={campaigns.status === "error"} to={ctx.nav.get("campaigns")?.to} />
        <KpiCard
          label="Channels connected"
          icon={<Mail />}
          value={connectedCount == null ? null : `${connectedCount} of ${ENGAGEMENT_PROVIDERS.length}`}
          loading={load(integrations)}
          error={integrations.status === "error"}
          to={ctx.nav.get("integrations")?.to}
          help="Listmonk, Chatwoot, Postiz"
        />
        <KpiCard label="Sending domains ready" icon={<ShieldCheck />} value={num(passingDomains)} loading={load(domains)} error={domains.status === "error"} to={ctx.nav.get("sending-setup")?.to} help="SPF and DKIM passed" />
        <KpiCard label="Website widget" icon={<Rocket />} value={widgetOn == null ? null : widgetOn ? "On" : "Off"} loading={load(project)} error={project.status === "error"} to={ctx.nav.get("widget")?.to} />
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <Section title="Campaigns by status" description="Where every campaign stands right now.">
          {statusReady && byStatus.length > 0 ? (
            <BarList rows={byStatus.map(([status, count]) => ({ key: status, label: status.replace("_", " "), value: count, display: formatCount(count) }))} />
          ) : statusReady ? (
            <Empty hint="No campaigns yet." action={<SectionLink to={ctx.nav.get("campaigns")?.to ?? P}>Create a campaign</SectionLink>} />
          ) : (
            <p className="text-body-sm text-muted-foreground">Loading…</p>
          )}
        </Section>
        <Section title="Campaigns by channel" description="How your campaigns are split across channels.">
          {statusReady && byChannel.length > 0 ? (
            <BarList rows={byChannel.map(([channel, count]) => ({ key: channel, label: channel, value: count, display: formatCount(count) }))} />
          ) : statusReady ? (
            <Empty hint="No campaigns yet." />
          ) : (
            <p className="text-body-sm text-muted-foreground">Loading…</p>
          )}
        </Section>
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <Section title="Recent activity" description="Latest campaign status changes." className="xl:col-span-2">
          {activity.length === 0 ? (
            <Empty hint="Activity from campaigns will show up here." />
          ) : (
            <ul className="flex flex-col gap-2">
              {activity.map((a) => (
                <li key={a.key} className="flex items-center justify-between gap-3 rounded-control bg-surface-muted px-3 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-body-sm font-medium text-foreground capitalize">{a.label}</p>
                    <p className="truncate text-caption text-muted-foreground">{a.detail}</p>
                  </div>
                  <span className="shrink-0 text-caption text-subtle-foreground">{new Date(a.at).toLocaleDateString()}</span>
                </li>
              ))}
            </ul>
          )}
        </Section>
        <NextActions ctx={ctx} steps={steps} statuses={statuses} extra={pendingExtra} />
      </div>
    </>
  );
}

/* ================================================================== */
/* Sales & CRM                                                        */

interface CrmFull extends CrmDashboard {
  leadToCustomerConversion?: { totalLeads: number; totalCustomers: number; rate: number | null };
  salesConversion?: { winRate: number | null; wonDeals: number; lostDeals: number };
}
interface RevenueTotals {
  qualifiedLeads: number;
  meetingsBooked: number;
  dealsWon: number;
  customersWon: number;
  revenue: number;
}

// The 9-stage set salesPipeline.ts's DEAL_STAGES defines
// (700_expand_deal_pipeline_stages.sql); STAGE_LABEL falls back to the raw
// stage string for any value this map doesn't (yet) know about.
const OPEN_STAGES = ["new_lead", "contacted", "interested", "qualified", "meeting_scheduled", "proposal_sent", "negotiation"];
const STAGE_LABEL: Record<string, string> = {
  new_lead: "New Lead",
  contacted: "Contacted",
  interested: "Interested",
  qualified: "Qualified",
  meeting_scheduled: "Meeting Scheduled",
  proposal_sent: "Proposal Sent",
  negotiation: "Negotiation",
  won: "Won",
  lost: "Lost",
};

// /deals and /contacts return more columns than command-center/types.ts's
// DealRow needs for the Sales Conversion pipeline view; extend it locally
// with the extra real columns (see apps/api/src/routes/deals.ts's
// DEAL_COLUMNS / apps/api/src/routes/contacts.ts's CONTACT_COLUMNS) rather
// than widening the shared type for one activity list.
interface DealActivityRow extends DealRow {
  name: string;
  created_at: string;
}
interface ContactRow {
  id: string;
  name: string;
  created_at: string;
}
type CrmActivity = { key: string; label: string; detail: string; at: string };

function SalesOverview({ ctx }: { ctx: Ctx }) {
  const { P } = ctx;
  const [crm, rCrm] = useSource(list(() => api.get<{ crmDashboard: CrmFull }>(`${P}/crm-dashboard`).then((r) => r.crmDashboard)), [P]);
  const [revenue, rRev] = useSource(list(() => api.get<{ revenueIntelligence: { totals: RevenueTotals } }>(`${P}/revenue-intelligence`).then((r) => r.revenueIntelligence.totals)), [P]);
  const [deals, rDeals] = useSource(list(() => api.get<{ deals: DealActivityRow[] }>(`${P}/deals`).then((r) => r.deals)), [P]);
  const [companies, rCo] = useSource(list(() => api.get<{ companies: unknown[] }>(`${P}/companies`).then((r) => r.companies)), [P]);
  const [contacts, rCt] = useSource(list(() => api.get<{ contacts: ContactRow[] }>(`${P}/contacts`).then((r) => r.contacts)), [P]);

  const c = dataOf(crm);
  const rev = dataOf(revenue);
  const load = (s: Source<unknown>) => s.status === "loading" && dataOf(s) == null;
  const openValue = c ? c.pipelineByStage.filter((s) => OPEN_STAGES.includes(s.stage)).reduce((sum, s) => sum + Number(s.totalValue || 0), 0) : null;
  const openCount = c ? c.pipelineByStage.filter((s) => OPEN_STAGES.includes(s.stage)).reduce((sum, s) => sum + s.dealCount, 0) : null;
  const dealRows = dataOf(deals);
  const stalled = dealRows ? stalledDeals(dealRows.filter((d) => OPEN_STAGES.includes(d.stage))).length : null;
  const pipelineTo = ctx.nav.get("pipeline")?.to ?? P;
  const crmTo = ctx.nav.get("crm")?.to ?? P;

  const activity: CrmActivity[] = [
    ...(dealRows ?? []).slice(0, 6).map((d) => ({ key: `deal-${d.id}`, label: `Deal: ${STAGE_LABEL[d.stage] ?? d.stage}`, detail: d.name, at: d.stage_changed_at })),
    ...(dataOf(contacts) ?? []).slice(0, 6).map((ct) => ({ key: `contact-${ct.id}`, label: "Contact added", detail: ct.name, at: ct.created_at })),
  ]
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, 6);

  const journey = [
    { key: "leads", label: "Leads", value: c?.leadToCustomerConversion?.totalLeads ?? null, icon: Users, to: ctx.nav.get("leads")?.to },
    { key: "qualified", label: "Qualified", value: rev?.qualifiedLeads ?? null, icon: CheckCircle2, to: ctx.nav.get("priority-queue")?.to },
    { key: "meetings", label: "Meetings booked", value: rev?.meetingsBooked ?? null, icon: CalendarClock, to: pipelineTo },
    { key: "won", label: "Deals won", value: rev?.dealsWon ?? null, icon: Trophy, to: pipelineTo },
    { key: "customers", label: "Customers", value: c?.leadToCustomerConversion?.totalCustomers ?? null, icon: Handshake, to: crmTo },
  ];

  const attention = [
    ...(c && c.overdueFollowUpTasks.length > 0
      ? [{ key: "overdue", title: "Catch up on overdue follow-ups", note: `${c.overdueFollowUpTasks.length} follow-up task${c.overdueFollowUpTasks.length === 1 ? " is" : "s are"} past due.`, to: crmTo, cta: "See tasks" }]
      : []),
    ...(stalled ? [{ key: "stalled", title: "Move stuck deals forward", note: `${stalled} open deal${stalled === 1 ? " hasn't" : "s haven't"} changed stage in 7 days.`, to: pipelineTo, cta: "Open pipeline" }] : []),
    ...(c && c.upcomingMeetings.length > 0
      ? [{ key: "meetings", title: "Prepare for upcoming meetings", note: `${c.upcomingMeetings.length} meeting${c.upcomingMeetings.length === 1 ? "" : "s"} coming up.`, to: pipelineTo, cta: "See meetings" }]
      : []),
    ...(dataOf(deals) && dataOf(deals)!.length === 0 ? [{ key: "first-deal", title: "Create your first deal", note: "Turn a qualified lead into a deal to start tracking revenue.", to: pipelineTo, cta: "Open pipeline" }] : []),
  ];

  return (
    <>
      <AreaHeader area="sales" steps={[]} statuses={{}} aside={c ? <Badge tone="neutral">Deal counts cover the last {c.periodDays} days</Badge> : null} />
      <SourceErrors
        sources={[
          { label: "CRM summary", source: crm, reload: rCrm },
          { label: "Revenue totals", source: revenue, reload: rRev },
          { label: "Deals", source: deals, reload: rDeals },
          { label: "Companies", source: companies, reload: rCo },
          { label: "Contacts", source: contacts, reload: rCt },
        ]}
      />
      <div className={kpiGrid}>
        <KpiCard label="Open pipeline" icon={<Wallet />} value={openValue == null ? null : formatMoney(openValue)} loading={load(crm)} error={crm.status === "error"} to={pipelineTo} help={openCount != null ? `${openCount} open deal${openCount === 1 ? "" : "s"}` : undefined} />
        <KpiCard label="Won deals" icon={<Trophy />} value={c ? num(c.dealsThisPeriod.won.count) : null} loading={load(crm)} error={crm.status === "error"} to={crmTo} help={c ? `${formatMoney(c.dealsThisPeriod.won.totalValue)} this period` : undefined} />
        <KpiCard
          label="Win rate"
          icon={<Target />}
          value={c?.salesConversion?.winRate == null ? null : formatPercent(c.salesConversion.winRate * 100)}
          loading={load(crm)}
          error={crm.status === "error"}
          to={crmTo}
          help={c?.salesConversion ? `${c.salesConversion.wonDeals} won · ${c.salesConversion.lostDeals} lost` : "Needs won or lost deals"}
        />
        {/* No "active"/"inactive" flag exists on the companies table
           (COMPANY_COLUMNS: name, domain, industry, size_range, created_at,
           updated_at only) — showing a real total instead of inventing an
           activity split. */}
        <KpiCard label="Companies" icon={<Building2 />} value={cappedCount(dataOf(companies))} loading={load(companies)} error={companies.status === "error"} to={ctx.nav.get("companies")?.to} />
        <KpiCard label="Total contacts" icon={<Contact />} value={cappedCount(dataOf(contacts))} loading={load(contacts)} error={contacts.status === "error"} />
        <KpiCard label="Overdue tasks" icon={<AlertTriangle />} value={num(c?.overdueFollowUpTasks.length)} loading={load(crm)} error={crm.status === "error"} to={crmTo} />
      </div>

      <Section title={AREA_COPY.sales.flowTitle} description={AREA_COPY.sales.flowIntro}>
        {crm.status === "error" && revenue.status === "error" ? (
          <Empty title="Couldn't load the journey" hint="Use Retry above to try again." />
        ) : (
          <ol className="grid gap-2 sm:grid-cols-5">
            {journey.map((stage, i) => {
              const Icon = stage.icon;
              const body = (
                <>
                  <span className="grid size-8 place-items-center rounded-full bg-primary-soft text-primary-text" aria-hidden="true">
                    <Icon className="size-4" />
                  </span>
                  <span className="mt-2 text-body-sm text-muted-foreground">{stage.label}</span>
                  <span className={cn("font-heading text-title font-semibold tabular-nums", stage.value == null ? "text-body font-normal text-subtle-foreground" : "text-foreground")}>
                    {stage.value == null ? (load(crm) || load(revenue) ? "…" : "No data yet") : formatCount(stage.value)}
                  </span>
                </>
              );
              return (
                <li key={stage.key} className="relative">
                  {stage.to ? (
                    <Link to={stage.to} className="focus-ring flex h-full flex-col items-start rounded-control border border-border bg-surface-muted p-3.5 no-underline hover:border-border-strong">
                      {body}
                    </Link>
                  ) : (
                    <div className="flex h-full flex-col items-start rounded-control border border-border bg-surface-muted p-3.5">{body}</div>
                  )}
                  {i < journey.length - 1 ? (
                    <ArrowRight className="absolute top-1/2 -right-2.5 z-10 hidden size-4 -translate-y-1/2 text-subtle-foreground sm:block" aria-hidden="true" />
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}
      </Section>

      <div className="grid gap-4 xl:grid-cols-3">
        <Section title="Deals by stage" description="Open and closed deals in your pipeline." action={<SectionLink to={pipelineTo}>Open pipeline</SectionLink>} className="xl:col-span-2">
          {c && c.pipelineByStage.some((s) => s.dealCount > 0) ? (
            <BarList
              rows={c.pipelineByStage.map((s) => ({
                key: s.stage,
                label: STAGE_LABEL[s.stage] ?? s.stage,
                value: s.dealCount,
                display: `${s.dealCount} deal${s.dealCount === 1 ? "" : "s"}`,
                sub: formatMoney(Number(s.totalValue || 0)),
              }))}
            />
          ) : load(crm) ? (
            <p className="text-body-sm text-muted-foreground">Loading…</p>
          ) : (
            <Empty hint="Deals appear here once you add them to the pipeline." action={<SectionLink to={pipelineTo}>Add a deal</SectionLink>} />
          )}
        </Section>
        <NextActions ctx={ctx} steps={[]} statuses={{}} extra={attention} />
      </div>
      <Section title="Recent activity" description="Latest deal stage changes and new contacts.">
        {activity.length === 0 ? (
          <Empty hint="Activity from deals and contacts will show up here." />
        ) : (
          <ul className="flex flex-col gap-2">
            {activity.map((a) => (
              <li key={a.key} className="flex items-center justify-between gap-3 rounded-control bg-surface-muted px-3 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-body-sm font-medium text-foreground">{a.label}</p>
                  <p className="truncate text-caption text-muted-foreground">{a.detail}</p>
                </div>
                <span className="shrink-0 text-caption text-subtle-foreground">{new Date(a.at).toLocaleDateString()}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

