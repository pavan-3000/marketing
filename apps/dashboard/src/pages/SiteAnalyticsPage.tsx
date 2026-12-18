import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useParams } from "react-router-dom";
import { Layout } from "../components/Layout";
import { ErrorBanner } from "../components/ErrorBanner";
import { GuidedSiteSetup } from "./site-analytics/GuidedSiteSetup";
import { VisitorTrendChart } from "./site-analytics/VisitorTrendChart";
import { dashboardViewState, type DashboardViewState } from "./site-analytics/setupState";
import { api, ApiError } from "../api/client";
import type { Project } from "../api/types";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  Collapsible,
  EmptyState,
  SampleDataBadge,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatCard,
  StatGrid,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../ui";

/**
 * Site Analytics (Growth Journey Stage 3): real, first-party website-traffic
 * numbers composed by GET .../site-analytics (apps/api/src/lib/
 * siteAnalytics.ts), independently reachable from nav exactly as before.
 *
 * Tab redesign pass (UX refinement on top of the guided-setup rebuild — no
 * backend changes): this page is now built around `dashboardViewState`
 * (site-analytics/setupState.ts), which folds three real signals into one
 * honest view —
 *
 *   tracking_disabled  the project owner turned tracking off
 *                       (tracking-config's trackingEnabled=false; the public
 *                       ingestion endpoint silently drops events while this
 *                       is off, so this is a real state, not decoration)
 *   setup               tracking is enabled but installation isn't verified
 *                       yet -> GuidedSiteSetup leads the page, plus an
 *                       obviously-fake "Preview" mock of the eventual
 *                       dashboard (never real-looking fabricated numbers)
 *   verified_no_data     installation is verified but the selected period
 *                       has no real sessions yet -> a distinct "waiting for
 *                       your first visitor" notice (never conflated with
 *                       "setup" or with a populated dashboard)
 *   active              verified AND real data exists for the period -> the
 *                       full dashboard
 *
 * Below that, the page is organized into tabs (Overview / Traffic Sources /
 * Pages & Behaviour / Campaigns / Visitor Intelligence / Settings) so the
 * Overview tab only carries the header, KPI row, trend chart and top-line
 * sources/pages, while every detailed breakdown (device/browser/OS,
 * exit/engagement pages, campaigns, the visitor-intelligence funnel +
 * recommendations, and tracking settings) lives in its own tab — no feature
 * from the previous single-scroll layout was dropped, only relocated.
 * Implementation internals (bot-detection limits, UA parsing, UTC day
 * buckets, DNT/opt-out behavior, beacon ingestion) are collapsed by default
 * inside Settings ("Advanced tracking details") rather than shown inline.
 */
interface SiteAnalytics {
  periodDays: number;
  uniqueVisitors: number;
  sessions: number;
  pageviews: number;
  bounceRate: number | null;
  topReferrers: { referrer: string; count: number }[];
  topLandingPages: { landingUrl: string; count: number }[];
  botSessionsExcluded: number;
  deviceTypeBreakdown: { deviceType: string; count: number }[];
  browserBreakdown: { browser: string; count: number }[];
  osBreakdown: { os: string; count: number }[];
  formSubmissions: number;
  leadsCaptured: number;
  conversionRate: number | null;
  topCampaigns: { utmCampaign: string; count: number }[];
  visitorTrends: { date: string; sessions: number; pageviews: number }[];
}

interface TrackingConfig {
  trackingEnabled: boolean;
  respectDnt: boolean;
  configured: boolean;
}

interface InstallationStatus {
  thresholdHours: number;
  verified: boolean;
  lastEventAt: string | null;
  lastEventDomain: string | null;
  domainMismatch: boolean;
  totalSessionsEver: number;
  trackingSetupVerifiedAt: string | null;
}

interface ExitPageStat {
  path: string;
  appearances: number;
  exits: number;
  exitRate: number;
}

interface EngagementPageStat {
  path: string;
  sampleSize: number;
  avgDwellSeconds: number;
}

