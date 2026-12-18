import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  Activity,
  Bot,
  CheckCircle2,
  ChevronRight,
  Circle,
  Globe,
  Mail,
  MessageCircle,
  Plug,
  Rocket,
  Search,
  Settings,
  Share2,
  SkipForward,
  Sparkles,
  Users,
} from "lucide-react";
import { Layout } from "../components/Layout";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CodeBlock,
  CopyField,
  DataTable,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Skeleton,
  SkeletonCards,
  StatCard,
  StatGrid,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
  Tooltip,
  type ColumnDef,
} from "../ui";
import { api, ApiError, API_BASE_URL } from "../api/client";
import type { AgentExecutionSummary, AgentInstance, AgentRunResult, AgentTemplate, ExecutionStatus, Lead, Project } from "../api/types";

const MARKET_RESEARCH_KEY = "market-research";

/** apps/api/src/routes/profile.ts GET response — only the fields this page
 * actually reads (business name/industry/website) are modeled here, not the
 * full project_profiles row. `industry` truthy is the exact same "has this
 * project already been onboarded" signal OnboardingWizardPage.tsx uses to
 * decide whether to show its Done screen instead of the wizard. */
interface ProjectProfile {
  industry: string | null;
  website_url: string | null;
  company_name: string | null;
}

/** apps/api/src/routes/growthAnalyzer.ts GET / (list) — only the fields used
 * here (status/domain for the KPI + checklist step) are modeled, mirroring
 * MarketIntelligencePage.tsx's own local GrowthAnalysis type. */
interface GrowthAnalysisRow {
  id: string;
  domain: string;
  status: "completed" | "partial" | "failed";
  created_at: string;
}

type TabId = "overview" | "website" | "ai" | "integrations" | "settings" | "activity";
const TAB_IDS: TabId[] = ["overview", "website", "ai", "integrations", "settings", "activity"];

function apiOrigin(): string {
  // API_BASE_URL looks like "http://localhost:4000/api/v1" — the embed
  // widget's data-api-base is everything up to (and not including) the
  // "/api/v1" suffix, since embed.js appends the full path itself.
  return API_BASE_URL.replace(/\/api\/v1\/?$/, "");
}

function executionStatusTone(status: ExecutionStatus): "neutral" | "info" | "success" | "warning" | "danger" {
  switch (status) {
    case "succeeded":
      return "success";
    case "failed":
      return "danger";
    case "running":
    case "queued":
      return "info";
    case "needs_approval":
      return "warning";
    default:
      return "neutral";
  }
}

function agentInstanceStatusTone(status: string): "neutral" | "info" | "success" | "warning" | "danger" {
  switch (status) {
    case "active":
      return "success";
    case "paused":
      return "warning";
    case "disabled":
      return "danger";
    default:
      return "neutral";
  }
}

function leadSourceLabel(source: string): string {
  switch (source) {
    case "public_widget":
      return "Website widget";
    case "manual":
    case "internal":
      return "Added manually";
    case "agent":
      return "AI agent";
    case "import":
      return "Imported";
    case "discovery":
      return "Lead discovery";
    case "website_tracker":
      return "Website visitor";
    default:
      return source;
  }
}

function leadSourceTone(source: string): "neutral" | "info" {
  return source === "public_widget" || source === "discovery" || source === "website_tracker" ? "info" : "neutral";
}

function timeAgo(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  const diffMs = Date.now() - date.getTime();
  const mins = Math.round(diffMs / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return date.toLocaleDateString();
}

/** localStorage, wrapped: a private-window/blocked-storage read/write never breaks the page. */
function readSkippedSteps(projectId: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(`devlaunch:checklist-skip:${projectId}`);
    return raw ? new Set(JSON.parse(raw)) : new Set();
  } catch {
    return new Set();
  }
}
function writeSkippedSteps(projectId: string, steps: Set<string>) {
  try {
    window.localStorage.setItem(`devlaunch:checklist-skip:${projectId}`, JSON.stringify([...steps]));
  } catch {
    // ignore — this is a per-viewer convenience only, never load-bearing state
  }
}

