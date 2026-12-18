import { Fragment, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  Building2,
  CircleCheck,
  CircleDashed,
  CirclePause,
  Clock,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Settings,
  X,
} from "lucide-react";
import { PageHeader, moduleCrumbs, revealSection } from "../components/page/PageHeader";
import { WorkspaceTabs } from "../components/page/WorkspaceTabs";
import { acquisitionTabs } from "./acquisition/acquisitionTabs";
import { Layout } from "../components/Layout";
import { ErrorBanner } from "../components/ErrorBanner";
import {
  Badge,
  contactVerificationTone,
  discoveredOrgStatusTone,
  fitTone,
  sourceConfidenceTone,
} from "../components/Badge";
import { ScoreExplanation } from "../components/leadScore/ScoreExplanation";
import { RubricDrawer } from "../components/leadScore/RubricDrawer";
import { classifyFit, FIT_LABELS, FIT_TIER_OPTIONS, fitScoreRange, type FitTier } from "../lib/leadScore";
import { api, ApiError } from "../api/client";
import { Button } from "../ui/Button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/Card";
import { Collapsible } from "../ui/Collapsible";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { Field } from "../ui/Field";
import { Input } from "../ui/Input";
import { Badge as UiBadge } from "../ui/Badge";
import { Skeleton, SkeletonCards } from "../ui/Skeleton";
import { DiscoveryKpiCards } from "./discovery/DiscoveryKpiCards";
import { DiscoverySourceCard } from "./discovery/DiscoverySourceCard";
import { toUiTone } from "./discovery/toneMap";
import { DiscoveryStrategyPanel, type DiscoveryStrategyPatch } from "./discovery/DiscoveryStrategyPanel";
import { DiscoveryLiveProgress } from "./discovery/DiscoveryLiveProgress";
import { useDiscoveryRunProgress } from "./discovery/useDiscoveryRunProgress";
import type {
  DiscoveredOrganization,
  DiscoveredOrganizationStatus,
  DiscoveryAutomationOverview,
  DiscoveryAutomationSettings,
  DiscoveryRunResult,
  DiscoverySource,
  DiscoveryStrategy,
  DiscoveryStrategyAcceptResponse,
  DiscoveryStrategyGenerateResponse,
  DiscoveryStrategyGetResponse,
  IcpProfile,
  Project,
  SourceConfidence,
  WebsiteStatus,
} from "../api/types";

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Quality-filter query params for GET .../discovered-organizations — see
// apps/api/src/routes/discovery.ts's listDiscoveredOrganizationsQuerySchema.
// Kept local to this page (rather than as a shared api/types.ts shape) the
// same way PriorityQueuePage.tsx keeps its own filter types local, to avoid
// colliding with other pages/agents editing that shared file in parallel.
const ORGANIZATION_STATUSES: DiscoveredOrganizationStatus[] = [
  "new",
  "researched",
  "duplicate",
  "archived",
  "needs_review",
  "rejected",
];
const SOURCE_CONFIDENCES: SourceConfidence[] = ["verified", "inferred", "unconfirmed"];

const WEBSITE_STATUS_LABEL: Record<WebsiteStatus, string> = {
  verified: "Verified",
  unverified: "Unverified",
  unavailable: "No website on record",
};
const WEBSITE_STATUS_TONE: Record<WebsiteStatus, "neutral" | "info" | "success" | "warn" | "danger"> = {
  verified: "success",
  unverified: "warn",
  unavailable: "neutral",
};

// Compact header status indicator (spec section A) — same health_status
// values DiscoverySourceCard already renders per-card, mirrored here for the
// one-line summary of the project's primary (first enabled, else first)
// discovery source.
const SOURCE_HEALTH_LABEL: Record<"healthy" | "degraded" | "unknown", string> = {
  healthy: "Healthy",
  degraded: "Degraded",
  unknown: "Not run yet",
};
const SOURCE_HEALTH_TONE: Record<"healthy" | "degraded" | "unknown", "neutral" | "info" | "success" | "warn" | "danger"> = {
  healthy: "success",
  degraded: "danger",
  unknown: "neutral",
};

// Native <select> styled to match ui/Input and ui/Select's trigger look —
// Radix's Select requires non-empty item values, which doesn't play well
// with an "Any" option that must clear the filter; a plain <select> keeps
// the exact same filter semantics with no extra constraint, and this page's
// own test suite can drive it with userEvent.selectOptions like before.
const selectClass =
  "h-9 w-full rounded-control border border-border-strong bg-surface px-3 font-sans text-body text-foreground shadow-xs outline-none transition-colors focus-visible:border-primary-text focus-visible:ring-3 focus-visible:ring-ring disabled:cursor-not-allowed disabled:bg-surface-sunken disabled:text-muted-foreground";

interface BulkPromoteItemResult {
  organizationId: string;
  success: boolean;
  leadId?: string;
  error?: string;
}

interface BulkPromoteResponse {
  results: BulkPromoteItemResult[];
  succeeded: number;
  failed: number;
}

// Mirrors INDUSTRY_TO_OSM_TAG in packages/agent-sdk/src/connectors/publicDirectoryConnector.ts
// (formerly apps/worker/src/connectors/publicDirectoryConnector.ts) exactly —
// this is the real, fixed set of categories the free OpenStreetMap/Overpass
// backend can honestly answer. A user is never offered an industry outside
// this list, so they can never hit a confusing "unsupported industry" error.
export const SUPPORTED_INDUSTRIES = [
  "restaurant",
  "cafe",
  "school",
  "university",
  "college",
  "kindergarten",
  "language_school",
  "music_school",
  "driving_school",
  "hospital",
  "clinic",
  "dentist",
  "pharmacy",
  "bank",
  "hotel",
  "gym",
  "lawyer",
  "accountant",
  "library",
  "childcare",
] as const;

/**
 * Prefill support for deep-links from the guided Lead Generation workflow
 * page (LeadGenerationWorkflowPage.tsx): `?industry=<text>&geography=<text>
 * &openForm=1[&customIndustry=1]` opens the "New discovery source" form
 * pre-filled with a real, editable suggestion derived from the project's
 * saved business profile/ICP, rather than asking the user to retype data
 * already on file.
 *
 * An `industry` value that is one of the fixed SUPPORTED_INDUSTRIES opens in
 * the normal select mode. Otherwise (the caller explicitly marks
 * `customIndustry=1`, or the value just isn't a known category) the form
 * opens in free-text "custom search term" mode carrying the real value
 * through unchanged — it is NEVER silently replaced with
 * SUPPORTED_INDUSTRIES[0] ("restaurant"), since that previously made an
 * unrelated-industry business (e.g. "education") search for restaurants
 * with no indication anything had been substituted.
 */
function readPrefill(params: URLSearchParams) {
  const industryParam = params.get("industry")?.trim() ?? "";
  const forceCustom = params.get("customIndustry") === "1";
  const isSupported = (SUPPORTED_INDUSTRIES as readonly string[]).includes(industryParam);
  const useCustom = forceCustom || (industryParam.length > 0 && !isSupported);
  const industry = useCustom ? industryParam : industryParam || SUPPORTED_INDUSTRIES[0];
  const geography = params.get("geography")?.trim() ?? "";
  const openForm = params.get("openForm") === "1";
  return { industry, geography, openForm, useCustomIndustry: useCustom };
}

