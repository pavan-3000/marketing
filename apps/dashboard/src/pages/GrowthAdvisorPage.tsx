import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import {
  Sparkles,
  TrendingUp,
  ListChecks,
  Clock3,
  CheckCircle2,
  AlertTriangle,
  History,
  ArrowRight,
  Search,
} from "lucide-react";
import { Layout } from "../components/Layout";
import { Button } from "../ui/Button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription, StatCard, StatGrid } from "../ui/Card";
import { Badge, type BadgeTone } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { Collapsible } from "../ui/Collapsible";
import { Input } from "../ui/Input";
import { api, ApiError } from "../api/client";
import type {
  GrowthAdvisorAction,
  GrowthAdvisorBusinessArea,
  GrowthAdvisorOverview,
  GrowthAdvisorPreparedApproval,
  GrowthAdvisorRecommendation,
  GrowthAdvisorRecommendationStatus,
  GrowthAdvisorRun,
  Project,
} from "../api/types";

// Real frontend for apps/api/src/routes/growthAdvisor.ts + lib/growthAdvisor.ts
// (mounted at /api/v1/tenants/:tenantId/projects/:projectId/growth-advisor).
// Every number/recommendation here comes from a real SQL rule run against
// this project's own data — never an LLM-narrated or invented fact. The one
// consequential action (auto-assign unassigned leads) only drafts a row in
// the existing `approvals` table; nothing is assigned until a human
// approves it in the Approvals queue.

const SEVERITY_LABEL: Record<string, string> = { high: "High", medium: "Medium", low: "Low" };
const SEVERITY_TONE: Record<string, BadgeTone> = { high: "danger", medium: "warning", low: "neutral" };
const STATUS_LABEL: Record<string, string> = {
  new: "New",
  acknowledged: "Acknowledged",
  dismissed: "Dismissed",
  actioned: "Actioned",
  in_progress: "In progress",
  completed: "Completed",
};
const STATUS_TONE: Record<string, BadgeTone> = {
  new: "brand",
  acknowledged: "info",
  dismissed: "outline",
  actioned: "success",
  in_progress: "warning",
  completed: "success",
};
const GROWTH_STAGE_LABEL: Record<string, string> = {
  business_setup: "Business Setup",
  market_intelligence: "Market Intelligence",
  visitor_analytics: "Visitor Analytics",
  icp: "ICP",
  lead_generation: "Lead Generation",
  marketing_engagement: "Marketing & Engagement",
  outreach: "Outreach",
  sales_conversion: "Sales Conversion",
  growth_optimization: "Growth Optimization",
};