export function ProjectPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();

  const requestedTab = searchParams.get("tab");
  const tab: TabId = TAB_IDS.includes(requestedTab as TabId) ? (requestedTab as TabId) : "overview";
  function setTab(next: TabId) {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      if (next === "overview") params.delete("tab");
      else params.set("tab", next);
      return params;
    });
  }

  // Deep links from navConfig.ts (#agents-section / #leads-section /
  // #settings-section) still need to land somewhere sensible now that this
  // page is tabbed instead of one long scroll.
  useEffect(() => {
    if (location.hash === "#agents-section") setTab("ai");
    else if (location.hash === "#settings-section") setTab("settings");
    else if (location.hash === "#leads-section") setTab("overview");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.hash]);

  const [project, setProject] = useState<Project | null>(null);
  const [profile, setProfile] = useState<ProjectProfile | null | undefined>(undefined);
  const [agentInstances, setAgentInstances] = useState<AgentInstance[] | null>(null);
  const [leads, setLeads] = useState<Lead[] | null>(null);
  const [executions, setExecutions] = useState<AgentExecutionSummary[] | null>(null);
  const [analyses, setAnalyses] = useState<GrowthAnalysisRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [provisioning, setProvisioning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [runFormOpen, setRunFormOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [lastRun, setLastRun] = useState<AgentRunResult | null>(null);

  const [industry, setIndustry] = useState("");
  const [geography, setGeography] = useState("");
  const [segment, setSegment] = useState("");
  const [question, setQuestion] = useState("");

  const [showCode, setShowCode] = useState(false);

  // Widget settings form state (allowed origins + enable toggle) — mirrors
  // the real project fields, kept in sync whenever `project` reloads.
  const [originsDraft, setOriginsDraft] = useState<string[]>([]);
  const [newOrigin, setNewOrigin] = useState("");
  const [widgetEnabledDraft, setWidgetEnabledDraft] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);

  const [skippedSteps, setSkippedSteps] = useState<Set<string>>(new Set());
  const [checklistExpanded, setChecklistExpanded] = useState(false);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setLoading(true);
    setLoadError(null);
    try {
      const [projectRes, instancesRes, leadsRes, executionsRes, analysesRes, profileRes] = await Promise.all([
        api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
        api.get<{ agentInstances: AgentInstance[] }>(`/tenants/${tenantId}/projects/${projectId}/agent-instances`),
        api.get<{ leads: Lead[] }>(`/tenants/${tenantId}/projects/${projectId}/leads`),
        api.get<{ agentExecutions: AgentExecutionSummary[] }>(
          `/tenants/${tenantId}/projects/${projectId}/agent-executions`,
        ),
        api.get<{ analyses: GrowthAnalysisRow[] }>(`/tenants/${tenantId}/projects/${projectId}/growth-analyses`),
        api.get<{ profile: ProjectProfile | null }>(`/tenants/${tenantId}/projects/${projectId}/profile`),
      ]);
      setProject(projectRes.project);
      setAgentInstances(instancesRes.agentInstances);
      setLeads(leadsRes.leads);
      setExecutions(executionsRes.agentExecutions);
      setAnalyses(analysesRes.analyses);
      setProfile(profileRes.profile);
      setOriginsDraft(projectRes.project.allowed_origins ?? []);
      setWidgetEnabledDraft(Boolean(projectRes.project.public_widget_enabled));
      setSkippedSteps(readSkippedSteps(projectId));
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load this project.");
    } finally {
      setLoading(false);
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const defaultSnippet = useMemo(() => {
    if (!project?.public_api_key) return "";
    const base = apiOrigin();
    return `<form data-devlaunch-lead-form
      data-api-base="${base}"
      data-project-key="${project.public_api_key}"
      data-success-message="Thanks! We'll be in touch soon.">
  <label>Name <input type="text" name="name" required></label>
  <label>Email <input type="email" name="email" required></label>
  <label>Company <input type="text" name="company"></label>
  <label>Message <textarea name="message"></textarea></label>
  <button type="submit">Request a demo</button>
</form>
<script src="${base}/embed/embed.js" defer></script>`;
  }, [project?.public_api_key]);

  const marketResearchInstance = agentInstances?.find((a) => a.agent_key === MARKET_RESEARCH_KEY) ?? null;
  const latestAnalysis = analyses && analyses.length > 0 ? analyses[0] : null;
  const hasCompletedAnalysis = Boolean(analyses?.some((a) => a.status === "completed"));
  const widgetLeadCount = leads?.filter((l) => l.source === "public_widget").length ?? 0;
  const runningExecutions = executions?.filter((e) => e.status === "running" || e.status === "queued").length ?? 0;

  async function provisionMarketResearch() {
    if (!tenantId || !projectId) return;
    setRunError(null);
    setProvisioning(true);
    try {
      const templatesRes = await api.get<{ agentTemplates: AgentTemplate[] }>("/agent-templates");
      const template = templatesRes.agentTemplates.find((t) => t.key === MARKET_RESEARCH_KEY);
      if (!template) {
        throw new ApiError(404, "The market-research agent template isn't available yet.");
      }
      await api.post(`/tenants/${tenantId}/projects/${projectId}/agent-instances`, {
        templateId: template.id,
        name: "Market Research",
      });
      await load();
      setRunFormOpen(true);
    } catch (err) {
      setRunError(err instanceof ApiError ? err.message : "Could not set up the market-research agent.");
    } finally {
      setProvisioning(false);
    }
  }

  async function handleRun(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !projectId || !marketResearchInstance) return;
    setRunError(null);
    setRunning(true);
    try {
      const res = await api.post<AgentRunResult>(`/tenants/${tenantId}/projects/${projectId}/agent-runs`, {
        agentInstanceId: marketResearchInstance.id,
        input: { industry, geography, segment, question },
      });
      setLastRun(res);
      setRunFormOpen(false);
      await load();
    } catch (err) {
      setRunError(err instanceof ApiError ? err.message : "Could not start the market-research run.");
    } finally {
      setRunning(false);
    }
  }

  async function handleSaveSettings(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !projectId) return;
    setSettingsError(null);
    setSavingSettings(true);
    try {
      const res = await api.patch<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`, {
        allowedOrigins: originsDraft,
        publicWidgetEnabled: widgetEnabledDraft,
      });
      setProject((prev) => (prev ? { ...prev, ...res.project } : prev));
      toast.success("Website connection settings saved.");
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "Could not save widget settings.";
      setSettingsError(message);
      toast.error(message);
    } finally {
      setSavingSettings(false);
    }
  }

  function addOrigin() {
    const value = newOrigin.trim();
    if (!value) return;
    if (!originsDraft.includes(value)) setOriginsDraft((prev) => [...prev, value]);
    setNewOrigin("");
  }

  function removeOrigin(origin: string) {
    setOriginsDraft((prev) => prev.filter((o) => o !== origin));
  }

  function skipStep(key: string) {
    setSkippedSteps((prev) => {
      const next = new Set(prev).add(key);
      if (projectId) writeSkippedSteps(projectId, next);
      return next;
    });
  }

  const steps = useMemo(
    () => [
      {
        key: "created",
        label: "Project created",
        done: Boolean(project),
        skippable: false,
        description: "Your project exists and is ready to configure.",
        action: null as { label: string; onClick: () => void } | null,
      },
      {
        key: "profile",
        label: "Business profile completed",
        done: Boolean(profile?.industry),
        skippable: true,
        description: "Tell us about your business so AI agents and recommendations are relevant.",
        action: { label: "Complete business profile", onClick: () => navigate(`/tenants/${tenantId}/projects/${projectId}/onboarding`) },
      },
      {
        key: "website",
        label: "Website connected",
        done: Boolean(profile?.website_url),
        skippable: true,
        description: "Add your website so DevLaunch can analyze it and attribute leads to it.",
        action: { label: "Add your website", onClick: () => navigate(`/tenants/${tenantId}/projects/${projectId}/onboarding`) },
      },
      {
        key: "agents",
        label: "AI agents configured",
        done: Boolean(agentInstances && agentInstances.length > 0),
        skippable: true,
        description: "Set up an AI agent to start automating research or analysis.",
        action: { label: "Set up an AI agent", onClick: () => setTab("ai") },
      },
      {
        key: "lead",
        label: "First lead captured",
        done: Boolean(leads && leads.length > 0),
        skippable: true,
        description: "Connect your website widget and collect your first customer enquiry.",
        action: { label: "Connect your website", onClick: () => setTab("website") },
      },
      {
        key: "analysis",
        label: "First growth analysis completed",
        done: hasCompletedAnalysis,
        skippable: true,
        description: "Run a growth analysis to get AI recommendations for this project.",
        action: { label: "Open Market Intelligence", onClick: () => navigate(`/tenants/${tenantId}/projects/${projectId}/market-intelligence`) },
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [project, profile, agentInstances, leads, hasCompletedAnalysis, tenantId, projectId],
  );

  const resolvedCount = steps.filter((s) => s.done || skippedSteps.has(s.key)).length;
  const doneCount = steps.filter((s) => s.done).length;
  const allResolved = resolvedCount === steps.length;

  const base = `/tenants/${tenantId}/projects/${projectId}`;

  if (loadError && !project) {
    return (
      <Layout crumbs={[{ label: "Organizations", to: "/" }, { label: "Organization", to: `/tenants/${tenantId}` }, { label: "Project" }]}>
        <ErrorState title="Couldn't load this project" message={loadError} onRetry={load} />
      </Layout>
    );
  }

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: "Organization", to: `/tenants/${tenantId}` },
        { label: project?.name ?? "..." },
      ]}
      projectName={project?.name}
    >
      <div className="flex flex-col gap-5 font-sans">
        {/* A. Project header — compact, not a banner */}
        <Card className="p-5">
          {loading && !project ? (
            <Skeleton className="h-16 w-full" />
          ) : (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="m-0 font-heading text-title-lg font-semibold text-foreground">{project?.name}</h1>
                  <Badge tone={project?.status === "active" ? "success" : "neutral"}>{project?.status ?? "—"}</Badge>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-body-sm text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <Globe className="size-3.5" aria-hidden="true" />
                    {profile?.website_url ? (
                      <a href={profile.website_url} target="_blank" rel="noreferrer" className="text-primary-text hover:underline">
                        {profile.website_url.replace(/^https?:\/\//, "")}
                      </a>
                    ) : (
                      "No website connected yet"
                    )}
                  </span>
                  <span>
                    Last activity:{" "}
                    {timeAgo(
                      [executions?.[0]?.started_at, leads?.[0]?.created_at, project?.updated_at].filter(
                        (x): x is string => Boolean(x),
                      )[0] ?? null,
                    )}
                  </span>
                </div>
              </div>
              <Button variant="secondary" onClick={() => setTab("settings")}>
                <Settings aria-hidden="true" />
                Configure project
              </Button>
            </div>
          )}
        </Card>

        {loadError && project ? <ErrorState compact message={loadError} onRetry={load} /> : null}

        <Tabs value={tab} onValueChange={(v) => setTab(v as TabId)}>
          <TabsList>
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="website">Website &amp; Widget</TabsTrigger>
            <TabsTrigger value="ai">AI Automation</TabsTrigger>
            <TabsTrigger value="integrations">Integrations</TabsTrigger>
            <TabsTrigger value="settings">Project Settings</TabsTrigger>
            <TabsTrigger value="activity">Activity</TabsTrigger>
          </TabsList>

          {/* ---------------- Overview ---------------- */}
          <TabsContent value="overview">
            <div className="flex flex-col gap-5">
              {/* B. Performance overview */}
              {loading ? (
                <SkeletonCards count={4} />
              ) : (
                <StatGrid>
                  <StatCard
                    icon={<Users />}
                    label="Leads captured"
                    value={leads === null ? null : leads.length}
                    help="Customer enquiries collected through your website"
                    badge={
                      <button type="button" onClick={() => setTab("overview")} className="text-caption font-medium text-primary-text hover:underline">
                        View below
                      </button>
                    }
                  />
                  <StatCard
                    icon={<Bot />}
                    label="AI tasks completed"
                    value={executions === null ? null : executions.length}
                    help={runningExecutions > 0 ? `${runningExecutions} in progress` : "AI agent executions for this project"}
                    badge={
                      <button type="button" onClick={() => setTab("ai")} className="text-caption font-medium text-primary-text hover:underline">
                        View AI automation
                      </button>
                    }
                  />
                  <StatCard
                    icon={<Rocket />}
                    label="Website widget"
                    value={
                      project ? (
                        <Badge tone={project.public_widget_enabled ? "success" : "neutral"}>
                          {project.public_widget_enabled ? "Enabled" : "Not enabled"}
                        </Badge>
                      ) : null
                    }
                    help={widgetLeadCount > 0 ? `Receiving submissions (${widgetLeadCount})` : "Awaiting first submission"}
                    badge={
                      <button type="button" onClick={() => setTab("website")} className="text-caption font-medium text-primary-text hover:underline">
                        Connect your website
                      </button>
                    }
                  />
                  <StatCard
                    icon={<Search />}
                    label="Website analysis"
                    value={
                      latestAnalysis ? (
                        <Badge
                          tone={latestAnalysis.status === "completed" ? "success" : latestAnalysis.status === "partial" ? "warning" : "danger"}
                        >
                          {latestAnalysis.status === "completed" ? "Completed" : latestAnalysis.status === "partial" ? "Partial" : "Failed"}
                        </Badge>
                      ) : (
                        <Badge tone="neutral">Not analyzed</Badge>
                      )
                    }
                    help={latestAnalysis ? `Last run ${timeAgo(latestAnalysis.created_at)}` : "No growth analysis has been run yet"}
                    badge={
                      <Link to={`${base}/market-intelligence`} className="text-caption font-medium text-primary-text hover:underline">
                        Open Market Intelligence
                      </Link>
                    }
                  />
                </StatGrid>
              )}

              {/* C. Project setup checklist */}
              <Card>
                <CardHeader className="flex-row items-center justify-between gap-3">
                  <div>
                    <CardTitle>Project setup</CardTitle>
                    <CardDescription>
                      {allResolved ? "Setup is complete." : `${doneCount} of ${steps.length} steps done`}
                    </CardDescription>
                  </div>
                  {allResolved && !checklistExpanded ? (
                    <Button variant="ghost" size="sm" onClick={() => setChecklistExpanded(true)}>
                      Show steps
                    </Button>
                  ) : allResolved ? (
                    <Button variant="ghost" size="sm" onClick={() => setChecklistExpanded(false)}>
                      Collapse
                    </Button>
                  ) : null}
                </CardHeader>
                {allResolved && !checklistExpanded ? (
                  <CardContent className="flex items-center gap-2 text-body-sm text-success-fg">
                    <CheckCircle2 className="size-4" aria-hidden="true" />
                    All setup steps are done or skipped — this project is ready to go.
                  </CardContent>
                ) : (
                  <CardContent className="flex flex-col gap-3">
                    {steps.map((s) => {
                      const skipped = skippedSteps.has(s.key);
                      return (
                        <div key={s.key} className="flex flex-col gap-2 rounded-control border border-border px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
                          <div className="flex items-start gap-2.5">
                            {s.done ? (
                              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success-fg" aria-hidden="true" />
                            ) : (
                              <Circle className="mt-0.5 size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
                            )}
                            <div>
                              <p className="m-0 text-body-sm font-medium text-foreground">
                                {s.label}
                                {skipped && !s.done ? <span className="ml-2 text-caption font-normal text-muted-foreground">(skipped)</span> : null}
                              </p>
                              <p className="m-0 text-caption text-muted-foreground">{s.description}</p>
                            </div>
                          </div>
                          {!s.done ? (
                            <div className="flex shrink-0 items-center gap-2 pl-6 sm:pl-0">
                              {s.action ? (
                                <Button size="sm" variant="secondary" onClick={s.action.onClick}>
                                  {s.action.label}
                                </Button>
                              ) : null}
                              {s.skippable && !skipped ? (
                                <Tooltip content="Mark as not applicable — this won't be falsely shown as complete.">
                                  <Button size="sm" variant="ghost" onClick={() => skipStep(s.key)}>
                                    <SkipForward className="size-3.5" aria-hidden="true" />
                                    Skip
                                  </Button>
                                </Tooltip>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </CardContent>
                )}
              </Card>

              {/* F. Leads collected from your website */}
              <Card id="leads-section">
                <CardHeader>
                  <CardTitle>Leads collected from your website</CardTitle>
                  <CardDescription>
                    When visitors submit your website form or chatbot, their enquiries appear here.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <DataTable<Lead>
                    label="Leads"
                    data={leads ?? []}
                    loading={leads === null}
                    error={null}
                    columns={leadColumns}
                    getRowId={(l) => l.id}
                    searchPlaceholder="Search leads…"
                    empty={
                      <EmptyState
                        title="No leads yet"
                        description="Once your website form or chat widget is connected, enquiries submitted there will show up here."
                        action={
                          <Button size="sm" onClick={() => setTab("website")}>
                            Connect your website
                          </Button>
                        }
                      />
                    }
                  />
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          {/* ---------------- Website & Widget ---------------- */}
          <TabsContent value="website">
            <div className="flex flex-col gap-5">
              <Card>
                <CardHeader>
                  <CardTitle>Connect your website</CardTitle>
                  <CardDescription>
                    Add DevLaunch to your website to display lead capture forms or chat widgets and collect visitor
                    enquiries directly in your workspace.
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-5">
                  {!project?.public_api_key ? (
                    <EmptyState title="No public key yet" description="This project doesn't have a public widget key configured." />
                  ) : (
                    <>
                      <GuideStep n={1} title="Choose a widget type">
                        <p className="text-body-sm text-muted-foreground">
                          Today DevLaunch supports one widget type: a <strong>lead capture form</strong>. (A chat widget
                          isn't built yet — this page won't show one as an option it can't actually deliver.)
                        </p>
                      </GuideStep>

                      <GuideStep n={2} title="Choose an installation method">
                        <p className="text-body-sm text-muted-foreground">
                          Copy the code below and paste it into your site's HTML. There's no page-builder-specific
                          installer yet — any platform that lets you paste custom HTML will work.
                        </p>
                      </GuideStep>

                      <GuideStep n={3} title="Your website installation code">
                        {showCode ? (
                          <CodeBlock code={defaultSnippet} language="html" title="Paste this before </body>" />
                        ) : (
                          <Button variant="secondary" size="sm" onClick={() => setShowCode(true)}>
                            Show installation code
                          </Button>
                        )}
                      </GuideStep>

                      <GuideStep n={4} title="Where to paste it">
                        <p className="text-body-sm text-muted-foreground">
                          Paste this snippet into your site's HTML wherever you want the form to appear — for example,
                          a contact page, landing page, or footer. If your site uses a CMS, look for a "custom HTML" or
                          "embed code" block.
                        </p>
                      </GuideStep>

                      <GuideStep n={5} title="Installation status">
                        <div className="flex flex-wrap items-center gap-2">
                          {widgetLeadCount > 0 ? (
                            <Badge tone="success">Receiving submissions ({widgetLeadCount})</Badge>
                          ) : (
                            <Badge tone="neutral">Awaiting first submission</Badge>
                          )}
                        </div>
                        <p className="mt-1.5 text-caption text-muted-foreground">
                          This is based on whether any lead has actually been submitted through the widget — there's no
                          way to confirm the code is pasted onto your site before that happens, so this page never
                          claims installation succeeded just because the code was copied.
                        </p>
                      </GuideStep>
                    </>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Website form and chat settings</CardTitle>
                  <CardDescription>Control whether the widget accepts submissions and which websites may use it.</CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-5">
                  {project?.public_api_key ? <CopyField label="Project public key" value={project.public_api_key} /> : null}

                  {settingsError ? <ErrorState compact message={settingsError} /> : null}

                  <form className="flex flex-col gap-4" onSubmit={handleSaveSettings}>
                    <div className="flex items-center gap-3">
                      <Switch checked={widgetEnabledDraft} onCheckedChange={setWidgetEnabledDraft} id="widget-enabled" />
                      <label htmlFor="widget-enabled" className="text-body-sm font-medium text-foreground">
                        Accept submissions from this widget
                      </label>
                    </div>

                    <Field
                      label="Allowed websites (domains)"
                      help="Only submissions from these domains are accepted — this restriction stays in effect no matter what the pasted code says."
                    >
                      <div className="flex flex-col gap-2">
                        {originsDraft.length === 0 ? (
                          <p className="m-0 text-body-sm text-warning-fg">
                            No domains allow-listed yet — the widget will reject every submission until one is added.
                          </p>
                        ) : (
                          <ul className="flex flex-col gap-1.5">
                            {originsDraft.map((origin) => (
                              <li key={origin} className="flex items-center justify-between gap-2 rounded-control border border-border px-3 py-1.5">
                                <span className="text-body-sm">{origin}</span>
                                <Button type="button" variant="ghost" size="sm" onClick={() => removeOrigin(origin)} aria-label={`Remove ${origin}`}>
                                  Remove
                                </Button>
                              </li>
                            ))}
                          </ul>
                        )}
                        <div className="flex gap-2">
                          <Input
                            value={newOrigin}
                            onChange={(e) => setNewOrigin(e.target.value)}
                            placeholder="https://www.your-site.com"
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                addOrigin();
                              }
                            }}
                          />
                          <Button type="button" variant="secondary" onClick={addOrigin}>
                            Add
                          </Button>
                        </div>
                      </div>
                    </Field>

                    <div className="flex items-center gap-3">
                      <Button type="submit" loading={savingSettings}>
                        Save settings
                      </Button>
                      <Link to={`${base}/widget-settings`} className="text-body-sm font-medium text-primary-text hover:underline">
                        Advanced widget settings →
                      </Link>
                    </div>
                  </form>
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          {/* ---------------- AI Automation ---------------- */}
          <TabsContent value="ai">
            <div className="flex flex-col gap-5" id="agents-section">
              <Card>
                <CardHeader>
                  <CardTitle>AI automation</CardTitle>
                  <CardDescription>AI agents perform specific tasks such as market research and growth analysis for your project.</CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                  {runError ? <ErrorState compact message={runError} /> : null}

                  {agentInstances === null ? (
                    <Skeleton className="h-24 w-full" />
                  ) : agentInstances.length === 0 ? (
                    <EmptyState
                      title="No AI agents configured yet"
                      description="Set up the market-research agent to get a structured answer about your market, or explore what else AI agents can do."
                      action={
                        <>
                          <Button onClick={provisionMarketResearch} loading={provisioning}>
                            Set up market-research agent
                          </Button>
                          <Button variant="secondary" asChild>
                            <Link to={`${base}/agents`}>Explore AI agents</Link>
                          </Button>
                        </>
                      }
                    />
                  ) : (
                    <>
                      <ul className="flex flex-col gap-2">
                        {agentInstances.map((a) => (
                          <li key={a.id} className="flex items-center justify-between gap-3 rounded-control border border-border px-3.5 py-3">
                            <div>
                              <p className="m-0 text-body-sm font-medium text-foreground">{a.name}</p>
                              <p className="m-0 text-caption text-muted-foreground">
                                {a.agent_key} v{a.agent_version} · Last run: {timeAgo(a.last_run_at)}
                              </p>
                            </div>
                            <Badge tone={agentInstanceStatusTone(a.status)}>{a.status}</Badge>
                          </li>
                        ))}
                      </ul>

                      {!marketResearchInstance ? (
                        <Button onClick={provisionMarketResearch} loading={provisioning} className="self-start">
                          Set up market-research agent
                        </Button>
                      ) : !runFormOpen ? (
                        <Button onClick={() => setRunFormOpen(true)} className="self-start">
                          Run market-research
                        </Button>
                      ) : (
                        <form className="flex flex-col gap-3 rounded-control border border-border p-4" onSubmit={handleRun}>
                          <Field label="Industry" required>
                            <Input required value={industry} onChange={(e) => setIndustry(e.target.value)} placeholder="e.g. education" />
                          </Field>
                          <Field label="Geography" required>
                            <Input required value={geography} onChange={(e) => setGeography(e.target.value)} placeholder="e.g. United States" />
                          </Field>
                          <Field label="Segment" required>
                            <Input required value={segment} onChange={(e) => setSegment(e.target.value)} placeholder="e.g. career switchers" />
                          </Field>
                          <Field label="Question" required>
                            <Input
                              required
                              value={question}
                              onChange={(e) => setQuestion(e.target.value)}
                              placeholder="What should we know about this market?"
                            />
                          </Field>
                          <div className="flex gap-2">
                            <Button type="submit" loading={running}>
                              Start run
                            </Button>
                            <Button type="button" variant="ghost" onClick={() => setRunFormOpen(false)}>
                              Cancel
                            </Button>
                          </div>
                        </form>
                      )}

                      {lastRun ? (
                        <div className="flex items-center justify-between gap-3 rounded-control bg-info-bg px-3.5 py-3">
                          <p className="m-0 text-body-sm text-info-fg">
                            Run started — execution <code>{lastRun.executionId}</code> ({lastRun.status}).
                          </p>
                          <Button size="sm" variant="secondary" onClick={() => navigate(`${base}/executions/${lastRun.executionId}`)}>
                            View status
                          </Button>
                        </div>
                      ) : null}
                    </>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Execution history</CardTitle>
                  <CardDescription>Every AI task started for this project, with its real status.</CardDescription>
                </CardHeader>
                <CardContent>
                  <DataTable<AgentExecutionSummary>
                    label="Executions"
                    data={executions ?? []}
                    loading={executions === null}
                    columns={executionColumns}
                    getRowId={(e) => e.id}
                    onRowClick={(e) => navigate(`${base}/executions/${e.id}`)}
                    searchPlaceholder="Search executions…"
                    empty={<EmptyState title="No executions yet" description="Runs you start above will show up here with their real status." />}
                  />
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          {/* ---------------- Integrations ---------------- */}
          <TabsContent value="integrations">
            <Card>
              <CardHeader>
                <CardTitle>Integrations</CardTitle>
                <CardDescription>Connect other tools this project already supports. Each opens its own setup page.</CardDescription>
              </CardHeader>
              <CardContent className="grid gap-3 sm:grid-cols-2">
                <IntegrationLink to={`${base}/integrations`} icon={<Plug />} title="All integrations" description="Browse every connector available to this project." />
                <IntegrationLink to={`${base}/integrations/chatwoot`} icon={<MessageCircle />} title="Chatwoot" description="Live chat and support inbox." />
                <IntegrationLink to={`${base}/integrations/listmonk`} icon={<Mail />} title="Listmonk" description="Email newsletters." />
                <IntegrationLink to={`${base}/integrations/postiz`} icon={<Share2 />} title="Postiz" description="Social post scheduling." />
                <IntegrationLink to={`${base}/widget-settings`} icon={<Rocket />} title="Website widget (advanced)" description="Full widget configuration." />
                <IntegrationLink to={`${base}/agents`} icon={<Sparkles />} title="AI Agent Center" description="Browse every available AI agent." />
              </CardContent>
            </Card>
          </TabsContent>

          {/* ---------------- Project Settings ---------------- */}
          <TabsContent value="settings">
            <div className="flex flex-col gap-5" id="settings-section">
              <Card>
                <CardHeader>
                  <CardTitle>Project details</CardTitle>
                </CardHeader>
                <CardContent className="grid gap-3 sm:grid-cols-2">
                  <DetailRow label="Name" value={project?.name ?? "—"} />
                  <DetailRow label="Slug" value={project?.slug ?? "—"} />
                  <DetailRow label="Status" value={project?.status ?? "—"} />
                  <DetailRow label="Created" value={project ? new Date(project.created_at).toLocaleString() : "—"} />
                </CardContent>
              </Card>
              <Card>
                <CardHeader>
                  <CardTitle>More settings</CardTitle>
                  <CardDescription>These apply to the whole organization, not just this project.</CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-2">
                  <Link to={`/tenants/${tenantId}/branding`} className="text-body-sm font-medium text-primary-text hover:underline">
                    Branding &amp; Profile →
                  </Link>
                  <Link to={`/tenants/${tenantId}/usage`} className="text-body-sm font-medium text-primary-text hover:underline">
                    Usage →
                  </Link>
                  <Link to={`/tenants/${tenantId}/audit-log`} className="text-body-sm font-medium text-primary-text hover:underline">
                    Audit Log →
                  </Link>
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          {/* ---------------- Activity ---------------- */}
          <TabsContent value="activity">
            <Card>
              <CardHeader>
                <CardTitle>Recent activity</CardTitle>
                <CardDescription>The latest AI executions and leads for this project, newest first.</CardDescription>
              </CardHeader>
              <CardContent>
                {executions === null || leads === null ? (
                  <Skeleton className="h-40 w-full" />
                ) : (
                  <ActivityFeed executions={executions} leads={leads} />
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </Layout>
  );
}

function GuideStep({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border-strong bg-surface-muted text-caption font-semibold text-foreground">
        {n}
      </span>
      <div className="min-w-0 flex-1">
        <p className="m-0 mb-1.5 text-body-sm font-semibold text-foreground">{title}</p>
        {children}
      </div>
    </div>
  );
}

function IntegrationLink({ to, icon, title, description }: { to: string; icon: ReactNode; title: string; description: string }) {
  return (
    <Link
      to={to}
      className="focus-ring flex items-center gap-3 rounded-control border border-border px-3.5 py-3 text-foreground no-underline transition-colors hover:bg-surface-muted"
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-control bg-surface-muted text-subtle-foreground [&_svg]:size-4" aria-hidden="true">
        {icon}
      </span>
      <div className="min-w-0">
        <p className="m-0 text-body-sm font-medium">{title}</p>
        <p className="m-0 text-caption text-muted-foreground">{description}</p>
      </div>
      <ChevronRight className="ml-auto size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
    </Link>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">{label}</p>
      <p className="m-0 text-body-sm text-foreground">{value}</p>
    </div>
  );
}

function ActivityFeed({ executions, leads }: { executions: AgentExecutionSummary[]; leads: Lead[] }) {
  type Item = { id: string; at: string; node: ReactNode };
  const items: Item[] = [
    ...executions.map((e) => ({
      id: `exec-${e.id}`,
      at: e.started_at ?? e.created_at,
      node: (
        <>
          <Bot className="size-4 text-subtle-foreground" aria-hidden="true" />
          <span className="text-body-sm">
            AI agent <strong>{e.agent_instance_name}</strong> run <Badge tone={executionStatusTone(e.status)}>{e.status}</Badge>
          </span>
        </>
      ),
    })),
    ...leads.map((l) => ({
      id: `lead-${l.id}`,
      at: l.created_at,
      node: (
        <>
          <Users className="size-4 text-subtle-foreground" aria-hidden="true" />
          <span className="text-body-sm">
            New lead <strong>{l.name ?? l.email ?? "Anonymous"}</strong> via {leadSourceLabel(l.source)}
          </span>
        </>
      ),
    })),
  ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

  if (items.length === 0) {
    return <EmptyState icon={<Activity />} title="No activity yet" description="AI executions and leads will show up here as they happen." />;
  }

  return (
    <ul className="flex flex-col gap-3">
      {items.slice(0, 50).map((item) => (
        <li key={item.id} className="flex items-center gap-2.5">
          {item.node}
          <span className="ml-auto shrink-0 text-caption text-muted-foreground">{timeAgo(item.at)}</span>
        </li>
      ))}
    </ul>
  );
}

const leadColumns: ColumnDef<Lead, unknown>[] = [
  { accessorKey: "name", header: "Name", cell: ({ row }) => row.original.name ?? "—" },
  { accessorKey: "email", header: "Email", cell: ({ row }) => row.original.email ?? "—" },
  { accessorKey: "company", header: "Company", cell: ({ row }) => row.original.company ?? "—" },
  {
    accessorKey: "source",
    header: "Source",
    cell: ({ row }) => <Badge tone={leadSourceTone(row.original.source)}>{leadSourceLabel(row.original.source)}</Badge>,
  },
  {
    accessorKey: "created_at",
    header: "Captured",
    cell: ({ row }) => new Date(row.original.created_at).toLocaleString(),
  },
];

const executionColumns: ColumnDef<AgentExecutionSummary, unknown>[] = [
  { accessorKey: "agent_instance_name", header: "Agent" },
  {
    accessorKey: "status",
    header: "Status",
    cell: ({ row }) => <Badge tone={executionStatusTone(row.original.status)}>{row.original.status}</Badge>,
  },
  { accessorKey: "trigger", header: "Trigger" },
  {
    accessorKey: "started_at",
    header: "Started",
    cell: ({ row }) => (row.original.started_at ? new Date(row.original.started_at).toLocaleString() : "—"),
  },
];
