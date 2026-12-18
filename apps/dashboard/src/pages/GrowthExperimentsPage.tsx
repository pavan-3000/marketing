import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { FlaskConical } from "lucide-react";
import { Layout } from "../components/Layout";
import { api, ApiError } from "../api/client";
import {
  Badge,
  type BadgeTone,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  SkeletonCards,
} from "../ui";
import type { Project } from "../api/types";

interface ExperimentVariant {
  key: string;
  label: string;
  weight: number;
  [field: string]: unknown;
}

type TargetEntityType = "landing_page" | "form" | "email_subject" | "cta";
type ExperimentStatus = "draft" | "running" | "concluded" | "abandoned";

interface GrowthExperiment {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  hypothesis: string | null;
  target_entity_type: TargetEntityType;
  target_entity_id: string;
  status: ExperimentStatus;
  variants: ExperimentVariant[];
  primary_metric_event: string;
  min_sample_size: number;
  planned_duration_days: number | null;
  started_at: string | null;
  concluded_at: string | null;
  winning_variant_key: string | null;
  created_at: string;
}

interface VariantStats {
  variantKey: string;
  label: string;
  exposures: number;
  conversions: number;
  conversionRate: number;
}

interface EvaluationResult {
  experimentId: string;
  sampleSize: number;
  minSampleSize: number;
  variantStats: VariantStats[];
  controlVariantKey: string | null;
  bestVariantKey: string | null;
  zScore: number | null;
  pValue: number | null;
  isSignificant: boolean;
  reason?: string;
}

interface ApplyWinnerOutcome {
  action: { id: string; status: string };
  approval: { id: string; status: string };
  evaluation: EvaluationResult;
}

interface LandingPageSummary {
  id: string;
  title: string;
  slug: string;
}

interface SequenceSummary {
  id: string;
  name: string;
  status: string;
}

interface SequenceStepSummary {
  id: string;
  step_order: number;
  step_type: string;
}

/**
 * Experiment "type" presented to the customer in the Create Experiment
 * workflow. Backwards-mapped onto the engine's real, already-existing
 * target_entity_type values (apps/api/src/lib/experimentEngine.ts) --
 * landing_page / form / email_subject / cta. "Content & messaging" is
 * deliberately NOT a fifth backend entity type (there is no separate
 * "content" table to target): it reuses target_entity_type='landing_page'
 * with a different set of per-variant content fields (body copy /
 * benefits instead of headline/CTA), since a landing page's content and
 * its headline/CTA are the same real entity. This keeps every experiment
 * type backed by the existing, tested engine rather than inventing new
 * backend concepts.
 */
interface ExperimentTypeOption {
  id: string;
  label: string;
  description: string;
  targetEntityType: TargetEntityType;
  variantFields: { key: string; label: string; placeholder?: string; multiline?: boolean }[];
  needsEntityPicker: "landing_page" | "sequence_step" | "none";
  defaultMetric: string;
}

const EXPERIMENT_TYPES: ExperimentTypeOption[] = [
  {
    id: "landing_page_ab",
    label: "Landing page A/B testing",
    description: "Compare two or more versions of a landing page's headline, subheadline, or CTA.",
    targetEntityType: "landing_page",
    variantFields: [
      { key: "headline", label: "Headline" },
      { key: "subheadline", label: "Subheadline" },
      { key: "ctaText", label: "CTA button text" },
      { key: "ctaUrl", label: "CTA URL" },
    ],
    needsEntityPicker: "landing_page",
    defaultMetric: "landing_page_conversion",
  },
  {
    id: "cta",
    label: "CTA testing",
    description: "Compare different call-to-action button text or destination URLs on a landing page.",
    targetEntityType: "cta",
    variantFields: [
      { key: "ctaText", label: "CTA button text" },
      { key: "ctaUrl", label: "CTA URL" },
    ],
    needsEntityPicker: "landing_page",
    defaultMetric: "cta_click",
  },
  {
    id: "form",
    label: "Form conversion testing",
    description: "Compare different qualifying questions or thank-you messaging on your website lead-capture form.",
    targetEntityType: "form",
    variantFields: [
      { key: "widgetQualifyingQuestion", label: "Qualifying question" },
      { key: "widgetThankYouMessage", label: "Thank-you message" },
    ],
    needsEntityPicker: "none",
    defaultMetric: "form_submit",
  },
  {
    id: "email_subject",
    label: "Email subject-line testing",
    description: "Compare different subject lines for one step of an outreach sequence.",
    targetEntityType: "email_subject",
    variantFields: [{ key: "subject", label: "Subject line" }],
    needsEntityPicker: "sequence_step",
    defaultMetric: "email_reply",
  },
  {
    id: "content_messaging",
    label: "Content & messaging experiment",
    description: "Compare different body copy or benefit messaging on a landing page.",
    targetEntityType: "landing_page",
    variantFields: [
      { key: "headline", label: "Headline" },
      { key: "subheadline", label: "Subheadline / supporting message" },
    ],
    needsEntityPicker: "landing_page",
    defaultMetric: "landing_page_conversion",
  },
];