interface LeadSourceStat {
  utmSource: string;
  sessions: number;
  leads: number;
  conversionRate: number;
}

interface ConversionFunnel {
  sessions: number;
  sessionsWithAnyEvent: number;
  sessionsWithConversionEvent: number;
  sessionsWithLead: number;
}

interface WebsiteRecommendation {
  ruleKey: string;
  severity: "low" | "medium" | "high";
  title: string;
  description: string;
}

interface WebsiteVisitorIntelligence {
  periodDays: number;
  sessionsInPeriod: number;
  insufficientData: boolean;
  topExitPages: ExitPageStat[];
  topEngagementPages: EngagementPageStat[];
  leadProducingSources: LeadSourceStat[];
  conversionFunnel: ConversionFunnel;
  recommendations: WebsiteRecommendation[];
}

interface ProjectProfile {
  company_name: string | null;
  industry: string | null;
  website_url: string | null;
  value_proposition: string | null;
  target_markets: string[] | null;
  goals: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
}

function formatPercent(n: number | null): string {
  if (n === null) return "—";
  return `${Math.round(n * 1000) / 10}%`;
}

const CATEGORY_LABELS: Record<string, string> = {
  chrome: "Chrome",
  safari: "Safari",
  firefox: "Firefox",
  edge: "Edge",
  windows: "Windows",
  macos: "macOS",
  ios: "iOS",
  android: "Android",
  linux: "Linux",
  desktop: "Desktop",
  mobile: "Mobile",
  tablet: "Tablet",
  other: "Other",
  unknown: "Unknown",
};

function categoryLabel(value: string): string {
  return CATEGORY_LABELS[value] ?? value;
}

