// Unified Stage 5 workspace — "Lead Generation & Prospect Discovery". The
// Growth Journey's `lead_generation` stage points here (see
// growth-journey/journeyLogic.ts's STAGE_ROUTE_SEGMENT).
//
// Previously this page sequenced three steps but sent Step 1's primary
// action (and every piece of discovery-source management) away to a
// separate full page (DiscoveryPage.tsx / route "/discovery") — a customer
// had to leave Stage 5 to actually run discovery, then come back. This page
// now does discovery (sources + run + results) inline, in Section 1/2,
// reusing DiscoveryPage's exact APIs (discovery-sources, discovered-
// organizations, promote-to-lead, bulk-promote) rather than duplicating
// them. DiscoveryPage.tsx itself still exists, reachable via "Advanced
// discovery settings" below, for source editing/disabling and anything this
// guided page doesn't surface.
//
// This page invents NOTHING: every section deep-links into (or reuses the
// exact data of) a real, already-shipped endpoint —
//   1. Discover prospects      -> discovery-sources API (create/run)
//   2. Discovered organizations -> discovered-organizations API (list/promote)
//   3. Configure scoring       -> scoring-rubrics API (also reachable via the
//                                 RubricDrawer on DiscoveryPage.tsx/PriorityQueuePage.tsx)
//   4. Priority Queue          -> priority-queue API (PriorityQueuePage.tsx's own data)
// There is no new scoring engine, no duplicate discovery system, and no
// fabricated "high/medium/low" ranking tiers beyond what a real score number
// already implies.
//
// Per-section completion is computed client-side, purely for this page's own
// display, from the same real underlying data the backend's
// journeyStages.ts `lead_generation` signal already reads — it does NOT
// change that backend stage-completion contract.
import { useMemo, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowRight, Check, ChevronDown, Compass, ListOrdered, Sparkles, Star } from "lucide-react";
import { Layout } from "../components/Layout";
import { PageHeader, moduleCrumbs } from "../components/page/PageHeader";
import { Button } from "../ui/Button";
import { Badge, type BadgeTone } from "../ui/Badge";
import { Skeleton, SkeletonText } from "../ui/Skeleton";
import { cn } from "../ui/cn";
import { api, ApiError } from "../api/client";
import type {
  DiscoveredOrganization,
  DiscoveredOrganizationStatus,
  DiscoveryRunResult,
  DiscoverySource,
  SourceConfidence,
} from "../api/types";
import { dataOf, useSource } from "./command-center/useSource";
import { Empty, InlineError, Section, SectionLink } from "./command-center/widgets";
import { SUPPORTED_INDUSTRIES } from "./DiscoveryPage";
import { resolveDiscoveryIndustry, step3EmptyState } from "./leadGenerationWorkflowLogic";

/* ------------------------------------------------------------------ */
/* Local shapes — mirror the real routes/tables exactly, kept local   */
/* the same way DiscoveryPage.tsx/PriorityQueuePage.tsx */
/* already keep theirs, to avoid colliding with other agents editing  */
/* api/types.ts in parallel.                                          */
/* ------------------------------------------------------------------ */

interface ProjectProfile {
  id: string;
  company_name: string | null;
  industry: string | null;
  website_url: string | null;
  value_proposition: string | null;
  target_markets: string[];
}

interface IcpProfile {
  id: string;
  name: string;
  is_primary: boolean;
  firmographics: { industries?: string[]; geographies?: string[] } & Record<string, unknown>;
}

interface RubricCriterion {
  key: string;
  label: string;
  weight: number;
  description?: string;
}

interface ScoringRubric {
  id: string;
  name: string;
  criteria: RubricCriterion[];
  is_active: boolean;
}

interface QueueLeadScore {
  totalScore: number;
  whySummary: string | null;
  nextResearchNote: string | null;
  computedAt: string | null;
}

interface QueueLead {
  id: string;
  name: string | null;
  email: string | null;
  company: string | null;
  status: string;
  source: string;
  createdAt: string;
  /** Real only for a lead promoted from discovery (see priorityQueue.ts) —
   * null for every other origin, never a guessed confidence. */
  sourceConfidence: SourceConfidence | null;
  score: QueueLeadScore | null;
}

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

const ORGANIZATION_STATUSES: DiscoveredOrganizationStatus[] = ["new", "researched", "duplicate", "archived"];
const SOURCE_CONFIDENCES: SourceConfidence[] = ["verified", "inferred", "unconfirmed"];