export function DiscoveryPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const [searchParams] = useSearchParams();
  const prefill = useMemo(() => readPrefill(searchParams), [searchParams]);

  const [project, setProject] = useState<Project | null>(null);
  const [sources, setSources] = useState<DiscoverySource[] | null>(null);
  const [organizations, setOrganizations] = useState<DiscoveredOrganization[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // Stage 5 overview + weekly discovery automation.
  const [overview, setOverview] = useState<DiscoveryAutomationOverview | null>(null);
  const [automation, setAutomation] = useState<DiscoveryAutomationSettings | null>(null);
  const [approvedIcpProfiles, setApprovedIcpProfiles] = useState<IcpProfile[] | null>(null);
  const [automationForm, setAutomationForm] = useState<{
    enabled: boolean;
    icpProfileId: string;
    weeklyTarget: string;
    scheduleDayOfWeek: string;
    scheduleHourUtc: string;
    timezone: string;
  } | null>(null);
  const [savingAutomation, setSavingAutomation] = useState(false);
  const [automationError, setAutomationError] = useState<string | null>(null);
  // Weekly automation panel (spec section G): collapsed by default once
  // configured, so the config form isn't permanently on-screen — but opens
  // itself the first time this project's automation loads unconfigured,
  // since that's the one case where there's actually something to set up.
  const [automationOpen, setAutomationOpen] = useState(false);
  const [automationOpenInitialized, setAutomationOpenInitialized] = useState(false);

  // AI Discovery Strategy (Prospect Discovery redesign): replaces manual
  // industry/geography entry with an AI-prepared (or deterministic-fallback)
  // targeting config for the project's approved ICP. `strategyLoaded` guards
  // the one-time auto-generate-on-first-open behavior below from re-firing
  // on every subsequent load()/refresh.
  const [strategy, setStrategy] = useState<DiscoveryStrategy | null>(null);
  const [strategyIcpProfileId, setStrategyIcpProfileId] = useState<string | null>(null);
  const [strategyLoaded, setStrategyLoaded] = useState(false);
  const [generatingStrategy, setGeneratingStrategy] = useState(false);
  const [acceptingStrategy, setAcceptingStrategy] = useState(false);
  const [strategyError, setStrategyError] = useState<string | null>(null);
  const [strategyMessage, setStrategyMessage] = useState<string | null>(null);

  // Live Discovery Progress Center: the project's latest discovery run
  // (whichever one is most recent — resumed from the backend on page
  // load/reopen, never frontend-only state) and its live, polled progress.
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const { progress: runProgress, loading: runProgressLoading, error: runProgressError } = useDiscoveryRunProgress(
    tenantId,
    projectId,
    activeRunId,
  );

  // Manual "Run Discovery" (header action) — the full ICP-gated pipeline via
  // POST .../discovery-automation/trigger, NOT the narrower per-source Run
  // button in the Discovery Sources section below.
  const [triggering, setTriggering] = useState(false);
  const [triggerError, setTriggerError] = useState<string | null>(null);
  const [triggerNotice, setTriggerNotice] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(prefill.openForm);
  const [name, setName] = useState(
    prefill.openForm && prefill.geography ? `${prefill.industry} in ${prefill.geography}` : "",
  );
  const [industry, setIndustry] = useState<string>(
    prefill.useCustomIndustry ? SUPPORTED_INDUSTRIES[0] : prefill.industry,
  );
  // Free-text search term, used instead of the fixed SUPPORTED_INDUSTRIES
  // select when the connector's category list genuinely doesn't cover this
  // business (e.g. "online academy") — see readPrefill's doc comment. The
  // public-directory/Overpass connector will return a clear "no OSM tag
  // mapping for industry …" error for a term outside its own tag dictionary
  // rather than silently matching something unrelated; that error surfaces
  // via runError below exactly like any other run failure.
  const [useCustomIndustry, setUseCustomIndustry] = useState(prefill.useCustomIndustry);
  const [customIndustry, setCustomIndustry] = useState(prefill.useCustomIndustry ? prefill.industry : "");
  const [geography, setGeography] = useState(prefill.geography);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [runningSourceId, setRunningSourceId] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [lastRunResult, setLastRunResult] = useState<DiscoveryRunResult | null>(null);
  const [togglingSourceId, setTogglingSourceId] = useState<string | null>(null);

  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [expandedOrgId, setExpandedOrgId] = useState<string | null>(null);

  // Prospect quality filters.
  const [statusFilter, setStatusFilter] = useState<DiscoveredOrganizationStatus | "">("");
  const [sourceConfidenceFilter, setSourceConfidenceFilter] = useState<SourceConfidence | "">("");
  const [providerFilter, setProviderFilter] = useState("");
  const [minLeadScoreFilter, setMinLeadScoreFilter] = useState("");
  // Fit tier filter (high/medium/low — see lib/leadScore.ts): translates to
  // the real minLeadScore/maxLeadScore band on the same total_score column,
  // not a separate concept. Mutually exclusive with the manual "Min lead
  // score" input below to avoid the two silently fighting each other.
  const [fitFilter, setFitFilter] = useState<FitTier | "">("");
  // Client-side only: the backend has no `search` query param (see
  // listDiscoveredOrganizationsQuerySchema in discovery.ts), so this narrows
  // whatever page of results was already fetched by name/domain — it never
  // claims to search organizations beyond what's currently loaded.
  const [searchText, setSearchText] = useState("");

  // Bulk prospect review -> CRM import: multi-select organizations still in
  // status "new", then promote every selected one in one request.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkPromoting, setBulkPromoting] = useState(false);
  const [bulkResult, setBulkResult] = useState<BulkPromoteResponse | null>(null);

  const loadOrganizations = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const params = new URLSearchParams();
      if (statusFilter) params.set("status", statusFilter);
      if (sourceConfidenceFilter) params.set("sourceConfidence", sourceConfidenceFilter);
      if (providerFilter) params.set("provider", providerFilter);
      if (fitFilter) {
        const range = fitScoreRange(fitFilter);
        params.set("minLeadScore", String(range.min));
        params.set("maxLeadScore", String(range.max));
      } else if (minLeadScoreFilter.trim()) {
        params.set("minLeadScore", minLeadScoreFilter.trim());
      }
      const qs = params.toString();

      const orgsRes = await api.get<{ discoveredOrganizations: DiscoveredOrganization[] }>(
        `/tenants/${tenantId}/projects/${projectId}/discovered-organizations${qs ? `?${qs}` : ""}`,
      );
      setOrganizations(orgsRes.discoveredOrganizations);
      // Drop any selection that's no longer in the (possibly re-filtered) list.
      setSelectedIds((prev) => {
        const stillPresent = new Set(orgsRes.discoveredOrganizations.map((o) => o.id));
        const next = new Set<string>();
        for (const id of prev) if (stillPresent.has(id)) next.add(id);
        return next;
      });
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load discovered organizations.");
    }
  }, [tenantId, projectId, statusFilter, sourceConfidenceFilter, providerFilter, minLeadScoreFilter, fitFilter]);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const [projectRes, sourcesRes, overviewRes, automationRes, icpRes, strategyRes, latestRunRes] = await Promise.all([
        api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
        api.get<{ discoverySources: DiscoverySource[] }>(
          `/tenants/${tenantId}/projects/${projectId}/discovery-sources`,
        ),
        api.get<DiscoveryAutomationOverview>(`/tenants/${tenantId}/projects/${projectId}/discovery-automation/overview`),
        api.get<{ settings: DiscoveryAutomationSettings }>(`/tenants/${tenantId}/projects/${projectId}/discovery-automation`),
        api.get<{ icpProfiles: IcpProfile[] }>(`/tenants/${tenantId}/projects/${projectId}/icp-profiles`),
        api
          .get<DiscoveryStrategyGetResponse>(`/tenants/${tenantId}/projects/${projectId}/discovery-automation/strategy`)
          .catch(() => null),
        // Live Discovery Progress Center: resume showing the project's most
        // recent run on page load/reopen — progress is never only in
        // frontend-only state, so a browser refresh never loses it.
        api
          .get<{ runs: Array<{ id: string }> }>(`/tenants/${tenantId}/projects/${projectId}/discovery-automation/runs?limit=1`)
          .catch(() => null),
      ]);
      setProject(projectRes.project);
      setSources(sourcesRes.discoverySources);
      setOverview(overviewRes);
      setAutomation(automationRes.settings);
      setAutomationForm({
        enabled: automationRes.settings.enabled,
        icpProfileId: automationRes.settings.icp_profile_id ?? "",
        weeklyTarget: String(automationRes.settings.weekly_target),
        scheduleDayOfWeek: String(automationRes.settings.schedule_day_of_week),
        scheduleHourUtc: String(automationRes.settings.schedule_hour_utc),
        timezone: automationRes.settings.timezone,
      });
      setApprovedIcpProfiles(icpRes.icpProfiles.filter((p) => p.status === "approved"));
      if (strategyRes) {
        setStrategy(strategyRes.strategy);
        setStrategyIcpProfileId(strategyRes.icpProfileId);
      }
      setStrategyLoaded(true);
      if (latestRunRes && latestRunRes.runs.length > 0) {
        setActiveRunId(latestRunRes.runs[0].id);
      }
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load discovery for this project.");
    }
    await loadOrganizations();
  }, [tenantId, projectId, loadOrganizations]);

  /**
   * AI Discovery Strategy actions (Prospect Discovery redesign) — generate
   * reuses POST .../discovery-automation/strategy/generate (idempotent,
   * never overwrites a customer-edited strategy unless `force`); accept
   * creates the real discovery_sources rows via the shared setup-recommended
   * logic and then reloads sources/overview so the page reflects them
   * immediately.
   */
  async function handleGenerateStrategy(force?: boolean) {
    if (!tenantId || !projectId) return;
    setStrategyError(null);
    setStrategyMessage(null);
    setGeneratingStrategy(true);
    try {
      const res = await api.post<DiscoveryStrategyGenerateResponse>(
        `/tenants/${tenantId}/projects/${projectId}/discovery-automation/strategy/generate`,
        { icpProfileId: strategyIcpProfileId ?? undefined, force: force ?? undefined },
      );
      setStrategy(res.strategy);
      setStrategyIcpProfileId(res.icpProfileId);
      if (!res.regenerated || res.message) setStrategyMessage(res.message ?? null);
    } catch (err) {
      setStrategyError(err instanceof ApiError ? err.message : "Could not generate a discovery strategy.");
    } finally {
      setGeneratingStrategy(false);
    }
  }

  async function handleAcceptStrategy() {
    if (!tenantId || !projectId || !strategy) return;
    setStrategyError(null);
    setAcceptingStrategy(true);
    try {
      const res = await api.post<DiscoveryStrategyAcceptResponse>(
        `/tenants/${tenantId}/projects/${projectId}/discovery-automation/strategy/${strategy.id}/accept`,
      );
      setStrategy(res.strategy);
      const unavailable = res.sourceSetup.outcomes.filter((o) => o.status === "unavailable");
      setStrategyMessage(
        unavailable.length > 0
          ? `Some recommended sources aren't available yet: ${unavailable.map((o) => `${o.name} (${o.reason})`).join("; ")}`
          : "Recommended discovery sources are set up and ready.",
      );
      await load();
    } catch (err) {
      setStrategyError(err instanceof ApiError ? err.message : "Could not set up discovery sources from this strategy.");
    } finally {
      setAcceptingStrategy(false);
    }
  }

  async function handleSaveStrategyEdits(patch: DiscoveryStrategyPatch) {
    if (!tenantId || !projectId || !strategy) return;
    setStrategyError(null);
    try {
      const res = await api.patch<{ strategy: DiscoveryStrategy }>(
        `/tenants/${tenantId}/projects/${projectId}/discovery-automation/strategy/${strategy.id}`,
        patch,
      );
      setStrategy(res.strategy);
    } catch (err) {
      setStrategyError(err instanceof ApiError ? err.message : "Could not save your edits to this strategy.");
    }
  }

  // First-time experience (spec section 9): once an approved ICP exists and
  // no strategy has ever been generated for it, prepare one automatically —
  // the customer should never have to click "Generate" on their very first
  // visit. `strategyLoaded` + the null check make this fire at most once per
  // page load; a customer who dismisses/edits it is never auto-regenerated.
  useEffect(() => {
    if (!strategyLoaded) return;
    if (strategy || !strategyIcpProfileId || generatingStrategy) return;
    void handleGenerateStrategy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [strategyLoaded, strategy, strategyIcpProfileId]);

  async function handleRefresh() {
    setRefreshing(true);
    setLoadError(null);
    try {
      await load();
    } finally {
      setRefreshing(false);
    }
  }

  /**
   * Header "Run Discovery" — invokes the real, existing full pipeline
   * (POST .../discovery-automation/trigger), the exact same
   * discovery → verification → decision-maker → contact-verification →
   * qualification pass the weekly cron runs, gated by the backend on an
   * approved ICP and at least one enabled source. Never a mock: every
   * success/failure message below is the backend's own response.
   */
  async function handleTriggerDiscovery() {
    if (!tenantId || !projectId) return;
    setTriggerError(null);
    setTriggerNotice(null);
    // Defense in depth: the header/FirstRunPanel "Run Discovery" buttons are
    // already disabled whenever this is false, so this should be
    // unreachable in normal use — but if it's ever called anyway, a normal
    // incomplete-setup state must never surface as a scary "Something went
    // wrong" error banner (spec section 8). This short-circuits with the
    // same friendly guidance the readiness banner above already shows,
    // instead of letting the backend's honest 400 reach triggerError.
    if (noApprovedIcp) {
      setTriggerNotice("Approve an ICP before running discovery.");
      return;
    }
    if (enabledSourceCount === 0) {
      setTriggerNotice("Set up at least one discovery source before running discovery — see the AI Discovery Strategy above.");
      return;
    }
    setTriggering(true);
    try {
      const result = await api.post<{ run: { id: string; status: string }; alreadyRunning: boolean }>(
        `/tenants/${tenantId}/projects/${projectId}/discovery-automation/trigger`,
      );
      setActiveRunId(result.run.id);
      if (result.alreadyRunning) {
        // Honest wording: the backend's per-week idempotency key means a
        // second trigger reuses that week's existing run row, which may
        // already be completed (not necessarily still "in progress").
        setTriggerNotice(
          result.run.status === "completed" || result.run.status === "failed"
            ? `This project's discovery run for this week already finished (status: ${result.run.status}) — showing its real result below.`
            : "This project already has a discovery run in progress for this week — showing its real status below.",
        );
      } else {
        setTriggerNotice(
          `Discovery run started (status: ${result.run.status}). This runs the full discovery → verification → decision-maker → contact-verification → qualification pipeline in the background.`,
        );
      }
      await load();
    } catch (err) {
      setTriggerError(err instanceof ApiError ? err.message : "Could not start a discovery run.");
    } finally {
      setTriggering(false);
    }
  }

  async function handleSaveAutomation(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !projectId || !automationForm) return;
    setAutomationError(null);
    setSavingAutomation(true);
    try {
      const result = await api.put<{ settings: DiscoveryAutomationSettings }>(
        `/tenants/${tenantId}/projects/${projectId}/discovery-automation`,
        {
          enabled: automationForm.enabled,
          icpProfileId: automationForm.icpProfileId || null,
          weeklyTarget: Number(automationForm.weeklyTarget) || undefined,
          scheduleDayOfWeek: Number(automationForm.scheduleDayOfWeek),
          scheduleHourUtc: Number(automationForm.scheduleHourUtc),
          timezone: automationForm.timezone || undefined,
        },
      );
      setAutomation(result.settings);
    } catch (err) {
      setAutomationError(err instanceof ApiError ? err.message : "Could not save weekly discovery automation settings.");
    } finally {
      setSavingAutomation(false);
    }
  }

  useEffect(() => {
    load();
    // Only on mount / tenant-project change — loadOrganizations below
    // handles filter changes on its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId]);

  useEffect(() => {
    loadOrganizations();
  }, [loadOrganizations]);

  useEffect(() => {
    if (automationOpenInitialized || automation === null || approvedIcpProfiles === null) return;
    // Nothing is actually configurable yet without an approved ICP (the
    // select would just show "None selected" with no options) — the
    // readiness banner above already says so, so don't also auto-expand a
    // form with nothing real to fill in.
    setAutomationOpen(!automation.configured && approvedIcpProfiles.length > 0);
    setAutomationOpenInitialized(true);
  }, [automation, approvedIcpProfiles, automationOpenInitialized]);

  // The real, distinct set of connector_type values actually configured for
  // this project — never an invented/fixed provider list, so the filter can
  // never offer a provider that couldn't possibly match anything.
  const availableProviders = useMemo(
    () => Array.from(new Set((sources ?? []).map((s) => s.connector_type))),
    [sources],
  );

  const sourceById = useMemo(() => new Map((sources ?? []).map((s) => [s.id, s])), [sources]);

  // Compact header/status indicator (spec section A): the project's primary
  // discovery source — the first enabled one, else just the first — so the
  // status strip reflects what discovery will actually use next.
  const primarySource = useMemo(() => (sources ?? []).find((s) => s.enabled) ?? (sources ?? [])[0] ?? null, [sources]);

  // Targeting summary card (spec section C): the approved ICP the AI
  // Discovery Strategy is actually generated for, falling back to the first
  // approved profile when no strategy has been generated yet.
  const selectedIcpProfile = useMemo(() => {
    const list = approvedIcpProfiles ?? [];
    return list.find((p) => p.id === strategyIcpProfileId) ?? list[0] ?? null;
  }, [approvedIcpProfiles, strategyIcpProfileId]);

  const visibleOrganizations = useMemo(() => {
    const list = organizations ?? [];
    const q = searchText.trim().toLowerCase();
    if (!q) return list;
    return list.filter((o) => o.name.toLowerCase().includes(q) || (o.domain ?? "").toLowerCase().includes(q));
  }, [organizations, searchText]);

  const filtersActive =
    Boolean(statusFilter) ||
    Boolean(sourceConfidenceFilter) ||
    Boolean(providerFilter) ||
    Boolean(fitFilter) ||
    Boolean(minLeadScoreFilter.trim()) ||
    Boolean(searchText.trim());

  function clearFilters() {
    setStatusFilter("");
    setSourceConfidenceFilter("");
    setProviderFilter("");
    setMinLeadScoreFilter("");
    setFitFilter("");
    setSearchText("");
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !projectId) return;
    setCreateError(null);
    setCreating(true);
    try {
      const industryValue = useCustomIndustry ? customIndustry.trim() : industry;
      await api.post(`/tenants/${tenantId}/projects/${projectId}/discovery-sources`, {
        connectorType: "public_directory",
        name,
        config: { industry: industryValue, geography: geography.trim() },
      });
      setName("");
      setGeography("");
      setIndustry(SUPPORTED_INDUSTRIES[0]);
      setCustomIndustry("");
      setUseCustomIndustry(false);
      setFormOpen(false);
      await load();
    } catch (err) {
      setCreateError(err instanceof ApiError ? err.message : "Could not create discovery source.");
    } finally {
      setCreating(false);
    }
  }

  async function handleRun(sourceId: string) {
    if (!tenantId || !projectId) return;
    setRunError(null);
    setLastRunResult(null);
    setRunningSourceId(sourceId);
    try {
      const result = await api.post<DiscoveryRunResult>(
        `/tenants/${tenantId}/projects/${projectId}/discovery-sources/${sourceId}/run`,
      );
      setLastRunResult(result);
      await load();
    } catch (err) {
      setRunError(err instanceof ApiError ? err.message : "This discovery run failed.");
    } finally {
      setRunningSourceId(null);
    }
  }

  /** Enable/disable a source — PATCH .../discovery-sources/:id, the same
   * existing update route used for name/config edits; this page only ever
   * sends `enabled`. */
  async function handleToggleSourceEnabled(sourceId: string, enabled: boolean) {
    if (!tenantId || !projectId) return;
    setTogglingSourceId(sourceId);
    setRunError(null);
    try {
      await api.patch(`/tenants/${tenantId}/projects/${projectId}/discovery-sources/${sourceId}`, { enabled });
      await load();
    } catch (err) {
      setRunError(err instanceof ApiError ? err.message : "Could not update this discovery source.");
    } finally {
      setTogglingSourceId(null);
    }
  }

  async function handlePromote(organizationId: string) {
    if (!tenantId || !projectId) return;
    setPromoteError(null);
    setPromotingId(organizationId);
    try {
      await api.post(
        `/tenants/${tenantId}/projects/${projectId}/discovered-organizations/${organizationId}/promote-to-lead`,
      );
      await loadOrganizations();
    } catch (err) {
      setPromoteError(err instanceof ApiError ? err.message : "Could not promote this organization to a lead.");
    } finally {
      setPromotingId(null);
    }
  }

  function toggleSelected(organizationId: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(organizationId)) next.delete(organizationId);
      else next.add(organizationId);
      return next;
    });
  }

  const selectableOrgIds = visibleOrganizations.filter((o) => o.status === "new").map((o) => o.id);
  const allSelectableSelected = selectableOrgIds.length > 0 && selectableOrgIds.every((id) => selectedIds.has(id));

  function toggleSelectAll() {
    setSelectedIds((prev) =>
      allSelectableSelected || prev.size === 0 ? new Set(allSelectableSelected ? [] : selectableOrgIds) : new Set(selectableOrgIds),
    );
  }

  /**
   * Bulk prospect review -> CRM import: promotes every selected organization
   * in one request (POST .../discovered-organizations/bulk-promote). Shows
   * the real per-item result — "N promoted, M failed" — never a fabricated
   * all-success, since an individual item can legitimately fail (already
   * promoted by someone else, wrong project) without the rest of the batch
   * failing.
   */
  async function handleBulkPromote() {
    if (!tenantId || !projectId || selectedIds.size === 0) return;
    setPromoteError(null);
    setBulkResult(null);
    setBulkPromoting(true);
    try {
      const result = await api.post<BulkPromoteResponse>(
        `/tenants/${tenantId}/projects/${projectId}/discovered-organizations/bulk-promote`,
        { items: Array.from(selectedIds).map((organizationId) => ({ organizationId })) },
      );
      setBulkResult(result);
      setSelectedIds(new Set());
      await loadOrganizations();
    } catch (err) {
      setPromoteError(err instanceof ApiError ? err.message : "Could not promote the selected organizations.");
    } finally {
      setBulkPromoting(false);
    }
  }

  const enabledSourceCount = (sources ?? []).filter((s) => s.enabled).length;
  const noApprovedIcp = (approvedIcpProfiles ?? []).length === 0;
  // Honest three-state readiness copy (Prospect Discovery UX spec): approving
  // an ICP (ICP Workspace) already makes it available here automatically —
  // this page never requires a separate Discovery Settings selection before
  // a user can see their targeting is connected or run discovery manually.
  const discoveryReadinessMessage = noApprovedIcp
    ? "Approve an ICP to start finding customers."
    : enabledSourceCount === 0
      ? "Your customer profile is ready. Set up discovery sources to start finding matching organizations."
      : overview?.lastRun
        ? "Your targeting is ready. Start discovering customers."
        : "Your discovery sources are ready. Run your first search to find matching organizations.";
  // Mirrors the backend's own readiness.canRunManualDiscovery
  // (discoveryAutomation.ts's loadDiscoveryReadiness) — kept in sync by
  // construction since both read the same two real facts (an approved ICP,
  // at least one enabled source). Gates the "Run Discovery" action so a
  // normal incomplete-setup state can never reach the backend's honest 400
  // and surface as a "Something went wrong" error banner (spec section 8).
  const canRunManualDiscovery = !noApprovedIcp && enabledSourceCount > 0;
  const isFirstRun =
    overview !== null &&
    sources !== null &&
    organizations !== null &&
    sources.length === 0 &&
    organizations.length === 0 &&
    overview.companiesDiscovered === 0;

  return (
    <Layout
      crumbs={moduleCrumbs(tenantId, projectId, "discovery")}
      projectName={project?.name}
      secondaryNav={<WorkspaceTabs items={acquisitionTabs(tenantId, projectId)} activeId="discovery" />}
    >
      <ErrorBanner message={loadError} />

      <PageHeader
        guideId="discovery"
        tenantId={tenantId}
        projectId={projectId}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={handleTriggerDiscovery}
              loading={triggering}
              disabled={triggering || !canRunManualDiscovery}
              title={
                canRunManualDiscovery
                  ? undefined
                  : noApprovedIcp
                    ? "Approve an ICP before running discovery"
                    : "Set up at least one discovery source before running discovery"
              }
            >
              <Play aria-hidden="true" />
              Run Discovery
            </Button>
            <Button variant="secondary" onClick={handleRefresh} loading={refreshing}>
              <RefreshCw aria-hidden="true" />
              Refresh
            </Button>
            {tenantId && projectId ? (
              <Button variant="secondary" asChild>
                <a href={`/tenants/${tenantId}/projects/${projectId}/qualified-leads`}>Qualified Leads</a>
              </Button>
            ) : null}
            <RubricDrawer tenantId={tenantId} projectId={projectId} onRubricsChanged={loadOrganizations} />
            <Button
              variant="secondary"
              onClick={() => {
                setAutomationOpen(true);
                revealSection("discovery-automation");
              }}
            >
              <Clock aria-hidden="true" />
              Configure Automation
            </Button>
            <Button
              variant="secondary"
              onClick={() => revealSection("discovery-sources")}
            >
              <Settings aria-hidden="true" />
              Settings
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setFormOpen(true);
                revealSection("discovery-sources");
              }}
            >
              <Plus aria-hidden="true" />
              New discovery source
            </Button>
          </div>
        }
      />

      {/* Compact readiness strip (Prospect Discovery redesign): one consolidated
         block replaces the old separate status line + readiness banner —
         same real facts (last run, automation, sources enabled, primary
         source health), never duplicated across two blocks. */}
      <div
        className={`mb-4 flex flex-col gap-1.5 rounded-control border px-4 py-3 text-body-sm ${
          noApprovedIcp
            ? "border-warning/30 bg-warning-bg text-warning-fg"
            : enabledSourceCount === 0
              ? "border-info/30 bg-info-bg text-info-fg"
              : "border-success/30 bg-success-bg text-success-fg"
        }`}
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-medium">{discoveryReadinessMessage}</span>
          {primarySource ? (
            <UiBadge
              tone={toUiTone(SOURCE_HEALTH_TONE[primarySource.health_status ?? "unknown"])}
              title={`${primarySource.name} — ${primarySource.last_health_checked_at ? `last checked ${new Date(primarySource.last_health_checked_at).toLocaleString()}` : "not checked yet"}`}
            >
              {primarySource.name}: {SOURCE_HEALTH_LABEL[primarySource.health_status ?? "unknown"]}
            </UiBadge>
          ) : null}
          {automation?.configured ? (
            <UiBadge tone={automation.enabled ? "success" : "neutral"}>Automation: {automation.enabled ? "Scheduled" : "Paused"}</UiBadge>
          ) : null}
          {overview?.lastRun ? (
            <span
              className="text-caption text-muted-foreground"
              title={overview.lastRun.error_message ?? undefined}
            >
              Last run: {overview.lastRun.organizations_discovered} discovered, {overview.lastRun.organizations_qualified} qualified
            </span>
          ) : null}
        </div>
        {!noApprovedIcp ? (
          <p className="m-0 text-caption text-muted-foreground">
            Connected ICP{(approvedIcpProfiles ?? []).length > 1 ? "s" : ""}:{" "}
            {(approvedIcpProfiles ?? []).map((p) => p.name).join(", ")}
          </p>
        ) : tenantId && projectId ? (
          <p className="m-0">
            <Link to={`/tenants/${tenantId}/projects/${projectId}/icp-workspace`} className="font-medium underline">
              Go to the ICP Workspace
            </Link>
          </p>
        ) : null}
      </div>

      {triggerError ? <ErrorState compact message={triggerError} className="mb-4" /> : null}
      {triggerNotice ? (
        <div className="mb-4 flex items-center gap-2 rounded-control border border-info/30 bg-info-bg px-4 py-3 text-body-sm text-info-fg">
          <CircleCheck className="size-4 shrink-0" aria-hidden="true" />
          {triggerNotice}
        </div>
      ) : null}

      {!noApprovedIcp ? (
        <div className="mb-5">
          <IcpSummaryCard
            icp={selectedIcpProfile}
            strategy={strategy}
            tenantId={tenantId}
            projectId={projectId}
          />
        </div>
      ) : null}

      {/* Suppressed entirely (not just an inert empty state) once an ICP is
         approved — above that point, the panel's own "approve an ICP"
         EmptyState said nothing the readiness banner above hadn't already
         said, with no action of its own to offer. */}
      {!noApprovedIcp ? (
        <div className={runProgress && (runProgress.run.status === "running" || runProgress.run.status === "pending") ? "mb-5 opacity-75 transition-opacity" : "mb-5"}>
          <DiscoveryStrategyPanel
            strategy={strategy}
            approvedIcpProfiles={approvedIcpProfiles}
            loading={!strategyLoaded}
            generating={generatingStrategy}
            accepting={acceptingStrategy}
            error={strategyError}
            message={strategyMessage}
            onGenerate={handleGenerateStrategy}
            onAccept={handleAcceptStrategy}
            onSaveEdits={handleSaveStrategyEdits}
            onOpenAdvancedSettings={() => {
              setFormOpen(true);
              revealSection("discovery-sources");
            }}
          />
        </div>
      ) : null}

      <div className="mb-5">
        <DiscoveryLiveProgress
          tenantId={tenantId}
          projectId={projectId}
          progress={runProgress}
          loading={runProgressLoading}
          reconnectError={runProgress ? runProgressError : null}
          onRunAgain={handleTriggerDiscovery}
          runningAgain={triggering}
        />
      </div>

      {/* First-run onboarding panel REPLACES the KPI grid (never shown
         alongside it) — a row of 9 zeroed metric cards added nothing a
         fresh project's onboarding card didn't already say. Once any real
         discovery activity exists, the onboarding card is gone for good and
         the KPI grid is the permanent view. */}
      <section className="mb-5 flex flex-col gap-3" id="prospect-overview">
        {isFirstRun ? (
          <FirstRunPanel
            overview={overview}
            onRunDiscovery={handleTriggerDiscovery}
            triggering={triggering}
            canRunDiscovery={canRunManualDiscovery}
            onConfigureSources={() => revealSection("discovery-strategy")}
          />
        ) : (
          <>
            <h2 className="m-0 font-heading text-title-sm font-semibold text-foreground">Discovery pipeline overview</h2>
            <DiscoveryKpiCards
              overview={overview}
              loading={overview === null}
              onShowAll={filtersActive || (organizations?.length ?? 0) > 0 ? clearFilters : undefined}
              onShowPromoted={() => setStatusFilter("researched")}
            />
          </>
        )}
      </section>

      <section className="mb-5" id="discovery-automation">
        <Collapsible
          open={automationOpen}
          onOpenChange={setAutomationOpen}
          title={
            <span className="flex items-center gap-2">
              Weekly discovery automation
              {automation ? (
                automation.configured ? (
                  <UiBadge tone={automation.enabled ? "success" : "neutral"}>{automation.enabled ? "Enabled" : "Disabled"}</UiBadge>
                ) : (
                  <UiBadge tone="outline">Not configured</UiBadge>
                )
              ) : null}
            </span>
          }
          description={
            noApprovedIcp ? (
              <>
                <span className="block">No approved ICP profiles yet.</span>
                <span className="block">
                  <Link
                    to={tenantId && projectId ? `/tenants/${tenantId}/projects/${projectId}/icp-workspace` : "#"}
                    className="font-medium underline"
                    onClick={(e) => e.stopPropagation()}
                  >
                    Approve one in the ICP Workspace
                  </Link>{" "}
                  before enabling automation.
                </span>
              </>
            ) : (
              "Runs discovery weekly against your approved ICP."
            )
          }
          headerExtra={
            overview?.lastRun ? (
              <span className="hidden text-caption text-muted-foreground sm:inline">
                Last run: week of {overview.lastRun.week_start_date}
              </span>
            ) : null
          }
        >
          {automationForm === null ? (
            <Skeleton className="h-32 w-full" />
          ) : (
            <form className="flex flex-col gap-4" onSubmit={handleSaveAutomation}>
              <ErrorBanner message={automationError} />
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                <Field label="Approved ICP profile">
                  <select
                    className={selectClass}
                    value={automationForm.icpProfileId}
                    onChange={(e) => setAutomationForm((f) => (f ? { ...f, icpProfileId: e.target.value } : f))}
                  >
                    <option value="">None selected</option>
                    {(approvedIcpProfiles ?? []).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Weekly target">
                  <Input
                    type="number"
                    min={1}
                    max={500}
                    value={automationForm.weeklyTarget}
                    onChange={(e) => setAutomationForm((f) => (f ? { ...f, weeklyTarget: e.target.value } : f))}
                  />
                </Field>
                <Field label="Day of week (UTC)">
                  <select
                    className={selectClass}
                    value={automationForm.scheduleDayOfWeek}
                    onChange={(e) => setAutomationForm((f) => (f ? { ...f, scheduleDayOfWeek: e.target.value } : f))}
                  >
                    {WEEKDAY_NAMES.map((d, idx) => (
                      <option key={d} value={idx}>
                        {d}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Hour (UTC)" help="Scheduling is always UTC — saved values are never silently converted to local time.">
                  <Input
                    type="number"
                    min={0}
                    max={23}
                    value={automationForm.scheduleHourUtc}
                    onChange={(e) => setAutomationForm((f) => (f ? { ...f, scheduleHourUtc: e.target.value } : f))}
                  />
                </Field>
              </div>
              <label className="flex items-center gap-2 text-body-sm font-medium text-foreground">
                <input
                  type="checkbox"
                  className="size-4 rounded border-border-strong"
                  checked={automationForm.enabled}
                  onChange={(e) => setAutomationForm((f) => (f ? { ...f, enabled: e.target.checked } : f))}
                  disabled={!automationForm.icpProfileId && noApprovedIcp}
                />
                Enabled
              </label>
              <div>
                <Button type="submit" loading={savingAutomation}>
                  Save automation settings
                </Button>
              </div>
            </form>
          )}
          {automation?.configured ? (
            <p className="mt-3 mb-0 text-caption text-muted-foreground">
              {automation.enabled
                ? `Runs weekly on ${WEEKDAY_NAMES[automation.schedule_day_of_week]} at ${automation.schedule_hour_utc}:00 UTC.`
                : "Paused — no weekly runs until re-enabled."}
            </p>
          ) : null}
        </Collapsible>
      </section>

      <section className="mb-5" id="discovery-sources">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2
              className="m-0 font-heading text-title-sm font-semibold text-foreground"
              title="The AI Discovery Strategy above sets these up automatically — add one manually here only for advanced/custom targeting."
            >
              Discovery sources <span className="text-body-sm font-normal text-muted-foreground">({enabledSourceCount} enabled)</span>
            </h2>
          </div>
          {!formOpen ? (
            <Button size="sm" variant="secondary" onClick={() => setFormOpen(true)}>
              <Plus aria-hidden="true" />
              Add discovery source
            </Button>
          ) : null}
        </div>

        {sources === null ? (
          <SkeletonCards count={3} />
        ) : sources.length === 0 ? (
          <EmptyState title="No discovery sources yet" description="Create one below to start finding organizations." />
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {sources.map((s) => (
              <DiscoverySourceCard
                key={s.id}
                source={s}
                running={runningSourceId === s.id}
                onRun={() => handleRun(s.id)}
                onToggleEnabled={(enabled) => handleToggleSourceEnabled(s.id, enabled)}
              />
            ))}
          </div>
        )}

        {togglingSourceId ? <p className="mt-2 text-body-sm text-muted-foreground">Updating source…</p> : null}
        <ErrorBanner message={runError} />
        {lastRunResult ? (
          <p className="mt-2 text-body-sm text-muted-foreground">
            Last run found {lastRunResult.organizationsFound} organization(s): {lastRunResult.organizationsCreated} new,{" "}
            {lastRunResult.organizationsDuplicate} already known.
          </p>
        ) : null}

        {formOpen ? (
          <Card className="mt-4 p-4">
            <form className="flex flex-col gap-4" onSubmit={handleCreate}>
              <ErrorBanner message={createError} />
              <Field label="Name" required>
                <Input required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Austin restaurants" />
              </Field>
              {useCustomIndustry ? (
                <Field label="Industry" required>
                  <Input
                    required
                    value={customIndustry}
                    onChange={(e) => setCustomIndustry(e.target.value)}
                    placeholder="e.g. education, online academy"
                  />
                </Field>
              ) : (
                <Field label="Industry" required>
                  <select className={selectClass} value={industry} onChange={(e) => setIndustry(e.target.value)}>
                    {SUPPORTED_INDUSTRIES.map((i) => (
                      <option key={i} value={i}>
                        {i}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              <Button type="button" variant="link" className="w-fit" onClick={() => setUseCustomIndustry((prev) => !prev)}>
                {useCustomIndustry ? "Choose from supported categories instead" : "Use a custom search term instead"}
              </Button>
              {useCustomIndustry ? (
                <p
                  className="m-0 text-caption text-muted-foreground"
                  title={`Supported categories: ${SUPPORTED_INDUSTRIES.join(", ")}`}
                >
                  A term outside the supported categories may return few or no results.
                </p>
              ) : null}
              <Field label="Geography" required>
                <Input required value={geography} onChange={(e) => setGeography(e.target.value)} placeholder="e.g. Austin (an OpenStreetMap place name)" />
              </Field>
              <div className="flex gap-2">
                <Button type="submit" loading={creating}>
                  Create source
                </Button>
                <Button type="button" variant="secondary" onClick={() => setFormOpen(false)}>
                  Cancel
                </Button>
              </div>
            </form>
          </Card>
        ) : null}
      </section>

      <section>
        <h2 className="m-0 mb-3 font-heading text-title-sm font-semibold text-foreground">Discovered organizations</h2>

        <Card className="mb-4 p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
            <Field label="Search" className="xl:col-span-2">
              <Input
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="Search by name or domain…"
              />
            </Field>
            <Field label="Status">
              <select className={selectClass} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as DiscoveredOrganizationStatus | "")}>
                <option value="">Any</option>
                {ORGANIZATION_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Source confidence">
              <select className={selectClass} value={sourceConfidenceFilter} onChange={(e) => setSourceConfidenceFilter(e.target.value as SourceConfidence | "")}>
                <option value="">Any</option>
                {SOURCE_CONFIDENCES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Provider">
              <select className={selectClass} value={providerFilter} onChange={(e) => setProviderFilter(e.target.value)}>
                <option value="">Any</option>
                {availableProviders.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="ICP Fit">
              <select className={selectClass} value={fitFilter} onChange={(e) => setFitFilter(e.target.value as FitTier | "")}>
                <option value="">Any</option>
                {FIT_TIER_OPTIONS.map((tier) => (
                  <option key={tier} value={tier}>
                    {FIT_LABELS[tier]}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Min lead score" help={fitFilter ? "Clear the ICP Fit filter to set a manual minimum instead" : undefined}>
              <Input
                type="number"
                min={0}
                max={100}
                value={minLeadScoreFilter}
                disabled={Boolean(fitFilter)}
                onChange={(e) => setMinLeadScoreFilter(e.target.value)}
                placeholder="0-100"
              />
            </Field>
          </div>
          {filtersActive ? (
            <div className="mt-3">
              <Button variant="ghost" size="sm" onClick={clearFilters}>
                <X aria-hidden="true" />
                Clear filters
              </Button>
            </div>
          ) : null}
        </Card>

        <ErrorBanner message={promoteError} />
        {bulkResult ? (
          <p className="mb-2 text-body-sm text-muted-foreground">
            Bulk promote: {bulkResult.succeeded} promoted, {bulkResult.failed} failed
            {bulkResult.failed > 0
              ? ` (${bulkResult.results
                  .filter((r) => !r.success)
                  .map((r) => r.error)
                  .join("; ")})`
              : ""}
            .
          </p>
        ) : null}

        {organizations === null ? (
          <Skeleton className="h-64 w-full" />
        ) : visibleOrganizations.length === 0 ? (
          <EmptyState
            title="No organizations match these filters"
            description="Try clearing the filters above, or run a discovery source to populate this list."
            action={
              <>
                {filtersActive ? (
                  <Button variant="secondary" onClick={clearFilters}>
                    Clear filters
                  </Button>
                ) : null}
                <Button onClick={handleTriggerDiscovery} loading={triggering}>
                  Run another discovery
                </Button>
              </>
            }
          />
        ) : (
          <>
            <div className="mb-2">
              <Button size="sm" disabled={selectedIds.size === 0 || bulkPromoting} onClick={handleBulkPromote} loading={bulkPromoting}>
                Promote selected to lead ({selectedIds.size})
              </Button>
            </div>
            <div className="overflow-auto rounded-card border border-border bg-surface shadow-card">
              <table className="w-full min-w-[920px] border-collapse text-left text-body">
                <thead className="bg-surface-muted">
                  <tr>
                    <th className="border-b border-border px-4 py-2.5">
                      <input
                        type="checkbox"
                        className="size-4 rounded border-border-strong"
                        checked={allSelectableSelected}
                        disabled={selectableOrgIds.length === 0}
                        onChange={toggleSelectAll}
                        title="Select all eligible (status new) organizations"
                      />
                    </th>
                    {["Organization", "Website / Domain", "Discovery Source", "Provider", "Source Confidence", "ICP Fit", "Lead Score", "Status", "Discovered", ""].map(
                      (h) => (
                        <th
                          key={h}
                          className="border-b border-border px-4 py-2.5 text-caption font-semibold tracking-wide whitespace-nowrap text-muted-foreground uppercase"
                        >
                          {h}
                        </th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {visibleOrganizations.map((org) => {
                    const source = org.discovery_source_id ? sourceById.get(org.discovery_source_id) : undefined;
                    const expanded = expandedOrgId === org.id;
                    return (
                      <Fragment key={org.id}>
                        <tr
                          className="cursor-pointer border-b border-border last:border-b-0 hover:bg-surface-muted"
                          onClick={() => setExpandedOrgId(expanded ? null : org.id)}
                        >
                          <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              className="size-4 rounded border-border-strong"
                              checked={selectedIds.has(org.id)}
                              disabled={org.status !== "new"}
                              onChange={() => toggleSelected(org.id)}
                            />
                          </td>
                          <td className="px-4 py-3 font-medium text-foreground">
                            <a
                              href={org.source_url}
                              target="_blank"
                              rel="noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              className="text-primary-text hover:underline"
                            >
                              {org.name}
                            </a>
                          </td>
                          <td className="max-w-48 truncate px-4 py-3 text-muted-foreground" title={org.domain ?? undefined}>
                            {org.domain ?? "—"}
                          </td>
                          <td className="px-4 py-3 text-muted-foreground">{source?.name ?? "—"}</td>
                          <td className="px-4 py-3 text-muted-foreground">{source?.connector_type ?? "—"}</td>
                          <td className="px-4 py-3">
                            <UiBadge tone={toUiTone(sourceConfidenceTone(org.source_confidence))}>{org.source_confidence}</UiBadge>
                          </td>
                          <td className="px-4 py-3">
                            {org.lead_score === null ? (
                              <span className="text-caption text-muted-foreground">
                                Score unavailable —{" "}
                                {org.status === "new" && !org.lead_id ? "not yet promoted to a lead" : "not yet computed"}
                              </span>
                            ) : (
                              <Badge tone={fitTone(classifyFit(org.lead_score))}>
                                {(() => {
                                  const fit = classifyFit(org.lead_score);
                                  return fit ? FIT_LABELS[fit] : "—";
                                })()}
                              </Badge>
                            )}
                          </td>
                          <td className="px-4 py-3 tabular-nums">{org.lead_score === null ? "—" : `${Math.round(org.lead_score)}/100`}</td>
                          <td className="px-4 py-3">
                            <UiBadge tone={toUiTone(discoveredOrgStatusTone(org.status))}>{org.status}</UiBadge>
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">{new Date(org.discovered_at).toLocaleDateString()}</td>
                          <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={org.status !== "new" || promotingId === org.id}
                              onClick={() => handlePromote(org.id)}
                              loading={promotingId === org.id}
                              title={org.status !== "new" ? "Already promoted or not eligible" : undefined}
                            >
                              Promote to lead
                            </Button>
                          </td>
                        </tr>
                        {expanded ? (
                          <tr key={`${org.id}-detail`} className="border-b border-border bg-surface-muted/60">
                            <td colSpan={10} className="px-4 py-4">
                              <OrganizationDetail org={org} sourceName={source?.name} />
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {visibleOrganizations.length >= 50 && !searchText.trim() ? (
              <p className="mt-2 text-caption text-muted-foreground">
                Showing the first {visibleOrganizations.length} matching organizations — narrow the filters above to see more specific results.
              </p>
            ) : null}
          </>
        )}
      </section>
    </Layout>
  );
}

// ICP firmographics is a free-form jsonb bag written by two different flows:
// a plain string (`industry`/`geography`, the manual ICP editor) or a string
// array (`industries`/`geographies`, the AI ICP generator/growth analyzer —
// see apps/api/src/lib/icpGeographyResolution.ts for the backend's own
// tolerant reader). Mirrors that same dual-shape handling client-side rather
// than assuming only one of the two ever gets written.
function firmographicList(f: Record<string, unknown>, pluralKey: string, singularKey: string): string[] {
  const plural = f[pluralKey];
  const singular = f[singularKey];
  const out: string[] = [];
  if (Array.isArray(plural)) out.push(...plural.filter((v): v is string => typeof v === "string" && v.length > 0));
  if (typeof singular === "string" && singular.trim()) out.push(singular.trim());
  return Array.from(new Set(out));
}

/** Compact ICP Targeting Summary (spec section C): approved ICP name,
 * industry, geography, target company types and decision-maker roles as
 * tags — never the full AI-generated strategy narrative. Prefers the
 * generated strategy's resolved industry/geography/company types (already
 * derived from the ICP + business profile) and falls back to the ICP's own
 * saved firmographics when no strategy has been generated yet. */
function IcpSummaryCard({
  icp,
  strategy,
  tenantId,
  projectId,
}: {
  icp: IcpProfile | null;
  strategy: DiscoveryStrategy | null;
  tenantId: string | undefined;
  projectId: string | undefined;
}) {
  if (!icp) return null;
  const f = icp.firmographics ?? {};
  const industries = strategy?.industry ? [strategy.industry] : firmographicList(f, "industries", "industry");
  const geographies = strategy?.geography ? [strategy.geography] : firmographicList(f, "geographies", "geography");
  const companyTypes = strategy?.targetCompanyTypes ?? [];
  const roles = icp.decision_maker_titles ?? [];

  return (
    <Card>
      <CardContent className="flex flex-wrap items-start justify-between gap-4 p-4">
        <div className="flex min-w-0 flex-1 flex-col gap-2.5">
          <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Targeting</p>
          <p className="m-0 font-heading text-body font-semibold text-foreground">{icp.name}</p>
          <TagRow label="Industry" values={industries} />
          <TagRow label="Geography" values={geographies} />
          <TagRow label="Company types" values={companyTypes} />
          <TagRow label="Decision-makers" values={roles} />
        </div>
        {tenantId && projectId ? (
          <Button variant="secondary" size="sm" asChild>
            <Link to={`/tenants/${tenantId}/projects/${projectId}/icp-workspace`}>
              <Pencil aria-hidden="true" />
              Edit ICP
            </Link>
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}

function TagRow({ label, values }: { label: string; values: string[] }) {
  if (values.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-caption text-muted-foreground">{label}:</span>
      {values.map((v) => (
        <UiBadge key={v} tone="outline">
          {v}
        </UiBadge>
      ))}
    </div>
  );
}

function OrganizationDetail({ org, sourceName }: { org: DiscoveredOrganization; sourceName?: string }) {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <div className="flex flex-col gap-2">
        <h3 className="m-0 text-body-sm font-semibold text-foreground">Website identity</h3>
        <div className="flex flex-wrap items-center gap-2">
          <UiBadge tone={toUiTone(WEBSITE_STATUS_TONE[org.website_status])}>{WEBSITE_STATUS_LABEL[org.website_status]}</UiBadge>
          {org.website_source_classification ? (
            <UiBadge
              tone="outline"
              title="A directory/social/article link is never assumed to be the organization's own domain."
            >
              {org.website_source_classification.replace(/_/g, " ")}
            </UiBadge>
          ) : null}
        </div>
        <h3 className="m-0 mt-2 text-body-sm font-semibold text-foreground">Original discovery source</h3>
        <p className="m-0 text-body-sm text-muted-foreground">
          {sourceName ?? "Manually added"} ·{" "}
          <a href={org.source_url} target="_blank" rel="noreferrer" className="text-primary-text hover:underline">
            {org.source_url}
          </a>
        </p>
        <h3 className="m-0 mt-2 text-body-sm font-semibold text-foreground">ICP scoring</h3>
        <ScoreExplanation
          score={org.lead_score}
          whySummary={org.lead_score_why_summary}
          nextResearchNote={org.lead_score_next_research_note}
          criteriaEvidence={org.lead_score_criteria_evidence}
          computedAt={org.lead_score_computed_at}
          unavailableReason={org.status === "new" && !org.lead_id ? "not yet promoted to a lead" : undefined}
          variant="full"
        />
      </div>
      <div className="flex flex-col gap-2">
        <h3 className="m-0 text-body-sm font-semibold text-foreground">Decision-makers & contact verification</h3>
        {org.contacts.length === 0 ? (
          <p className="m-0 text-body-sm text-muted-foreground">No contacts discovered yet for this organization.</p>
        ) : (
          <ul className="m-0 flex flex-col gap-2 pl-0" style={{ listStyle: "none" }}>
            {org.contacts.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-2 rounded-control border border-border bg-surface px-3 py-2 text-body-sm">
                <Building2 className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
                <span className="font-medium text-foreground">{c.name ?? c.email ?? c.phone ?? "Unnamed contact"}</span>
                {c.role_title ? <span className="text-muted-foreground">· {c.role_title}</span> : null}
                <Badge tone={contactVerificationTone(c.verification_status)}>{c.verification_status}</Badge>
                <span className="text-caption text-muted-foreground">({c.contact_channel.replace(/_/g, " ")})</span>
              </li>
            ))}
          </ul>
        )}
        <h3 className="m-0 mt-2 text-body-sm font-semibold text-foreground">Qualification & CRM promotion</h3>
        <p className="m-0 text-body-sm text-muted-foreground">
          {org.lead_id ? (
            <>
              Promoted to lead <code>{org.lead_id}</code>.
            </>
          ) : org.status === "new" ? (
            "Not yet promoted — use \"Promote to lead\" once this prospect is ready."
          ) : (
            `Status: ${org.status}.`
          )}
        </p>
      </div>
    </div>
  );
}

function FirstRunPanel({
  overview,
  onRunDiscovery,
  onConfigureSources,
  triggering,
  canRunDiscovery,
}: {
  overview: DiscoveryAutomationOverview | null;
  onRunDiscovery: () => void;
  onConfigureSources: () => void;
  triggering: boolean;
  /** Mirrors the page's own canRunManualDiscovery (approved ICP + at least one enabled source) — disables Run Discovery here too, for the same reason (spec section 8: never let a normal incomplete-setup click surface as "Something went wrong"). */
  canRunDiscovery: boolean;
}) {
  const providers = overview?.providerHealth;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Start discovering your ideal customers</CardTitle>
        <p className="m-0 text-body-sm text-muted-foreground">No organizations discovered yet — review the AI strategy above, then run discovery.</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap gap-2">
          <Button
            onClick={onRunDiscovery}
            loading={triggering}
            disabled={triggering || !canRunDiscovery}
            title={canRunDiscovery ? undefined : "Review and accept the AI Discovery Strategy above first"}
          >
            <Play aria-hidden="true" />
            Run Discovery
          </Button>
          <Button variant="secondary" onClick={onConfigureSources}>
            Review Discovery Strategy
          </Button>
        </div>
        <ol className="m-0 flex flex-col gap-2 pl-5 text-body-sm text-foreground">
          <li>Approve an Ideal Customer Profile in the ICP Workspace.</li>
          <li>Review the AI-prepared discovery strategy and accept it.</li>
          <li>Run discovery and review the organizations it finds.</li>
        </ol>
        <div>
          <p className="m-0 mb-1.5 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Provider readiness</p>
          <div className="flex flex-wrap gap-2">
            <ProviderBadge name="Apollo" role="company discovery" status={providers?.apollo} />
            <ProviderBadge name="Hunter" role="contact verification" status={providers?.hunter} />
            <ProviderBadge name="Crawl4AI" role="website enrichment" status={providers?.crawl4ai} />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function ProviderBadge({
  name,
  role,
  status,
}: {
  name: string;
  /** The provider's real role in this pipeline (e.g. "company discovery" vs "contact verification") — never presented as interchangeable (spec section 4). */
  role: string;
  status?: "configured" | "not_configured";
}) {
  // A configured provider is ready to be called — it never guarantees a
  // discovery run will find results. "Company discovery" providers find new
  // organizations; the others enrich/verify ones already found some other
  // way, and are never used to discover new ones — kept out of the visible
  // label (spec: compact tooltip instead of a permanent paragraph) but still
  // available on hover via `title`.
  const title = `${name} handles ${role} — a configured provider is ready to be called, not a guarantee of results.`;
  if (!status) {
    return (
      <UiBadge tone="outline" title={title}>
        <CircleDashed aria-hidden="true" />
        {name} ({role}): loading…
      </UiBadge>
    );
  }
  return status === "configured" ? (
    <UiBadge tone="success" title={title}>
      <CircleCheck aria-hidden="true" />
      {name} ({role}): configured
    </UiBadge>
  ) : (
    <UiBadge tone="neutral" title={title}>
      <CirclePause aria-hidden="true" />
      {name} ({role}): not configured
    </UiBadge>
  );
}
