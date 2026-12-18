import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Check, ChevronRight, RotateCcw, Sparkles } from "lucide-react";
import { Layout } from "../components/Layout";
import { EmptyState } from "../components/EmptyState";
import { ErrorBanner } from "../components/ErrorBanner";
import { Badge as UiBadge, Button, Card, CardContent, SkeletonText, cn } from "../ui";
import { api, ApiError } from "../api/client";
import type { Project } from "../api/types";

// Mirrors apps/api/src/lib/industryTemplates.ts's IndustryKey union exactly.
type IndustryKey = "education" | "saas" | "agency" | "local_services";

// Local shapes mirroring exactly what the relevant GET/POST routes return —
// never widened beyond what the route handlers actually send (apps/dashboard
// convention; see DiscoveryPage.tsx).
interface TemplatePreview {
  key: IndustryKey;
  label: string;
  valuePropositionPreview: string;
  icpProfileNames: string[];
  scoringCriteriaCount: number;
  sequenceStepCount: number;
}

interface ProjectProfile {
  industry: string | null;
  website_url: string | null;
  value_proposition: string | null;
  company_name: string | null;
  target_markets: string[] | null;
  goals: { description?: string } | null;
  metadata: {
    businessDescription?: string | null;
    productsServices?: string | null;
    customerSegments?: string | null;
    marketInformation?: string | null;
  } | null;
}

interface IcpProfileRow {
  id: string;
  name: string;
}

interface RubricRow {
  id: string;
  name: string;
  is_active: boolean;
}

interface SequenceListRow {
  id: string;
  name: string;
  is_active: boolean;
}

interface ApplyResult {
  icpProfilesCreated: IcpProfileRow[];
  notes: string[];
}

interface Recommendation {
  category: string;
  title: string;
  explanation: string;
  whyRelevant: string;
  evidence: string;
  expectedBenefit: string;
  priority: "high" | "medium" | "low";
  suggestedAction: string;
  requiresApproval: boolean;
}

interface RecommendationsProvenance {
  provider: string;
  model: string;
  generatedAt: string;
}

type RecommendationsState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "not_configured" | "no_profile" }
  | { status: "error"; message: string }
  | { status: "ok"; items: Recommendation[]; provenance: RecommendationsProvenance };

/** The real, current state of this project's onboarding-created records —
 * always re-fetched from the actual tables, never derived only from one
 * /apply response, so counts stay honest whether this is a first-time apply
 * or a later revisit. */
interface DoneViewModel {
  icpTotal: number;
  icpCreatedThisRun: number;
  icpNames: string[];
  rubric: { name: string; isActive: boolean } | null;
  sequence: { name: string; isActive: boolean; stepCount: number } | null;
  notes: string[];
}

type WizardStep = 1 | 2 | 3;

const WIZARD_STEP_LABELS = ["Website & offer", "Industry", "Review & apply"] as const;

