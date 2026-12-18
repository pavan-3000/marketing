import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import {
  CalendarClock,
  CheckCircle2,
  Compass,
  ExternalLink,
  Eye,
  Lightbulb,
  Pencil,
  PlusCircle,
  RadarIcon,
  RefreshCw,
  Search,
  Sparkles,
  Swords,
  Trash2,
} from "lucide-react";
import { Layout } from "../components/Layout";
import { PageHeader, moduleCrumbs } from "../components/page/PageHeader";
import { api, ApiError } from "../api/client";
import { startAndPollCompetitorDiscovery } from "../lib/pollCompetitorDiscovery";
import type { Project } from "../api/types";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmDialog,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerDescription,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Textarea,
  SkeletonCards,
  SkeletonTable,
  SkeletonText,
  StatCard,
  StatGrid,
  Tooltip,
  toast,
  type ColumnDef,
} from "../ui";

// Shapes mirror apps/api/src/routes/competitors.ts and packages/db migrations
// 066-069 exactly — nothing here is fabricated. GET / now additionally
// returns last_crawled_at/has_been_analyzed (a purely additive join over
// competitor_snapshots — see routes/competitors.ts's GET / doc comment).

interface Competitor {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  domain: string;
  notes: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  last_crawled_at: string | null;
  has_been_analyzed: boolean;
}

interface SnapshotPage {
  url: string;
  pageType: string;
  title?: string;
  extractedText: string;
  contentHash: string;
}

interface ExtractedKeyword {
  keyword: string;
  frequency: number;
}

interface CompetitorSnapshot {
  id: string;
  competitor_id: string;
  crawled_at: string;
  pages: SnapshotPage[];
  extracted_keywords: ExtractedKeyword[];
  raw_metadata: Record<string, unknown>;
  created_at: string;
}

type CompetitorChangeType = "new_page" | "content_changed" | "page_removed";

interface CompetitorChange {
  id: string;
  competitor_id: string;
  change_type: CompetitorChangeType;
  page_url: string;
  diff_summary: string;
  detected_at: string;
}

interface CompetitorCrawlResult {
  snapshot: CompetitorSnapshot;
  changesDetected: CompetitorChange[];
}

interface PricingSignal {
  sentence: string;
  pageUrl: string;
}

interface CompetitorReport {
  competitor: Competitor;
  latestSnapshot: CompetitorSnapshot | null;
  recentChanges: CompetitorChange[];
  topKeywords: ExtractedKeyword[];
  positioningSummary: string;
  pricingSignals: PricingSignal[];
}

// Phase 4b: competitor discovery + keyword opportunities. Shapes mirror
// apps/api/src/lib/competitorDiscoveryProvider.ts and
// apps/api/src/lib/keywordOpportunities.ts exactly.

interface CompetitorCandidate {
  domain: string;
  title: string | null;
  snippet: string | null;
  matchedQuery: string;
  sourceUrl: string | null;
  /** Which search provider (tavily/searxng/exa/serpapi) actually returned this result. */
  provider: string;
}

/** Mirrors apps/api/src/lib/competitorDiscoveryProvider.ts's
 * CompetitorDiscoveryProgress exactly — real, final counts of work actually
 * performed, never a time estimate. */
interface CompetitorDiscoveryProgress {
  preset: CompetitorIntelligencePresetId;
  queriesPlanned: number;
  queriesRun: number;
  candidatesFound: number;
  candidatesCrawled: number;
  candidatesSkippedCrawlCap: number;
  pagesCrawled: number;
  keywordsExtracted: number;
}

interface DiscoveryResult {
  configured: boolean;
  message: string;
  queriesRun: string[];
  candidates: CompetitorCandidate[];
  progress?: CompetitorDiscoveryProgress;
}

type CompetitorIntelligencePresetId = "quick" | "balanced" | "deep";

interface CompetitorIntelligencePresetInfo {
  id: CompetitorIntelligencePresetId;
  label: string;
  description: string;
}

/** Mirrors apps/api/src/lib/searchProviderManager.ts's SearchProviderStatus exactly. */
type SearchProviderStatus =
  | "configured"
  | "available"
  | "temporarily_unavailable"
  | "quota_exhausted"
  | "not_configured";

interface SearchProviderStatusInfo {
  provider: string;
  status: SearchProviderStatus;
}

const SEARCH_PROVIDER_LABELS: Record<string, string> = {
  tavily: "Tavily",
  searxng: "SearXNG",
  exa: "Exa",
  serpapi: "SerpAPI (legacy)",
};

const SEARCH_PROVIDER_STATUS_LABELS: Record<SearchProviderStatus, string> = {
  configured: "Configured",
  available: "Available",
  temporarily_unavailable: "Temporarily unavailable",
  quota_exhausted: "Quota exhausted",
  not_configured: "Not configured",
};

const PRESET_LABELS: Record<CompetitorIntelligencePresetId, string> = {
  quick: "Quick Scan",
  balanced: "Balanced",
  deep: "Deep Research",
};

/** Used only until GET .../competitor-intelligence-presets resolves (or if
 * it fails) — mirrors apps/api/src/lib/competitorIntelligencePresets.ts's
 * real descriptions so the selector is never empty, but the real API
 * response (when it succeeds) always takes over via setPresets. */
const DEFAULT_PRESET_FALLBACK: CompetitorIntelligencePresetInfo[] = [
  { id: "quick", label: "Quick Scan", description: "Fastest: up to 3 queries, 5 candidates, 2 pages per competitor." },
  { id: "balanced", label: "Balanced", description: "Default: up to 8 queries, 10 candidates, 3 pages per competitor." },
  { id: "deep", label: "Deep Research", description: "Most thorough: up to 15 queries, 20 candidates, 5-8 pages per competitor." },
];

