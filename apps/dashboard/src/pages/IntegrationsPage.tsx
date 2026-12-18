import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { RefreshCw, Search as SearchIcon } from "lucide-react";
import { Layout } from "../components/Layout";
import { Button } from "../ui/Button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, StatCard, StatGrid } from "../ui/Card";
import { Badge } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { Input } from "../ui/Input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/Select";
import { SkeletonCards } from "../ui/Skeleton";
import { StateView, viewStateOf } from "../ui/StateView";
import { cn } from "../ui/cn";
import { api, ApiError } from "../api/client";
import type { IntegrationEntry, IntegrationHealthCheckResponse, Project } from "../api/types";
import { cardDescription, categoryLabel, providerIcon, REGISTRY_ONLY_NOTE } from "./integrations/providerMeta";
import { IntegrationStatusBadge } from "./integrations/IntegrationStatusBadge";
import { IntegrationConnectionDialog } from "./integrations/IntegrationConnectionDialog";

// This page lists the FULL provider registry from
// apps/api/src/routes/integrations.ts (16 providers today) — rendered
// entirely from that GET response, never a hardcoded shorter list. See
// apps/dashboard/src/pages/integrations/providerMeta.ts's doc comment for
// the verified real-vs-registry-only classification: 8 providers
// (listmonk/chatwoot/postiz/hunter/apollo/google/people_data_labs/
// abstract_api) have a real, working health-check client; clearbit/
// google_ads/meta_ads/whatsapp_business accept and encrypt a real
// per-tenant credential the same way but have no health-check client
// module yet (Test Connection honestly reports that); twenty/mautic/
// posthog/formbricks are pure registry-only placeholders.
type StatusFilter = "all" | "connected" | "needs_attention" | "pending" | "not_connected" | "registry_only";

