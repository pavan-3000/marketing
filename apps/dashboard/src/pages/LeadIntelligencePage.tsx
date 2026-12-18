import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Search, Building2, Target, Radar, Users, ArrowRight, Sparkles } from "lucide-react";
import { Layout } from "../components/Layout";
import { PageHeader, moduleCrumbs } from "../components/page/PageHeader";
import { WorkspaceTabs } from "../components/page/WorkspaceTabs";
import { acquisitionTabs } from "./acquisition/acquisitionTabs";
import { Button } from "../ui/Button";
import { Card, CardContent, StatCard, StatGrid } from "../ui/Card";
import { Badge, type BadgeTone } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { Input } from "../ui/Input";
import { api, ApiError } from "../api/client";
import type {
  IcpFitClassification,
  LeadIntelligenceCompanyListResponse,
  LeadIntelligenceCompanySummary,
  LeadIntelligenceOverview,
  Project,
} from "../api/types";

// Real frontend for apps/api/src/routes/leadIntelligenceOverview.ts (company
// list + KPIs) and leadIntelligence.ts (per-company explain/enrich/icp-match/
// buying-signals, used on LeadIntelligenceDetailPage.tsx). Replaces the old
// "paste a Lead ID" lookup box entirely — every company below comes from a
// real `leads` row in this project; internal lead ids are used only for
// navigation, never shown.

const FIT_LABEL: Record<IcpFitClassification, string> = {
  strong: "Strong fit",
  potential: "Potential fit",
  weak: "Weak fit",
  poor: "Poor fit",
};
const FIT_TONE: Record<IcpFitClassification, BadgeTone> = {
  strong: "success",
  potential: "info",
  weak: "warning",
  poor: "danger",
};

interface IcpOption {
  id: string;
  name: string;
}

function formatDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString();
}

