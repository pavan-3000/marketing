import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Sparkles, PenLine, RefreshCw, X, Check, ChevronRight, BarChart3 } from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import { Layout } from "../components/Layout";
import { PageHeader, moduleCrumbs } from "../components/page/PageHeader";
import { WorkspaceTabs } from "../components/page/WorkspaceTabs";
import { engagementTabs } from "./engagement/engagementTabs";
import { Button } from "../ui/Button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, StatCard, StatGrid } from "../ui/Card";
import { Badge, type BadgeTone } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/Dialog";
import { DataTable, type DataTableFilter } from "../ui/DataTable";
import { ApproveCampaignDialog, RejectCampaignDialog } from "../components/campaigns/CampaignDecisionDialogs";
import { CreateCampaignWizard } from "../components/campaigns/CreateCampaignWizard";
import { CampaignPerformanceChart } from "../components/charts/CampaignPerformanceChart";
import { api, ApiError } from "../api/client";
import type {
  Approval,
  Campaign,
  CampaignGenerationResponse,
  CampaignIntelligence,
  CampaignPerformanceResponse,
  CampaignStatus,
  CampaignType,
  Project,
} from "../api/types";

/** Row shape returned by GET /tenants/:tenantId/approvals — same Approval
 * fields plus the campaign_id this endpoint includes (see
 * apps/api/src/routes/approvals.ts). Used only to find, per campaign, the
 * most recent real approval row (for the pending decision's id, and for an
 * honest approved/rejected date or reason once decided) — never a second
 * approval system. */
interface ApprovalRow extends Approval {
  campaign_id: string | null;
}

const STATUS_LABELS: Record<CampaignStatus, string> = {
  draft: "Draft",
  pending_approval: "Pending approval",
  approved: "Approved",
  rejected: "Rejected",
  archived: "Archived",
  queued: "Queued",
  running: "Active",
  published: "Active",
  sent: "Active",
  failed: "Failed",
  paused: "Paused",
  completed: "Completed",
};

const CAMPAIGN_TYPE_LABELS: Record<CampaignType, string> = {
  email_marketing: "Email marketing",
  social_media: "Social media",
  seo_content: "SEO & content",
  lead_generation: "Lead generation",
  competitor_alternative: "Competitor alternative",
  product_launch: "Product launch",
  customer_reactivation: "Customer reactivation",
  event: "Event",
  partnership: "Partnership",
  retargeting: "Retargeting",
  other: "Other",
};
const CAMPAIGN_TYPES = Object.keys(CAMPAIGN_TYPE_LABELS) as CampaignType[];

const campaignFilters: DataTableFilter[] = [
  {
    columnId: "status",
    label: "Status",
    options: (Object.keys(STATUS_LABELS) as CampaignStatus[]).map((s) => ({ label: STATUS_LABELS[s], value: s })),
  },
  {
    columnId: "campaign_type",
    label: "Type",
    options: CAMPAIGN_TYPES.map((t) => ({ label: CAMPAIGN_TYPE_LABELS[t], value: t })),
  },
];

function statusTone(status: Campaign["status"]): BadgeTone {
  switch (status) {
    case "draft":
      return "neutral";
    case "pending_approval":
      return "warning";
    case "approved":
      return "success";
    case "rejected":
    case "failed":
      return "danger";
    case "archived":
    case "completed":
      return "outline";
    case "queued":
    case "running":
    case "published":
    case "sent":
      return "brand";
    case "paused":
      return "warning";
    default:
      return "neutral";
  }
}

function confidenceTone(confidence: "low" | "medium" | "high"): BadgeTone {
  return confidence === "high" ? "success" : confidence === "medium" ? "warning" : "outline";
}

/** Exactly 1, 2, or 3 — no model/token/provider settings here (those stay in Settings). Default is 1 ("Recommended") since most users only need one proposal at a time. */
const QUANTITY_OPTIONS: { value: 1 | 2 | 3; label: string; hint: string | null }[] = [
  { value: 1, label: "1 campaign", hint: "Recommended" },
  { value: 2, label: "2 campaigns", hint: null },
  { value: 3, label: "3 campaigns", hint: null },
];

/** Honest summary of which real business-intelligence sources were available vs. skipped — never claims a source was used when it wasn't. */
function dataSourceSummary(intelligence: CampaignIntelligence): { used: string; skipped: string } {
  const labels: Array<[keyof CampaignIntelligence["readiness"], string]> = [
    ["businessProfileAvailable", "business profile"],
    ["websiteAnalysisAvailable", "website analysis"],
    ["icpAvailable", "ICP profiles"],
    ["competitorInfoAvailable", "competitor intelligence"],
    ["prospectDataAvailable", "prospect/lead data"],
    ["historicalCampaignDataAvailable", "historical campaign performance"],
  ];
  const used = labels.filter(([key]) => intelligence.readiness[key]).map(([, label]) => label);
  const skipped = labels.filter(([key]) => !intelligence.readiness[key]).map(([, label]) => label);
  return { used: used.join(", "), skipped: skipped.join(", ") };
}