function MiniTable({ title, rows }: { title: string; rows: { label: string; count: number }[] }) {
  return (
    <div className="flex flex-col gap-2">
      <h4 className="font-heading text-body font-semibold text-foreground">{title}</h4>
      {rows.length === 0 ? (
        <p className="text-body-sm text-muted-foreground">No data yet.</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {rows.slice(0, 8).map((r) => (
            <li key={r.label} className="flex items-center justify-between gap-2 text-body-sm">
              <span className="truncate text-foreground">{categoryLabel(r.label)}</span>
              <span className="tabular-nums text-muted-foreground">{r.count}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const PERIOD_OPTIONS = [
  { value: "7", label: "Last 7 days" },
  { value: "30", label: "Last 30 days" },
  { value: "90", label: "Last 90 days" },
];

const STATUS_BADGE: Record<DashboardViewState, { tone: "success" | "warning" | "neutral" | "danger"; label: string }> = {
  tracking_disabled: { tone: "neutral", label: "Tracking disabled" },
  setup: { tone: "neutral", label: "Setting up" },
  verified_no_data: { tone: "warning", label: "Verified — waiting for visitors" },
  active: { tone: "success", label: "Receiving visitor data" },
};

/**
 * Obviously-fake sample numbers for the "this is what you'll see" preview —
 * never presented without the SampleDataBadge + reduced-opacity treatment,
 * and never close enough to a real response shape to be mistaken for live
 * data (hand-picked round numbers, explicit "(example)" labels on rows).
 */
const PREVIEW_PAGES = [
  { label: "/", count: 412 },
  { label: "/pricing", count: 198 },
  { label: "/blog/getting-started", count: 94 },
];
const PREVIEW_SOURCES = [
  { label: "Google", count: 301 },
  { label: "Direct", count: 210 },
  { label: "Twitter / X", count: 58 },
];

function PreviewDashboard() {
  return (
    <Card className="border-dashed opacity-75">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-1">
          <CardTitle>Preview — this is what you'll see</CardTitle>
          <CardDescription>
            Illustrative example numbers only, not your real data. Once setup above is complete and visits start
            arriving, this becomes your live dashboard.
          </CardDescription>
        </div>
        <SampleDataBadge />
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <StatGrid>
          <StatCard label="Visitors (example)" value="1,284" />
          <StatCard label="Sessions (example)" value="1,532" />
          <StatCard label="Pageviews (example)" value="4,890" />
          <StatCard label="Leads captured (example)" value="37" />
        </StatGrid>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <MiniTable title="Popular pages (example)" rows={PREVIEW_PAGES} />
          <MiniTable title="Traffic sources (example)" rows={PREVIEW_SOURCES} />
        </div>
      </CardContent>
    </Card>
  );
}

export function SiteAnalyticsPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const P = `/tenants/${tenantId}/projects/${projectId}`;

  const [project, setProject] = useState<Project | null>(null);
  const [profile, setProfile] = useState<ProjectProfile | null>(null);
  const [analytics, setAnalytics] = useState<SiteAnalytics | null>(null);
  const [intelligence, setIntelligence] = useState<WebsiteVisitorIntelligence | null>(null);
  const [installationStatus, setInstallationStatus] = useState<InstallationStatus | null>(null);
  const [checkingInstallation, setCheckingInstallation] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [periodDays, setPeriodDays] = useState("30");
  const [tab, setTab] = useState("overview");

  const [trackingConfig, setTrackingConfig] = useState<TrackingConfig | null>(null);
  const [trackingEnabledDraft, setTrackingEnabledDraft] = useState(true);
  const [respectDntDraft, setRespectDntDraft] = useState(true);
  const [savingTrackingConfig, setSavingTrackingConfig] = useState(false);
  const [trackingConfigError, setTrackingConfigError] = useState<string | null>(null);
  const [trackingConfigSaved, setTrackingConfigSaved] = useState(false);

  const checkInstallation = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setCheckingInstallation(true);
    setCheckError(null);
    try {
      const res = await api.get<{ installationStatus: InstallationStatus }>(`${P}/site-analytics/installation-status`);
      setInstallationStatus(res.installationStatus);
    } catch (err) {
      setCheckError(err instanceof ApiError ? err.message : "Could not check installation status.");
    } finally {
      setCheckingInstallation(false);
    }
  }, [tenantId, projectId, P]);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const [projectRes, profileRes, analyticsRes, trackingConfigRes, intelligenceRes, installationRes] = await Promise.all([
        api.get<{ project: Project }>(P),
        api.get<{ profile: ProjectProfile | null }>(`${P}/profile`),
        api.get<{ siteAnalytics: SiteAnalytics }>(`${P}/site-analytics?sinceDays=${periodDays}`),
        api.get<{ trackingConfig: TrackingConfig }>(`${P}/site-analytics/tracking-config`),
        api.get<{ visitorIntelligence: WebsiteVisitorIntelligence }>(`${P}/site-analytics/intelligence?sinceDays=${periodDays}`),
        api.get<{ installationStatus: InstallationStatus }>(`${P}/site-analytics/installation-status`),
      ]);
      setProject(projectRes.project);
      setProfile(profileRes.profile);
      setAnalytics(analyticsRes.siteAnalytics);
      setTrackingConfig(trackingConfigRes.trackingConfig);
      setIntelligence(intelligenceRes.visitorIntelligence);
      setInstallationStatus(installationRes.installationStatus);
      setTrackingEnabledDraft(trackingConfigRes.trackingConfig.trackingEnabled);
      setRespectDntDraft(trackingConfigRes.trackingConfig.respectDnt);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load site analytics for this project.");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId, periodDays]);

  useEffect(() => {
    load();
  }, [load]);

  async function handleSaveTrackingConfig(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !projectId) return;
    setTrackingConfigError(null);
    setTrackingConfigSaved(false);
    setSavingTrackingConfig(true);
    try {
      const res = await api.patch<{ trackingConfig: TrackingConfig }>(`${P}/site-analytics/tracking-config`, {
        trackingEnabled: trackingEnabledDraft,
        respectDnt: respectDntDraft,
      });
      setTrackingConfig(res.trackingConfig);
      setTrackingConfigSaved(true);
      setTimeout(() => setTrackingConfigSaved(false), 2000);
    } catch (err) {
      setTrackingConfigError(err instanceof ApiError ? err.message : "Could not save tracking settings.");
    } finally {
      setSavingTrackingConfig(false);
    }
  }

  const setupVerified = Boolean(installationStatus?.trackingSetupVerifiedAt);
  // trackingConfig starts null until it loads; default to the real
  // server-side default (trackingEnabled: true) rather than guessing
  // "disabled" during the brief initial load.
  const trackingEnabled = trackingConfig?.trackingEnabled ?? true;
  const hasRecentData = analytics !== null && analytics.sessions > 0;
  const viewState = dashboardViewState({ trackingEnabled, setupVerified, hasRecentData });
  const websiteLabel = profile?.website_url || project?.name || "Your website";
  const statusBadge = STATUS_BADGE[viewState];
  const headerActionLabel = viewState === "setup" ? "Continue Website Setup" : "Settings";

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: "Organization", to: `/tenants/${tenantId}` },
        { label: project?.name ?? "...", to: `/tenants/${tenantId}/projects/${projectId}` },
        { label: "Site Analytics" },
      ]}
      projectName={project?.name}
    >
      <div className="flex flex-col gap-5">
        <ErrorBanner message={loadError} />

        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col gap-1">
              <CardTitle>{websiteLabel}</CardTitle>
              <CardDescription>
                Who's visiting your website, where they come from, and which visits turn into leads — real
                first-party tracking data, no sample numbers.
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
              <Select value={periodDays} onValueChange={setPeriodDays}>
                <SelectTrigger className="w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PERIOD_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setTab(viewState === "setup" ? "overview" : "settings")}
              >
                {headerActionLabel}
              </Button>
            </div>
          </CardHeader>
        </Card>

        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="traffic">Traffic Sources</TabsTrigger>
            <TabsTrigger value="pages">Pages & Behaviour</TabsTrigger>
            <TabsTrigger value="campaigns">Campaigns</TabsTrigger>
            <TabsTrigger value="intelligence">Visitor Intelligence</TabsTrigger>
            <TabsTrigger value="settings">Settings</TabsTrigger>
          </TabsList>

          {/* Overview: the only tab that changes shape by view state — it's
              the primary experience during setup, and the compact summary
              once real data exists. */}
          <TabsContent value="overview">
            <div className="flex flex-col gap-5">
              {viewState === "tracking_disabled" ? (
                <Card>
                  <CardHeader>
                    <CardTitle>Tracking is turned off for this project</CardTitle>
                    <CardDescription>
                      The project owner has disabled visitor tracking. No visits are being recorded, and the
                      tracking snippet (if installed) silently does nothing while this is off.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <Button onClick={() => setTab("settings")}>Go to Settings to turn it back on</Button>
                  </CardContent>
                </Card>
              ) : viewState === "setup" ? (
                <>
                  <GuidedSiteSetup
                    tenantId={tenantId}
                    projectId={projectId}
                    project={project}
                    profile={profile}
                    onProfileSaved={(p) => setProfile(p as ProjectProfile)}
                    installationStatus={installationStatus}
                    checkingInstallation={checkingInstallation}
                    checkError={checkError}
                    onCheckInstallation={checkInstallation}
                    fullAnalyticsPath={`${P}/site-analytics`}
                  />
                  <PreviewDashboard />
                </>
              ) : viewState === "verified_no_data" ? (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      Tracking is installed
                      <Badge tone="success">Verified</Badge>
                    </CardTitle>
                    <CardDescription>
                      Your tracking code is live and verified — we've genuinely confirmed it's working. Waiting for
                      your first visitor: real numbers will appear here as soon as someone visits your site in the
                      selected date range.
                    </CardDescription>
                  </CardHeader>
                </Card>
              ) : analytics === null ? (
                <Card>
                  <CardContent>
                    <p className="text-body-sm text-muted-foreground">Loading...</p>
                  </CardContent>
                </Card>
              ) : (
                <>
                  <StatGrid>
                    <StatCard label="Visitors" value={analytics.uniqueVisitors} />
                    <StatCard label="Sessions" value={analytics.sessions} />
                    <StatCard label="Pageviews" value={analytics.pageviews} />
                    <StatCard label="Single-pageview sessions" value={formatPercent(analytics.bounceRate)} help="bounce-rate-style ratio" />
                    <StatCard label="Form submissions" value={analytics.formSubmissions} />
                    <StatCard label="Leads captured" value={analytics.leadsCaptured} help="from your website tracker" />
                    <StatCard label="Conversion rate" value={formatPercent(analytics.conversionRate)} help="leads captured / sessions" />
                  </StatGrid>

                  <Card>
                    <CardHeader>
                      <CardTitle>Visitor trends</CardTitle>
                      <CardDescription>Real, day-by-day sessions and pageviews for the selected period.</CardDescription>
                    </CardHeader>
                    <CardContent>
                      <VisitorTrendChart data={analytics.visitorTrends} />
                    </CardContent>
                  </Card>

                  <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
                    <Card>
                      <CardHeader>
                        <CardTitle>Top referrers</CardTitle>
                        <CardDescription>Full breakdown in the Traffic Sources tab.</CardDescription>
                      </CardHeader>
                      <CardContent>
                        <MiniTable title="Referrer" rows={analytics.topReferrers.map((r) => ({ label: r.referrer, count: r.count }))} />
                      </CardContent>
                    </Card>
                    <Card>
                      <CardHeader>
                        <CardTitle>Top landing pages</CardTitle>
                        <CardDescription>Full breakdown in the Pages & Behaviour tab.</CardDescription>
                      </CardHeader>
                      <CardContent>
                        <MiniTable title="Page" rows={analytics.topLandingPages.map((p) => ({ label: p.landingUrl, count: p.count }))} />
                      </CardContent>
                    </Card>
                  </div>
                </>
              )}
            </div>
          </TabsContent>

          {/* Traffic Sources */}
          <TabsContent value="traffic">
            {viewState !== "active" || analytics === null ? (
              <NotActiveNotice viewState={viewState} onGoToOverview={() => setTab("overview")} />
            ) : (
              <div className="flex flex-col gap-5">
                <Card>
                  <CardHeader>
                    <CardTitle>Top referrers</CardTitle>
                    <CardDescription>Where your real visitors came from, in the selected period.</CardDescription>
                  </CardHeader>
                  <CardContent>
                    <MiniTable title="Referrer" rows={analytics.topReferrers.map((r) => ({ label: r.referrer, count: r.count }))} />
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader>
                    <CardTitle>Traffic quality</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-body-sm text-muted-foreground">
                      {analytics.botSessionsExcluded} bot session(s) detected and excluded from every number on this
                      page (still stored for transparency, never counted as real traffic).
                    </p>
                  </CardContent>
                </Card>
              </div>
            )}
          </TabsContent>

          {/* Pages & Behaviour */}
          <TabsContent value="pages">
            {viewState !== "active" || analytics === null ? (
              <NotActiveNotice viewState={viewState} onGoToOverview={() => setTab("overview")} />
            ) : (
              <div className="flex flex-col gap-5">
                <Card>
                  <CardHeader>
                    <CardTitle>Top landing pages</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <MiniTable title="Page" rows={analytics.topLandingPages.map((p) => ({ label: p.landingUrl, count: p.count }))} />
                  </CardContent>
                </Card>
                <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
                  <Card>
                    <CardHeader>
                      <CardTitle>Top exit pages</CardTitle>
                      <CardDescription>Pages visitors most often leave from.</CardDescription>
                    </CardHeader>
                    <CardContent>
                      {intelligence === null ? (
                        <p className="text-body-sm text-muted-foreground">Loading...</p>
                      ) : intelligence.topExitPages.length === 0 ? (
                        <p className="text-body-sm text-muted-foreground">Not enough per-page data yet.</p>
                      ) : (
                        <ul className="flex flex-col gap-1">
                          {intelligence.topExitPages.map((p) => (
                            <li key={p.path} className="flex items-center justify-between gap-2 text-body-sm">
                              <span className="truncate text-foreground">{p.path}</span>
                              <span className="tabular-nums text-muted-foreground">
                                {p.exits}/{p.appearances} ({formatPercent(p.exitRate)})
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </CardContent>
                  </Card>
                  <Card>
                    <CardHeader>
                      <CardTitle>Top engagement pages</CardTitle>
                      <CardDescription>Pages visitors spend the most time on.</CardDescription>
                    </CardHeader>
                    <CardContent>
                      {intelligence === null ? (
                        <p className="text-body-sm text-muted-foreground">Loading...</p>
                      ) : intelligence.topEngagementPages.length === 0 ? (
                        <p className="text-body-sm text-muted-foreground">Not enough per-page data yet.</p>
                      ) : (
                        <ul className="flex flex-col gap-1">
                          {intelligence.topEngagementPages.map((p) => (
                            <li key={p.path} className="flex items-center justify-between gap-2 text-body-sm">
                              <span className="truncate text-foreground">{p.path}</span>
                              <span className="tabular-nums text-muted-foreground">{Math.round(p.avgDwellSeconds)}s avg</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </CardContent>
                  </Card>
                </div>
              </div>
            )}
          </TabsContent>

          {/* Campaigns */}
          <TabsContent value="campaigns">
            {viewState !== "active" || analytics === null ? (
              <NotActiveNotice viewState={viewState} onGoToOverview={() => setTab("overview")} />
            ) : (
              <div className="flex flex-col gap-5">
                <Card>
                  <CardHeader>
                    <CardTitle>Top campaigns</CardTitle>
                    <CardDescription>Sessions by utm_campaign, for visits that included one.</CardDescription>
                  </CardHeader>
                  <CardContent>
                    <MiniTable title="Campaign" rows={analytics.topCampaigns.map((c) => ({ label: c.utmCampaign, count: c.count }))} />
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader>
                    <CardTitle>Lead-producing traffic sources</CardTitle>
                    <CardDescription>Sessions and leads by utm_source.</CardDescription>
                  </CardHeader>
                  <CardContent>
                    {intelligence === null ? (
                      <p className="text-body-sm text-muted-foreground">Loading...</p>
                    ) : intelligence.leadProducingSources.length === 0 ? (
                      <p className="text-body-sm text-muted-foreground">Not enough per-source data yet.</p>
                    ) : (
                      <ul className="flex flex-col gap-1">
                        {intelligence.leadProducingSources.map((s) => (
                          <li key={s.utmSource} className="flex items-center justify-between text-body-sm">
                            <span>{s.utmSource}</span>
                            <span className="tabular-nums text-muted-foreground">
                              {s.leads} leads / {s.sessions} sessions ({formatPercent(s.conversionRate)})
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </CardContent>
                </Card>
              </div>
            )}
          </TabsContent>

          {/* Visitor Intelligence */}
          <TabsContent value="intelligence">
            {viewState !== "active" || analytics === null ? (
              <NotActiveNotice viewState={viewState} onGoToOverview={() => setTab("overview")} />
            ) : (
              <div className="flex flex-col gap-5">
                <Card>
                  <CardHeader>
                    <CardTitle>Conversion performance</CardTitle>
                    <CardDescription>
                      Real, rule-based analysis of this project's own tracked data — never an LLM guess.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {intelligence === null ? (
                      <p className="text-body-sm text-muted-foreground">Loading...</p>
                    ) : intelligence.insufficientData ? (
                      <p className="text-body-sm text-muted-foreground">
                        Not enough visits yet ({intelligence.sessionsInPeriod} session(s) in the last{" "}
                        {intelligence.periodDays} days) to compute reliable recommendations. Check back once more
                        visitors have been tracked.
                      </p>
                    ) : (
                      <div className="flex flex-col gap-4">
                        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                          <StatCard label="All sessions" value={intelligence.conversionFunnel.sessions} />
                          <StatCard label="Any activity" value={intelligence.conversionFunnel.sessionsWithAnyEvent} />
                          <StatCard label="Converted" value={intelligence.conversionFunnel.sessionsWithConversionEvent} />
                          <StatCard label="Became a lead" value={intelligence.conversionFunnel.sessionsWithLead} />
                        </div>
                        {intelligence.recommendations.length === 0 ? (
                          <p className="text-body-sm text-muted-foreground">
                            No recommendations right now — nothing in the current data crosses a rule's threshold.
                          </p>
                        ) : (
                          <ul className="flex flex-col gap-2">
                            {intelligence.recommendations.map((r) => (
                              <li key={r.ruleKey} className="flex items-start gap-2">
                                <Badge tone={r.severity === "high" ? "danger" : r.severity === "medium" ? "warning" : "neutral"}>
                                  {r.severity}
                                </Badge>
                                <div>
                                  <p className="text-body-sm font-medium text-foreground">{r.title}</p>
                                  <p className="text-body-sm text-muted-foreground">{r.description}</p>
                                </div>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle>Device & browser breakdown</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                      <MiniTable title="Device type" rows={analytics.deviceTypeBreakdown.map((r) => ({ label: r.deviceType, count: r.count }))} />
                      <MiniTable title="Browser" rows={analytics.browserBreakdown.map((r) => ({ label: r.browser, count: r.count }))} />
                      <MiniTable title="Operating system" rows={analytics.osBreakdown.map((r) => ({ label: r.os, count: r.count }))} />
                    </div>
                  </CardContent>
                </Card>
              </div>
            )}
          </TabsContent>

          {/* Settings */}
          <TabsContent value="settings">
            <div className="flex flex-col gap-5">
              <Card>
                <CardHeader>
                  <CardTitle>Privacy & Tracking Controls</CardTitle>
                  <CardDescription>Plain-language controls for what this project's tracking snippet is allowed to collect.</CardDescription>
                </CardHeader>
                <CardContent>
                  <form className="flex flex-col gap-4" onSubmit={handleSaveTrackingConfig}>
                    <ErrorBanner message={trackingConfigError} />
                    {trackingConfig === null ? (
                      <p className="text-body-sm text-muted-foreground">Loading...</p>
                    ) : (
                      <>
                        <label className="flex items-start gap-2 text-body-sm">
                          <Checkbox checked={trackingEnabledDraft} onCheckedChange={(v) => setTrackingEnabledDraft(v === true)} />
                          <span>
                            <span className="block font-medium text-foreground">Tracking enabled</span>
                            <span className="block text-muted-foreground">
                              Turn website visitor collection on or off for this project.
                            </span>
                          </span>
                        </label>
                        <label className="flex items-start gap-2 text-body-sm">
                          <Checkbox checked={respectDntDraft} onCheckedChange={(v) => setRespectDntDraft(v === true)} />
                          <span>
                            <span className="block font-medium text-foreground">Respect Do-Not-Track</span>
                            <span className="block text-muted-foreground">
                              Do not collect visitor events when the visitor's browser sends a Do Not Track signal.
                            </span>
                          </span>
                        </label>
                        <div className="flex items-center gap-2">
                          <Button type="submit" size="sm" disabled={savingTrackingConfig}>
                            {savingTrackingConfig ? "Saving..." : "Save"}
                          </Button>
                          {trackingConfigSaved ? <span className="text-body-sm text-muted-foreground">Saved.</span> : null}
                        </div>
                      </>
                    )}
                  </form>
                </CardContent>
              </Card>

              <Collapsible
                title="Website & tracking code"
                description="Revisit your connected website address, tracking key, install snippet, and verification status."
              >
                <GuidedSiteSetup
                  tenantId={tenantId}
                  projectId={projectId}
                  project={project}
                  profile={profile}
                  onProfileSaved={(p) => setProfile(p as ProjectProfile)}
                  installationStatus={installationStatus}
                  checkingInstallation={checkingInstallation}
                  checkError={checkError}
                  onCheckInstallation={checkInstallation}
                  fullAnalyticsPath={`${P}/site-analytics`}
                  hideAnalyticsCta
                />
              </Collapsible>

              <Collapsible
                title="Advanced tracking details"
                description="Implementation details for anyone evaluating how accurate or compliant this tracking is."
              >
                <dl className="flex flex-col gap-4 text-body-sm">
                  <div>
                    <dt className="font-medium text-foreground">Bot detection limitations</dt>
                    <dd className="text-muted-foreground">
                      Bot traffic is excluded using a deterministic check against a list of known crawler/automation
                      User-Agent signatures — no ML, no third-party service. A sophisticated bot that spoofs a normal
                      browser's User-Agent cannot be caught by this (or by any UA-string-only check); real behavioral
                      bot detection would need signals this system deliberately doesn't collect. Bot sessions are
                      still stored (never silently dropped), just excluded from every real-traffic number above.
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium text-foreground">Device/browser/OS detection</dt>
                    <dd className="text-muted-foreground">
                      Device type, browser, and OS are parsed from the visitor's browser-reported User-Agent string
                      using an in-house, best-effort classifier. User-Agent strings are routinely spoofed, truncated
                      (e.g. by Safari/Chrome User-Agent reduction), or absent — anything that can't be confidently
                      classified is reported as "Unknown"/"Other" rather than guessed.
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium text-foreground">UTC time buckets</dt>
                    <dd className="text-muted-foreground">
                      Visitor trends are bucketed by calendar day in UTC, not your local timezone — a visit just
                      before or after midnight UTC may land in the day you'd expect, or the one next to it.
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium text-foreground">Do-Not-Track enforcement & opt-out/opt-in</dt>
                    <dd className="text-muted-foreground">
                      When "Respect Do-Not-Track" is on, the tracking snippet sends no beacon at all for a visitor
                      whose browser sends a Do-Not-Track signal — automatically, with no code change on your site.
                      Any page can also call <code>window.devlaunchAnalytics.optOut()</code> (e.g. after a
                      cookie-consent banner) to stop tracking that visitor from then on until{" "}
                      <code>optIn()</code> is called. There is no aggregate count of how many visits were
                      DNT/opt-out dropped — from this dashboard's point of view, a site where every visitor sends
                      Do-Not-Track looks identical to one that simply hasn't been visited yet.
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium text-foreground">Tracking beacon ingestion</dt>
                    <dd className="text-muted-foreground">
                      The snippet sends one pageview beacon on load (URL/path, referrer, utm_* params) and any
                      custom <code>track()</code> events to this project's public collect endpoint, authenticated by
                      the public tracking key and an Origin allowlist — never a secret credential, and it can only
                      ever send visitor data in.
                    </dd>
                  </div>
                </dl>
              </Collapsible>
            </div>
          </TabsContent>
        </Tabs>
      </div>
    </Layout>
  );
}

function NotActiveNotice({
  viewState,
  onGoToOverview,
}: {
  viewState: DashboardViewState;
  onGoToOverview: () => void;
}) {
  const description =
    viewState === "tracking_disabled"
      ? "Tracking is currently turned off for this project — turn it back on in Settings to start collecting this data."
      : viewState === "verified_no_data"
        ? "Your tracking is verified and ready — this section fills in as soon as real visits start arriving."
        : "This section fills in once your website's tracking is connected, installed, and verified.";
  return (
    <EmptyState
      title="No data yet"
      description={description}
      action={
        <Button variant="secondary" onClick={onGoToOverview}>
          Go to Overview
        </Button>
      }
    />
  );
}