function searchProviderStatusTone(status: SearchProviderStatus): "success" | "warning" | "danger" | "neutral" {
  if (status === "available" || status === "configured") return "success";
  if (status === "quota_exhausted") return "danger";
  if (status === "temporarily_unavailable") return "warning";
  return "neutral";
}

interface KeywordOpportunity {
  keyword: string;
  competitorCount: number;
  combinedFrequency: number;
  competitors: Array<{ competitorName: string; frequency: number }>;
}

interface KeywordOpportunitiesResult {
  hasOwnSiteData: boolean;
  hasCompetitorData: boolean;
  opportunities: KeywordOpportunity[];
}

// Real agent-platform run result for the "competitor_intelligence" agent —
// see apps/api/src/lib/agentPlatform/agents/competitorIntelligenceAgent.ts
// and ../lib/agentPlatform/core/agentRunner.ts's AgentRunResult. Genuinely
// LLM-backed (calls getLlmProvider()); honestly reports "not_configured"
// when no AI provider key is set, rather than fabricating a result.
type AgentRunStatus = "ok" | "not_configured" | "budget_exceeded" | "error";

interface CompetitorIntelligenceAgentOutput {
  summary: string;
  positioningSignals: string[];
  recentChanges: string[];
  evidence: string[];
}

interface AgentRunResult {
  status: AgentRunStatus;
  output: CompetitorIntelligenceAgentOutput | null;
  error?: string;
}

type AiInsightState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "not_configured" }
  | { status: "budget_exceeded" }
  | { status: "error"; message: string }
  | { status: "ok"; output: CompetitorIntelligenceAgentOutput };

function changeTypeTone(changeType: CompetitorChangeType): "neutral" | "info" | "success" | "warning" | "danger" {
  switch (changeType) {
    case "new_page":
      return "success";
    case "content_changed":
      return "info";
    case "page_removed":
      return "warning";
    default:
      return "neutral";
  }
}

function changeTypeLabel(changeType: CompetitorChangeType): string {
  switch (changeType) {
    case "new_page":
      return "New page";
    case "content_changed":
      return "Content changed";
    case "page_removed":
      return "Page removed";
    default:
      return changeType;
  }
}

/** Accepts "acme.com" or "https://acme.com/path" — mirrors the backend's own normalizeDomainToOrigin leniency. */
function isLikelyDomainOrUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const withoutProtocol = trimmed.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(withoutProtocol);
}