export function LeadIntelligencePage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const navigate = useNavigate();
  const P = `/tenants/${tenantId}/projects/${projectId}`;

  const [project, setProject] = useState<Project | null>(null);
  const [overview, setOverview] = useState<LeadIntelligenceOverview | null>(null);
  const [companies, setCompanies] = useState<LeadIntelligenceCompanySummary[] | null>(null);
  const [total, setTotal] = useState(0);
  const [icpOptions, setIcpOptions] = useState<IcpOption[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [industryFilter, setIndustryFilter] = useState("");
  const [icpFilter, setIcpFilter] = useState("");
  const [minScore, setMinScore] = useState("");
  const [hasSignalFilter, setHasSignalFilter] = useState<"" | "true" | "false">("");
  const [sort, setSort] = useState<"fit_score" | "recent">("fit_score");

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set("q", search.trim());
      if (industryFilter) params.set("industry", industryFilter);
      if (icpFilter) params.set("icpProfileId", icpFilter);
      if (minScore) params.set("minScore", minScore);
      if (hasSignalFilter) params.set("hasBuyingSignal", hasSignalFilter);
      params.set("sort", sort);
      params.set("pageSize", "50");

      const [projectRes, overviewRes, companiesRes, icpRes] = await Promise.all([
        api.get<{ project: Project }>(`${P}`),
        api.get<LeadIntelligenceOverview>(`${P}/lead-intelligence/overview`),
        api.get<LeadIntelligenceCompanyListResponse>(`${P}/lead-intelligence/companies?${params.toString()}`),
        api.get<{ icpProfiles: IcpOption[] }>(`${P}/icp-profiles`).catch(() => ({ icpProfiles: [] })),
      ]);
      setProject(projectRes.project);
      setOverview(overviewRes);
      setCompanies(companiesRes.companies);
      setTotal(companiesRes.total);
      setIcpOptions(icpRes.icpProfiles);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load Lead Intelligence for this project.");
    }
  }, [tenantId, projectId, P, search, industryFilter, icpFilter, minScore, hasSignalFilter, sort]);

  useEffect(() => {
    load();
  }, [load]);

  const industries = useMemo(() => {
    const set = new Set<string>();
    for (const c of companies ?? []) if (c.industry) set.add(c.industry);
    return Array.from(set).sort();
  }, [companies]);

  const hasAnyFilter = search.trim() || industryFilter || icpFilter || minScore || hasSignalFilter;
  const neverAnalyzed = overview !== null && overview.totalCompaniesAnalyzed === 0;

  return (
    <Layout
      crumbs={moduleCrumbs(tenantId, projectId, "lead-intelligence")}
      projectName={project?.name}
      secondaryNav={<WorkspaceTabs items={acquisitionTabs(tenantId, projectId)} activeId="lead-intelligence" />}
    >
      <div data-ui className="flex flex-col gap-4 font-sans">
        <PageHeader guideId="lead-intelligence" tenantId={tenantId} projectId={projectId} />

        {loadError ? (
          <ErrorState message={loadError} onRetry={load} compact />
        ) : (
          <>
            <StatGrid>
              <StatCard label="Companies analyzed" value={overview?.totalCompaniesAnalyzed ?? null} icon={<Building2 />} />
              <StatCard label="Strong ICP matches" value={overview?.strongIcpMatches ?? null} icon={<Target />} />
              <StatCard
                label="Companies with buying signals"
                value={overview?.companiesWithBuyingSignals ?? null}
                icon={<Radar />}
              />
              <StatCard label="Decision-makers identified" value={overview?.decisionMakersIdentified ?? null} icon={<Users />} />
            </StatGrid>

            <Card>
              <CardContent className="flex flex-col gap-4 p-5">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative min-w-[200px] flex-1">
                    <Search
                      className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground"
                      aria-hidden="true"
                    />
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Search companies and contacts"
                      className="h-9 pl-7"
                    />
                  </div>
                  <select
                    value={industryFilter}
                    onChange={(e) => setIndustryFilter(e.target.value)}
                    className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                  >
                    <option value="">All industries</option>
                    {industries.map((i) => (
                      <option key={i} value={i}>
                        {i}
                      </option>
                    ))}
                  </select>
                  <select
                    value={icpFilter}
                    onChange={(e) => setIcpFilter(e.target.value)}
                    className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                  >
                    <option value="">All ICP profiles</option>
                    {icpOptions.map((icp) => (
                      <option key={icp.id} value={icp.id}>
                        {icp.name}
                      </option>
                    ))}
                  </select>
                  <select
                    value={minScore}
                    onChange={(e) => setMinScore(e.target.value)}
                    className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                  >
                    <option value="">Any fit score</option>
                    <option value="80">80+ (Strong)</option>
                    <option value="60">60+ (Potential or better)</option>
                    <option value="40">40+ (Weak or better)</option>
                  </select>
                  <select
                    value={hasSignalFilter}
                    onChange={(e) => setHasSignalFilter(e.target.value as "" | "true" | "false")}
                    className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                  >
                    <option value="">Any buying signal status</option>
                    <option value="true">Has buying signals</option>
                    <option value="false">No buying signals yet</option>
                  </select>
                  <select
                    value={sort}
                    onChange={(e) => setSort(e.target.value as "fit_score" | "recent")}
                    className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                  >
                    <option value="fit_score">Sort: best fit first</option>
                    <option value="recent">Sort: most recent</option>
                  </select>
                </div>

                {companies === null ? (
                  <p className="text-body-sm text-muted-foreground">Loading...</p>
                ) : companies.length === 0 ? (
                  hasAnyFilter ? (
                    <EmptyState title="No companies match this filter" description="Try a different search, industry, ICP, or score threshold." />
                  ) : neverAnalyzed && total === 0 ? (
                    <EmptyState
                      icon={<Sparkles />}
                      title="No companies yet"
                      description="Find real businesses that match your ideal customer in Prospect Discovery, then come back here to see their fit, buying signals, and decision-makers."
                      action={
                        <Button onClick={() => navigate(`${P}/discovery`)}>
                          <Sparkles aria-hidden="true" />
                          Go to Prospect Discovery
                        </Button>
                      }
                    />
                  ) : (
                    <EmptyState title="No companies match this filter" description="Try a different search or filter." />
                  )
                ) : (
                  <div className="flex flex-col gap-2">
                    {companies.map((c) => (
                      <button
                        key={c.leadId}
                        type="button"
                        onClick={() => navigate(`${P}/lead-intelligence/${c.leadId}`)}
                        className="focus-ring flex flex-col gap-2 rounded-control border border-border bg-surface-sunken p-4 text-left transition-colors hover:bg-surface-muted sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="font-heading text-body font-semibold text-foreground">{c.name}</p>
                            {c.bestIcpMatch?.classification ? (
                              <Badge tone={FIT_TONE[c.bestIcpMatch.classification]}>
                                {FIT_LABEL[c.bestIcpMatch.classification]} ({c.bestIcpMatch.score}%)
                              </Badge>
                            ) : null}
                            {c.buyingSignalCount > 0 ? (
                              <Badge tone="brand">
                                <Radar aria-hidden="true" /> {c.buyingSignalCount} buying signal{c.buyingSignalCount === 1 ? "" : "s"}
                              </Badge>
                            ) : null}
                          </div>
                          <p className="mt-1 text-caption text-subtle-foreground">
                            {c.domain ?? c.email ?? "No domain or email on file"}
                            {c.industry ? ` · ${c.industry}` : ""}
                            {c.geography ? ` · ${c.geography}` : ""}
                          </p>
                          <p className="mt-1 text-caption text-subtle-foreground">
                            {c.contactCount} decision-maker{c.contactCount === 1 ? "" : "s"} found · last analyzed{" "}
                            {c.lastAnalyzedAt ? formatDate(c.lastAnalyzedAt) : "never"}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2 text-body-sm font-medium text-primary-text">
                          View intelligence
                          <ArrowRight className="size-4" aria-hidden="true" />
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </Layout>
  );
}

export default LeadIntelligencePage;