const STATUS_FILTERS: { value: GrowthAdvisorRecommendationStatus | ""; label: string }[] = [
  { value: "", label: "All" },
  { value: "new", label: "New" },
  { value: "acknowledged", label: "Acknowledged" },
  { value: "in_progress", label: "In progress" },
  { value: "completed", label: "Completed" },
  { value: "dismissed", label: "Dismissed" },
];

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function GrowthAdvisorPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const P = `/tenants/${tenantId}/projects/${projectId}`;

  const [project, setProject] = useState<Project | null>(null);
  const [overview, setOverview] = useState<GrowthAdvisorOverview | null>(null);
  const [recommendations, setRecommendations] = useState<GrowthAdvisorRecommendation[] | null>(null);
  const [runs, setRuns] = useState<GrowthAdvisorRun[] | null>(null);

  const [statusFilter, setStatusFilter] = useState<GrowthAdvisorRecommendationStatus | "">("");
  const [severityFilter, setSeverityFilter] = useState<"" | "low" | "medium" | "high">("");
  const [areaFilter, setAreaFilter] = useState<string>("");
  const [search, setSearch] = useState("");

  const [loadError, setLoadError] = useState<string | null>(null);

  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [lastRunJustNow, setLastRunJustNow] = useState<GrowthAdvisorRun | null>(null);

  const [actingId, setActingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [preparedResult, setPreparedResult] = useState<{
    recommendationId: string;
    action: GrowthAdvisorAction;
    approval: GrowthAdvisorPreparedApproval;
  } | null>(null);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const params = new URLSearchParams();
      if (statusFilter) params.set("status", statusFilter);
      if (severityFilter) params.set("severity", severityFilter);
      if (areaFilter) params.set("area", areaFilter);
      if (search.trim()) params.set("q", search.trim());
      const query = params.toString() ? `?${params.toString()}` : "";

      const [projectRes, overviewRes, recsRes, runsRes] = await Promise.all([
        api.get<{ project: Project }>(`${P}`),
        api.get<GrowthAdvisorOverview>(`${P}/growth-advisor/overview`),
        api.get<{ recommendations: GrowthAdvisorRecommendation[] }>(`${P}/growth-advisor/recommendations${query}`),
        api.get<{ runs: GrowthAdvisorRun[] }>(`${P}/growth-advisor/runs`),
      ]);
      setProject(projectRes.project);
      setOverview(overviewRes);
      setRecommendations(recsRes.recommendations);
      setRuns(runsRes.runs);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load the growth advisor for this project.");
    }
  }, [tenantId, projectId, P, statusFilter, severityFilter, areaFilter, search]);

  useEffect(() => {
    load();
  }, [load]);

  const runAdvisor = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setRunning(true);
    setRunError(null);
    setLastRunJustNow(null);
    try {
      const res = await api.post<{ recommendations: GrowthAdvisorRecommendation[]; run: GrowthAdvisorRun }>(
        `${P}/growth-advisor/run`,
        {},
      );
      setLastRunJustNow(res.run);
      await load();
    } catch (err) {
      setRunError(err instanceof ApiError ? err.message : "Could not run the growth advisor.");
    } finally {
      setRunning(false);
    }
  }, [tenantId, projectId, P, load]);

  const acknowledge = useCallback(
    async (recommendationId: string) => {
      setActingId(recommendationId);
      setActionError(null);
      try {
        await api.post(`${P}/growth-advisor/recommendations/${recommendationId}/acknowledge`, {});
        await load();
      } catch (err) {
        setActionError(err instanceof ApiError ? err.message : "Could not acknowledge this recommendation.");
      } finally {
        setActingId(null);
      }
    },
    [P, load],
  );

  const dismiss = useCallback(
    async (recommendationId: string) => {
      setActingId(recommendationId);
      setActionError(null);
      try {
        await api.post(`${P}/growth-advisor/recommendations/${recommendationId}/dismiss`, {});
        await load();
      } catch (err) {
        setActionError(err instanceof ApiError ? err.message : "Could not dismiss this recommendation.");
      } finally {
        setActingId(null);
      }
    },
    [P, load],
  );

  const prepareAction = useCallback(
    async (recommendationId: string) => {
      setActingId(recommendationId);
      setActionError(null);
      setPreparedResult(null);
      try {
        const res = await api.post<{ action: GrowthAdvisorAction; approval: GrowthAdvisorPreparedApproval }>(
          `${P}/growth-advisor/recommendations/${recommendationId}/prepare-action`,
          {},
        );
        setPreparedResult({ recommendationId, action: res.action, approval: res.approval });
        await load();
      } catch (err) {
        setActionError(err instanceof ApiError ? err.message : "Could not prepare this action.");
      } finally {
        setActingId(null);
      }
    },
    [P, load],
  );

  const neverEvaluated = overview !== null && overview.lastRun === null;
  const hasAnyRecommendations = (recommendations?.length ?? 0) > 0;
  const hasAnyFilterActive = statusFilter || severityFilter || areaFilter || search.trim();
  const totalEverRecorded = overview?.totalRecommendations ?? 0;

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: "Organization", to: `/tenants/${tenantId}` },
        { label: project?.name ?? "...", to: `${P}` },
        { label: "Growth Advisor" },
      ]}
      projectName={project?.name}
    >
      <div data-ui className="flex flex-col gap-4 font-sans">
        {loadError ? (
          <ErrorState message={loadError} onRetry={load} compact />
        ) : (
          <>
            <Card>
              <CardContent className="flex flex-col gap-4 p-5">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div className="min-w-0 max-w-2xl">
                    <h1 className="m-0 font-heading text-title-lg font-semibold text-foreground">Growth Advisor</h1>
                    <p className="mt-1.5 mb-0 text-body text-muted-foreground">
                      Your business intelligence center. Discover what is working, identify what needs attention, and
                      get practical next steps based on your actual business data.
                    </p>
                    <p className="mt-2 mb-0 text-caption text-subtle-foreground">
                      Every recommendation comes from a real SQL rule run against this project's own data — never an
                      LLM guess or an invented number.
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-start gap-1.5 lg:items-end">
                    <Button onClick={runAdvisor} loading={running} disabled={running}>
                      <Sparkles aria-hidden="true" />
                      {running ? "Analyzing your business..." : "Analyze my business"}
                    </Button>
                    {overview?.lastRun ? (
                      <span className="text-caption text-muted-foreground">
                        Last evaluated {formatDate(overview.lastRun.finishedAt)}
                      </span>
                    ) : !running ? (
                      <span className="text-caption text-subtle-foreground">Not evaluated yet</span>
                    ) : null}
                  </div>
                </div>
                {running ? (
                  <div className="flex items-center gap-2 rounded-control bg-surface-sunken px-3.5 py-2.5 text-body-sm text-foreground">
                    <Sparkles className="size-4 animate-pulse text-primary" aria-hidden="true" />
                    Evaluating every rule against this project's real data (leads, campaigns, landing pages, deals, SEO
                    audits, competitor intelligence)...
                  </div>
                ) : null}
                {runError ? <ErrorState message={runError} compact /> : null}
                {lastRunJustNow ? (
                  <div className="flex flex-wrap items-center gap-2 rounded-control border border-success/30 bg-success-bg px-3.5 py-2.5 text-body-sm text-success-fg">
                    <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                    Evaluation complete: {lastRunJustNow.rulesEvaluated} rules evaluated,{" "}
                    {lastRunJustNow.rulesEvaluated - lastRunJustNow.failedRules.length} ran cleanly,{" "}
                    {lastRunJustNow.recommendationsOpen} open recommendation(s).
                    {lastRunJustNow.failedRules.length > 0 ? (
                      <span className="font-medium text-danger-fg">
                        {" "}
                        {lastRunJustNow.failedRules.length} rule(s) could not run this time — results below reflect only
                        the rules that succeeded.
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </CardContent>
            </Card>

            <StatGrid>
              <StatCard
                label="Total recommendations"
                value={overview ? overview.totalRecommendations : null}
                icon={<ListChecks />}
              />
              <StatCard
                label="High-priority"
                value={overview ? overview.highPriorityOpen : null}
                icon={<AlertTriangle />}
                help="Open, severity = high"
              />
              <StatCard label="In progress" value={overview ? overview.inProgress : null} icon={<Clock3 />} />
              <StatCard label="Completed" value={overview ? overview.completed : null} icon={<CheckCircle2 />} />
              <StatCard
                label="Rules evaluated (latest run)"
                value={overview?.lastRun ? overview.lastRun.rulesEvaluated : null}
                icon={<TrendingUp />}
                help={overview?.lastRun && overview.lastRun.rulesFailed > 0 ? `${overview.lastRun.rulesFailed} failed` : undefined}
              />
              <StatCard
                label="Last evaluation"
                value={overview?.lastRun ? formatDate(overview.lastRun.finishedAt) : null}
                icon={<Clock3 />}
              />
            </StatGrid>

            <Card>
              <CardHeader>
                <CardTitle>Business Health</CardTitle>
                <CardDescription>The real business areas this rule engine evaluates, and what it found in each.</CardDescription>
              </CardHeader>
              <CardContent className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {(overview?.businessAreas ?? []).map((a) => (
                  <BusinessAreaCard key={a.area} area={a} P={P} />
                ))}
                {!overview ? <p className="text-body-sm text-muted-foreground">Loading...</p> : null}
              </CardContent>
            </Card>

            {neverEvaluated ? (
              <Card>
                <CardContent className="p-5">
                  <EmptyState
                    icon={<Sparkles />}
                    title="This project hasn't been evaluated yet."
                    description={`Click "Analyze my business" above to run every real rule this engine supports against your actual project data — leads, campaigns, landing pages, deals, SEO audits, and competitor intelligence.`}
                    action={
                      <Button onClick={runAdvisor} loading={running}>
                        <Sparkles aria-hidden="true" />
                        Analyze my business
                      </Button>
                    }
                  />
                </CardContent>
              </Card>
            ) : (
              <Card>
                <CardContent className="flex flex-col gap-4 p-5">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex flex-wrap gap-1.5">
                      {STATUS_FILTERS.map((f) => (
                        <button
                          key={f.value}
                          type="button"
                          onClick={() => setStatusFilter(f.value)}
                          className={`rounded-full px-3 py-1 text-caption font-medium transition-colors ${
                            statusFilter === f.value
                              ? "bg-primary text-primary-foreground"
                              : "bg-surface-sunken text-muted-foreground hover:bg-surface-muted"
                          }`}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>
                    <select
                      value={severityFilter}
                      onChange={(e) => setSeverityFilter(e.target.value as "" | "low" | "medium" | "high")}
                      className="h-8 rounded-control border border-border-strong bg-surface px-2 text-caption"
                    >
                      <option value="">All priorities</option>
                      <option value="high">High</option>
                      <option value="medium">Medium</option>
                      <option value="low">Low</option>
                    </select>
                    <select
                      value={areaFilter}
                      onChange={(e) => setAreaFilter(e.target.value)}
                      className="h-8 rounded-control border border-border-strong bg-surface px-2 text-caption"
                    >
                      <option value="">All business areas</option>
                      {(overview?.businessAreas ?? []).map((a) => (
                        <option key={a.area} value={a.area}>
                          {a.label}
                        </option>
                      ))}
                    </select>
                    <div className="relative min-w-[180px] flex-1">
                      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" aria-hidden="true" />
                      <Input
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Search recommendations"
                        className="h-8 pl-7 text-caption"
                      />
                    </div>
                  </div>

                  {actionError ? <ErrorState message={actionError} compact /> : null}

                  {recommendations === null ? (
                    <p className="text-body-sm text-muted-foreground">Loading...</p>
                  ) : !hasAnyRecommendations ? hasAnyFilterActive ? (
                    <EmptyState title="No recommendations match this filter" description="Try a different status, priority, area, or search term." />
                  ) : totalEverRecorded === 0 ? (
                    <EmptyState
                      icon={<CheckCircle2 />}
                      title="Your growth evaluation is complete."
                      description={
                        <span className="flex flex-col gap-1">
                          <span>
                            {overview?.lastRun?.rulesEvaluated ?? 0} rules evaluated
                            {overview?.lastRun ? `, ${overview.businessAreas.filter((a) => a.evaluated).length} of ${overview.businessAreas.length} business areas successfully checked` : ""}
                            , 0 recommendations found. Last evaluation {overview?.lastRun ? formatDate(overview.lastRun.finishedAt) : ""}.
                          </span>
                          <span>No actionable issues were detected by the rules that ran against the available project data.</span>
                        </span>
                      }
                    />
                  ) : (
                    <EmptyState title="No open recommendations" description="Everything here has been dismissed or completed. Switch filters above to see them." />
                  ) : (
                    <div className="flex flex-col gap-3">
                      {recommendations.map((rec) => (
                        <RecommendationCard
                          key={rec.id}
                          rec={rec}
                          actingId={actingId}
                          onAcknowledge={acknowledge}
                          onDismiss={dismiss}
                          onPrepareAction={prepareAction}
                          preparedResult={preparedResult?.recommendationId === rec.id ? preparedResult : null}
                        />
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            )}

            {runs && runs.length > 0 ? (
              <Collapsible
                title="Evaluation history"
                description={`${runs.length} previous run(s)`}
                headerExtra={<History className="size-4 text-muted-foreground" aria-hidden="true" />}
              >
                <div className="flex flex-col gap-2">
                  {runs.map((r) => (
                    <div
                      key={r.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-control bg-surface-sunken px-3.5 py-2.5 text-body-sm"
                    >
                      <span className="text-foreground">{formatDate(r.finishedAt)}</span>
                      <span className="text-muted-foreground">
                        {r.rulesEvaluated} rules evaluated · {r.recommendationsOpen} open
                        {r.failedRules.length > 0 ? (
                          <span className="ml-1 font-medium text-danger-fg">· {r.failedRules.length} failed</span>
                        ) : null}
                      </span>
                    </div>
                  ))}
                </div>
              </Collapsible>
            ) : null}
          </>
        )}
      </div>
    </Layout>
  );
}

function BusinessAreaCard({ area, P }: { area: GrowthAdvisorBusinessArea; P: string }) {
  return (
    <a
      href={`${P}${area.link}`}
      className="focus-ring flex flex-col gap-1.5 rounded-control border border-border bg-surface-sunken p-3.5 no-underline hover:bg-surface-muted"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-body-sm font-medium text-foreground">{area.label}</span>
        <ArrowRight className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
      </div>
      {area.evaluated ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="neutral">{area.openRecommendationCount} open</Badge>
          {area.highestSeverity ? (
            <Badge tone={SEVERITY_TONE[area.highestSeverity]}>{SEVERITY_LABEL[area.highestSeverity]} priority</Badge>
          ) : (
            <Badge tone="success">Healthy</Badge>
          )}
        </div>
      ) : (
        <span className="text-caption text-subtle-foreground">Not evaluated yet</span>
      )}
    </a>
  );
}

function RecommendationCard({
  rec,
  actingId,
  onAcknowledge,
  onDismiss,
  onPrepareAction,
  preparedResult,
}: {
  rec: GrowthAdvisorRecommendation;
  actingId: string | null;
  onAcknowledge: (id: string) => void;
  onDismiss: (id: string) => void;
  onPrepareAction: (id: string) => void;
  preparedResult: { action: GrowthAdvisorAction; approval: GrowthAdvisorPreparedApproval } | null;
}) {
  const canAct = rec.status !== "dismissed" && rec.status !== "completed";
  const canPrepareAction =
    rec.rule_key === "too_many_unassigned_leads" && rec.status !== "actioned" && rec.status !== "in_progress";
  const acting = actingId === rec.id;

  return (
    <article className="flex flex-col gap-2.5 rounded-control border border-border bg-surface-sunken p-4">
      <header className="flex flex-wrap items-center gap-1.5">
        <strong className="font-heading text-body font-semibold text-foreground">{rec.title}</strong>
        <Badge tone={SEVERITY_TONE[rec.severity]}>{SEVERITY_LABEL[rec.severity]}</Badge>
        <Badge tone={STATUS_TONE[rec.status] ?? "neutral"}>{STATUS_LABEL[rec.status] ?? rec.status}</Badge>
        {rec.related_growth_stage ? (
          <Badge tone="outline">{GROWTH_STAGE_LABEL[rec.related_growth_stage] ?? rec.related_growth_stage}</Badge>
        ) : null}
        {rec.confidence !== null ? (
          <Badge tone="outline" title="A heuristic based on real sample size vs. this rule's own minimum threshold — not a statistical p-value.">
            {Math.round(rec.confidence * 100)}% confidence
          </Badge>
        ) : null}
      </header>

      <p className="m-0 text-body-sm text-foreground">{rec.description}</p>
      <p className="m-0 text-caption text-muted-foreground">
        Why it matters: this is detected directly from your project's real records, not a guess — see the evidence below.
      </p>

      {rec.expected_impact ? (
        <p className="m-0 text-caption text-muted-foreground">
          Expected impact (estimate, not measured): {rec.expected_impact.direction} {rec.expected_impact.metric} —{" "}
          {rec.expected_impact.estimate}
        </p>
      ) : null}

      <div className="flex flex-col gap-2 sm:flex-row">
        {rec.outcome ? (
          <Collapsible title="Verified outcome" className="flex-1">
            <pre className="m-0 overflow-auto text-caption whitespace-pre-wrap">{JSON.stringify(rec.outcome, null, 2)}</pre>
          </Collapsible>
        ) : null}
        <Collapsible title="Evidence" description="The real records this recommendation is based on" className="flex-1">
          <pre className="m-0 overflow-auto text-caption whitespace-pre-wrap">{JSON.stringify(rec.evidence, null, 2)}</pre>
        </Collapsible>
      </div>

      {canPrepareAction ? (
        <div className="rounded-control border border-warning/30 bg-warning-bg px-3 py-2 text-caption text-warning-fg">
          This recommendation has one approval-gated action available: round-robin auto-assigning these unassigned
          leads. Preparing it only drafts a request — a human must still approve it in the Approvals queue before any
          lead is actually assigned.
        </div>
      ) : null}

      {canAct ? (
        <div className="flex flex-wrap gap-1.5">
          {rec.status === "new" ? (
            <Button size="sm" variant="secondary" loading={acting} onClick={() => onAcknowledge(rec.id)}>
              Acknowledge
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" loading={acting} onClick={() => onDismiss(rec.id)}>
            Dismiss
          </Button>
          {canPrepareAction ? (
            <Button size="sm" loading={acting} onClick={() => onPrepareAction(rec.id)}>
              Prepare auto-assign action
            </Button>
          ) : null}
        </div>
      ) : null}

      {preparedResult ? (
        <div className="rounded-control border border-success/30 bg-success-bg px-3 py-2 text-caption text-success-fg">
          Prepared action for {preparedResult.action.payload.leadIds.length} lead(s) — now pending approval. Nothing
          is assigned until a human with approval rights reviews and approves it.
        </div>
      ) : null}
    </article>
  );
}

export default GrowthAdvisorPage;