interface IcpOption {
  id: string;
  name: string;
}

export function CampaignsPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const navigate = useNavigate();

  const [project, setProject] = useState<Project | null>(null);
  const [campaigns, setCampaigns] = useState<Campaign[] | null>(null);
  const [icpOptions, setIcpOptions] = useState<IcpOption[]>([]);
  const [landingPages, setLandingPages] = useState<Array<{ id: string; slug: string; campaign_id: string | null }>>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  // --- Performance (KPI cards + chart) ---
  const [performance, setPerformance] = useState<CampaignPerformanceResponse | null>(null);
  const [performanceError, setPerformanceError] = useState<string | null>(null);
  const [rangeDays, setRangeDays] = useState<7 | 30 | 90>(30);
  const performanceSectionRef = useRef<HTMLDivElement | null>(null);

  // --- AI generation flow ---
  const [aiPanelOpen, setAiPanelOpen] = useState(false);
  const [intelligence, setIntelligence] = useState<CampaignIntelligence | null>(null);
  const [intelligenceLoading, setIntelligenceLoading] = useState(false);
  const [intelligenceError, setIntelligenceError] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [generationResult, setGenerationResult] = useState<CampaignGenerationResponse | null>(null);
  const [quantity, setQuantity] = useState<1 | 2 | 3>(1);
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [strategyCampaign, setStrategyCampaign] = useState<Campaign | null>(null);

  // --- Inline approve/reject review (stays on this page — no navigation) ---
  const [approvals, setApprovals] = useState<ApprovalRow[] | null>(null);
  const [approveTarget, setApproveTarget] = useState<{ campaign: Campaign; approvalId: string } | null>(null);
  const [rejectTarget, setRejectTarget] = useState<{ campaign: Campaign; approvalId: string } | null>(null);

  // --- Manual creation flow (guided wizard — see CreateCampaignWizard.tsx) ---
  const [wizardOpen, setWizardOpen] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const [projectRes, campaignsRes, icpRes, approvalsRes, landingPagesRes] = await Promise.all([
        api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
        api.get<{ campaigns: Campaign[] }>(`/tenants/${tenantId}/projects/${projectId}/campaigns`),
        api.get<{ icpProfiles: IcpOption[] }>(`/tenants/${tenantId}/projects/${projectId}/icp-profiles`),
        // Real, existing tenant-wide approvals queue (apps/api/src/routes/approvals.ts)
        // — reused as-is, not a parallel approval mechanism. Used only to find
        // each campaign's most recent approval row (for its id, and an honest
        // decided-date/reason once approved or rejected).
        api.get<{ approvals: ApprovalRow[] }>(`/tenants/${tenantId}/approvals`),
        // Real, existing landing pages (campaignId already supported there —
        // see routes/landingPages.ts) — used only to show each campaign's
        // connected landing page in the list below, never a second source.
        api.get<{ landingPages: Array<{ id: string; slug: string; campaign_id: string | null }> }>(
          `/tenants/${tenantId}/projects/${projectId}/landing-pages`,
        ),
      ]);
      setProject(projectRes.project);
      setCampaigns(campaignsRes.campaigns);
      setIcpOptions(icpRes.icpProfiles);
      setApprovals(approvalsRes.approvals);
      setLandingPages(landingPagesRes.landingPages);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load campaigns for this project.");
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const loadPerformance = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setPerformanceError(null);
    try {
      const to = new Date();
      const from = new Date(to.getTime() - (rangeDays - 1) * 24 * 60 * 60 * 1000);
      const isoDate = (d: Date) => d.toISOString().slice(0, 10);
      const res = await api.get<CampaignPerformanceResponse>(
        `/tenants/${tenantId}/projects/${projectId}/campaigns/performance?from=${isoDate(from)}&to=${isoDate(to)}`,
      );
      setPerformance(res);
    } catch (err) {
      setPerformanceError(err instanceof ApiError ? err.message : "Could not load campaign performance.");
    }
  }, [tenantId, projectId, rangeDays]);

  useEffect(() => {
    loadPerformance();
  }, [loadPerformance]);

  async function loadIntelligence() {
    if (!tenantId || !projectId) return;
    setIntelligenceLoading(true);
    setIntelligenceError(null);
    try {
      const res = await api.get<{ intelligence: CampaignIntelligence }>(
        `/tenants/${tenantId}/projects/${projectId}/campaigns/intelligence-readiness`,
      );
      setIntelligence(res.intelligence);
    } catch (err) {
      setIntelligenceError(err instanceof ApiError ? err.message : "Could not check what business intelligence is available.");
    } finally {
      setIntelligenceLoading(false);
    }
  }

  function openAiPanel() {
    setAiPanelOpen(true);
    if (!intelligence && !intelligenceLoading) void loadIntelligence();
  }

  async function handleGenerate() {
    if (!tenantId || !projectId) return;
    // Guards against a double-click/duplicate submission slipping through
    // before the Generate button's disabled state (Button's `loading` prop)
    // has actually re-rendered.
    if (generating) return;
    setGenerating(true);
    setGenerationResult(null);
    // A fresh key per click — sent once, and reused only if this exact
    // request is retried (never regenerated for a brand-new click) — so a
    // network retry or an accidental double-submit of the SAME click can
    // never create a second batch of draft campaigns. Same idempotency-key
    // convention as agent-runs' createRunSchema.idempotencyKey.
    const idempotencyKey = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    try {
      const res = await api.post<CampaignGenerationResponse>(`/tenants/${tenantId}/projects/${projectId}/campaigns/generate`, {
        quantity,
        idempotencyKey,
      });
      setGenerationResult(res);
      await load();
    } catch (err) {
      setGenerationResult({
        status: "error",
        message: err instanceof ApiError ? err.message : "Could not generate campaigns.",
        providerName: null,
        campaigns: [],
      });
    } finally {
      setGenerating(false);
    }
  }

  async function handleRegenerate(campaignId: string) {
    if (!tenantId || !projectId) return;
    setRegeneratingId(campaignId);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/campaigns/${campaignId}/regenerate`, {});
      await load();
    } catch (err) {
      setGenerationResult({
        status: "error",
        message: err instanceof ApiError ? err.message : "Could not regenerate this campaign.",
        providerName: null,
        campaigns: [],
      });
    } finally {
      setRegeneratingId(null);
    }
  }

  async function handleReject(campaignId: string) {
    if (!tenantId || !projectId) return;
    setRejectingId(campaignId);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/campaigns/${campaignId}/reject`, {});
      await load();
    } catch {
      // surfaced via a reload failure if it actually mattered; keep this
      // action low-ceremony since rejecting a draft proposal is low-risk.
    } finally {
      setRejectingId(null);
    }
  }

  /**
   * Records a real approve/reject decision via the existing approvals
   * decision endpoint (POST /tenants/:tenantId/approvals/:approvalId/decision
   * — apps/api/src/routes/approvals.ts), which is also the ONLY place a
   * campaign's own status actually flips to approved/rejected. Never
   * optimistic: the dialog stays open and shows the real error on failure,
   * and only reloads real data (campaigns + approvals) on a genuine 2xx.
   * This never triggers any send/publish side effect — there is no such
   * integration in this codebase yet.
   */
  async function decideApproval(approvalId: string, decision: "approved" | "rejected", notes: string) {
    await api.post(`/tenants/${tenantId}/approvals/${approvalId}/decision`, {
      decision,
      notes: notes || undefined,
    });
    await load();
  }

  async function handleSubmitForApproval(campaignId: string) {
    if (!tenantId || !projectId) return;
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/campaigns/${campaignId}/submit-for-approval`);
      await load();
    } catch (err) {
      setCreateError(err instanceof ApiError ? err.message : "Could not submit this campaign for approval.");
    }
  }

  if (loadError) {
    return (
      <Layout crumbs={moduleCrumbs(tenantId, projectId, "campaigns")} projectName={project?.name}>
        <ErrorState message={loadError} onRetry={load} />
      </Layout>
    );
  }

  const aiDraftProposals = (campaigns ?? []).filter((c) => c.status === "draft" && c.generation_source === "ai");
  const otherCampaigns = (campaigns ?? []).filter((c) => !(c.status === "draft" && c.generation_source === "ai"));

  // The most recent real approval row per campaign (by requested_at) — used
  // to find a pending approval's id for inline decisions, and to show an
  // honest decided date/reason once approved/rejected. Real data only
  // (GET /tenants/:tenantId/approvals, apps/api/src/routes/approvals.ts) —
  // never fabricated when no approval row exists for a campaign (e.g. a
  // campaign rejected before ever being submitted via POST .../reject).
  const latestApprovalByCampaign = new Map<string, ApprovalRow>();
  for (const a of approvals ?? []) {
    if (!a.campaign_id) continue;
    const existing = latestApprovalByCampaign.get(a.campaign_id);
    if (!existing || new Date(a.requested_at).getTime() > new Date(existing.requested_at).getTime()) {
      latestApprovalByCampaign.set(a.campaign_id, a);
    }
  }

  const landingPageByCampaign = new Map(landingPages.filter((lp) => lp.campaign_id).map((lp) => [lp.campaign_id as string, lp]));
  const performanceByCampaign = new Map((performance?.byCampaign ?? []).map((r) => [r.campaignId, r]));

  const campaignColumns = buildCampaignColumns({
    navigate,
    tenantId,
    projectId,
    latestApprovalByCampaign,
    landingPageByCampaign,
    performanceByCampaign,
    onApprove: (campaign, approvalId) => setApproveTarget({ campaign, approvalId }),
    onReject: (campaign, approvalId) => setRejectTarget({ campaign, approvalId }),
  });

  return (
    <Layout
      crumbs={moduleCrumbs(tenantId, projectId, "campaigns")}
      projectName={project?.name}
      secondaryNav={<WorkspaceTabs items={engagementTabs(tenantId, projectId)} activeId="campaigns" />}
    >
      <PageHeader
        guideId="campaigns"
        tenantId={tenantId}
        projectId={projectId}
        actions={
          <>
            <Button onClick={() => setWizardOpen(true)}>
              <Sparkles aria-hidden="true" />
              Create campaign
            </Button>
            <Button
              variant="secondary"
              onClick={() => performanceSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
            >
              <BarChart3 aria-hidden="true" />
              View performance
            </Button>
          </>
        }
      />

      <div ref={performanceSectionRef} className="mb-6 flex flex-col gap-4">
        {performanceError ? (
          <ErrorState compact message={performanceError} onRetry={loadPerformance} />
        ) : performance ? (
          <>
            <StatGrid>
              <StatCard label="Total campaigns" value={performance.summary.totalCampaigns} help="All statuses, this project." />
              <StatCard label="Active campaigns" value={performance.summary.activeCampaigns} help={performance.summary.definitions.activeCampaigns} />
              <StatCard label="Leads generated" value={performance.summary.leadsGenerated} help={performance.summary.definitions.campaignLinkedLead} />
              <StatCard label="Qualified leads" value={performance.summary.qualifiedLeads} help="Of the leads above, reached a qualified status." />
              <StatCard
                label="Conversion rate"
                value={
                  performance.summary.conversionRate.value === "not_available"
                    ? "—"
                    : `${Math.round(performance.summary.conversionRate.value * 1000) / 10}%`
                }
                help={
                  performance.summary.conversionRate.value === "not_available"
                    ? performance.summary.conversionRate.reason
                    : performance.summary.definitions.conversionRate
                }
              />
              <StatCard
                label="Revenue attributed"
                value={`$${performance.summary.revenueAttributed.toLocaleString()}`}
                help={performance.summary.definitions.revenueAttributed}
              />
            </StatGrid>
            <Card>
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <CardTitle>Campaign performance</CardTitle>
                    <CardDescription>Visitors, leads and conversions across campaign-linked landing pages.</CardDescription>
                  </div>
                  <div className="flex gap-1.5" role="tablist" aria-label="Date range">
                    {([7, 30, 90] as const).map((days) => (
                      <button
                        key={days}
                        type="button"
                        role="tab"
                        aria-selected={rangeDays === days}
                        onClick={() => setRangeDays(days)}
                        className={`focus-ring rounded-control border px-2.5 py-1 text-body-sm font-medium transition-colors ${
                          rangeDays === days
                            ? "border-primary bg-primary-soft text-primary-text"
                            : "border-border-strong bg-surface text-foreground hover:bg-surface-muted"
                        }`}
                      >
                        {days}d
                      </button>
                    ))}
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                <CampaignPerformanceChart data={performance.timeseries} />
                <p className="m-0 mt-2 text-caption text-muted-foreground">
                  Total visitors in range: {performance.summary.totalVisitors.toLocaleString()}.
                </p>
              </CardContent>
            </Card>
          </>
        ) : (
          <StatGrid>
            {Array.from({ length: 6 }).map((_, i) => (
              <StatCard key={i} label="" value={null} loading />
            ))}
          </StatGrid>
        )}
      </div>

      {createError ? <ErrorState compact message={createError} className="mb-6" /> : null}

      <div className="mb-6 grid grid-cols-1 gap-4 md:grid-cols-2">
        <Card className={aiPanelOpen ? "border-primary" : undefined}>
          <CardHeader>
            <div className="flex items-center gap-2">
              <Sparkles className="size-5 text-primary-text" aria-hidden="true" />
              <CardTitle>AI Campaign Generator</CardTitle>
            </div>
            <CardDescription>
              Analyze your business, website, competitors, customers and market opportunities to create personalized
              campaign strategies.
            </CardDescription>
          </CardHeader>
          <CardFooter className="justify-start">
            <Button onClick={openAiPanel}>
              <Sparkles aria-hidden="true" />
              Generate Campaigns with AI
            </Button>
          </CardFooter>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <PenLine className="size-5 text-muted-foreground" aria-hidden="true" />
              <CardTitle>Guided Campaign Creation</CardTitle>
            </div>
            <CardDescription>A step-by-step flow: basics, audience, landing page, channels, then review.</CardDescription>
          </CardHeader>
          <CardFooter className="justify-start">
            <Button variant="secondary" onClick={() => setWizardOpen(true)}>
              Create Campaign Manually
            </Button>
          </CardFooter>
        </Card>
      </div>

      {aiPanelOpen ? (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>Business intelligence readiness</CardTitle>
            <CardDescription>
              Before generating, here is what real data is available for this project. Nothing below is invented — a
              source marked unavailable will simply be skipped, and the proposals will say so honestly.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {intelligenceLoading ? (
              <p className="text-body text-muted-foreground">Checking available business intelligence…</p>
            ) : intelligenceError ? (
              <ErrorState compact message={intelligenceError} onRetry={loadIntelligence} />
            ) : intelligence ? (
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap gap-2">
                  <ReadinessChip label="Business profile" ok={intelligence.readiness.businessProfileAvailable} />
                  <ReadinessChip label="Website analysis" ok={intelligence.readiness.websiteAnalysisAvailable} />
                  <ReadinessChip label="ICP profiles" ok={intelligence.readiness.icpAvailable} />
                  <ReadinessChip label="Competitor intelligence" ok={intelligence.readiness.competitorInfoAvailable} />
                  <ReadinessChip label="Prospect data" ok={intelligence.readiness.prospectDataAvailable} />
                  <ReadinessChip label="Historical campaign data" ok={intelligence.readiness.historicalCampaignDataAvailable} />
                </div>
                <div className="flex flex-col gap-2">
                  <span className="text-body-sm font-medium text-foreground">How many proposals?</span>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Number of campaign proposals to generate">
                    {QUANTITY_OPTIONS.map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={quantity === option.value}
                        disabled={generating}
                        onClick={() => setQuantity(option.value)}
                        className={`focus-ring flex flex-col items-start gap-0.5 rounded-control border px-3 py-2.5 text-left transition-colors disabled:pointer-events-none disabled:opacity-55 ${
                          quantity === option.value
                            ? "border-primary bg-primary-soft text-primary-text"
                            : "border-border-strong bg-surface text-foreground hover:bg-surface-muted"
                        }`}
                      >
                        <span className="text-body font-medium">{option.label}</span>
                        {option.hint ? <span className="text-body-sm text-muted-foreground">{option.hint}</span> : null}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <Button onClick={handleGenerate} loading={generating}>
                    <Sparkles aria-hidden="true" />
                    {generating
                      ? `Analyzing your business data and preparing ${quantity} campaign proposal${quantity === 1 ? "" : "s"}…`
                      : `Generate ${quantity} campaign proposal${quantity === 1 ? "" : "s"}`}
                  </Button>
                </div>
                {generationResult && generationResult.status !== "ok" ? (
                  <ErrorState compact title={statusTitle(generationResult.status)} message={generationResult.message ?? undefined} />
                ) : null}
                {generationResult && generationResult.status === "ok" ? (
                  <div className="flex flex-col gap-1 rounded-control bg-success-bg px-3 py-2.5 text-body text-success-fg">
                    <p className="m-0">
                      Generated {generationResult.actualQuantity ?? generationResult.campaigns.length} of{" "}
                      {generationResult.requestedQuantity ?? quantity} requested campaign proposal(s) using{" "}
                      {generationResult.providerName ?? "the configured provider"}
                      {generationResult.modelUsed ? ` (${generationResult.modelUsed})` : ""}. Review them below.
                    </p>
                    {generationResult.message ? <p className="m-0 text-body-sm">{generationResult.message}</p> : null}
                    <p className="m-0 text-body-sm">
                      {generationResult.usage
                        ? `Token usage: ${generationResult.usage.inputTokens} in / ${generationResult.usage.outputTokens} out.`
                        : "Usage details unavailable."}
                    </p>
                    {intelligence ? (
                      <p className="m-0 text-body-sm">
                        Data sources used: {dataSourceSummary(intelligence).used || "none"}. Skipped (unavailable):{" "}
                        {dataSourceSummary(intelligence).skipped || "none"}.
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {aiDraftProposals.length > 0 ? (
        <section className="mb-6">
          <h2 className="mb-3 font-heading text-title-sm font-semibold text-foreground">Campaign proposals awaiting review</h2>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {aiDraftProposals.map((c) => (
              <ProposalCard
                key={c.id}
                campaign={c}
                onViewStrategy={() => setStrategyCampaign(c)}
                onEdit={() => navigate(`/tenants/${tenantId}/projects/${projectId}/campaigns/${c.id}`)}
                onRegenerate={() => handleRegenerate(c.id)}
                onReject={() => handleReject(c.id)}
                onSubmit={() => handleSubmitForApproval(c.id)}
                regenerating={regeneratingId === c.id}
                rejecting={rejectingId === c.id}
              />
            ))}
          </div>
        </section>
      ) : null}

      <section>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-heading text-title-sm font-semibold text-foreground">Your campaigns</h2>
        </div>
        {otherCampaigns.length === 0 && campaigns !== null ? (
          <EmptyState
            title="No campaigns yet"
            description="Generate one with AI, or create one manually, above."
            action={
              <Button onClick={() => setWizardOpen(true)}>
                <Sparkles aria-hidden="true" />
                Create campaign
              </Button>
            }
          />
        ) : (
          <DataTable
            label="Your campaigns"
            columns={campaignColumns}
            data={otherCampaigns}
            getRowId={(c) => c.id}
            loading={campaigns === null}
            searchPlaceholder="Search campaigns…"
            filters={campaignFilters}
            onRowClick={(c) => navigate(`/tenants/${tenantId}/projects/${projectId}/campaigns/${c.id}`)}
            empty={<EmptyState title="No campaigns match these filters" description="Try a different search or filter above." />}
          />
        )}
      </section>

      <CreateCampaignWizard
        open={wizardOpen}
        onOpenChange={setWizardOpen}
        tenantId={tenantId}
        projectId={projectId}
        icpOptions={icpOptions}
        onDone={() => {
          void load();
          void loadPerformance();
        }}
      />

      <ApproveCampaignDialog
        open={approveTarget !== null}
        onOpenChange={(open) => !open && setApproveTarget(null)}
        campaignName={approveTarget?.campaign.name ?? ""}
        details={
          approveTarget
            ? [
                { label: "Campaign", value: approveTarget.campaign.name },
                { label: "Audience", value: approveTarget.campaign.audience_description || "Not specified" },
                { label: "Channel", value: approveTarget.campaign.channel },
                { label: "Current status", value: approveTarget.campaign.status.replace("_", " ") },
              ]
            : []
        }
        onConfirm={async () => {
          if (!approveTarget) return;
          await decideApproval(approveTarget.approvalId, "approved", "");
        }}
      />

      <RejectCampaignDialog
        open={rejectTarget !== null}
        onOpenChange={(open) => !open && setRejectTarget(null)}
        campaignName={rejectTarget?.campaign.name ?? ""}
        onConfirm={async (reason) => {
          if (!rejectTarget) return;
          await decideApproval(rejectTarget.approvalId, "rejected", reason);
        }}
      />

      <Dialog open={strategyCampaign !== null} onOpenChange={(open) => !open && setStrategyCampaign(null)}>
        <DialogContent className="max-w-2xl">
          {strategyCampaign?.strategy ? (
            <>
              <DialogHeader>
                <DialogTitle>{strategyCampaign.strategy.campaignName}</DialogTitle>
                <DialogDescription>{strategyCampaign.strategy.whyRecommended}</DialogDescription>
              </DialogHeader>
              <div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto text-body-sm">
                <StrategyRow label="Primary objective" value={strategyCampaign.strategy.primaryObjective} />
                <StrategyRow label="Target ICP" value={strategyCampaign.strategy.targetIcp} />
                <StrategyRow label="Target audience" value={strategyCampaign.strategy.targetAudience} />
                <StrategyRow label="Customer problem" value={strategyCampaign.strategy.customerProblem} />
                <StrategyRow label="Proposed solution" value={strategyCampaign.strategy.proposedSolution} />
                <StrategyRow label="Value proposition" value={strategyCampaign.strategy.valueProposition} />
                <StrategyRow label="Competitive differentiation" value={strategyCampaign.strategy.competitiveDifferentiation} />
                <StrategyListRow label="Competitor evidence" items={strategyCampaign.strategy.competitorEvidence} />
                <StrategyListRow label="Recommended channels" items={strategyCampaign.strategy.recommendedChannels} />
                <StrategyRow label="Messaging angle" value={strategyCampaign.strategy.messagingAngle} />
                <StrategyListRow label="Content ideas" items={strategyCampaign.strategy.contentIdeas} />
                <StrategyRow label="Call to action" value={strategyCampaign.strategy.cta} />
                <StrategyRow label="Landing page recommendation" value={strategyCampaign.strategy.landingPageRecommendation} />
                <StrategyRow label="Lead magnet recommendation" value={strategyCampaign.strategy.leadMagnetRecommendation} />
                <StrategyRow label="Recommended timeline" value={strategyCampaign.strategy.recommendedTimeline} />
                <StrategyRow label="Suggested budget" value={strategyCampaign.strategy.suggestedBudget} />
                <StrategyListRow label="Success metrics" items={strategyCampaign.strategy.successMetrics} />
                <StrategyListRow label="Risks & assumptions" items={strategyCampaign.strategy.risksAndAssumptions} />
                <StrategyListRow label="Data sources used" items={strategyCampaign.strategy.dataSourcesUsed} />
                <div className="flex items-center gap-2 pt-1">
                  <span className="font-medium text-foreground">Confidence:</span>
                  <Badge tone={confidenceTone(strategyCampaign.strategy.confidence)}>{strategyCampaign.strategy.confidence}</Badge>
                </div>
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </Layout>
  );
}

function formatRate(rate: { value: number | "not_available" }): string {
  return typeof rate.value === "number" ? `${Math.round(rate.value * 1000) / 10}%` : "—";
}

/**
 * The redesigned "Your campaigns" table's columns — a module-level builder
 * (not a React component) so it's trivial to unit test in isolation from
 * the page's own data-fetching. Every value is real: landing page/
 * visitors/leads/conversion-rate come straight from the real lookups the
 * caller builds from GET .../campaigns/performance and GET
 * .../landing-pages — nothing here is estimated or invented.
 */
function buildCampaignColumns(deps: {
  navigate: ReturnType<typeof useNavigate>;
  tenantId?: string;
  projectId?: string;
  latestApprovalByCampaign: Map<string, ApprovalRow>;
  landingPageByCampaign: Map<string, { id: string; slug: string }>;
  performanceByCampaign: Map<string, { visitors: number; leads: number; conversionRate: { value: number | "not_available" } }>;
  onApprove: (campaign: Campaign, approvalId: string) => void;
  onReject: (campaign: Campaign, approvalId: string) => void;
}): ColumnDef<Campaign, unknown>[] {
  const { tenantId, projectId, latestApprovalByCampaign, landingPageByCampaign, performanceByCampaign, onApprove, onReject } = deps;
  return [
    {
      id: "name",
      accessorKey: "name",
      header: "Campaign",
      cell: ({ row }) => (
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <strong className="truncate text-body font-medium text-foreground">{row.original.name}</strong>
            {row.original.generation_source === "ai" ? (
              <Badge tone="brand">
                <Sparkles aria-hidden="true" />
                AI
              </Badge>
            ) : null}
          </div>
          {row.original.objective ? (
            <span className="line-clamp-1 text-body-sm text-muted-foreground">{row.original.objective}</span>
          ) : null}
        </div>
      ),
    },
    {
      id: "campaign_type",
      accessorKey: "campaign_type",
      header: "Type",
      cell: ({ row }) => (
        <span className="text-muted-foreground">
          {row.original.campaign_type ? CAMPAIGN_TYPE_LABELS[row.original.campaign_type] : "—"}
        </span>
      ),
    },
    {
      id: "status",
      accessorKey: "status",
      header: "Status",
      cell: ({ row }) => <Badge tone={statusTone(row.original.status)}>{STATUS_LABELS[row.original.status]}</Badge>,
    },
    {
      id: "landing_page",
      header: "Landing page",
      cell: ({ row }) => {
        const lp = landingPageByCampaign.get(row.original.id);
        if (!lp) return <span className="text-muted-foreground">Not connected</span>;
        return (
          <button
            type="button"
            className="truncate text-body-sm font-medium text-primary-text underline-offset-2 hover:underline"
            onClick={(e) => {
              e.stopPropagation();
              deps.navigate(`/tenants/${tenantId}/projects/${projectId}/landing-pages/${lp.id}`);
            }}
          >
            /{lp.slug}
          </button>
        );
      },
    },
    {
      id: "channel",
      accessorKey: "channel",
      header: "Channel",
      cell: ({ row }) => <span className="capitalize text-muted-foreground">{row.original.channel}</span>,
    },
    {
      id: "visitors",
      header: "Visitors",
      cell: ({ row }) => <span>{(performanceByCampaign.get(row.original.id)?.visitors ?? 0).toLocaleString()}</span>,
    },
    {
      id: "leads",
      header: "Leads",
      cell: ({ row }) => <span>{(performanceByCampaign.get(row.original.id)?.leads ?? 0).toLocaleString()}</span>,
    },
    {
      id: "conversion_rate",
      header: "Conversion",
      cell: ({ row }) => {
        const perf = performanceByCampaign.get(row.original.id);
        return <span>{perf ? formatRate(perf.conversionRate) : "—"}</span>;
      },
    },
    {
      id: "updated_at",
      accessorKey: "updated_at",
      header: "Last updated",
      cell: ({ row }) => <span className="text-muted-foreground">{new Date(row.original.updated_at).toLocaleDateString()}</span>,
    },
    {
      id: "actions",
      header: "",
      cell: ({ row }) => {
        const latestApproval = latestApprovalByCampaign.get(row.original.id) ?? null;
        const pendingApproval = latestApproval && latestApproval.status === "pending" ? latestApproval : null;
        return (
          <div className="flex items-center justify-end gap-2">
            {pendingApproval ? (
              <>
                <Button
                  size="sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    onApprove(row.original, pendingApproval.id);
                  }}
                >
                  Approve
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={(e) => {
                    e.stopPropagation();
                    onReject(row.original, pendingApproval.id);
                  }}
                >
                  Reject
                </Button>
              </>
            ) : null}
            <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
          </div>
        );
      },
    },
  ];
}

function statusTitle(status: CampaignGenerationResponse["status"]): string {
  switch (status) {
    case "not_configured":
      return "AI generation is not configured";
    case "budget_exceeded":
      return "Monthly AI budget reached";
    default:
      return "Generation failed";
  }
}

function ReadinessChip({ label, ok }: { label: string; ok: boolean }) {
  return (
    <Badge tone={ok ? "success" : "outline"}>
      {ok ? <Check aria-hidden="true" /> : <X aria-hidden="true" />}
      {label}
    </Badge>
  );
}

function StrategyRow({ label, value }: { label: string; value: string | null }) {
  return (
    <div>
      <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">{label}</p>
      <p className="m-0 mt-0.5 text-foreground">{value ?? "Not specified"}</p>
    </div>
  );
}

function StrategyListRow({ label, items }: { label: string; items: string[] }) {
  return (
    <div>
      <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">{label}</p>
      {items.length > 0 ? (
        <ul className="m-0 mt-0.5 list-disc pl-4 text-foreground">
          {items.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ul>
      ) : (
        <p className="m-0 mt-0.5 text-muted-foreground">None</p>
      )}
    </div>
  );
}

function ProposalCard({
  campaign,
  onViewStrategy,
  onEdit,
  onRegenerate,
  onReject,
  onSubmit,
  regenerating,
  rejecting,
}: {
  campaign: Campaign;
  onViewStrategy: () => void;
  onEdit: () => void;
  onRegenerate: () => void;
  onReject: () => void;
  onSubmit: () => void;
  regenerating: boolean;
  rejecting: boolean;
}) {
  const strategy = campaign.strategy;
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>{campaign.name}</CardTitle>
          {strategy ? <Badge tone={confidenceTone(strategy.confidence)}>{strategy.confidence} confidence</Badge> : null}
        </div>
        <CardDescription>{campaign.objective}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {strategy ? (
          <>
            <p className="m-0 text-body-sm text-foreground">
              <span className="font-medium">Why recommended: </span>
              {strategy.whyRecommended}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {strategy.dataSourcesUsed.map((s) => (
                <Badge key={s} tone="outline">
                  {s}
                </Badge>
              ))}
            </div>
          </>
        ) : null}
      </CardContent>
      <CardFooter className="flex-wrap justify-start gap-2">
        <Button size="sm" variant="secondary" onClick={onViewStrategy}>
          View strategy
        </Button>
        <Button size="sm" variant="secondary" onClick={onEdit}>
          Edit
        </Button>
        <Button size="sm" variant="secondary" onClick={onRegenerate} loading={regenerating}>
          <RefreshCw aria-hidden="true" />
          Regenerate
        </Button>
        <Button size="sm" variant="ghost" onClick={onReject} loading={rejecting}>
          Reject
        </Button>
        <Button size="sm" onClick={onSubmit}>
          Submit for approval
        </Button>
      </CardFooter>
    </Card>
  );
}