export function IntegrationsPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();

  const [project, setProject] = useState<Project | null>(null);
  const [integrations, setIntegrations] = useState<IntegrationEntry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");

  const [selected, setSelected] = useState<IntegrationEntry | null>(null);

  const load = useCallback(
    async (opts: { silent?: boolean } = {}) => {
      if (!tenantId || !projectId) return;
      if (!opts.silent) setLoading(true);
      setLoadError(null);
      try {
        const [projectRes, integrationsRes] = await Promise.all([
          api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
          api.get<{ integrations: IntegrationEntry[]; note: string }>(
            `/tenants/${tenantId}/projects/${projectId}/integrations`,
          ),
        ]);
        setProject(projectRes.project);
        setIntegrations(integrationsRes.integrations);
      } catch (err) {
        setLoadError(err instanceof ApiError ? err.message : "Could not load integrations for this project.");
      } finally {
        if (!opts.silent) setLoading(false);
      }
    },
    [tenantId, projectId],
  );

  useEffect(() => {
    load();
  }, [load]);

  async function handleRefresh() {
    setRefreshing(true);
    await load({ silent: true });
    setRefreshing(false);
  }

  // Re-select the freshly-reloaded row (same identity by provider) so the
  // open dialog never shows stale status/config after Save or Test.
  const selectedProvider = selected?.provider ?? null;
  useEffect(() => {
    if (!selectedProvider || !integrations) return;
    const fresh = integrations.find((i) => i.provider === selectedProvider) ?? null;
    setSelected(fresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [integrations]);

  const categories = useMemo(() => {
    const set = new Set((integrations ?? []).map((i) => i.category));
    return Array.from(set).sort((a, b) => categoryLabel(a).localeCompare(categoryLabel(b)));
  }, [integrations]);

  // Every count below comes straight from the real GET response — never
  // invented or re-derived from a guess. "Connected & healthy" only counts
  // `status === "connected"`, which the backend sets exclusively after a
  // real passing health-check (see apps/api/src/routes/integrations.ts).
  const summary = useMemo(() => {
    const list = integrations ?? [];
    return {
      total: list.length,
      connected: list.filter((i) => i.real && i.status === "connected").length,
      needsAttention: list.filter((i) => i.real && i.status === "error").length,
      pending: list.filter((i) => i.real && i.status === "pending_setup").length,
      availableToConnect: list.filter((i) => i.real && i.status === "not_connected").length,
      registryOnly: list.filter((i) => !i.real).length,
    };
  }, [integrations]);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (integrations ?? []).filter((i) => {
      if (term && !i.label.toLowerCase().includes(term) && !i.provider.toLowerCase().includes(term)) return false;
      if (categoryFilter !== "all" && i.category !== categoryFilter) return false;
      switch (statusFilter) {
        case "registry_only":
          return !i.real;
        case "connected":
          return i.real && i.status === "connected";
        case "needs_attention":
          return i.real && i.status === "error";
        case "pending":
          return i.real && i.status === "pending_setup";
        case "not_connected":
          return i.real && i.status === "not_connected";
        default:
          return true;
      }
    });
  }, [integrations, search, categoryFilter, statusFilter]);

  function clearFilters() {
    setSearch("");
    setCategoryFilter("all");
    setStatusFilter("all");
  }

  const filtersActive = search.trim() !== "" || categoryFilter !== "all" || statusFilter !== "all";
  const viewState = viewStateOf({ loading, error: loadError, isEmpty: (integrations?.length ?? 0) === 0 });

  // navConfig.ts places "Integrations" under the Settings group, not inside
  // a tagged My Workspace section (see withSections()/WORKSPACE_SECTIONS
  // there) — so unlike most module pages this one does not use the shared
  // PageHeader/moduleCrumbs ("Workspace › Area › Page") pattern, which is
  // specifically for pages that belong to one of the four My Workspace
  // areas. navConfig.ts is owned by other concurrent work this session and
  // is intentionally left untouched.
  const crumbs = [
    { label: "Organizations", to: "/" },
    { label: "Organization", to: `/tenants/${tenantId}` },
    { label: project?.name ?? "...", to: `/tenants/${tenantId}/projects/${projectId}` },
    { label: "Integrations" },
  ];

  return (
    <Layout crumbs={crumbs} projectName={project?.name}>
      <header data-ui className="mb-4 flex flex-col gap-4 rounded-card border border-border bg-surface p-5 font-sans shadow-card lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 max-w-3xl">
          <h1 className="m-0 font-heading text-title-lg font-semibold text-foreground">Integrations</h1>
          <p className="mt-1.5 mb-0 text-body text-muted-foreground">
            Connect the tools your team uses to discover prospects, enrich contacts, manage campaigns and understand
            customer activity.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={handleRefresh} loading={refreshing}>
            <RefreshCw aria-hidden="true" />
            Refresh connections
          </Button>
        </div>
      </header>

      {integrations ? (
        <StatGrid className="mb-6">
          <StatCard label="Total integrations" value={summary.total} />
          <StatCard label="Connected & healthy" value={summary.connected} />
          <StatCard
            label="Needs attention"
            value={summary.needsAttention}
            badge={summary.needsAttention > 0 ? <Badge tone="danger">Check credentials</Badge> : undefined}
          />
          <StatCard label="Available to connect" value={summary.availableToConnect} help={`${summary.registryOnly} registry-only`} />
        </StatGrid>
      ) : null}

      <Card className="mb-6">
        <CardContent className="flex flex-col gap-3 pt-4 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="relative min-w-[220px] flex-1">
            <SearchIcon
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search integrations by name..."
              aria-label="Search integrations"
              className="pl-9"
            />
          </div>
          <Select value={categoryFilter} onValueChange={setCategoryFilter}>
            <SelectTrigger aria-label="Filter by category" className="w-full sm:w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All categories</SelectItem>
              {categories.map((c) => (
                <SelectItem key={c} value={c}>
                  {categoryLabel(c)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v as StatusFilter)}>
            <SelectTrigger aria-label="Filter by connection status" className="w-full sm:w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All statuses</SelectItem>
              <SelectItem value="connected">Connected & healthy</SelectItem>
              <SelectItem value="needs_attention">Needs attention</SelectItem>
              <SelectItem value="pending">Not yet verified</SelectItem>
              <SelectItem value="not_connected">Not connected</SelectItem>
              <SelectItem value="registry_only">Registry only</SelectItem>
            </SelectContent>
          </Select>
          {filtersActive ? (
            <Button variant="ghost" onClick={clearFilters}>
              Clear filters
            </Button>
          ) : null}
        </CardContent>
      </Card>

      <StateView
        state={viewState}
        loading={<SkeletonCards count={8} />}
        error={<ErrorState message={loadError ?? undefined} onRetry={() => load()} />}
        empty={
          <EmptyState
            title="No connections yet"
            description="Connect your first integration to extend your Growth workspace."
          />
        }
      >
        {filtered.length === 0 ? (
          <EmptyState
            title="No integrations match your search."
            action={
              <Button variant="secondary" onClick={clearFilters}>
                Clear filters
              </Button>
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {filtered.map((integration) => (
              <IntegrationCard
                key={integration.provider}
                integration={integration}
                onOpen={() => setSelected(integration)}
                onChanged={() => load({ silent: true })}
              />
            ))}
          </div>
        )}
      </StateView>

      {tenantId && projectId ? (
        <IntegrationConnectionDialog
          integration={selected}
          tenantId={tenantId}
          projectId={projectId}
          onOpenChange={(open) => {
            if (!open) setSelected(null);
          }}
          onChanged={() => load({ silent: true })}
        />
      ) : null}
    </Layout>
  );
}

function IntegrationCard({
  integration,
  onOpen,
  onChanged,
}: {
  integration: IntegrationEntry;
  onOpen: () => void;
  onChanged: () => void | Promise<void>;
}) {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const Icon = providerIcon(integration.provider, integration.category);
  const [testing, setTesting] = useState(false);
  const [quickHealth, setQuickHealth] = useState<IntegrationHealthCheckResponse | null>(null);
  const [quickError, setQuickError] = useState<string | null>(null);

  async function handleQuickTest() {
    if (!tenantId || !projectId) return;
    setTesting(true);
    setQuickError(null);
    try {
      const res = await api.post<IntegrationHealthCheckResponse>(
        `/tenants/${tenantId}/projects/${projectId}/integrations/${integration.provider}/health-check`,
      );
      setQuickHealth(res);
      await onChanged();
    } catch (err) {
      setQuickError(err instanceof ApiError ? err.message : "Could not run the health check.");
    } finally {
      setTesting(false);
    }
  }

  return (
    <Card className={cn("flex flex-col", !integration.real && "opacity-90")}>
      <CardHeader className="flex-row items-start justify-between gap-2 space-y-0">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className="flex size-9 shrink-0 items-center justify-center rounded-control bg-surface-muted text-muted-foreground [&_svg]:size-4.5"
            aria-hidden="true"
          >
            <Icon />
          </span>
          <CardTitle className="truncate text-title-sm">{integration.label}</CardTitle>
        </div>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <IntegrationStatusBadge integration={integration} />
          <Badge tone="outline">{categoryLabel(integration.category)}</Badge>
        </div>
        <CardDescription>{cardDescription(integration)}</CardDescription>
        {!integration.real ? <p className="m-0 text-caption text-muted-foreground">{REGISTRY_ONLY_NOTE}</p> : null}
        {integration.real && integration.hasSecret ? (
          <p className="m-0 text-caption text-muted-foreground">A credential is on file (encrypted, never shown).</p>
        ) : null}
        {quickHealth ? (
          <p className="m-0 text-caption text-muted-foreground">
            Just tested:{" "}
            {quickHealth.status === "connected"
              ? "connected"
              : quickHealth.status === "integration_not_yet_implemented"
                ? "not yet implemented"
                : quickHealth.status === "not_configured"
                  ? "not configured"
                  : "error"}
            {quickHealth.detail ? ` — ${quickHealth.detail}` : ""}
          </p>
        ) : null}
        {quickError ? <p className="m-0 text-caption text-danger-fg">{quickError}</p> : null}
      </CardContent>
      <CardFooter className="justify-start gap-2">
        {integration.real ? (
          <>
            <Button size="sm" onClick={onOpen}>
              {integration.status === "not_connected" ? "Configure Connection" : "Manage Connection"}
            </Button>
            {integration.status !== "not_connected" && tenantId && projectId ? (
              <Button size="sm" variant="secondary" loading={testing} onClick={handleQuickTest}>
                {integration.status === "error" ? "Retry Health Check" : "Test Connection"}
              </Button>
            ) : null}
          </>
        ) : (
          <Button size="sm" variant="secondary" disabled aria-disabled="true">
            Coming later
          </Button>
        )}
      </CardFooter>
    </Card>
  );
}