/** Numbered-circle stepper for the wizard. `done` (the Done screen) shows every step complete. */
function WizardStepper({ step, done }: { step: WizardStep; done: boolean }) {
  return (
    <ol className="mb-6 flex items-start" aria-label="Onboarding steps">
      {WIZARD_STEP_LABELS.map((label, i) => {
        const state = done || i < step - 1 ? "done" : i === step - 1 ? "current" : "upcoming";
        return (
          <li key={label} className="flex flex-1 items-center last:flex-none">
            <div className="flex flex-col items-center gap-1.5">
              <span
                aria-current={state === "current" ? "step" : undefined}
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-full border-2 text-body-sm font-semibold",
                  state === "done" && "border-success bg-success-bg text-success-fg",
                  state === "current" && "border-primary-text bg-primary-soft text-primary-text",
                  state === "upcoming" && "border-border-strong bg-surface text-muted-foreground",
                )}
              >
                {state === "done" ? <Check className="size-4" aria-hidden="true" /> : i + 1}
              </span>
              <span
                className={cn(
                  "text-caption font-medium whitespace-nowrap",
                  state === "upcoming" ? "text-muted-foreground" : "text-foreground",
                )}
              >
                {label}
              </span>
            </div>
            {i < WIZARD_STEP_LABELS.length - 1 ? (
              <div
                aria-hidden="true"
                className={cn("mx-2 h-0.5 flex-1 rounded-full", state === "done" ? "bg-success" : "bg-border-strong")}
              />
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

const PRIORITY_TONE = { high: "danger", medium: "warning", low: "neutral" } as const;

function RecommendationRow({ item }: { item: Recommendation }) {
  return (
    <details className="group rounded-control border border-border px-4 py-3 open:bg-surface-muted">
      <summary className="flex cursor-pointer list-none items-center gap-2">
        <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
        <span className="flex-1 text-body-sm font-medium text-foreground">{item.title}</span>
        <UiBadge tone={PRIORITY_TONE[item.priority]}>{item.priority}</UiBadge>
      </summary>
      <div className="mt-3 flex flex-col gap-2 pl-6 text-body-sm text-muted-foreground">
        <p className="m-0">
          <span className="font-medium text-foreground">{item.category}: </span>
          {item.explanation}
        </p>
        <p className="m-0">
          <span className="font-medium text-foreground">Why: </span>
          {item.whyRelevant}
        </p>
        <p className="m-0">
          <span className="font-medium text-foreground">Evidence: </span>
          {item.evidence}
        </p>
        <p className="m-0">
          <span className="font-medium text-foreground">Expected benefit: </span>
          {item.expectedBenefit}
        </p>
        <p className="m-0">
          <span className="font-medium text-foreground">Suggested action: </span>
          {item.suggestedAction}
          {item.requiresApproval ? " (requires your approval before anything changes)" : ""}
        </p>
      </div>
    </details>
  );
}

function AiRecommendationsCard({ state, onRetry }: { state: RecommendationsState; onRetry: () => void }) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
            AI growth recommendations
          </p>
          {state.status === "ok" ? (
            <UiBadge tone="brand">
              <Sparkles className="size-3" aria-hidden="true" />
              AI-generated
            </UiBadge>
          ) : null}
        </div>

        {state.status === "idle" ? (
          <div className="flex flex-col gap-2">
            <EmptyState
              title="Not generated yet"
              hint="Generate business-specific growth recommendations from your saved profile using AI."
            />
            <Button type="button" variant="secondary" size="sm" onClick={onRetry} className="self-start">
              <Sparkles className="size-3.5" aria-hidden="true" />
              Generate using AI
            </Button>
          </div>
        ) : null}

        {state.status === "loading" ? <SkeletonText lines={4} /> : null}

        {state.status === "not_configured" ? (
          <EmptyState
            title="AI recommendations are currently unavailable."
            hint="Configure an AI provider to enable business-specific recommendations."
          />
        ) : null}

        {state.status === "no_profile" ? (
          <EmptyState title="Finish applying a template first" hint="AI recommendations need your saved business profile." />
        ) : null}

        {state.status === "error" ? (
          <div className="flex flex-col gap-2">
            <EmptyState title={state.message} />
            <Button type="button" variant="secondary" size="sm" onClick={onRetry} className="self-start">
              Retry
            </Button>
          </div>
        ) : null}

        {state.status === "ok" ? (
          <>
            <div className="flex flex-col gap-2">
              {state.items.map((item) => (
                <RecommendationRow key={item.category} item={item} />
              ))}
            </div>
            <p className="m-0 text-caption text-subtle-foreground">
              Generated by {state.provenance.provider} ({state.provenance.model}) at{" "}
              {new Date(state.provenance.generatedAt).toLocaleString()}.
            </p>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function OnboardingWizardPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const navigate = useNavigate();
  const tBase = `/tenants/${tenantId}/projects/${projectId}`;

  const [project, setProject] = useState<Project | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [checkingExisting, setCheckingExisting] = useState(true);
  const [reviewMode, setReviewMode] = useState(false);
  const [doneView, setDoneView] = useState<DoneViewModel | null>(null);

  const [step, setStep] = useState<WizardStep>(1);

  // Step 1 fields. Everything here is plain, manually-typed user input — no
  // automated website check or AI assist is wired into Step 1 in this pass
  // (see OnboardingWizardPage's module-level note below), so there is only
  // one honest source for all of it: "You entered this".
  const [website, setWebsite] = useState("");
  const [offer, setOffer] = useState("");
  const [businessName, setBusinessName] = useState("");
  const [businessDescription, setBusinessDescription] = useState("");
  const [productsServices, setProductsServices] = useState("");
  const [targetGeography, setTargetGeography] = useState("");
  const [businessGoals, setBusinessGoals] = useState("");
  const [customerSegments, setCustomerSegments] = useState("");
  const [marketInformation, setMarketInformation] = useState("");

  // Step 2 fields
  const [templates, setTemplates] = useState<TemplatePreview[] | null>(null);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<IndustryKey | null>(null);

  // Step 3 / submit
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  const [recommendations, setRecommendations] = useState<RecommendationsState>({ status: "idle" });

  const loadProject = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const res = await api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`);
      setProject(res.project);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load this project.");
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    loadProject();
  }, [loadProject]);

  const loadTemplates = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setTemplatesError(null);
    try {
      const res = await api.get<{ templates: TemplatePreview[] }>(
        `/tenants/${tenantId}/projects/${projectId}/onboarding/templates`,
      );
      setTemplates(res.templates);
    } catch (err) {
      setTemplatesError(err instanceof ApiError ? err.message : "Could not load industry templates.");
    }
  }, [tenantId, projectId]);

  /** Re-fetches the real, current ICP/rubric/sequence rows for this project —
   * the single source of truth for the Done screen's counts, whether we just
   * applied a template or the user is simply revisiting an already-onboarded
   * project. */
  const refreshDoneView = useCallback(
    async (notes: string[], icpCreatedThisRun: number) => {
      if (!tenantId || !projectId) return;
      const [icpRes, rubricRes, seqRes] = await Promise.all([
        api.get<{ icpProfiles: IcpProfileRow[] }>(`${tBase}/icp-profiles`),
        api.get<{ scoringRubrics: RubricRow[] }>(`${tBase}/scoring-rubrics`),
        api.get<{ sequences: SequenceListRow[] }>(`${tBase}/sequences`),
      ]);

      const rubric = rubricRes.scoringRubrics.find((r) => r.is_active) ?? rubricRes.scoringRubrics[0] ?? null;
      const sequenceRow = seqRes.sequences.find((s) => s.is_active) ?? seqRes.sequences[0] ?? null;

      let stepCount = 0;
      if (sequenceRow) {
        try {
          const detail = await api.get<{ steps: unknown[] }>(`${tBase}/sequences/${sequenceRow.id}`);
          stepCount = detail.steps.length;
        } catch {
          stepCount = 0;
        }
      }

      setDoneView({
        icpTotal: icpRes.icpProfiles.length,
        icpCreatedThisRun,
        icpNames: icpRes.icpProfiles.map((i) => i.name),
        rubric: rubric ? { name: rubric.name, isActive: rubric.is_active } : null,
        sequence: sequenceRow ? { name: sequenceRow.name, isActive: sequenceRow.is_active, stepCount } : null,
        notes,
      });
    },
    [tenantId, projectId, tBase],
  );

  const loadRecommendations = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setRecommendations({ status: "loading" });
    try {
      const res = await api.get<
        | { status: "not_configured" | "no_profile"; recommendations: [] }
        | { status: "error"; message: string; recommendations: [] }
        | { status: "ok"; recommendations: Recommendation[]; provenance: RecommendationsProvenance }
      >(`${tBase}/onboarding/ai-recommendations`);
      if (res.status === "ok") {
        setRecommendations({ status: "ok", items: res.recommendations, provenance: res.provenance });
      } else if (res.status === "error") {
        setRecommendations({ status: "error", message: res.message });
      } else {
        setRecommendations({ status: res.status });
      }
    } catch (err) {
      setRecommendations({
        status: "error",
        message: err instanceof ApiError ? err.message : "Could not load AI recommendations.",
      });
    }
  }, [tenantId, projectId, tBase]);

  // On mount: has this project already been onboarded? If so, show the Done
  // screen straight away instead of forcing step 1 again (and never create
  // duplicate ICPs/rubric/sequence just from revisiting this page).
  useEffect(() => {
    if (!tenantId || !projectId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await api.get<{ profile: ProjectProfile | null }>(`${tBase}/profile`);
        if (cancelled) return;
        if (res.profile?.industry) {
          setWebsite(res.profile.website_url ?? "");
          setOffer(res.profile.value_proposition ?? "");
          setSelectedKey(res.profile.industry as IndustryKey);
          setBusinessName(res.profile.company_name ?? "");
          setBusinessDescription(res.profile.metadata?.businessDescription ?? "");
          setProductsServices(res.profile.metadata?.productsServices ?? "");
          setTargetGeography((res.profile.target_markets ?? []).join(", "));
          setBusinessGoals(res.profile.goals?.description ?? "");
          setCustomerSegments(res.profile.metadata?.customerSegments ?? "");
          setMarketInformation(res.profile.metadata?.marketInformation ?? "");
          await Promise.all([refreshDoneView([], 0), loadTemplates()]);
        }
      } catch {
        // No profile yet (or it failed to load) — treat as a fresh wizard run.
      } finally {
        if (!cancelled) setCheckingExisting(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId]);

  // Deliberately NOT auto-fetched on reaching the done screen — this calls a
  // real LLM, so it only runs when the user clicks "Generate using AI" (see
  // AiRecommendationsCard's "idle" state below), never automatically.

  function handleStep1Submit(e: FormEvent) {
    e.preventDefault();
    setStep(2);
    if (templates === null) void loadTemplates();
  }

  function handleStep2Next() {
    if (!selectedKey) return;
    setStep(3);
  }

  async function handleApply() {
    if (!tenantId || !projectId || !selectedKey) return;
    setApplying(true);
    setApplyError(null);
    try {
      const res = await api.post<ApplyResult>(`${tBase}/onboarding/apply`, {
        website,
        offer,
        industryTemplate: selectedKey,
        businessName: businessName.trim() || undefined,
        businessDescription: businessDescription.trim() || undefined,
        productsServices: productsServices.trim() || undefined,
        targetGeography: targetGeography
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        businessGoals: businessGoals.trim() || undefined,
        customerSegments: customerSegments.trim() || undefined,
        marketInformation: marketInformation.trim() || undefined,
      });
      await refreshDoneView(res.notes, res.icpProfilesCreated.length);
      setReviewMode(false);
    } catch (err) {
      setApplyError(err instanceof ApiError ? err.message : "Could not apply this template.");
    } finally {
      setApplying(false);
    }
  }

  const selectedTemplate = templates?.find((t) => t.key === selectedKey) ?? null;

  function enterReviewMode() {
    setStep(1);
    setReviewMode(true);
    if (templates === null) void loadTemplates();
  }

  function nextRecommendedAction(view: DoneViewModel): { label: string; to: string } {
    if (view.icpTotal === 0) return { label: "Review your ideal customer profiles", to: `${tBase}/discovery` };
    if (!view.sequence || view.sequence.stepCount === 0) {
      return { label: "Complete your outreach sequence", to: `${tBase}/workflow-automation` };
    }
    // The scoring rubric no longer has its own page — it's a drawer reachable from Lead Discovery/Priority Queue.
    if (!view.rubric) return { label: "Configure your lead scoring", to: `${tBase}/discovery` };
    return { label: "Discover your first prospects", to: `${tBase}/discovery` };
  }

  const showDone = !checkingExisting && doneView !== null && !reviewMode;
  const showWizardSteps = !checkingExisting && (doneView === null || reviewMode);

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: "Organization", to: `/tenants/${tenantId}` },
        { label: project?.name ?? "...", to: tBase },
        { label: "Onboarding" },
      ]}
      projectName={project?.name}
    >
      <ErrorBanner message={loadError} />

      <section className="panel mx-auto max-w-[960px]">
        <h1>Onboarding wizard</h1>

        {checkingExisting ? (
          <SkeletonText lines={4} />
        ) : (
          <>
            {showDone ? (
              <div className="mb-4 flex flex-col gap-2 rounded-card border border-success bg-success-bg px-4 py-3 text-success-fg">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="m-0 text-title-sm font-semibold">Your workspace is ready!</p>
                  <UiBadge tone="success">
                    <Check className="size-3" aria-hidden="true" />
                    Setup completed
                  </UiBadge>
                </div>
                <p className="m-0 text-body-sm">
                  Your business workspace has been configured. Your growth tools are ready for the next step.
                </p>
              </div>
            ) : (
              <p className="callout">
                Enter the website and offer, pick an industry, and this pre-fills the project profile, an ICP, a starter
                scoring rubric, and an outreach sequence — all editable afterward.
              </p>
            )}

            {showDone ? (
              <div className="mb-6 flex flex-wrap gap-2">
                <UiBadge tone="outline" className="max-w-[320px] truncate">
                  {website}
                </UiBadge>
                <UiBadge tone="outline">{selectedTemplate?.label ?? selectedKey}</UiBadge>
              </div>
            ) : null}

            {showWizardSteps && reviewMode ? (
              <div className="mb-4">
                <Button type="button" variant="ghost" size="sm" onClick={() => setReviewMode(false)}>
                  Cancel and keep current setup
                </Button>
              </div>
            ) : null}

            <WizardStepper step={step} done={showDone} />
          </>
        )}

        {showWizardSteps && step === 1 ? (
          <form className="form" onSubmit={handleStep1Submit}>
            <div className="mb-2 flex items-center gap-2">
              <UiBadge tone="outline">You entered this</UiBadge>
              <span className="text-caption text-muted-foreground">
                Everything below is typed by you — nothing here is auto-detected or AI-suggested.
              </span>
            </div>
            <label className="field">
              <span>Website</span>
              <input
                required
                type="url"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
                placeholder="https://example.com"
              />
            </label>
            <label className="field">
              <span>Business name</span>
              <input
                type="text"
                value={businessName}
                onChange={(e) => setBusinessName(e.target.value)}
                placeholder="Acme Inc."
              />
            </label>
            <label className="field">
              <span>Offer / value proposition</span>
              <textarea
                required
                value={offer}
                onChange={(e) => setOffer(e.target.value)}
                placeholder="What do you sell, and to whom, in a sentence or two?"
                rows={4}
              />
            </label>
            <label className="field">
              <span>Business description</span>
              <textarea
                value={businessDescription}
                onChange={(e) => setBusinessDescription(e.target.value)}
                placeholder="A short description of what your business does."
                rows={3}
              />
            </label>
            <label className="field">
              <span>Products / services</span>
              <textarea
                value={productsServices}
                onChange={(e) => setProductsServices(e.target.value)}
                placeholder="What do you sell? List your main products or services."
                rows={3}
              />
            </label>
            <label className="field">
              <span>Target geography</span>
              <input
                type="text"
                value={targetGeography}
                onChange={(e) => setTargetGeography(e.target.value)}
                placeholder="e.g. United States, Canada, UK (comma-separated)"
              />
            </label>
            <label className="field">
              <span>Business goals</span>
              <textarea
                value={businessGoals}
                onChange={(e) => setBusinessGoals(e.target.value)}
                placeholder="What are you trying to achieve in the next 6-12 months?"
                rows={3}
              />
            </label>
            <label className="field">
              <span>Customer segments</span>
              <textarea
                value={customerSegments}
                onChange={(e) => setCustomerSegments(e.target.value)}
                placeholder="Who are your main customer segments?"
                rows={3}
              />
            </label>
            <label className="field">
              <span>Market information</span>
              <textarea
                value={marketInformation}
                onChange={(e) => setMarketInformation(e.target.value)}
                placeholder="Anything you know about your market or competitive landscape?"
                rows={3}
              />
            </label>
            <div className="form-actions">
              <button type="submit" className="btn btn-primary">
                Next: pick an industry
              </button>
            </div>
          </form>
        ) : null}

        {showWizardSteps && step === 2 ? (
          <div>
            <ErrorBanner message={templatesError} />
            {templates === null ? (
              <p className="muted">Loading templates...</p>
            ) : templates.length === 0 ? (
              <EmptyState title="No industry templates available" />
            ) : (
              <ul className="card-list card-list-static">
                {templates.map((t) => (
                  <li key={t.key} className="card-list-item card-list-item-static">
                    <label style={{ display: "flex", gap: 12, alignItems: "flex-start", cursor: "pointer", width: "100%" }}>
                      <input
                        type="radio"
                        name="industryTemplate"
                        checked={selectedKey === t.key}
                        onChange={() => setSelectedKey(t.key)}
                      />
                      <div>
                        <div className="flex items-center gap-2">
                          <strong>{t.label}</strong>
                          <UiBadge tone="neutral">From industry template</UiBadge>
                        </div>
                        <p className="muted">{t.valuePropositionPreview}</p>
                        <p className="muted">
                          ICPs: {t.icpProfileNames.join(", ")} · {t.scoringCriteriaCount} scoring criteria ·{" "}
                          {t.sequenceStepCount}-step sequence
                        </p>
                      </div>
                    </label>
                  </li>
                ))}
              </ul>
            )}
            <div className="form-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setStep(1)}>
                Back
              </button>
              <button type="button" className="btn btn-primary" disabled={!selectedKey} onClick={handleStep2Next}>
                Next: review
              </button>
            </div>
          </div>
        ) : null}

        {showWizardSteps && step === 3 ? (
          <div>
            <h2>Review</h2>
            <div className="mb-3 flex items-center gap-2">
              <UiBadge tone="outline">You entered this</UiBadge>
            </div>
            <p>
              <strong>Website:</strong> {website}
            </p>
            {businessName ? (
              <p>
                <strong>Business name:</strong> {businessName}
              </p>
            ) : null}
            <p>
              <strong>Offer:</strong> {offer}
            </p>
            {businessDescription ? (
              <p>
                <strong>Business description:</strong> {businessDescription}
              </p>
            ) : null}
            {productsServices ? (
              <p>
                <strong>Products / services:</strong> {productsServices}
              </p>
            ) : null}
            {targetGeography ? (
              <p>
                <strong>Target geography:</strong> {targetGeography}
              </p>
            ) : null}
            {businessGoals ? (
              <p>
                <strong>Business goals:</strong> {businessGoals}
              </p>
            ) : null}
            {customerSegments ? (
              <p>
                <strong>Customer segments:</strong> {customerSegments}
              </p>
            ) : null}
            {marketInformation ? (
              <p>
                <strong>Market information:</strong> {marketInformation}
              </p>
            ) : null}

            <div className="mt-4 mb-2 flex items-center gap-2">
              <UiBadge tone="neutral">From industry template</UiBadge>
            </div>
            <p>
              <strong>Industry template:</strong> {selectedTemplate?.label ?? selectedKey}
            </p>
            {selectedTemplate ? (
              <p className="muted">
                This will create up to {selectedTemplate.icpProfileNames.length} ICP profile(s), a starter scoring rubric
                with {selectedTemplate.scoringCriteriaCount} criteria, and a {selectedTemplate.sequenceStepCount}-step
                sequence. Anything that already exists for this project (by name) is left untouched and reused instead
                of duplicated — all of it is editable afterward.
              </p>
            ) : null}

            <ErrorBanner message={applyError} />

            <div className="form-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setStep(2)} disabled={applying}>
                Back
              </button>
              <button type="button" className="btn btn-primary" onClick={handleApply} disabled={applying}>
                {applying ? "Applying..." : "Apply template"}
              </button>
            </div>
          </div>
        ) : null}

        {showDone && doneView ? (
          <div className="flex flex-col gap-6">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Card>
                <CardContent className="flex flex-col gap-1.5">
                  <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
                    Business profile
                  </p>
                  <p className="m-0 truncate text-body font-semibold text-foreground">{website}</p>
                  <p className="m-0 text-body-sm text-muted-foreground">{selectedTemplate?.label ?? selectedKey}</p>
                </CardContent>
              </Card>

              <Card>
                <CardContent className="flex flex-col gap-1.5">
                  <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
                    ICP profiles
                  </p>
                  <p className="m-0 text-body font-semibold text-foreground">
                    {pluralize(doneView.icpTotal, "ICP profile")} available
                  </p>
                  <p className="m-0 text-body-sm text-muted-foreground">
                    {doneView.icpCreatedThisRun} newly created · {doneView.icpTotal - doneView.icpCreatedThisRun} existing
                    reused
                  </p>
                </CardContent>
              </Card>
            </div>

            {doneView.icpTotal === 0 ? (
              <EmptyState
                title="No ICP profiles yet"
                hint="Every ICP in this template already existed for this project, or none were configured (see Configuration details below)."
              />
            ) : (
              <ul className="card-list card-list-static">
                {doneView.icpNames.map((name) => (
                  <li key={name} className="card-list-item card-list-item-static flex items-center justify-between gap-2">
                    <span>{name}</span>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </li>
                ))}
              </ul>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Card>
                <CardContent className="flex flex-col gap-1.5">
                  <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
                    Scoring rubric
                  </p>
                  {doneView.rubric ? (
                    <>
                      <p className="m-0 text-body font-semibold text-foreground">{doneView.rubric.name}</p>
                      <div>
                        <UiBadge tone={doneView.rubric.isActive ? "success" : "neutral"}>
                          {doneView.rubric.isActive ? "Active" : "Inactive"}
                        </UiBadge>
                      </div>
                    </>
                  ) : (
                    <EmptyState title="No rubric created" />
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardContent className="flex flex-col gap-1.5">
                  <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
                    Outreach sequence
                  </p>
                  {doneView.sequence ? (
                    <>
                      <p className="m-0 text-body font-semibold text-foreground">{doneView.sequence.name}</p>
                      <div className="flex items-center gap-2">
                        <UiBadge tone={doneView.sequence.isActive ? "success" : "warning"}>
                          {doneView.sequence.isActive ? "Active" : "Draft"}
                        </UiBadge>
                        <span className="text-caption text-muted-foreground">
                          {doneView.sequence.stepCount === 0
                            ? "No steps configured yet"
                            : pluralize(doneView.sequence.stepCount, "step")}
                        </span>
                      </div>
                    </>
                  ) : (
                    <EmptyState
                      title="No sequence created"
                      hint="See Configuration details below — the sequences feature may not be available yet."
                    />
                  )}
                </CardContent>
              </Card>
            </div>

            <AiRecommendationsCard state={recommendations} onRetry={() => void loadRecommendations()} />

            <Card>
              <CardContent className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
                    Recommended next step
                  </p>
                  <p className="m-0 text-body font-semibold text-foreground">
                    {nextRecommendedAction(doneView).label}
                  </p>
                </div>
                <Button type="button" variant="secondary" onClick={() => navigate(nextRecommendedAction(doneView).to)}>
                  Go there
                </Button>
              </CardContent>
            </Card>

            {doneView.notes.length > 0 ? (
              <details className="rounded-control border border-border px-4 py-3">
                <summary className="cursor-pointer text-body-sm font-medium text-foreground">Configuration details</summary>
                <ul className="card-list card-list-static mt-3">
                  {doneView.notes.map((note, i) => (
                    <li key={i} className="card-list-item card-list-item-static">
                      <span className="text-body-sm text-muted-foreground">{note}</span>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}

            <div className="form-actions">
              <Button type="button" variant="ghost" onClick={enterReviewMode}>
                <RotateCcw className="size-4" aria-hidden="true" />
                Review setup
              </Button>
              <Button type="button" variant="primary" onClick={() => navigate(tBase)}>
                Open Growth Overview
              </Button>
            </div>
          </div>
        ) : null}
      </section>
    </Layout>
  );
}