function emptyVariant(key: string, label: string, weight: number): ExperimentVariant {
  return { key, label, weight };
}

const STATUS_TONE: Record<ExperimentStatus, BadgeTone> = {
  draft: "neutral",
  running: "info",
  concluded: "success",
  abandoned: "warning",
};

function StatusBadge({ status }: { status: ExperimentStatus }) {
  return <Badge tone={STATUS_TONE[status]}>{status}</Badge>;
}

function formatPercent(n: number): string {
  return `${(n * 100).toFixed(2)}%`;
}

export function GrowthExperimentsPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();

  const [project, setProject] = useState<Project | null>(null);
  const [experiments, setExperiments] = useState<GrowthExperiment[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [evaluations, setEvaluations] = useState<Record<string, EvaluationResult>>({});
  const [evaluatingId, setEvaluatingId] = useState<string | null>(null);
  const [evalError, setEvalError] = useState<string | null>(null);

  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applyResult, setApplyResult] = useState<{ experimentId: string; outcome: ApplyWinnerOutcome } | null>(null);

  const [statusChangingId, setStatusChangingId] = useState<string | null>(null);
  const [statusChangeError, setStatusChangeError] = useState<string | null>(null);

  // Create Experiment workflow state.
  const [createOpen, setCreateOpen] = useState(false);
  const [wizardStep, setWizardStep] = useState(1);
  const [typeId, setTypeId] = useState<string>(EXPERIMENT_TYPES[0].id);
  const [landingPages, setLandingPages] = useState<LandingPageSummary[] | null>(null);
  const [sequences, setSequences] = useState<SequenceSummary[] | null>(null);
  const [selectedSequenceId, setSelectedSequenceId] = useState<string>("");
  const [sequenceSteps, setSequenceSteps] = useState<SequenceStepSummary[] | null>(null);
  const [targetEntityId, setTargetEntityId] = useState<string>("");
  const [name, setName] = useState("");
  const [hypothesis, setHypothesis] = useState("");
  const [variants, setVariants] = useState<ExperimentVariant[]>([
    emptyVariant("control", "Control", 50),
    emptyVariant("challenger", "Challenger", 50),
  ]);
  const [primaryMetricEvent, setPrimaryMetricEvent] = useState(EXPERIMENT_TYPES[0].defaultMetric);
  const [minSampleSize, setMinSampleSize] = useState(100);
  const [plannedDurationDays, setPlannedDurationDays] = useState<number | "">(14);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const selectedType = useMemo(() => EXPERIMENT_TYPES.find((t) => t.id === typeId) ?? EXPERIMENT_TYPES[0], [typeId]);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const [projectRes, experimentsRes] = await Promise.all([
        api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
        api.get<{ experiments: GrowthExperiment[] }>(`/tenants/${tenantId}/projects/${projectId}/growth-experiments`),
      ]);
      setProject(projectRes.project);
      setExperiments(experimentsRes.experiments);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load growth experiments.");
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const loadLandingPages = useCallback(async () => {
    if (!tenantId || !projectId || landingPages !== null) return;
    try {
      const res = await api.get<{ landingPages: LandingPageSummary[] }>(
        `/tenants/${tenantId}/projects/${projectId}/landing-pages`,
      );
      setLandingPages(res.landingPages);
    } catch {
      setLandingPages([]);
    }
  }, [tenantId, projectId, landingPages]);

  const loadSequences = useCallback(async () => {
    if (!tenantId || !projectId || sequences !== null) return;
    try {
      const res = await api.get<{ sequences: SequenceSummary[] }>(
        `/tenants/${tenantId}/projects/${projectId}/sequences`,
      );
      setSequences(res.sequences);
    } catch {
      setSequences([]);
    }
  }, [tenantId, projectId, sequences]);

  const loadSequenceSteps = useCallback(
    async (sequenceId: string) => {
      if (!tenantId || !projectId || !sequenceId) return;
      try {
        const res = await api.get<{ steps: SequenceStepSummary[] }>(
          `/tenants/${tenantId}/projects/${projectId}/sequences/${sequenceId}`,
        );
        setSequenceSteps(res.steps.filter((s) => s.step_type === "email" || s.step_type === "follow_up_email"));
      } catch {
        setSequenceSteps([]);
      }
    },
    [tenantId, projectId],
  );

  function openCreate() {
    setCreateOpen(true);
    setWizardStep(1);
    setTypeId(EXPERIMENT_TYPES[0].id);
    setTargetEntityId("");
    setSelectedSequenceId("");
    setSequenceSteps(null);
    setName("");
    setHypothesis("");
    setVariants([emptyVariant("control", "Control", 50), emptyVariant("challenger", "Challenger", 50)]);
    setPrimaryMetricEvent(EXPERIMENT_TYPES[0].defaultMetric);
    setMinSampleSize(100);
    setPlannedDurationDays(14);
    setCreateError(null);
    if (EXPERIMENT_TYPES[0].needsEntityPicker === "landing_page") void loadLandingPages();
    if (EXPERIMENT_TYPES[0].needsEntityPicker === "sequence_step") void loadSequences();
  }

  function closeCreate() {
    setCreateOpen(false);
  }

  function selectType(id: string) {
    setTypeId(id);
    const type = EXPERIMENT_TYPES.find((t) => t.id === id) ?? EXPERIMENT_TYPES[0];
    setPrimaryMetricEvent(type.defaultMetric);
    setTargetEntityId(type.needsEntityPicker === "none" ? (projectId ?? "") : "");
    if (type.needsEntityPicker === "landing_page") void loadLandingPages();
    if (type.needsEntityPicker === "sequence_step") void loadSequences();
  }

  function updateVariantField(index: number, field: string, value: string | number) {
    setVariants((prev) => prev.map((v, i) => (i === index ? { ...v, [field]: value } : v)));
  }

  function addVariant() {
    setVariants((prev) => {
      if (prev.length >= 10) return prev;
      const n = prev.length + 1;
      return [...prev, emptyVariant(`variant_${n}`, `Variant ${n}`, 25)];
    });
  }

  function removeVariant(index: number) {
    setVariants((prev) => (prev.length > 2 ? prev.filter((_, i) => i !== index) : prev));
  }

  const canAdvanceFromStep2 = selectedType.needsEntityPicker === "none" || targetEntityId !== "";
  const canAdvanceFromStep3 =
    name.trim().length > 0 &&
    variants.length >= 2 &&
    new Set(variants.map((v) => v.key.trim())).size === variants.length &&
    variants.every((v) => v.key.trim().length > 0 && v.label.trim().length > 0 && v.weight > 0);

  const submitCreate = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await api.post<{ experiment: GrowthExperiment }>(
        `/tenants/${tenantId}/projects/${projectId}/growth-experiments`,
        {
          name,
          hypothesis: hypothesis.trim() ? hypothesis : undefined,
          targetEntityType: selectedType.targetEntityType,
          targetEntityId,
          variants,
          primaryMetricEvent,
          minSampleSize,
          plannedDurationDays: plannedDurationDays === "" ? undefined : plannedDurationDays,
        },
      );
      setExperiments((prev) => [created.experiment, ...(prev ?? [])]);
      setCreateOpen(false);
    } catch (err) {
      setCreateError(err instanceof ApiError ? err.message : "Could not create this experiment.");
    } finally {
      setCreating(false);
    }
  }, [tenantId, projectId, name, hypothesis, selectedType, targetEntityId, variants, primaryMetricEvent, minSampleSize, plannedDurationDays]);

  const evaluate = useCallback(
    async (experimentId: string) => {
      if (!tenantId || !projectId) return;
      setEvaluatingId(experimentId);
      setEvalError(null);
      try {
        const res = await api.get<{ evaluation: EvaluationResult }>(
          `/tenants/${tenantId}/projects/${projectId}/growth-experiments/${experimentId}/evaluate`,
        );
        setEvaluations((prev) => ({ ...prev, [experimentId]: res.evaluation }));
      } catch (err) {
        setEvalError(err instanceof ApiError ? err.message : "Could not evaluate this experiment.");
      } finally {
        setEvaluatingId(null);
      }
    },
    [tenantId, projectId],
  );

  const applyWinner = useCallback(
    async (experimentId: string) => {
      if (!tenantId || !projectId) return;
      setApplyingId(experimentId);
      setApplyError(null);
      setApplyResult(null);
      try {
        const outcome = await api.post<ApplyWinnerOutcome>(
          `/tenants/${tenantId}/projects/${projectId}/growth-experiments/${experimentId}/apply-winner`,
          {},
        );
        setApplyResult({ experimentId, outcome });
        await load();
      } catch (err) {
        setApplyError(err instanceof ApiError ? err.message : "Could not apply a winner for this experiment.");
      } finally {
        setApplyingId(null);
      }
    },
    [tenantId, projectId, load],
  );

  const changeStatus = useCallback(
    async (experimentId: string, status: "running" | "abandoned") => {
      if (!tenantId || !projectId) return;
      setStatusChangingId(experimentId);
      setStatusChangeError(null);
      try {
        await api.patch(`/tenants/${tenantId}/projects/${projectId}/growth-experiments/${experimentId}`, { status });
        await load();
      } catch (err) {
        setStatusChangeError(err instanceof ApiError ? err.message : "Could not update this experiment's status.");
      } finally {
        setStatusChangingId(null);
      }
    },
    [tenantId, projectId, load],
  );

  const deleteDraft = useCallback(
    async (experimentId: string) => {
      if (!tenantId || !projectId) return;
      setStatusChangingId(experimentId);
      setStatusChangeError(null);
      try {
        await api.delete(`/tenants/${tenantId}/projects/${projectId}/growth-experiments/${experimentId}`);
        await load();
      } catch (err) {
        setStatusChangeError(err instanceof ApiError ? err.message : "Could not delete this draft experiment.");
      } finally {
        setStatusChangingId(null);
      }
    },
    [tenantId, projectId, load],
  );

  function renderVariantRow(variant: ExperimentVariant, evaluation: EvaluationResult | undefined) {
    const stats = evaluation?.variantStats.find((v) => v.variantKey === variant.key);
    const controlStats = evaluation?.variantStats.find((v) => v.variantKey === evaluation.controlVariantKey);
    const isControl = evaluation?.controlVariantKey === variant.key;
    const absoluteDiff =
      stats && controlStats && !isControl ? stats.conversionRate - controlStats.conversionRate : null;
    const relativeDiff =
      absoluteDiff !== null && controlStats && controlStats.conversionRate > 0
        ? absoluteDiff / controlStats.conversionRate
        : null;
    return (
      <tr key={variant.key}>
        <td className="border-b border-border px-2 py-1.5 text-foreground">
          {variant.label}
          {isControl ? " (control)" : ""}
          {evaluation?.bestVariantKey === variant.key ? " (winner)" : ""}
        </td>
        <td className="border-b border-border px-2 py-1.5 text-right tabular-nums text-foreground">{variant.weight}</td>
        <td className="border-b border-border px-2 py-1.5 text-right tabular-nums text-foreground">{stats?.exposures ?? "--"}</td>
        <td className="border-b border-border px-2 py-1.5 text-right tabular-nums text-foreground">{stats?.conversions ?? "--"}</td>
        <td className="border-b border-border px-2 py-1.5 text-right tabular-nums text-foreground">
          {stats ? formatPercent(stats.conversionRate) : "--"}
        </td>
        <td className="border-b border-border px-2 py-1.5 text-right tabular-nums text-foreground">
          {absoluteDiff !== null ? `${absoluteDiff >= 0 ? "+" : ""}${formatPercent(absoluteDiff)}` : "--"}
        </td>
        <td className="border-b border-border px-2 py-1.5 text-right tabular-nums text-foreground">
          {relativeDiff !== null ? `${relativeDiff >= 0 ? "+" : ""}${(relativeDiff * 100).toFixed(1)}%` : "--"}
        </td>
      </tr>
    );
  }

  function renderExperimentCard(exp: GrowthExperiment) {
    const evaluation = evaluations[exp.id];
    const sampleProgressPct = evaluation ? Math.min(100, Math.round((evaluation.sampleSize / exp.min_sample_size) * 100)) : null;
    return (
      <Card key={exp.id}>
        <CardHeader className="flex-row flex-wrap items-center gap-2">
          <CardTitle className="mr-auto">{exp.name}</CardTitle>
          <StatusBadge status={exp.status} />
          <Badge tone="outline">{exp.target_entity_type}</Badge>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {exp.hypothesis ? <p className="text-body-sm text-foreground">{exp.hypothesis}</p> : null}
          <p className="text-body-sm text-muted-foreground">
            Primary metric: <code className="text-foreground">{exp.primary_metric_event}</code> -- min sample size{" "}
            {exp.min_sample_size.toLocaleString()}
            {exp.planned_duration_days ? <> -- planned duration {exp.planned_duration_days} day(s)</> : null}
            {exp.winning_variant_key ? (
              <>
                {" "}
                -- winner: <strong className="text-foreground">{exp.winning_variant_key}</strong>
              </>
            ) : null}
          </p>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-body-sm">
              <thead>
                <tr>
                  <th className="border-b border-border px-2 py-1.5 text-left font-medium text-muted-foreground">Variant</th>
                  <th className="border-b border-border px-2 py-1.5 text-right font-medium text-muted-foreground">Weight</th>
                  <th className="border-b border-border px-2 py-1.5 text-right font-medium text-muted-foreground">Visitors</th>
                  <th className="border-b border-border px-2 py-1.5 text-right font-medium text-muted-foreground">Conversions</th>
                  <th className="border-b border-border px-2 py-1.5 text-right font-medium text-muted-foreground">Conversion rate</th>
                  <th className="border-b border-border px-2 py-1.5 text-right font-medium text-muted-foreground">Abs. diff vs control</th>
                  <th className="border-b border-border px-2 py-1.5 text-right font-medium text-muted-foreground">Rel. diff vs control</th>
                </tr>
              </thead>
              <tbody>{exp.variants.map((variant) => renderVariantRow(variant, evaluation))}</tbody>
            </table>
          </div>

          {evaluation ? (
            <>
              <p className="text-body-sm text-muted-foreground">
                Sample size progress: {evaluation.sampleSize.toLocaleString()} / {evaluation.minSampleSize.toLocaleString()}
                {sampleProgressPct !== null ? ` (${sampleProgressPct}%)` : ""}
              </p>
              <p className={evaluation.isSignificant ? "text-body-sm font-medium text-success-fg" : "text-body-sm text-muted-foreground"}>
                {evaluation.isSignificant
                  ? `Statistically significant (p=${evaluation.pValue?.toFixed(4)}, n=${evaluation.sampleSize}).`
                  : evaluation.reason === "insufficient_sample_size"
                    ? `Not yet significant -- sample size ${evaluation.sampleSize} is below the configured minimum ${evaluation.minSampleSize}.`
                    : `Not yet significant (${evaluation.reason ?? "no clear winner yet"}).`}
              </p>
            </>
          ) : null}

          <div className="flex flex-wrap gap-2">
            {exp.status === "draft" ? (
              <>
                <Button size="sm" onClick={() => changeStatus(exp.id, "running")} loading={statusChangingId === exp.id}>
                  Start experiment
                </Button>
                <Button size="sm" variant="secondary" onClick={() => deleteDraft(exp.id)} disabled={statusChangingId === exp.id}>
                  Delete draft
                </Button>
              </>
            ) : null}
            {exp.status === "running" ? (
              <>
                <Button size="sm" variant="secondary" onClick={() => evaluate(exp.id)} loading={evaluatingId === exp.id}>
                  Monitor results / Evaluate significance
                </Button>
                {evaluation?.isSignificant ? (
                  <Button size="sm" onClick={() => applyWinner(exp.id)} loading={applyingId === exp.id}>
                    Submit winner to Approvals
                  </Button>
                ) : null}
                <Button size="sm" variant="danger" onClick={() => changeStatus(exp.id, "abandoned")} loading={statusChangingId === exp.id}>
                  Stop experiment
                </Button>
              </>
            ) : null}
            {exp.status === "concluded" || exp.status === "abandoned" ? (
              <Button size="sm" variant="secondary" onClick={() => evaluate(exp.id)} loading={evaluatingId === exp.id}>
                View final results
              </Button>
            ) : null}
          </div>

          {applyResult?.experimentId === exp.id ? (
            <div className="rounded-control border border-success/25 bg-success-bg px-3 py-2 text-body-sm text-success-fg">
              Prepared action <code>{applyResult.outcome.action.id}</code> -- approval{" "}
              <code>{applyResult.outcome.approval.id}</code> is now pending in the Approvals queue. Nothing is
              rewritten on the live page/widget/sequence until a human approves it there.
            </div>
          ) : null}
        </CardContent>
      </Card>
    );
  }

  const draftExperiments = experiments?.filter((e) => e.status === "draft") ?? [];
  const activeExperiments = experiments?.filter((e) => e.status === "running") ?? [];
  const completedExperiments = experiments?.filter((e) => e.status === "concluded" || e.status === "abandoned") ?? [];

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: "Organization", to: `/tenants/${tenantId}` },
        { label: project?.name ?? "...", to: `/tenants/${tenantId}/projects/${projectId}` },
        { label: "Growth Experiments" },
      ]}
      projectName={project?.name}
    >
      <div className="flex flex-col gap-5">
        {loadError ? <ErrorState message={loadError} onRetry={load} compact /> : null}

        <div className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex flex-col gap-1">
            <h1 className="font-heading text-title font-semibold text-foreground">Growth Experiments</h1>
            <p className="max-w-2xl text-body-sm text-muted-foreground">
              A real A/B testing engine: deterministic per-visitor variant assignment, and a genuine two-proportion
              z-test before any winner is ever declared. An experiment never reports significance below its
              configured minimum sample size, no matter how large the observed gap looks. Applying a winner never
              rewrites the live landing page, CTA, form, or email subject directly -- it only drafts a request in
              the existing Approvals queue.
            </p>
          </div>
          <Button onClick={openCreate}>
            <FlaskConical aria-hidden="true" />
            Create Experiment
          </Button>
        </div>

      {createOpen ? (
        <Card>
          <CardHeader>
            <CardTitle>Create Experiment -- step {wizardStep} of 5</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
          {createError ? <ErrorState message={createError} compact /> : null}

          {wizardStep === 1 ? (
            <div className="flex flex-col gap-3">
              <p>1. Select experiment type</p>
              {EXPERIMENT_TYPES.map((type) => (
                <label key={type.id} className="flex items-start gap-2">
                  <input type="radio" name="experiment-type" checked={typeId === type.id} onChange={() => selectType(type.id)} />
                  <span>
                    <strong>{type.label}</strong>
                    <br />
                    <span className="text-body-sm text-muted-foreground">{type.description}</span>
                  </span>
                </label>
              ))}
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={closeCreate}>
                  Cancel
                </Button>
                <Button onClick={() => setWizardStep(2)}>Next</Button>
              </div>
            </div>
          ) : null}

          {wizardStep === 2 ? (
            <div className="flex flex-col gap-3">
              <p>2. Select the {selectedType.needsEntityPicker === "sequence_step" ? "email step" : "page"} to test</p>
              {selectedType.needsEntityPicker === "none" ? (
                <p className="text-body-sm text-muted-foreground">
                  This experiment targets your project's single website lead-capture widget/form -- no selection
                  needed.
                </p>
              ) : selectedType.needsEntityPicker === "landing_page" ? (
                landingPages === null ? (
                  <p className="text-body-sm text-muted-foreground">Loading landing pages...</p>
                ) : landingPages.length === 0 ? (
                  <p className="text-body-sm text-muted-foreground">No landing pages exist yet in this project. Create one first, then come back.</p>
                ) : (
                  <select value={targetEntityId} onChange={(e) => setTargetEntityId(e.target.value)}>
                    <option value="">Select a landing page...</option>
                    {landingPages.map((lp) => (
                      <option key={lp.id} value={lp.id}>
                        {lp.title} ({lp.slug})
                      </option>
                    ))}
                  </select>
                )
              ) : (
                <>
                  {sequences === null ? (
                    <p className="text-body-sm text-muted-foreground">Loading sequences...</p>
                  ) : sequences.length === 0 ? (
                    <p className="text-body-sm text-muted-foreground">No outreach sequences exist yet in this project. Create one first, then come back.</p>
                  ) : (
                    <select
                      value={selectedSequenceId}
                      onChange={(e) => {
                        setSelectedSequenceId(e.target.value);
                        setTargetEntityId("");
                        setSequenceSteps(null);
                        void loadSequenceSteps(e.target.value);
                      }}
                    >
                      <option value="">Select a sequence...</option>
                      {sequences.map((seq) => (
                        <option key={seq.id} value={seq.id}>
                          {seq.name} ({seq.status})
                        </option>
                      ))}
                    </select>
                  )}
                  {selectedSequenceId ? (
                    sequenceSteps === null ? (
                      <p className="text-body-sm text-muted-foreground">Loading steps...</p>
                    ) : sequenceSteps.length === 0 ? (
                      <p className="text-body-sm text-muted-foreground">This sequence has no email steps to test.</p>
                    ) : (
                      <select value={targetEntityId} onChange={(e) => setTargetEntityId(e.target.value)}>
                        <option value="">Select an email step...</option>
                        {sequenceSteps.map((step) => (
                          <option key={step.id} value={step.id}>
                            Step {step.step_order} ({step.step_type})
                          </option>
                        ))}
                      </select>
                    )
                  ) : null}
                </>
              )}
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => setWizardStep(1)}>
                  Back
                </Button>
                <Button onClick={() => setWizardStep(3)} disabled={!canAdvanceFromStep2}>
                  Next
                </Button>
              </div>
            </div>
          ) : null}

          {wizardStep === 3 ? (
            <div className="flex flex-col gap-3">
              <p>3. Define name, hypothesis, control and variant(s)</p>
              <label>
                Experiment name
                <input type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
              </label>
              <label>
                Hypothesis (optional)
                <textarea value={hypothesis} onChange={(e) => setHypothesis(e.target.value)} maxLength={5000} />
              </label>

              {variants.map((variant, i) => (
                <Card key={i}>
                  <CardHeader className="flex-row items-center gap-2">
                    <CardTitle className="mr-auto">{i === 0 ? "Control" : `Variant ${i}`}</CardTitle>
                    {variants.length > 2 ? (
                      <Button size="sm" variant="secondary" onClick={() => removeVariant(i)}>
                        Remove
                      </Button>
                    ) : null}
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3">
                    <label className="flex flex-col gap-1 text-body-sm text-foreground">
                      Key
                      <input
                        className="h-9 rounded-control border border-border-strong bg-surface px-3 text-body text-foreground shadow-xs"
                        type="text"
                        value={variant.key}
                        onChange={(e) => updateVariantField(i, "key", e.target.value)}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-body-sm text-foreground">
                      Label
                      <input
                        className="h-9 rounded-control border border-border-strong bg-surface px-3 text-body text-foreground shadow-xs"
                        type="text"
                        value={variant.label}
                        onChange={(e) => updateVariantField(i, "label", e.target.value)}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-body-sm text-foreground">
                      Weight
                      <input
                        className="h-9 rounded-control border border-border-strong bg-surface px-3 text-body text-foreground shadow-xs"
                        type="number"
                        min={1}
                        value={variant.weight}
                        onChange={(e) => updateVariantField(i, "weight", Number(e.target.value))}
                      />
                    </label>
                    {selectedType.variantFields.map((field) => (
                      <label key={field.key} className="flex flex-col gap-1 text-body-sm text-foreground">
                        {field.label}
                        <input
                          className="h-9 rounded-control border border-border-strong bg-surface px-3 text-body text-foreground shadow-xs"
                          type="text"
                          value={typeof variant[field.key] === "string" ? (variant[field.key] as string) : ""}
                          onChange={(e) => updateVariantField(i, field.key, e.target.value)}
                        />
                      </label>
                    ))}
                  </CardContent>
                </Card>
              ))}
              <Button variant="secondary" onClick={addVariant} disabled={variants.length >= 10}>
                + Add another variant
              </Button>

              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => setWizardStep(2)}>
                  Back
                </Button>
                <Button onClick={() => setWizardStep(4)} disabled={!canAdvanceFromStep3}>
                  Next
                </Button>
              </div>
            </div>
          ) : null}

          {wizardStep === 4 ? (
            <div className="flex flex-col gap-3">
              <p>4. Configure the primary conversion metric, minimum sample size, and duration</p>
              <label>
                Primary conversion metric event
                <input
                  type="text"
                  value={primaryMetricEvent}
                  onChange={(e) => setPrimaryMetricEvent(e.target.value)}
                  maxLength={200}
                />
              </label>
              <label>
                Minimum sample size (per experiment, before significance can ever be declared)
                <input
                  type="number"
                  min={1}
                  value={minSampleSize}
                  onChange={(e) => setMinSampleSize(Number(e.target.value))}
                />
              </label>
              <label>
                Planned duration (days, optional -- for your own planning; stopping the experiment is always a manual
                action)
                <input
                  type="number"
                  min={1}
                  value={plannedDurationDays}
                  onChange={(e) => setPlannedDurationDays(e.target.value === "" ? "" : Number(e.target.value))}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => setWizardStep(3)}>
                  Back
                </Button>
                <Button onClick={() => setWizardStep(5)} disabled={primaryMetricEvent.trim().length === 0 || minSampleSize <= 0}>
                  Next
                </Button>
              </div>
            </div>
          ) : null}

          {wizardStep === 5 ? (
            <div className="flex flex-col gap-3">
              <p>5. Review and approve</p>
              <ul>
                <li>
                  Type: <strong>{selectedType.label}</strong>
                </li>
                <li>
                  Name: <strong>{name}</strong>
                </li>
                {hypothesis ? (
                  <li>
                    Hypothesis: <em>{hypothesis}</em>
                  </li>
                ) : null}
                <li>
                  Variants: {variants.map((v) => `${v.label} (${v.weight})`).join(", ")}
                </li>
                <li>
                  Primary metric: <code>{primaryMetricEvent}</code>
                </li>
                <li>Minimum sample size: {minSampleSize.toLocaleString()}</li>
                {plannedDurationDays !== "" ? <li>Planned duration: {plannedDurationDays} day(s)</li> : null}
              </ul>
              <p className="text-body-sm text-muted-foreground">
                Creating an experiment only saves it as a draft. It will not start assigning visitors or collecting
                data until you explicitly start it from the experiments list.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => setWizardStep(4)}>
                  Back
                </Button>
                <Button onClick={submitCreate} loading={creating}>
                  Create experiment (draft)
                </Button>
              </div>
            </div>
          ) : null}
          </CardContent>
        </Card>
      ) : null}

      {experiments === null ? (
        <SkeletonCards count={3} />
      ) : experiments.length === 0 ? (
        <EmptyState
          icon={<FlaskConical />}
          title="No growth experiments yet"
          description="Click Create Experiment above to start a real A/B test on a landing page, CTA, form, email subject line, or page content -- no API calls required."
        />
      ) : (
        <>
          {evalError ? <ErrorState message={evalError} compact /> : null}
          {applyError ? <ErrorState message={applyError} compact /> : null}
          {statusChangeError ? <ErrorState message={statusChangeError} compact /> : null}

          {draftExperiments.length > 0 ? (
            <div className="flex flex-col gap-3">
              <h2 className="font-heading text-title-sm font-semibold text-foreground">Draft experiments</h2>
              <div className="flex flex-col gap-3">{draftExperiments.map(renderExperimentCard)}</div>
            </div>
          ) : null}

          <div className="flex flex-col gap-3">
            <h2 className="font-heading text-title-sm font-semibold text-foreground">Active experiments</h2>
            {activeExperiments.length === 0 ? (
              <p className="text-body-sm text-muted-foreground">No experiments are currently running.</p>
            ) : (
              <div className="flex flex-col gap-3">{activeExperiments.map(renderExperimentCard)}</div>
            )}
          </div>

          <div className="flex flex-col gap-3">
            <h2 className="font-heading text-title-sm font-semibold text-foreground">Completed experiments (historical results)</h2>
            {completedExperiments.length === 0 ? (
              <p className="text-body-sm text-muted-foreground">No experiments have concluded or been stopped yet.</p>
            ) : (
              <div className="flex flex-col gap-3">{completedExperiments.map(renderExperimentCard)}</div>
            )}
          </div>
        </>
      )}
      </div>
    </Layout>
  );
}

export default GrowthExperimentsPage;