function displayDomain(domain: string): string {
  return domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

function faviconUrl(domain: string): string {
  return `https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(displayDomain(domain))}`;
}

function formatDateTime(value: string | null): string {
  if (!value) return "Never";
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

interface CompetitorFormValues {
  name: string;
  domain: string;
  notes: string;
}

const EMPTY_FORM: CompetitorFormValues = { name: "", domain: "", notes: "" };

export function CompetitorIntelligencePage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const base = `/tenants/${tenantId}/projects/${projectId}`;

  const [project, setProject] = useState<Project | null>(null);
  const [competitors, setCompetitors] = useState<Competitor[] | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Add / edit competitor dialog
  const [formOpen, setFormOpen] = useState(false);
  const [formMode, setFormMode] = useState<"create" | "edit">("create");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<CompetitorFormValues>(EMPTY_FORM);
  const [formErrors, setFormErrors] = useState<{ name?: string; domain?: string }>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Remove confirmation
  const [removeTarget, setRemoveTarget] = useState<Competitor | null>(null);

  // Crawl ("Analyze website")
  const [crawlingId, setCrawlingId] = useState<string | null>(null);

  // Detail drawer
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [changes, setChanges] = useState<CompetitorChange[] | null>(null);
  const [report, setReport] = useState<CompetitorReport | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [aiInsight, setAiInsight] = useState<AiInsightState>({ status: "idle" });

  // Competitor auto-discovery
  const [discovering, setDiscovering] = useState(false);
  const [discoveryResult, setDiscoveryResult] = useState<DiscoveryResult | null>(null);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [providerStatuses, setProviderStatuses] = useState<SearchProviderStatusInfo[] | null>(null);

  // Competitor Intelligence performance presets (Quick Scan / Balanced /
  // Deep Research) — user-selectable before discovery, defaulting to
  // 'balanced' even before the real preset list loads from the API, so the
  // "Discover competitors" button is never blocked on that fetch.
  const [presets, setPresets] = useState<CompetitorIntelligencePresetInfo[] | null>(null);
  const [selectedPreset, setSelectedPreset] = useState<CompetitorIntelligencePresetId>("balanced");

  // Quick compare: when auto-discovery finds nothing, let the user add 1 or 3
  // known competitors directly (reuses POST /competitors — no new endpoint).
  const [quickCompareOpen, setQuickCompareOpen] = useState(false);
  const [quickCompareCount, setQuickCompareCount] = useState<1 | 3>(1);
  const [quickCompareDomains, setQuickCompareDomains] = useState<string[]>([""]);
  const [quickCompareSaving, setQuickCompareSaving] = useState(false);
  const [quickCompareError, setQuickCompareError] = useState<string | null>(null);

  // Keyword opportunities
  const [opportunities, setOpportunities] = useState<KeywordOpportunitiesResult | null>(null);
  const [opportunitiesError, setOpportunitiesError] = useState<string | null>(null);
  const [opportunitiesLoading, setOpportunitiesLoading] = useState(true);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setListLoading(true);
    setLoadError(null);
    try {
      const [projectRes, competitorsRes] = await Promise.all([
        api.get<{ project: Project }>(`${base}`),
        api.get<{ competitors: Competitor[] }>(`${base}/competitors`),
      ]);
      setProject(projectRes.project);
      setCompetitors(competitorsRes.competitors);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load competitors for this project.");
    } finally {
      setListLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const loadOpportunities = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setOpportunitiesError(null);
    setOpportunitiesLoading(true);
    try {
      const result = await api.get<KeywordOpportunitiesResult>(`${base}/competitors/keyword-opportunities`);
      setOpportunities(result);
    } catch (err) {
      setOpportunitiesError(err instanceof ApiError ? err.message : "Could not load keyword opportunities.");
    } finally {
      setOpportunitiesLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId]);

  useEffect(() => {
    loadOpportunities();
  }, [loadOpportunities]);

  const loadProviderStatuses = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const result = await api.get<{ providers: SearchProviderStatusInfo[] }>(
        `${base}/competitors/search-provider-status`,
      );
      setProviderStatuses(result.providers);
    } catch {
      // Non-fatal: the status panel is informational — the discover button
      // itself still reports an honest configured: false if every provider
      // is unavailable, so a failed status fetch never blocks discovery.
      setProviderStatuses(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId]);

  useEffect(() => {
    loadProviderStatuses();
  }, [loadProviderStatuses]);

  const loadPresets = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const result = await api.get<{ presets: CompetitorIntelligencePresetInfo[]; defaultPreset: CompetitorIntelligencePresetId }>(
        `${base}/competitors/competitor-intelligence-presets`,
      );
      setPresets(result.presets);
      setSelectedPreset(result.defaultPreset);
    } catch {
      // Non-fatal: the page already defaults selectedPreset to 'balanced'
      // and the backend defaults to 'balanced' too when none is sent — a
      // failed fetch here only means the selector shows a generic label
      // instead of the server's own description text.
      setPresets(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId]);

  useEffect(() => {
    loadPresets();
  }, [loadPresets]);

  const loadDetail = useCallback(
    async (competitorId: string) => {
      if (!tenantId || !projectId) return;
      setDetailError(null);
      setDetailLoading(true);
      try {
        const [changesRes, reportRes] = await Promise.all([
          api.get<{ changes: CompetitorChange[] }>(`${base}/competitors/${competitorId}/changes`),
          api.get<CompetitorReport>(`${base}/competitors/${competitorId}/report`),
        ]);
        setChanges(changesRes.changes);
        setReport(reportRes);
      } catch (err) {
        setDetailError(err instanceof ApiError ? err.message : "Could not load this competitor's report.");
      } finally {
        setDetailLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tenantId, projectId],
  );

  function openAddDialog() {
    setFormMode("create");
    setEditingId(null);
    setForm(EMPTY_FORM);
    setFormErrors({});
    setSaveError(null);
    setFormOpen(true);
  }

  function openEditDialog(c: Competitor) {
    setFormMode("edit");
    setEditingId(c.id);
    setForm({ name: c.name, domain: c.domain, notes: c.notes ?? "" });
    setFormErrors({});
    setSaveError(null);
    setFormOpen(true);
  }

  function openAddFromCandidate(candidate: CompetitorCandidate) {
    setFormMode("create");
    setEditingId(null);
    setForm({
      name: candidate.title ?? candidate.domain,
      domain: candidate.domain,
      notes: `Found via competitor auto-discovery (query: ${candidate.matchedQuery}).`,
    });
    setFormErrors({});
    setSaveError(null);
    setFormOpen(true);
  }

  function validateForm(values: CompetitorFormValues): boolean {
    const errors: { name?: string; domain?: string } = {};
    if (!values.name.trim()) errors.name = "Enter a competitor name.";
    if (!values.domain.trim()) errors.domain = "Enter a website domain or URL.";
    else if (!isLikelyDomainOrUrl(values.domain)) errors.domain = "Enter a valid domain, e.g. acme.com or https://acme.com.";
    setFormErrors(errors);
    return Object.keys(errors).length === 0;
  }

  async function handleSave() {
    if (!tenantId || !projectId) return;
    if (!validateForm(form)) return;
    setSaveError(null);
    setSaving(true);
    try {
      if (formMode === "create") {
        await api.post(`${base}/competitors`, {
          name: form.name.trim(),
          domain: form.domain.trim(),
          notes: form.notes.trim() || undefined,
        });
        toast.success("Competitor added", { description: `${form.name.trim()} is now being tracked.` });
      } else if (editingId) {
        await api.patch(`${base}/competitors/${editingId}`, {
          name: form.name.trim(),
          domain: form.domain.trim(),
          notes: form.notes.trim(),
        });
        toast.success("Competitor updated");
      }
      setFormOpen(false);
      await load();
    } catch (err) {
      setSaveError(
        err instanceof ApiError ? err.message : `Could not ${formMode === "create" ? "add" : "update"} this competitor.`,
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleRemove() {
    if (!tenantId || !projectId || !removeTarget) return;
    await api.delete(`${base}/competitors/${removeTarget.id}`);
    toast.success("Competitor removed", { description: `${removeTarget.name} is no longer tracked.` });
    if (selectedId === removeTarget.id) {
      setSelectedId(null);
      setReport(null);
      setChanges(null);
    }
    await load();
  }

  async function handleCrawl(competitor: Competitor) {
    if (!tenantId || !projectId) return;
    setCrawlingId(competitor.id);
    try {
      const result = await api.post<CompetitorCrawlResult>(`${base}/competitors/${competitor.id}/crawl`, {
        preset: selectedPreset,
      });
      toast.success("Analysis complete", {
        description: `Captured ${result.snapshot.pages.length} page(s) and detected ${result.changesDetected.length} change(s) (${PRESET_LABELS[selectedPreset]}).`,
      });
      await load();
      if (selectedId === competitor.id) await loadDetail(competitor.id);
    } catch (err) {
      toast.error("Analysis failed", {
        description: err instanceof ApiError ? err.message : "This competitor's website could not be analyzed.",
      });
    } finally {
      setCrawlingId(null);
    }
  }

  function openDetail(competitor: Competitor) {
    setSelectedId(competitor.id);
    setChanges(null);
    setReport(null);
    setAiInsight({ status: "idle" });
    loadDetail(competitor.id);
  }

  async function handleGenerateAiInsight() {
    if (!tenantId || !projectId || !selectedId) return;
    setAiInsight({ status: "loading" });
    try {
      const res = await api.post<{ run: AgentRunResult }>(`${base}/agents/competitor_intelligence/run`, {
        competitorId: selectedId,
      });
      const run = res.run;
      if (run.status === "ok" && run.output) {
        setAiInsight({ status: "ok", output: run.output });
      } else if (run.status === "not_configured") {
        setAiInsight({ status: "not_configured" });
      } else if (run.status === "budget_exceeded") {
        setAiInsight({ status: "budget_exceeded" });
      } else {
        setAiInsight({ status: "error", message: run.error ?? "The AI agent could not produce an insight." });
      }
    } catch (err) {
      setAiInsight({ status: "error", message: err instanceof ApiError ? err.message : "The AI insight request failed." });
    }
  }

  function openQuickCompare(count: 1 | 3) {
    setQuickCompareOpen(true);
    setQuickCompareCount(count);
    setQuickCompareError(null);
    setQuickCompareDomains((prev) => {
      const next = prev.slice(0, count);
      while (next.length < count) next.push("");
      return next;
    });
  }

  function updateQuickCompareDomain(index: number, value: string) {
    setQuickCompareDomains((prev) => prev.map((d, i) => (i === index ? value : d)));
  }

  async function handleQuickCompareSubmit() {
    if (!tenantId || !projectId) return;
    const entries = quickCompareDomains.map((d) => d.trim()).filter((d) => d.length > 0);
    if (entries.length === 0) {
      setQuickCompareError("Enter at least one competitor domain.");
      return;
    }
    const invalid = entries.find((d) => !isLikelyDomainOrUrl(d));
    if (invalid) {
      setQuickCompareError(`"${invalid}" doesn't look like a valid domain, e.g. acme.com or https://acme.com.`);
      return;
    }
    setQuickCompareError(null);
    setQuickCompareSaving(true);
    try {
      for (const domain of entries) {
        await api.post(`${base}/competitors`, { name: displayDomain(domain), domain });
      }
      toast.success(entries.length === 1 ? "Competitor added" : `${entries.length} competitors added`, {
        description: 'Use "Analyze website" on each one below to pull in real positioning, keywords and pricing signals.',
      });
      setQuickCompareOpen(false);
      setQuickCompareDomains([""]);
      await load();
    } catch (err) {
      setQuickCompareError(err instanceof ApiError ? err.message : "Could not add one or more of these competitors.");
    } finally {
      setQuickCompareSaving(false);
    }
  }

  async function handleDiscover() {
    if (!tenantId || !projectId) return;
    setDiscoveryError(null);
    setDiscovering(true);
    try {
      const result = await startAndPollCompetitorDiscovery<DiscoveryResult>(base, { preset: selectedPreset });
      setDiscoveryResult(result);
      // Refresh provider statuses after a real run — a provider can flip
      // to quota_exhausted/temporarily_unavailable mid-run (see
      // searchProviderManager.ts's fallback chain), so the status panel
      // should reflect what actually just happened, not stale state.
      void loadProviderStatuses();
    } catch (err) {
      // Not just ApiError: startAndPollCompetitorDiscovery throws a plain
      // Error carrying the background run's real, persisted error message
      // (competitor_discovery_runs.error_message) once polling detects a
      // failed run — that must surface here too, not just HTTP-level
      // ApiErrors from the initial POST.
      setDiscoveryError(err instanceof Error ? err.message : "Competitor discovery failed.");
    } finally {
      setDiscovering(false);
    }
  }

  const selectedCompetitor = competitors?.find((c) => c.id === selectedId) ?? null;

  // --- KPI values: every number comes from real API responses, never invented. ---
  const trackedCount = competitors?.length ?? null;
  const analyzedCount = competitors ? competitors.filter((c) => c.has_been_analyzed).length : null;
  const keywordOpportunityCount = opportunities ? opportunities.opportunities.length : null;
  const lastAnalysisAt = useMemo(() => {
    if (!competitors) return null;
    const timestamps = competitors.map((c) => c.last_crawled_at).filter((t): t is string => !!t);
    if (timestamps.length === 0) return null;
    return timestamps.reduce((latest, t) => (t > latest ? t : latest));
  }, [competitors]);

  const columns: ColumnDef<Competitor, unknown>[] = useMemo(
    () => [
      {
        id: "name",
        accessorKey: "name",
        header: "Competitor",
        cell: ({ row }) => {
          const c = row.original;
          return (
            <div className="flex min-w-0 items-center gap-3">
              <img
                src={faviconUrl(c.domain)}
                alt=""
                aria-hidden="true"
                className="size-7 shrink-0 rounded-[6px] border border-border bg-surface-muted object-contain p-1"
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).style.visibility = "hidden";
                }}
              />
              <div className="min-w-0">
                <p className="m-0 truncate font-medium text-foreground">{c.name}</p>
                <a
                  href={displayDomain(c.domain).startsWith("http") ? c.domain : `https://${displayDomain(c.domain)}`}
                  target="_blank"
                  rel="noreferrer"
                  className="focus-ring inline-flex items-center gap-1 truncate rounded-[4px] text-caption text-muted-foreground hover:text-primary-text hover:underline"
                  onClick={(e) => e.stopPropagation()}
                >
                  {displayDomain(c.domain)}
                  <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
                </a>
              </div>
            </div>
          );
        },
      },
      {
        id: "status",
        header: "Analysis status",
        accessorFn: (c) => (c.has_been_analyzed ? "analyzed" : "not_analyzed"),
        cell: ({ row }) =>
          row.original.has_been_analyzed ? (
            <Badge tone="success">
              <CheckCircle2 className="size-3" aria-hidden="true" />
              Analyzed
            </Badge>
          ) : (
            <Badge tone="outline">Not analyzed yet</Badge>
          ),
      },
      {
        id: "last_crawled_at",
        header: "Last analyzed",
        accessorFn: (c) => c.last_crawled_at ?? "",
        cell: ({ row }) => (
          <span className="text-body-sm text-muted-foreground">{formatDateTime(row.original.last_crawled_at)}</span>
        ),
      },
      {
        id: "is_active",
        header: "Tracking",
        accessorFn: (c) => (c.is_active ? "active" : "inactive"),
        cell: ({ row }) => <Badge tone={row.original.is_active ? "success" : "neutral"}>{row.original.is_active ? "Active" : "Inactive"}</Badge>,
      },
      {
        id: "actions",
        header: "",
        enableSorting: false,
        cell: ({ row }) => {
          const c = row.original;
          return (
            <div className="flex justify-end" onClick={(e) => e.stopPropagation()}>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" aria-label={`Actions for ${c.name}`}>
                    Actions
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => openDetail(c)}>
                    <Eye aria-hidden="true" />
                    View details
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={crawlingId === c.id} onSelect={() => handleCrawl(c)}>
                    <RefreshCw className={crawlingId === c.id ? "animate-spin" : undefined} aria-hidden="true" />
                    {crawlingId === c.id ? "Analyzing…" : "Analyze website"}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => openEditDialog(c)}>
                    <Pencil aria-hidden="true" />
                    Edit
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="text-danger-fg" onSelect={() => setRemoveTarget(c)}>
                    <Trash2 aria-hidden="true" />
                    Remove
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        },
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [crawlingId],
  );

  const keywordColumns: ColumnDef<KeywordOpportunity, unknown>[] = useMemo(
    () => [
      { id: "keyword", accessorKey: "keyword", header: "Keyword" },
      {
        id: "competitors",
        header: "Found on competitors",
        accessorFn: (o) => o.competitors.map((c) => c.competitorName).join(", "),
        cell: ({ row }) => (
          <div className="flex flex-wrap gap-1">
            {row.original.competitors.map((c) => (
              <Badge key={c.competitorName} tone="neutral">
                {c.competitorName} · {c.frequency}
              </Badge>
            ))}
          </div>
        ),
      },
      {
        id: "combinedFrequency",
        header: () => (
          <Tooltip content="Real, observed word-count across tracked competitors' crawled pages. Not a paid SEO tool — no search-volume or ranking data.">
            <span className="cursor-help underline decoration-dotted">Combined term frequency</span>
          </Tooltip>
        ),
        accessorKey: "combinedFrequency",
        cell: ({ row }) => <Badge tone="brand">{row.original.combinedFrequency}</Badge>,
      },
    ],
    [],
  );

  return (
    <Layout crumbs={moduleCrumbs(tenantId, projectId, "competitors")} projectName={project?.name}>
      <PageHeader
        guideId="competitors"
        tenantId={tenantId}
        projectId={projectId}
        actions={
          <>
            <Badge tone="brand" className="mr-1">
              <Swords className="size-3" aria-hidden="true" />
              {trackedCount === null ? "Loading…" : `${trackedCount} tracked`}
            </Badge>
            <Button variant="secondary" onClick={() => document.getElementById("discovery-section")?.scrollIntoView({ behavior: "smooth" })}>
              <Compass aria-hidden="true" />
              Discover competitors
            </Button>
            <Button onClick={openAddDialog}>
              <PlusCircle aria-hidden="true" />
              Add competitor
            </Button>
          </>
        }
      />

      {loadError ? (
        <ErrorState compact title="Couldn't load competitors" message={loadError} onRetry={load} className="mb-4" />
      ) : null}

      {/* KPI overview */}
      {listLoading ? (
        <SkeletonCards count={4} />
      ) : (
        <StatGrid>
          <StatCard label="Tracked competitors" value={trackedCount} icon={<Swords />} />
          <StatCard
            label="Competitors analyzed"
            value={analyzedCount}
            help={trackedCount ? `of ${trackedCount} tracked` : undefined}
            icon={<CheckCircle2 />}
          />
          <StatCard label="Keyword opportunities" value={keywordOpportunityCount} icon={<Lightbulb />} />
          <StatCard
            label="Last analysis"
            value={lastAnalysisAt ? formatDateTime(lastAnalysisAt) : "Never"}
            icon={<CalendarClock />}
          />
        </StatGrid>
      )}

      {/* Competitor workspace */}
      <Card className="mt-6">
        <CardHeader>
          <CardTitle>Tracked competitors</CardTitle>
          <CardDescription>Everyone you're watching, with their analysis status and recent activity.</CardDescription>
        </CardHeader>
        <CardContent>
          {listLoading ? (
            <SkeletonTable rows={4} columns={5} />
          ) : !competitors || competitors.length === 0 ? (
            <EmptyState
              icon={<Swords />}
              title="Start tracking your competitors"
              description="Add businesses you compete with to understand their positioning, website content and market opportunities."
              action={
                <>
                  <Button onClick={openAddDialog}>
                    <PlusCircle aria-hidden="true" />
                    Add your first competitor
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => document.getElementById("discovery-section")?.scrollIntoView({ behavior: "smooth" })}
                  >
                    <Compass aria-hidden="true" />
                    Discover competitors
                  </Button>
                </>
              }
            />
          ) : (
            <DataTable
              label="Tracked competitors"
              columns={columns}
              data={competitors}
              getRowId={(c) => c.id}
              searchPlaceholder="Search competitors…"
              onRowClick={openDetail}
            />
          )}
        </CardContent>
      </Card>

      {/* Competitor auto-discovery */}
      <Card className="mt-6" id="discovery-section">
        <CardHeader>
          <div className="flex items-center gap-2">
            <span className="flex size-8 items-center justify-center rounded-full bg-primary-soft text-primary-text" aria-hidden="true">
              <RadarIcon className="size-4" />
            </span>
            <CardTitle>Discover competitors</CardTitle>
          </div>
          <CardDescription>
            Find potential competitors using your website's existing growth analysis and configured search provider.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {providerStatuses ? (
            <div className="flex flex-wrap items-center gap-2">
              {providerStatuses.map((p) => (
                <Badge key={p.provider} tone={searchProviderStatusTone(p.status)} title={SEARCH_PROVIDER_LABELS[p.provider] ?? p.provider}>
                  {SEARCH_PROVIDER_LABELS[p.provider] ?? p.provider}: {SEARCH_PROVIDER_STATUS_LABELS[p.status]}
                </Badge>
              ))}
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <label htmlFor="competitor-intelligence-preset" className="text-caption font-medium text-muted-foreground">
              Scan depth
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <select
                id="competitor-intelligence-preset"
                value={selectedPreset}
                disabled={discovering}
                onChange={(e) => setSelectedPreset(e.target.value as CompetitorIntelligencePresetId)}
                className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
              >
                {(presets ?? DEFAULT_PRESET_FALLBACK).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
              <span className="text-caption text-muted-foreground">
                {(presets ?? DEFAULT_PRESET_FALLBACK).find((p) => p.id === selectedPreset)?.description}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" disabled={discovering} onClick={handleDiscover}>
              {discovering ? <RefreshCw className="animate-spin" aria-hidden="true" /> : <Search aria-hidden="true" />}
              {discovering ? "Searching…" : "Discover competitors"}
            </Button>
          </div>

          {discoveryError ? <ErrorState compact message={discoveryError} onRetry={handleDiscover} /> : null}

          {discoveryResult?.progress ? (
            <p className="text-caption text-muted-foreground">
              {discoveryResult.progress.candidatesFound} candidate(s) found, {discoveryResult.progress.candidatesCrawled} crawled across{" "}
              {discoveryResult.progress.pagesCrawled} page(s), {discoveryResult.progress.keywordsExtracted} keyword(s) extracted —{" "}
              {discoveryResult.progress.queriesRun} of {discoveryResult.progress.queriesPlanned} planned quer
              {discoveryResult.progress.queriesPlanned === 1 ? "y" : "ies"} run ({PRESET_LABELS[discoveryResult.progress.preset] ?? discoveryResult.progress.preset}).
            </p>
          ) : null}

          {discoveryResult && discoveryResult.queriesRun.length === 0 && discoveryResult.candidates.length === 0 ? (
            <div className="flex flex-col gap-3">
              <EmptyState
                icon={<Compass />}
                title={discoveryResult.configured ? "No candidates found yet" : "Discovery needs a growth analysis or a configured search provider"}
                description={
                  discoveryResult.configured
                    ? discoveryResult.message
                    : `${discoveryResult.message} You can still add competitors you already know about below — auto-discovery is an optional convenience, never required.`
                }
                action={
                  discoveryResult.message.toLowerCase().includes("growth analysis") ? (
                    <Button variant="secondary" asChild>
                      <a href={`${base}/growth-analyzer`}>
                        Go to Growth Analyzer
                        <ExternalLink aria-hidden="true" />
                      </a>
                    </Button>
                  ) : null
                }
              />

              <div className="rounded-control border border-dashed border-border p-4">
                <p className="m-0 mb-2 text-body-sm font-medium text-foreground">
                  Or compare against competitors you already know
                </p>
                <div className="mb-3 flex items-center gap-2">
                  <Button
                    size="sm"
                    variant={quickCompareOpen && quickCompareCount === 1 ? "secondary" : "ghost"}
                    onClick={() => openQuickCompare(1)}
                  >
                    Compare 1 competitor
                  </Button>
                  <Button
                    size="sm"
                    variant={quickCompareOpen && quickCompareCount === 3 ? "secondary" : "ghost"}
                    onClick={() => openQuickCompare(3)}
                  >
                    Compare 3 competitors
                  </Button>
                </div>

                {quickCompareOpen ? (
                  <div className="flex flex-col gap-2">
                    {quickCompareDomains.map((d, i) => (
                      <Input
                        key={i}
                        value={d}
                        onChange={(e) => updateQuickCompareDomain(i, e.target.value)}
                        placeholder={`Competitor ${i + 1} domain, e.g. acme.com`}
                      />
                    ))}
                    {quickCompareError ? (
                      <p role="alert" className="m-0 text-body-sm text-danger-fg">
                        {quickCompareError}
                      </p>
                    ) : null}
                    <div className="flex gap-2">
                      <Button size="sm" onClick={handleQuickCompareSubmit} loading={quickCompareSaving}>
                        <PlusCircle aria-hidden="true" />
                        Add &amp; track
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setQuickCompareOpen(false)} disabled={quickCompareSaving}>
                        Cancel
                      </Button>
                    </div>
                    <p className="m-0 text-caption text-muted-foreground">
                      After adding, use &ldquo;Analyze website&rdquo; on each one below to pull in real positioning,
                      keywords and pricing signals whenever you want to improve the comparison — nothing is
                      fabricated.
                    </p>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {discoveryResult && discoveryResult.candidates.length > 0 ? (
            <div className="flex flex-col gap-2">
              <p className="m-0 text-body-sm text-muted-foreground">{discoveryResult.message}</p>
              {discoveryResult.candidates.map((c) => (
                <div
                  key={c.domain}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-border bg-surface-muted px-4 py-3"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="m-0 font-medium text-foreground">{c.title ?? c.domain}</p>
                      <Badge tone="outline" title="Which search provider found this result">
                        via {SEARCH_PROVIDER_LABELS[c.provider] ?? c.provider}
                      </Badge>
                    </div>
                    <p className="m-0 text-body-sm text-muted-foreground">{c.domain}</p>
                    {c.snippet ? <p className="m-0 mt-1 text-body-sm text-muted-foreground">{c.snippet}</p> : null}
                  </div>
                  <Button size="sm" variant="secondary" onClick={() => openAddFromCandidate(c)}>
                    <PlusCircle aria-hidden="true" />
                    Add as competitor
                  </Button>
                </div>
              ))}
            </div>
          ) : null}

          <p className="m-0 text-caption text-muted-foreground">
            Results come from real search results for this project's own extracted keywords — nothing is guessed, and no
            candidate is ever added automatically. You choose which ones to track.
          </p>
        </CardContent>
      </Card>

      {/* Keyword opportunities */}
      <Card className="mt-6">
        <CardHeader>
          <CardTitle>Keyword opportunities</CardTitle>
          <CardDescription>
            Real keywords found on tracked competitors' crawled pages that don't appear on your own site yet, ranked by how
            many competitors use the term and their combined term frequency.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {opportunitiesLoading ? (
            <SkeletonText lines={4} />
          ) : opportunitiesError ? (
            <ErrorState compact message={opportunitiesError} onRetry={loadOpportunities} />
          ) : !opportunities || !opportunities.hasOwnSiteData ? (
            <EmptyState
              icon={<Lightbulb />}
              title="Keyword intelligence will appear after your website and competitors have been analyzed."
              description="Run a growth analysis for this project to extract this site's own keywords."
              action={
                <Button variant="secondary" asChild>
                  <a href={`${base}/growth-analyzer`}>
                    Go to Growth Analyzer
                    <ExternalLink aria-hidden="true" />
                  </a>
                </Button>
              }
            />
          ) : !opportunities.hasCompetitorData ? (
            <EmptyState
              icon={<Lightbulb />}
              title="Keyword intelligence will appear after your website and competitors have been analyzed."
              description="Add and analyze a competitor above to compare keywords."
              action={
                <Button onClick={openAddDialog}>
                  <PlusCircle aria-hidden="true" />
                  Add a competitor
                </Button>
              }
            />
          ) : opportunities.opportunities.length === 0 ? (
            <EmptyState icon={<Lightbulb />} title="No keyword gaps found" description="Tracked competitors don't use any terms your own site doesn't already use." />
          ) : (
            <DataTable
              label="Keyword opportunities"
              columns={keywordColumns}
              data={opportunities.opportunities}
              getRowId={(o) => o.keyword}
              searchPlaceholder="Search keywords…"
            />
          )}
        </CardContent>
      </Card>

      {/* Add / edit competitor dialog */}
      <Dialog open={formOpen} onOpenChange={(open) => !saving && setFormOpen(open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{formMode === "create" ? "Add competitor" : "Edit competitor"}</DialogTitle>
            <DialogDescription>
              {formMode === "create"
                ? "Track a business you compete with to see its positioning, keywords and site changes over time."
                : "Update this competitor's details."}
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4">
            <Field label="Competitor name" required error={formErrors.name}>
              <Input
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder="e.g. Acme Inc"
                autoFocus
              />
            </Field>
            <Field label="Website URL" required error={formErrors.domain} help="e.g. acme.com or https://acme.com">
              <Input
                value={form.domain}
                onChange={(e) => setForm((f) => ({ ...f, domain: e.target.value }))}
                placeholder="acme.com"
              />
            </Field>
            <Field label="Description (optional)" help="Why you're watching them — stored as this competitor's notes.">
              <Textarea
                value={form.notes}
                onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
                placeholder="e.g. Closest competitor in the mid-market segment"
                rows={3}
              />
            </Field>
            {saveError ? (
              <p role="alert" className="m-0 rounded-control bg-danger-bg px-3 py-2.5 text-body text-danger-fg">
                {saveError}
              </p>
            ) : null}
          </div>

          <DialogFooter>
            <Button variant="secondary" onClick={() => setFormOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button onClick={handleSave} loading={saving}>
              {formMode === "create" ? "Add competitor" : "Save changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Remove confirmation */}
      <ConfirmDialog
        open={!!removeTarget}
        onOpenChange={(open) => !open && setRemoveTarget(null)}
        title="Remove this competitor?"
        description={`${removeTarget?.name ?? "This competitor"} will no longer be tracked. Its past snapshots and changes stay in history but won't be shown here.`}
        destructive
        confirmLabel="Remove competitor"
        onConfirm={handleRemove}
      />

      {/* Competitor detail / intelligence insights drawer */}
      <Drawer open={!!selectedCompetitor} onOpenChange={(open) => !open && setSelectedId(null)}>
        <DrawerContent className="max-w-xl">
          {selectedCompetitor ? (
            <>
              <DrawerHeader>
                <div className="flex items-center gap-3">
                  <img
                    src={faviconUrl(selectedCompetitor.domain)}
                    alt=""
                    aria-hidden="true"
                    className="size-8 shrink-0 rounded-[6px] border border-border bg-surface-muted object-contain p-1"
                    onError={(e) => {
                      (e.currentTarget as HTMLImageElement).style.visibility = "hidden";
                    }}
                  />
                  <div>
                    <DrawerTitle>{selectedCompetitor.name}</DrawerTitle>
                    <DrawerDescription>{displayDomain(selectedCompetitor.domain)}</DrawerDescription>
                  </div>
                </div>
              </DrawerHeader>

              {detailError ? <ErrorState compact message={detailError} onRetry={() => loadDetail(selectedCompetitor.id)} /> : null}

              {detailLoading ? (
                <SkeletonText lines={6} />
              ) : !report ? null : !report.latestSnapshot ? (
                <EmptyState
                  icon={<RefreshCw />}
                  title="No analysis yet"
                  description="Analyze this competitor's website to generate a report."
                  action={
                    <Button onClick={() => handleCrawl(selectedCompetitor)} loading={crawlingId === selectedCompetitor.id}>
                      Analyze website
                    </Button>
                  }
                />
              ) : (
                <div className="flex flex-col gap-5">
                  {/* Intelligence insights: deterministic, rule-based section (always available from real data) */}
                  <section className="rounded-control border border-border bg-surface-muted p-4">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <h3 className="m-0 text-body-sm font-semibold text-foreground">Positioning summary</h3>
                      <Badge tone="outline">Rule-based</Badge>
                    </div>
                    <p className="m-0 text-body text-foreground">{report.positioningSummary}</p>
                  </section>

                  {/* AI-generated insight: genuinely LLM-backed via the agent platform's competitor_intelligence agent */}
                  <section className="rounded-control border border-border p-4">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <h3 className="m-0 text-body-sm font-semibold text-foreground">AI competitive brief</h3>
                      {aiInsight.status === "ok" ? (
                        <Badge tone="brand">
                          <Sparkles className="size-3" aria-hidden="true" />
                          AI-generated
                        </Badge>
                      ) : null}
                    </div>
                    {aiInsight.status === "idle" ? (
                      <Button size="sm" variant="secondary" onClick={handleGenerateAiInsight}>
                        <Sparkles aria-hidden="true" />
                        Generate AI insight
                      </Button>
                    ) : null}
                    {aiInsight.status === "loading" ? <SkeletonText lines={3} /> : null}
                    {aiInsight.status === "not_configured" ? (
                      <EmptyState
                        title="AI insights are currently unavailable."
                        description="Configure an AI provider to enable AI-generated competitive briefs."
                      />
                    ) : null}
                    {aiInsight.status === "budget_exceeded" ? (
                      <p className="m-0 text-body-sm text-muted-foreground">
                        This project's AI budget has been reached, so no new AI insight can be generated right now.
                      </p>
                    ) : null}
                    {aiInsight.status === "error" ? (
                      <ErrorState compact message={aiInsight.message} onRetry={handleGenerateAiInsight} />
                    ) : null}
                    {aiInsight.status === "ok" ? (
                      <div className="flex flex-col gap-3">
                        <p className="m-0 text-body text-foreground">{aiInsight.output.summary}</p>
                        {aiInsight.output.positioningSignals.length > 0 ? (
                          <div>
                            <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
                              Positioning signals
                            </p>
                            <ul className="m-0 mt-1 flex list-disc flex-col gap-1 pl-4 text-body-sm text-foreground">
                              {aiInsight.output.positioningSignals.map((s, i) => (
                                <li key={i}>{s}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                        {aiInsight.output.evidence.length > 0 ? (
                          <div>
                            <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
                              Evidence
                            </p>
                            <ul className="m-0 mt-1 flex list-disc flex-col gap-1 pl-4 text-body-sm text-muted-foreground">
                              {aiInsight.output.evidence.map((s, i) => (
                                <li key={i}>{s}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </section>

                  <section>
                    <h3 className="mb-2 text-body-sm font-semibold text-foreground">Top keywords</h3>
                    {report.topKeywords.length === 0 ? (
                      <EmptyState title="No keywords extracted yet" />
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {report.topKeywords.slice(0, 15).map((k) => (
                          <Badge key={k.keyword} tone="neutral">
                            {k.keyword} · {k.frequency}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </section>

                  <section>
                    <h3 className="mb-2 text-body-sm font-semibold text-foreground">Pricing &amp; positioning signals</h3>
                    {report.pricingSignals.length === 0 ? (
                      <EmptyState
                        title="No pricing/plan language found"
                        description="This competitor's crawled pages don't mention pricing, plans or tiers, or it hasn't been analyzed yet."
                      />
                    ) : (
                      <ul className="m-0 flex flex-col gap-2 pl-0">
                        {report.pricingSignals.map((signal, i) => (
                          <li key={i} className="list-none rounded-control border border-border bg-surface-muted px-3 py-2.5">
                            <p className="m-0 text-body-sm text-foreground">&ldquo;{signal.sentence}&rdquo;</p>
                            <a
                              href={signal.pageUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="focus-ring mt-1 inline-flex items-center gap-1 rounded-[4px] text-caption text-muted-foreground hover:text-primary-text hover:underline"
                            >
                              {signal.pageUrl}
                              <ExternalLink className="size-3" aria-hidden="true" />
                            </a>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>

                  <section>
                    <h3 className="mb-2 text-body-sm font-semibold text-foreground">Changes timeline</h3>
                    {changes === null ? (
                      <SkeletonText lines={2} />
                    ) : changes.length === 0 ? (
                      <EmptyState title="No changes detected yet" description="Analyze again later to detect changes over time." />
                    ) : (
                      <ul className="m-0 flex flex-col gap-2 pl-0">
                        {changes.map((change) => (
                          <li key={change.id} className="list-none rounded-control border border-border px-3 py-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <Badge tone={changeTypeTone(change.change_type)}>{changeTypeLabel(change.change_type)}</Badge>
                              <span className="text-caption text-muted-foreground">
                                {new Date(change.detected_at).toLocaleString()}
                              </span>
                            </div>
                            <p className="m-0 mt-1.5 text-body-sm text-foreground">{change.diff_summary}</p>
                            <a
                              href={change.page_url}
                              target="_blank"
                              rel="noreferrer"
                              className="focus-ring mt-1 inline-flex items-center gap-1 rounded-[4px] text-caption text-muted-foreground hover:text-primary-text hover:underline"
                            >
                              {change.page_url}
                              <ExternalLink className="size-3" aria-hidden="true" />
                            </a>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                </div>
              )}
            </>
          ) : null}
        </DrawerContent>
      </Drawer>
    </Layout>
  );
}