const ORG_STATUS_TONE: Record<DiscoveredOrganizationStatus, BadgeTone> = {
  new: "brand",
  researched: "success",
  duplicate: "outline",
  archived: "neutral",
  rejected: "outline",
  needs_review: "outline",
};
const ORG_STATUS_LABEL: Record<DiscoveredOrganizationStatus, string> = {
  new: "new",
  researched: "imported as lead",
  duplicate: "duplicate",
  archived: "archived",
  rejected: "rejected",
  needs_review: "needs review",
};
const CONFIDENCE_TONE: Record<SourceConfidence, BadgeTone> = {
  verified: "success",
  inferred: "info",
  unconfirmed: "neutral",
};

/** Placeholder recommendIcp/growthAnalyzer.ts writes for "no geography
 * detected" — never shown as a real suggestion (same guard discoveryRun.ts's
 * resolveIcpTargeting uses). */
function isRealGeography(value: string | null | undefined): value is string {
  return Boolean(value) && !value!.startsWith("Global (");
}

export function LeadGenerationWorkflowPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const ready = Boolean(tenantId && projectId);
  const P = ready ? `/tenants/${tenantId}/projects/${projectId}` : "";

  const [profileSrc] = useSource(
    ready ? () => api.get<{ profile: ProjectProfile | null }>(`${P}/profile`).then((r) => r.profile) : null,
    [P],
  );
  const [icpSrc] = useSource(
    ready ? () => api.get<{ icpProfiles: IcpProfile[] }>(`${P}/icp-profiles`).then((r) => r.icpProfiles) : null,
    [P],
  );
  const [sourcesSrc, reloadSources] = useSource(
    ready ? () => api.get<{ discoverySources: DiscoverySource[] }>(`${P}/discovery-sources`).then((r) => r.discoverySources) : null,
    [P],
  );
  const [orgsSrc, reloadOrgs] = useSource(
    ready
      ? () =>
          api
            .get<{ discoveredOrganizations: DiscoveredOrganization[] }>(`${P}/discovered-organizations?pageSize=200`)
            .then((r) => r.discoveredOrganizations)
      : null,
    [P],
  );
  const [rubricsSrc, reloadRubrics] = useSource(
    ready ? () => api.get<{ scoringRubrics: ScoringRubric[] }>(`${P}/scoring-rubrics`).then((r) => r.scoringRubrics) : null,
    [P],
  );
  const [todaySrc, reloadToday] = useSource(
    ready ? () => api.get<{ leads: QueueLead[] }>(`${P}/priority-queue/today`).then((r) => r.leads) : null,
    [P],
  );
  const [scoredSrc, reloadScored] = useSource(
    ready
      ? () =>
          api
            .get<{ total: number }>(`${P}/priority-queue?minScore=0&pageSize=1`)
            .then((r) => r.total)
      : null,
    [P],
  );
  const [allLeadsSrc, reloadAllLeads] = useSource(
    ready ? () => api.get<{ leads: QueueLead[] }>(`${P}/priority-queue?pageSize=100`).then((r) => r.leads) : null,
    [P],
  );

  const profile = dataOf(profileSrc);
  const icpProfiles = dataOf(icpSrc) ?? [];
  const primaryIcp = icpProfiles.find((p) => p.is_primary) ?? icpProfiles[0] ?? null;
  const sources = dataOf(sourcesSrc) ?? [];
  const organizations = dataOf(orgsSrc);
  const rubrics = dataOf(rubricsSrc);
  const todayLeads = dataOf(todaySrc);
  const scoredCount = dataOf(scoredSrc);
  const allLeads = dataOf(allLeadsSrc);

  const loading = profileSrc.status === "loading" && orgsSrc.status === "loading" && rubricsSrc.status === "loading";

  const discoveredCount = organizations?.length ?? null;
  const discoveredCountLabel = discoveredCount === null ? null : discoveredCount >= 200 ? "200+" : String(discoveredCount);

  const step1Done = (discoveredCount ?? 0) > 0;
  const step2Done = (rubrics?.length ?? 0) > 0;
  const step3Done = (scoredCount ?? 0) > 0;

  // Suggested discovery inputs, derived only from real saved data — never
  // invented. resolveDiscoveryIndustry never falls back to an unrelated
  // supported category (the old "education" -> "restaurant" bug) — it
  // either finds a genuine match/alias, or carries the saved industry text
  // through as a custom search term.
  const industryResolution = resolveDiscoveryIndustry(profile?.industry);
  const suggestedGeography =
    (profile?.target_markets ?? []).find((m) => m.trim().length > 0) ??
    (isRealGeography(primaryIcp?.firmographics.geographies?.[0]) ? primaryIcp!.firmographics.geographies![0] : null);

  const [industryInput, setIndustryInput] = useState<string>(industryResolution.industry);
  const [industryIsCustom, setIndustryIsCustom] = useState(industryResolution.mode === "custom");
  const [geographyInput, setGeographyInput] = useState(suggestedGeography ?? "");
  // Re-seed once the real data actually arrives (initial state above runs
  // before either fetch resolves).
  const resolvedIndustryValue = industryResolution.industry;
  const resolvedIndustryMode = industryResolution.mode;
  useMemo(() => {
    setIndustryInput(resolvedIndustryValue);
    setIndustryIsCustom(resolvedIndustryMode === "custom");
    if (suggestedGeography) setGeographyInput(suggestedGeography);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedIndustryValue, resolvedIndustryMode, suggestedGeography]);

  // --- Section 1: discover prospects, inline — create a source only if a
  // matching one doesn't already exist, then run it. Never leaves this page. ---
  const [findingCustomers, setFindingCustomers] = useState(false);
  const [runningSourceId, setRunningSourceId] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [lastRunResult, setLastRunResult] = useState<DiscoveryRunResult | null>(null);

  const matchingSource =
    sources.find(
      (s) =>
        (s.config.industry ?? "").trim().toLowerCase() === industryInput.trim().toLowerCase() &&
        (s.config.geography ?? "").trim().toLowerCase() === geographyInput.trim().toLowerCase(),
    ) ?? null;

  async function runDiscoverySource(sourceId: string) {
    const result = await api.post<DiscoveryRunResult>(`${P}/discovery-sources/${sourceId}/run`);
    setLastRunResult(result);
    reloadOrgs();
  }

  async function handleRunExistingSource(sourceId: string) {
    setRunError(null);
    setLastRunResult(null);
    setRunningSourceId(sourceId);
    try {
      await runDiscoverySource(sourceId);
    } catch (err) {
      setRunError(err instanceof ApiError ? err.message : "This discovery run failed.");
    } finally {
      setRunningSourceId(null);
    }
  }

  async function handleFindCustomers() {
    const industryValue = industryInput.trim();
    if (!industryValue) {
      setRunError("Enter an industry or search term first.");
      return;
    }
    setRunError(null);
    setLastRunResult(null);
    setFindingCustomers(true);
    try {
      let sourceId = matchingSource?.id ?? null;
      if (!sourceId) {
        const created = await api.post<{ discoverySource: DiscoverySource }>(`${P}/discovery-sources`, {
          connectorType: "public_directory",
          name: geographyInput.trim() ? `${industryValue} in ${geographyInput.trim()}` : industryValue,
          config: { industry: industryValue, geography: geographyInput.trim() },
        });
        sourceId = created.discoverySource.id;
        reloadSources();
      }
      await runDiscoverySource(sourceId);
    } catch (err) {
      setRunError(err instanceof ApiError ? err.message : "Could not run prospect discovery.");
    } finally {
      setFindingCustomers(false);
    }
  }

  // --- Section 2: discovered organizations — filters applied client-side
  // over the one already-fetched (up to 200) page; this is a guided
  // workflow view, not the full-filtering admin page (DiscoveryPage.tsx,
  // reachable via "Advanced discovery settings", round-trips to the server
  // for heavier filtering needs). ---
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState<DiscoveredOrganizationStatus | "">("");
  const [sourceConfidenceFilter, setSourceConfidenceFilter] = useState<SourceConfidence | "">("");
  const [providerFilter, setProviderFilter] = useState("");
  const [minLeadScoreFilter, setMinLeadScoreFilter] = useState("");

  const availableProviders = useMemo(() => Array.from(new Set(sources.map((s) => s.connector_type))), [sources]);

  const filtersActive = Boolean(statusFilter || sourceConfidenceFilter || providerFilter || minLeadScoreFilter.trim());

  const filteredOrganizations = useMemo(() => {
    if (!organizations) return null;
    const minScore = minLeadScoreFilter.trim() ? Number(minLeadScoreFilter) : null;
    return organizations.filter((o) => {
      if (statusFilter && o.status !== statusFilter) return false;
      if (sourceConfidenceFilter && o.source_confidence !== sourceConfidenceFilter) return false;
      if (providerFilter) {
        const src = sources.find((s) => s.id === o.discovery_source_id);
        if (!src || src.connector_type !== providerFilter) return false;
      }
      if (minScore !== null && Number.isFinite(minScore)) {
        if (o.lead_score === null || o.lead_score < minScore) return false;
      }
      return true;
    });
  }, [organizations, sources, statusFilter, sourceConfidenceFilter, providerFilter, minLeadScoreFilter]);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [bulkPromoting, setBulkPromoting] = useState(false);
  const [bulkResult, setBulkResult] = useState<BulkPromoteResponse | null>(null);

  const selectableOrgIds = (filteredOrganizations ?? []).filter((o) => o.status === "new").map((o) => o.id);
  const allSelectableSelected = selectableOrgIds.length > 0 && selectableOrgIds.every((id) => selectedIds.has(id));

  function toggleSelected(organizationId: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(organizationId)) next.delete(organizationId);
      else next.add(organizationId);
      return next;
    });
  }

  function toggleSelectAll() {
    setSelectedIds((prev) =>
      allSelectableSelected || prev.size === 0 ? new Set(allSelectableSelected ? [] : selectableOrgIds) : new Set(selectableOrgIds),
    );
  }

  async function reloadAfterPromote() {
    await Promise.all([reloadOrgs(), reloadToday(), reloadScored(), reloadAllLeads()]);
  }

  async function handlePromote(organizationId: string) {
    setPromoteError(null);
    setPromotingId(organizationId);
    try {
      await api.post(`${P}/discovered-organizations/${organizationId}/promote-to-lead`);
      await reloadAfterPromote();
    } catch (err) {
      setPromoteError(err instanceof ApiError ? err.message : "Could not promote this organization to a lead.");
    } finally {
      setPromotingId(null);
    }
  }

  async function promoteIds(ids: string[]) {
    if (ids.length === 0) return;
    setPromoteError(null);
    setBulkResult(null);
    setBulkPromoting(true);
    try {
      const result = await api.post<BulkPromoteResponse>(`${P}/discovered-organizations/bulk-promote`, {
        items: ids.map((organizationId) => ({ organizationId })),
      });
      setBulkResult(result);
      setSelectedIds(new Set());
      await reloadAfterPromote();
    } catch (err) {
      setPromoteError(err instanceof ApiError ? err.message : "Could not promote the selected organizations.");
    } finally {
      setBulkPromoting(false);
    }
  }

  // --- Section 3: create a recommended rubric from real saved data ---
  const [creatingRubric, setCreatingRubric] = useState(false);
  const [rubricError, setRubricError] = useState<string | null>(null);

  async function handleCreateRecommendedRubric() {
    if (!ready) return;
    setRubricError(null);
    setCreatingRubric(true);
    try {
      const criteria: RubricCriterion[] = [
        {
          key: "industry_fit",
          label: `Industry fit${profile?.industry ? ` (${profile.industry})` : ""}`,
          weight: 25,
          description: "This lead's company matches the industry you sell to.",
        },
        {
          key: "geography_fit",
          label: `Geography fit${suggestedGeography ? ` (${suggestedGeography})` : ""}`,
          weight: 20,
          description: "This lead is located in a market you target.",
        },
        { key: "company_size_fit", label: "Company size fit", weight: 20, description: "This lead's company size matches your ideal customer." },
        { key: "customer_need", label: "Customer need match", weight: 20, description: "Evidence this lead has the need your product/service addresses." },
        { key: "contact_quality", label: "Verified contact available", weight: 15, description: "A named, verified decision-maker contact is on file." },
      ];
      await api.post(`${P}/scoring-rubrics`, {
        name: "Recommended rubric",
        criteria,
        isActive: true,
      });
      reloadRubrics();
    } catch (err) {
      setRubricError(err instanceof ApiError ? err.message : "Could not create the recommended rubric.");
    } finally {
      setCreatingRubric(false);
    }
  }

  // --- Section 4: score every unscored lead, one real recompute call per
  // lead (there is no bulk/automatic recompute endpoint in this codebase —
  // see apps/api/src/routes/scoring.ts, which only exposes
  // POST /lead-scores/:leadId/recompute). ---
  const [scoringAll, setScoringAll] = useState(false);
  const [scoreAllResult, setScoreAllResult] = useState<{ scored: number; failed: number } | null>(null);
  const [scoreAllError, setScoreAllError] = useState<string | null>(null);

  const unscoredLeads = (allLeads ?? []).filter((l) => l.score === null);
  const activeRubric = rubrics?.find((r) => r.is_active) ?? null;

  async function handleScoreAllUnscored() {
    if (!ready || unscoredLeads.length === 0) return;
    setScoreAllError(null);
    setScoreAllResult(null);
    setScoringAll(true);
    let scored = 0;
    let failed = 0;
    try {
      for (const lead of unscoredLeads) {
        try {
          await api.post(`${P}/lead-scores/${lead.id}/recompute`);
          scored += 1;
        } catch {
          failed += 1;
        }
      }
      setScoreAllResult({ scored, failed });
      reloadToday();
      reloadScored();
      reloadAllLeads();
    } catch (err) {
      setScoreAllError(err instanceof ApiError ? err.message : "Could not score the unscored leads.");
    } finally {
      setScoringAll(false);
    }
  }

  return (
    <Layout crumbs={moduleCrumbs(tenantId, projectId, "lead-generation-workflow")}>
      <div data-ui className="flex flex-col gap-4 font-sans">
        <PageHeader
          guideId="lead-generation-workflow"
          tenantId={tenantId}
          projectId={projectId}
          actions={
            <Button asChild variant="secondary">
              <Link to={`${P}/priority-queue`} className="no-underline">
                Open Priority Queue
              </Link>
            </Button>
          }
        />

        {loading ? (
          <>
            <Skeleton className="h-40 rounded-card" />
            <Skeleton className="h-40 rounded-card" />
            <Skeleton className="h-40 rounded-card" />
            <Skeleton className="h-40 rounded-card" />
          </>
        ) : (
          <>
            {sourcesSrc.status === "error" ? <InlineError message={sourcesSrc.message} onRetry={reloadSources} /> : null}
            {orgsSrc.status === "error" ? <InlineError message={orgsSrc.message} onRetry={reloadOrgs} /> : null}
            {rubricsSrc.status === "error" ? <InlineError message={rubricsSrc.message} onRetry={reloadRubrics} /> : null}
            {scoredSrc.status === "error" ? <InlineError message={scoredSrc.message} onRetry={reloadScored} /> : null}

            {/* Section 1 — Discover prospects */}
            <StepSection
              number={1}
              icon={<Compass className="size-4" aria-hidden="true" />}
              title="Discover prospects"
              done={step1Done}
              startHere={!step1Done}
              statusLabel={discoveredCountLabel === null ? "Loading…" : `${discoveredCountLabel} discovered organization(s)`}
            >
              <p className="text-body-sm text-muted-foreground">
                Search for real businesses that match your ideal customer, then bring the good ones in as leads.
              </p>

              {industryResolution.mode === "select" && industryResolution.aliased && profile?.industry ? (
                <p className="rounded-control bg-surface-sunken px-3 py-2 text-caption text-muted-foreground">
                  Your saved industry ("{profile.industry}") was mapped to the closest supported search category,
                  "{industryResolution.industry}" — your saved profile hasn't changed, this only affects what this
                  search looks for. Edit it below if you'd like, or switch to a custom search term.
                </p>
              ) : null}
              {industryResolution.mode === "custom" && industryResolution.reason === "no_match" ? (
                <p className="rounded-control bg-surface-sunken px-3 py-2 text-caption text-muted-foreground">
                  Your saved industry ("{profile?.industry}") isn't one of this provider's supported search
                  categories ({SUPPORTED_INDUSTRIES.join(", ")}) — the OpenStreetMap public-directory provider only
                  finds real-world physical business locations, so a purely online business may not be findable this
                  way at all. Your own text is used as a custom search term below; edit it, or pick a supported
                  category instead.
                </p>
              ) : null}

              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-end gap-3">
                  <label className="flex flex-col gap-1 text-body-sm">
                    <span className="font-medium text-foreground">Industry / search category</span>
                    {industryIsCustom ? (
                      <input
                        value={industryInput}
                        onChange={(e) => setIndustryInput(e.target.value)}
                        placeholder="e.g. education, online academy"
                        className="h-9 w-56 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                      />
                    ) : (
                      <select
                        value={industryInput}
                        onChange={(e) => setIndustryInput(e.target.value)}
                        className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                      >
                        {SUPPORTED_INDUSTRIES.map((i) => (
                          <option key={i} value={i}>
                            {i}
                          </option>
                        ))}
                      </select>
                    )}
                  </label>
                  <label className="flex flex-col gap-1 text-body-sm">
                    <span className="font-medium text-foreground">Geography</span>
                    <input
                      value={geographyInput}
                      onChange={(e) => setGeographyInput(e.target.value)}
                      placeholder="e.g. Austin"
                      className="h-9 w-48 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                    />
                  </label>
                  <Button onClick={handleFindCustomers} loading={findingCustomers} disabled={findingCustomers}>
                    Find Potential Customers
                    <ArrowRight aria-hidden="true" />
                  </Button>
                </div>
                <button
                  type="button"
                  className="text-left text-caption text-primary-text underline"
                  onClick={() => {
                    setIndustryIsCustom((prev) => !prev);
                    if (industryIsCustom) setIndustryInput(SUPPORTED_INDUSTRIES[0]);
                  }}
                >
                  {industryIsCustom ? "Choose from supported categories instead" : "Use a custom search term instead"}
                </button>
              </div>

              {runError ? <InlineError message={runError} /> : null}
              {lastRunResult ? (
                <p className="text-caption text-muted-foreground">
                  Last run found {lastRunResult.organizationsFound} organization(s): {lastRunResult.organizationsCreated}{" "}
                  new, {lastRunResult.organizationsDuplicate} already known.
                </p>
              ) : null}

              {sources.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <p className="text-caption font-semibold tracking-wide text-muted-foreground uppercase">Your discovery sources</p>
                  <ul className="flex flex-col gap-2">
                    {sources.map((s) => (
                      <li key={s.id} className="flex items-center justify-between gap-3 rounded-control bg-surface-sunken px-3 py-2.5">
                        <div className="min-w-0">
                          <p className="truncate text-body-sm font-medium text-foreground">{s.name}</p>
                          <p className="text-caption text-muted-foreground">
                            {s.config.industry ?? "?"} in {s.config.geography || "anywhere"}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <Badge tone={s.enabled ? "success" : "neutral"}>{s.enabled ? "enabled" : "disabled"}</Badge>
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => handleRunExistingSource(s.id)}
                            loading={runningSourceId === s.id}
                            disabled={!s.enabled || runningSourceId !== null || findingCustomers}
                          >
                            Run
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <SectionLink to={`${P}/discovery`}>Advanced discovery settings</SectionLink>
            </StepSection>

            {/* Section 2 — Discovered organizations */}
            <StepSection
              number={2}
              icon={<Compass className="size-4" aria-hidden="true" />}
              title="Discovered organizations"
              done={step1Done}
              startHere={false}
              statusLabel={discoveredCountLabel === null ? "Loading…" : `${discoveredCountLabel} total`}
            >
              {organizations === null ? (
                <SkeletonText lines={3} />
              ) : organizations.length === 0 ? (
                <Empty
                  title="No prospects discovered yet"
                  hint="Run discovery in Section 1 above to find real businesses that match your profile."
                />
              ) : (
                <>
                  <details
                    className="rounded-control border border-border-strong"
                    open={filtersOpen}
                    onToggle={(e) => setFiltersOpen((e.target as HTMLDetailsElement).open)}
                  >
                    <summary className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-body-sm font-medium text-foreground">
                      Advanced filters {filtersActive ? <Badge tone="brand">active</Badge> : null}
                      <ChevronDown className={cn("size-4 transition-transform", filtersOpen && "rotate-180")} aria-hidden="true" />
                    </summary>
                    <div className="flex flex-wrap gap-3 border-t border-border-strong px-3 py-3">
                      <label className="flex flex-col gap-1 text-body-sm">
                        <span className="text-caption text-muted-foreground">Status</span>
                        <select
                          value={statusFilter}
                          onChange={(e) => setStatusFilter(e.target.value as DiscoveredOrganizationStatus | "")}
                          className="h-8 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                        >
                          <option value="">Any</option>
                          {ORGANIZATION_STATUSES.map((s) => (
                            <option key={s} value={s}>
                              {ORG_STATUS_LABEL[s]}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="flex flex-col gap-1 text-body-sm">
                        <span className="text-caption text-muted-foreground">Confidence</span>
                        <select
                          value={sourceConfidenceFilter}
                          onChange={(e) => setSourceConfidenceFilter(e.target.value as SourceConfidence | "")}
                          className="h-8 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                        >
                          <option value="">Any</option>
                          {SOURCE_CONFIDENCES.map((c) => (
                            <option key={c} value={c}>
                              {c}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="flex flex-col gap-1 text-body-sm">
                        <span className="text-caption text-muted-foreground">Provider</span>
                        <select
                          value={providerFilter}
                          onChange={(e) => setProviderFilter(e.target.value)}
                          className="h-8 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                        >
                          <option value="">Any</option>
                          {availableProviders.map((p) => (
                            <option key={p} value={p}>
                              {p}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="flex flex-col gap-1 text-body-sm">
                        <span className="text-caption text-muted-foreground">Min lead score</span>
                        <input
                          type="number"
                          min={0}
                          max={100}
                          value={minLeadScoreFilter}
                          onChange={(e) => setMinLeadScoreFilter(e.target.value)}
                          placeholder="0-100"
                          className="h-8 w-24 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                        />
                      </label>
                    </div>
                  </details>

                  {promoteError ? <InlineError message={promoteError} /> : null}
                  {bulkResult ? (
                    <p className="text-caption text-muted-foreground">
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

                  {filteredOrganizations === null || filteredOrganizations.length === 0 ? (
                    <Empty
                      title="No organizations match these filters"
                      hint="Clear the filters above, or run discovery again in Section 1."
                    />
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={selectedIds.size === 0 || bulkPromoting}
                          onClick={() => void promoteIds(Array.from(selectedIds))}
                        >
                          {bulkPromoting ? "Promoting…" : `Add selected as leads (${selectedIds.size})`}
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={selectableOrgIds.length === 0 || bulkPromoting}
                          onClick={() => void promoteIds(selectableOrgIds)}
                        >
                          Import all eligible ({selectableOrgIds.length})
                        </Button>
                      </div>

                      <div className="overflow-x-auto rounded-control border border-border">
                        <table className="w-full text-body-sm">
                          <thead>
                            <tr className="border-b border-border bg-surface-sunken text-left text-caption text-muted-foreground uppercase">
                              <th className="w-9 px-3 py-2">
                                <input
                                  type="checkbox"
                                  checked={allSelectableSelected}
                                  disabled={selectableOrgIds.length === 0}
                                  onChange={toggleSelectAll}
                                  title="Select all eligible (status new) organizations"
                                />
                              </th>
                              <th className="px-3 py-2">Organization</th>
                              <th className="px-3 py-2">Category / Geography</th>
                              <th className="px-3 py-2">Source</th>
                              <th className="px-3 py-2">Confidence</th>
                              <th className="px-3 py-2">Status</th>
                              <th className="px-3 py-2">Lead score</th>
                              <th className="px-3 py-2"></th>
                            </tr>
                          </thead>
                          <tbody>
                            {filteredOrganizations.map((org) => {
                              const source = sources.find((s) => s.id === org.discovery_source_id) ?? null;
                              return (
                                <tr key={org.id} className="border-b border-border last:border-0">
                                  <td className="px-3 py-2 align-top">
                                    <input
                                      type="checkbox"
                                      checked={selectedIds.has(org.id)}
                                      disabled={org.status !== "new"}
                                      onChange={() => toggleSelected(org.id)}
                                    />
                                  </td>
                                  <td className="px-3 py-2 align-top">
                                    <a
                                      href={org.source_url}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="font-medium text-primary-text hover:underline"
                                    >
                                      {org.name}
                                    </a>
                                    <p className="text-caption text-muted-foreground">{org.domain ?? "—"}</p>
                                  </td>
                                  <td className="px-3 py-2 align-top text-muted-foreground">
                                    {source ? `${source.config.industry ?? "?"} · ${source.config.geography || "anywhere"}` : "—"}
                                  </td>
                                  <td className="px-3 py-2 align-top text-muted-foreground">{source?.name ?? "—"}</td>
                                  <td className="px-3 py-2 align-top">
                                    <Badge tone={CONFIDENCE_TONE[org.source_confidence]}>{org.source_confidence}</Badge>
                                  </td>
                                  <td className="px-3 py-2 align-top">
                                    <Badge tone={ORG_STATUS_TONE[org.status]}>{ORG_STATUS_LABEL[org.status]}</Badge>
                                  </td>
                                  <td className="px-3 py-2 align-top">{org.lead_score === null ? "—" : Math.round(org.lead_score)}</td>
                                  <td className="px-3 py-2 align-top">
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      disabled={org.status !== "new" || promotingId === org.id}
                                      onClick={() => void handlePromote(org.id)}
                                    >
                                      {promotingId === org.id ? "Adding…" : "Add as lead"}
                                    </Button>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                </>
              )}
            </StepSection>

            {/* Section 3 — Configure lead scoring */}
            <StepSection
              number={3}
              icon={<Star className="size-4" aria-hidden="true" />}
              title="Configure lead scoring"
              done={step2Done}
              startHere={step1Done && !step2Done}
              statusLabel={
                rubrics === null ? "Loading…" : step2Done ? `${rubrics.length} rubric(s) configured` : "No rubric yet"
              }
            >
              <p className="text-body-sm text-muted-foreground">
                Decide what makes a lead a good fit. Every criterion gets full points only when real evidence is found
                — no partial or guessed scores.
              </p>

              {rubrics && rubrics.length > 0 ? (
                <ul className="flex flex-col gap-2">
                  {rubrics.map((r) => (
                    <li
                      key={r.id}
                      className="flex items-center justify-between gap-3 rounded-control bg-surface-sunken px-3 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-body-sm font-medium text-foreground">{r.name}</p>
                        <p className="text-caption text-muted-foreground">{r.criteria.length} criteria</p>
                      </div>
                      <Badge tone={r.is_active ? "success" : "neutral"}>{r.is_active ? "active" : "inactive"}</Badge>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="rounded-control border border-dashed border-border-strong px-3 py-3">
                  <p className="text-body-sm font-medium text-foreground">Recommended rubric</p>
                  <p className="mt-0.5 text-caption text-muted-foreground">
                    Built from your saved business profile and ideal customer — industry fit, geography fit, company
                    size fit, customer need match, and verified contact available.
                  </p>
                </div>
              )}

              {rubricError ? <InlineError message={rubricError} /> : null}

              <div className="flex flex-wrap gap-2">
                {!step2Done ? (
                  <Button onClick={handleCreateRecommendedRubric} loading={creatingRubric} disabled={creatingRubric}>
                    Create recommended rubric
                  </Button>
                ) : null}
                <Button asChild variant="secondary">
                  <Link to={`${P}/discovery`} className="no-underline">
                    {step2Done ? "Edit in Prospect Discovery" : "Build your own rubric"}
                  </Link>
                </Button>
              </div>
            </StepSection>

            {/* Section 4 — Priority Queue */}
            <StepSection
              number={4}
              icon={<ListOrdered className="size-4" aria-hidden="true" />}
              title="Priority Queue"
              done={step3Done}
              startHere={step1Done && step2Done && !step3Done}
              statusLabel={scoredCount === null ? "Loading…" : `${scoredCount} scored lead(s)`}
            >
              <p className="text-body-sm text-muted-foreground">
                Once leads are scored, Priority Queue ranks them best-fit first so you always know who to contact
                next.
              </p>

              {unscoredLeads.length > 0 ? (
                <div className="flex flex-wrap items-center gap-3 rounded-control bg-surface-sunken px-3 py-2.5">
                  <p className="text-body-sm text-foreground">
                    {unscoredLeads.length} lead(s) have no score yet
                    {activeRubric ? "" : " — create or activate a rubric above first"}.
                  </p>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={handleScoreAllUnscored}
                    loading={scoringAll}
                    disabled={scoringAll || !activeRubric}
                  >
                    {scoreAllResult && scoreAllResult.failed > 0 ? "Retry failed lead(s)" : "Score unscored leads now"}
                  </Button>
                </div>
              ) : null}
              {scoreAllError ? <InlineError message={scoreAllError} /> : null}
              {scoreAllResult ? (
                <p className="text-caption text-muted-foreground">
                  Scored {scoreAllResult.scored} lead(s){scoreAllResult.failed > 0 ? `, ${scoreAllResult.failed} failed` : ""}.
                </p>
              ) : null}

              {todayLeads === null || allLeads === null || rubrics === null ? (
                <SkeletonText lines={3} />
              ) : todayLeads.length === 0 ? (
                (() => {
                  const empty = step3EmptyState({
                    hasActiveRubric: Boolean(activeRubric),
                    hasDiscoveredOrganizations: (discoveredCount ?? 0) > 0,
                    hasLeads: allLeads.length > 0,
                    unscoredLeadCount: unscoredLeads.length,
                    scoredLeadCount: scoredCount ?? 0,
                  });
                  return <Empty title={empty.title} hint={empty.hint} />;
                })()
              ) : (
                <ul className="flex flex-col gap-2">
                  {todayLeads.slice(0, 8).map((lead) => (
                    <li key={lead.id} className="rounded-control bg-surface-sunken px-3 py-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <Link
                            to={`${P}/leads/${lead.id}`}
                            className="truncate text-body-sm font-medium text-primary-text no-underline hover:underline"
                          >
                            {lead.name ?? lead.company ?? "Unnamed lead"}
                          </Link>
                          <p className="truncate text-caption text-muted-foreground">{lead.company ?? lead.email ?? "—"}</p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {lead.sourceConfidence ? <Badge tone={CONFIDENCE_TONE[lead.sourceConfidence]}>{lead.sourceConfidence}</Badge> : null}
                          <Badge tone="brand">{lead.score ? `${lead.score.totalScore}/100` : "not scored"}</Badge>
                        </div>
                      </div>
                      {lead.score?.whySummary ? (
                        <p className="mt-1.5 text-caption text-foreground">
                          <span className="font-medium">Why: </span>
                          {lead.score.whySummary}
                        </p>
                      ) : null}
                      {lead.score?.nextResearchNote ? (
                        <p className="mt-0.5 text-caption text-muted-foreground">
                          <span className="font-medium">Next step: </span>
                          {lead.score.nextResearchNote}
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}

              <div className="flex flex-wrap gap-2">
                <Button asChild variant="secondary">
                  <Link to={`${P}/priority-queue`} className="no-underline">
                    Open full Priority Queue
                    <ArrowRight aria-hidden="true" />
                  </Link>
                </Button>
                <Button asChild variant="secondary">
                  <Link to={`${P}/qualified-leads`} className="no-underline">
                    Open Qualified Lead Queue
                    <ArrowRight aria-hidden="true" />
                  </Link>
                </Button>
              </div>
            </StepSection>
          </>
        )}
      </div>
    </Layout>
  );
}

function StepSection({
  number,
  icon,
  title,
  done,
  startHere,
  statusLabel,
  children,
}: {
  number: number;
  icon: ReactNode;
  title: string;
  done: boolean;
  startHere: boolean;
  statusLabel: string;
  children: ReactNode;
}) {
  return (
    <Section
      title={`${number}. ${title}`}
      badge={
        done ? (
          <Badge tone="success">
            <Check aria-hidden="true" /> Done
          </Badge>
        ) : startHere ? (
          <Badge tone="brand">
            <Sparkles aria-hidden="true" /> Start here
          </Badge>
        ) : null
      }
      description={statusLabel}
      action={
        <span
          className={cn(
            "grid size-8 place-items-center rounded-control",
            done ? "bg-success-bg text-success-fg" : "bg-primary-soft text-primary-text",
          )}
          aria-hidden="true"
        >
          {icon}
        </span>
      }
    >
      <div className="flex flex-col gap-3">{children}</div>
    </Section>
  );
}
