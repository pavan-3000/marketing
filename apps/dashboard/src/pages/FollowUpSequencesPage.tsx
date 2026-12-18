import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Sparkles, PenLine, ListChecks, Reply, CalendarCheck, Users } from "lucide-react";
import { Layout } from "../components/Layout";
import { PageHeader, moduleCrumbs } from "../components/page/PageHeader";
import { WorkspaceTabs } from "../components/page/WorkspaceTabs";
import { engagementTabs } from "./engagement/engagementTabs";
import { Button } from "../ui/Button";
import { Card, CardContent, StatCard, StatGrid } from "../ui/Card";
import { Badge, type BadgeTone } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { Field } from "../ui/Field";
import { Input, Textarea } from "../ui/Input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/Dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/Tabs";
import { api, ApiError } from "../api/client";
import type { Project } from "../api/types";
import { OutreachOverview } from "../components/outreach/OutreachOverview";

// This page is the real frontend for apps/api/src/routes/sequences.ts,
// now the full Outreach Automation Workspace (713_outreach_sequences_
// workspace.sql): real lifecycle (draft -> pending_approval -> active ->
// paused/completed/archived), AI or manual creation, and real
// database-backed metrics. The step-level visual builder, lead enrollment,
// activity feed and performance detail live on SequenceDetailPage.tsx
// (route "follow-ups/:sequenceId") — the same list/detail split this
// codebase already uses for Campaigns.

export type SequenceStatus = "draft" | "pending_approval" | "active" | "paused" | "completed" | "archived";

export interface Sequence {
  id: string;
  name: string;
  description: string | null;
  objective: string | null;
  status: SequenceStatus;
  is_active: boolean;
  generation_source: "manual" | "ai";
  campaign_id: string | null;
  target_icp_profile_id: string | null;
  created_at: string;
  updated_at: string;
}

interface SequenceOverview {
  totalSequences: number;
  activeSequences: number;
  leadsEnrolled: number;
  sequenceTasksCreated: number;
  repliesReceived: number;
  bounced: number;
  meetingsBooked: number;
}

interface SequenceStepRow {
  step_type: string;
}

const STATUS_FILTERS: { value: "all" | SequenceStatus; label: string }[] = [
  { value: "all", label: "All" },
  { value: "draft", label: "Draft" },
  { value: "pending_approval", label: "Pending approval" },
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
  { value: "completed", label: "Completed" },
  { value: "archived", label: "Archived" },
];

function statusTone(status: SequenceStatus): BadgeTone {
  switch (status) {
    case "draft":
      return "neutral";
    case "pending_approval":
      return "warning";
    case "active":
      return "success";
    case "paused":
      return "outline";
    case "completed":
      return "info";
    case "archived":
      return "outline";
    default:
      return "neutral";
  }
}

const STEP_TYPE_CHANNEL_LABEL: Record<string, string> = {
  email: "Email",
  follow_up_email: "Email",
  whatsapp: "WhatsApp",
  call_task: "Call",
  linkedin_task: "LinkedIn",
  final_note: "Note",
};

const TONES = ["professional", "friendly", "consultative", "direct", "enthusiastic"] as const;

interface IcpOption {
  id: string;
  name: string;
}

export function FollowUpSequencesPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const navigate = useNavigate();
  const P = `/tenants/${tenantId}/projects/${projectId}`;

  const [project, setProject] = useState<Project | null>(null);
  const [sequences, setSequences] = useState<Sequence[] | null>(null);
  const [stepsBySequence, setStepsBySequence] = useState<Record<string, SequenceStepRow[]>>({});
  const [enrolledCounts, setEnrolledCounts] = useState<Record<string, number>>({});
  const [overview, setOverview] = useState<SequenceOverview | null>(null);
  const [icpOptions, setIcpOptions] = useState<IcpOption[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<"all" | SequenceStatus>("all");

  const [view, setView] = useState<"overview" | "sequences">("overview");
  const [createOpen, setCreateOpen] = useState(false);
  const [createTab, setCreateTab] = useState<"growth_journey" | "manual">("growth_journey");
  const [actionError, setActionError] = useState<string | null>(null);
  const [actingId, setActingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const [projectRes, sequencesRes, overviewRes, icpRes] = await Promise.all([
        api.get<{ project: Project }>(`${P}`),
        api.get<{ sequences: Sequence[] }>(`${P}/sequences`),
        api.get<SequenceOverview>(`${P}/sequences/overview`),
        api.get<{ icpProfiles: IcpOption[] }>(`${P}/icp-profiles`).catch(() => ({ icpProfiles: [] })),
      ]);
      setProject(projectRes.project);
      setSequences(sequencesRes.sequences);
      setOverview(overviewRes);
      setIcpOptions(icpRes.icpProfiles);

      // Per-sequence channel mix + enrolled count — small, bounded fan-out
      // (one project rarely has more than a handful of sequences), reusing
      // the same real detail/enrollments endpoints the detail page itself uses.
      const details = await Promise.all(
        sequencesRes.sequences.map((s) =>
          Promise.all([
            api.get<{ steps: SequenceStepRow[] }>(`${P}/sequences/${s.id}`).then((r) => r.steps),
            api.get<{ enrollments: unknown[] }>(`${P}/sequences/${s.id}/enrollments`).then((r) => r.enrollments.length),
          ]).then(([steps, count]) => ({ id: s.id, steps, count })),
        ),
      );
      setStepsBySequence(Object.fromEntries(details.map((d) => [d.id, d.steps])));
      setEnrolledCounts(Object.fromEntries(details.map((d) => [d.id, d.count])));
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load sequences for this project.");
    }
  }, [tenantId, projectId, P]);

  useEffect(() => {
    load();
  }, [load]);

  const filteredSequences = useMemo(() => {
    if (!sequences) return null;
    if (statusFilter === "all") return sequences;
    return sequences.filter((s) => s.status === statusFilter);
  }, [sequences, statusFilter]);

  async function handleAction(sequenceId: string, action: "pause" | "resume" | "archive" | "complete" | "submit-for-approval") {
    if (!tenantId || !projectId) return;
    setActionError(null);
    setActingId(sequenceId);
    try {
      await api.post(`${P}/sequences/${sequenceId}/${action}`);
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : `Could not ${action.replace(/-/g, " ")} this sequence.`);
    } finally {
      setActingId(null);
    }
  }

  async function handleDuplicate(sequenceId: string) {
    if (!tenantId || !projectId) return;
    setActionError(null);
    setActingId(sequenceId);
    try {
      const result = await api.post<{ sequence: Sequence }>(`${P}/sequences/${sequenceId}/duplicate`);
      await load();
      navigate(`${P}/follow-ups/${result.sequence.id}`);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not duplicate this sequence.");
    } finally {
      setActingId(null);
    }
  }

  return (
    <Layout
      crumbs={moduleCrumbs(tenantId, projectId, "follow-ups")}
      projectName={project?.name}
      secondaryNav={<WorkspaceTabs items={engagementTabs(tenantId, projectId)} activeId="follow-ups" />}
    >
      <div data-ui className="flex flex-col gap-4 font-sans">
        <PageHeader
          guideId="follow-ups"
          tenantId={tenantId}
          projectId={projectId}
          actions={
            <Button onClick={() => setCreateOpen(true)}>
              <Sparkles aria-hidden="true" />
              Create sequence
            </Button>
          }
        />

        <div className="flex gap-1.5 rounded-full bg-surface-sunken p-1 self-start">
          <button
            type="button"
            onClick={() => setView("overview")}
            className={`rounded-full px-3 py-1 text-caption font-medium transition-colors ${
              view === "overview" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-surface-muted"
            }`}
          >
            Overview
          </button>
          <button
            type="button"
            onClick={() => setView("sequences")}
            className={`rounded-full px-3 py-1 text-caption font-medium transition-colors ${
              view === "sequences" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-surface-muted"
            }`}
          >
            Sequences
          </button>
        </div>

        {loadError ? (
          <ErrorState message={loadError} onRetry={load} compact />
        ) : view === "overview" ? (
          <OutreachOverview
            P={P}
            sequences={sequences}
            onSwitchToSequences={() => {
              setView("sequences");
              setCreateOpen(true);
            }}
          />
        ) : (
          <>
            <StatGrid>
              <StatCard label="Total sequences" value={overview?.totalSequences ?? null} icon={<ListChecks />} />
              <StatCard label="Active sequences" value={overview?.activeSequences ?? null} icon={<CalendarCheck />} />
              <StatCard label="Leads enrolled" value={overview?.leadsEnrolled ?? null} icon={<Users />} />
              <StatCard
                label="Replies received"
                value={overview?.repliesReceived ?? null}
                icon={<Reply />}
                help={overview && overview.bounced > 0 ? `${overview.bounced} bounced` : undefined}
              />
            </StatGrid>

            {actionError ? <ErrorState message={actionError} compact /> : null}

            <Card>
              <CardContent className="flex flex-col gap-4 p-5">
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

                {sequences === null ? null : filteredSequences && filteredSequences.length === 0 ? (
                  sequences.length === 0 ? (
                    <EmptyState
                      title="Turn your leads into conversations with automated follow-ups."
                      description="1. Create an outreach sequence. 2. Add message steps. 3. Select your leads. 4. Review and approve. 5. Activate and monitor."
                      action={
                        <Button onClick={() => setCreateOpen(true)}>
                          <Sparkles aria-hidden="true" />
                          Create your first sequence
                        </Button>
                      }
                    />
                  ) : (
                    <EmptyState title="No sequences match this filter" description="Try a different status, or create a new sequence." />
                  )
                ) : (
                  <div className="flex flex-col gap-3">
                    {(filteredSequences ?? []).map((s) => {
                      const steps = stepsBySequence[s.id] ?? [];
                      const channels = Array.from(new Set(steps.map((st) => STEP_TYPE_CHANNEL_LABEL[st.step_type] ?? st.step_type)));
                      const enrolledCount = enrolledCounts[s.id] ?? 0;
                      return (
                        <div
                          key={s.id}
                          className="flex flex-col gap-3 rounded-control border border-border bg-surface-sunken p-4 sm:flex-row sm:items-start sm:justify-between"
                        >
                          <div className="min-w-0 flex-1 cursor-pointer" onClick={() => navigate(`${P}/follow-ups/${s.id}`)}>
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="font-heading text-body font-semibold text-foreground hover:underline">{s.name}</p>
                              <Badge tone={statusTone(s.status)}>{s.status.replace(/_/g, " ")}</Badge>
                              {s.generation_source === "ai" ? (
                                <Badge tone="brand">
                                  <Sparkles aria-hidden="true" /> AI
                                </Badge>
                              ) : null}
                            </div>
                            {s.description ? <p className="mt-1 line-clamp-2 text-body-sm text-muted-foreground">{s.description}</p> : null}
                            <p className="mt-1.5 text-caption text-subtle-foreground">
                              {channels.length > 0 ? channels.join(" + ") : "No steps yet"} · {steps.length} step(s) · {enrolledCount} lead(s)
                              enrolled · updated {new Date(s.updated_at).toLocaleDateString()}
                            </p>
                          </div>
                          <div className="flex shrink-0 flex-wrap gap-1.5">
                            <Button size="sm" variant="secondary" onClick={() => navigate(`${P}/follow-ups/${s.id}`)}>
                              Open
                            </Button>
                            {s.status === "draft" ? (
                              <Button
                                size="sm"
                                variant="secondary"
                                loading={actingId === s.id}
                                onClick={() => handleAction(s.id, "submit-for-approval")}
                              >
                                Submit for approval
                              </Button>
                            ) : null}
                            {s.status === "active" ? (
                              <Button size="sm" variant="secondary" loading={actingId === s.id} onClick={() => handleAction(s.id, "pause")}>
                                Pause
                              </Button>
                            ) : null}
                            {s.status === "paused" ? (
                              <Button size="sm" variant="secondary" loading={actingId === s.id} onClick={() => handleAction(s.id, "resume")}>
                                Resume
                              </Button>
                            ) : null}
                            <Button size="sm" variant="ghost" loading={actingId === s.id} onClick={() => handleDuplicate(s.id)}>
                              Duplicate
                            </Button>
                            {(["draft", "paused", "completed"] as SequenceStatus[]).includes(s.status) ? (
                              <Button size="sm" variant="ghost" loading={actingId === s.id} onClick={() => handleAction(s.id, "archive")}>
                                Archive
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>

      <CreateSequenceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        tab={createTab}
        onTabChange={setCreateTab}
        P={P}
        icpOptions={icpOptions}
        onCreated={(sequenceId) => {
          setCreateOpen(false);
          navigate(`${P}/follow-ups/${sequenceId}`);
        }}
      />
    </Layout>
  );
}

interface GrowthJourneyGenerateResult {
  status: string;
  message: string | null;
  sequence: Sequence | null;
  steps: { day_offset: number; step_type: string; task_instructions: string | null }[] | null;
  whyRecommended?: string;
  confidence?: "low" | "medium" | "high";
  contextSources: string[];
  warnings: string[];
}

function CreateSequenceDialog({
  open,
  onOpenChange,
  tab,
  onTabChange,
  P,
  icpOptions,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tab: "growth_journey" | "manual";
  onTabChange: (tab: "growth_journey" | "manual") => void;
  P: string;
  icpOptions: IcpOption[];
  onCreated: (sequenceId: string) => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [manualTargetIcpProfileId, setManualTargetIcpProfileId] = useState("");

  // "Generate from my Growth Journey" — the primary AI experience. No field
  // below is required: every one is an OPTIONAL override of a setting the
  // backend already auto-determines from real, persisted business/ICP/
  // prospect/channel context (sequenceAutoConfig.ts). Collapsed by default
  // so the seven-field form is never shown before generation.
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [objectiveOverride, setObjectiveOverride] = useState("");
  const [targetIcpOverride, setTargetIcpOverride] = useState("");
  const [channelOverrides, setChannelOverrides] = useState<string[]>([]);
  const [stepCountOverride, setStepCountOverride] = useState<number | "">("");
  const [durationOverride, setDurationOverride] = useState<number | "">("");
  const [toneOverride, setToneOverride] = useState<(typeof TONES)[number] | "">("");
  const [offerOverride, setOfferOverride] = useState("");

  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [preview, setPreview] = useState<GrowthJourneyGenerateResult | null>(null);

  async function handleManualCreate() {
    if (!name.trim()) return;
    setCreateError(null);
    setCreating(true);
    try {
      const result = await api.post<{ sequence: Sequence }>(`${P}/sequences`, {
        name: name.trim(),
        description: description.trim() || undefined,
        targetIcpProfileId: manualTargetIcpProfileId || undefined,
      });
      setName("");
      setDescription("");
      onCreated(result.sequence.id);
    } catch (err) {
      setCreateError(err instanceof ApiError ? err.message : "Could not create this sequence.");
    } finally {
      setCreating(false);
    }
  }

  async function handleGenerateFromGrowthJourney() {
    setGenerateError(null);
    setPreview(null);
    setGenerating(true);
    try {
      const body: Record<string, unknown> = {};
      if (objectiveOverride.trim()) body.objective = objectiveOverride.trim();
      if (targetIcpOverride) body.targetIcpProfileId = targetIcpOverride;
      if (channelOverrides.length > 0) body.preferredChannels = channelOverrides;
      if (stepCountOverride !== "") body.stepCount = stepCountOverride;
      if (durationOverride !== "") body.durationDays = durationOverride;
      if (toneOverride) body.tone = toneOverride;
      if (offerOverride.trim()) body.mainOfferOrCta = offerOverride.trim();

      const result = await api.post<GrowthJourneyGenerateResult>(`${P}/sequences/generate-from-growth-journey`, body);
      if (result.status !== "ok" || !result.sequence) {
        setGenerateError(result.message ?? "AI sequence generation did not produce a result.");
        return;
      }
      setPreview(result);
    } catch (err) {
      setGenerateError(err instanceof ApiError ? err.message : "AI sequence generation failed.");
    } finally {
      setGenerating(false);
    }
  }

  function resetGrowthJourneyState() {
    setPreview(null);
    setGenerateError(null);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) resetGrowthJourneyState();
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Create an outreach sequence</DialogTitle>
          <DialogDescription>
            Generate one from everything DevLauch already knows about your business, or build the steps yourself.
          </DialogDescription>
        </DialogHeader>

        <Tabs value={tab} onValueChange={(v) => onTabChange(v as "growth_journey" | "manual")}>
          <TabsList>
            <TabsTrigger value="growth_journey">
              <Sparkles aria-hidden="true" /> Generate from my Growth Journey
            </TabsTrigger>
            <TabsTrigger value="manual">
              <PenLine aria-hidden="true" /> Build manually
            </TabsTrigger>
          </TabsList>

          <TabsContent value="growth_journey" className="flex flex-col gap-3 pt-3">
            {generateError ? <ErrorState message={generateError} compact /> : null}

            {!preview ? (
              <>
                <p className="text-body-sm text-muted-foreground">
                  Uses your business profile, approved ICP, qualified prospects, and the channels you've actually connected — no
                  form to fill in.
                </p>
                <Button
                  onClick={handleGenerateFromGrowthJourney}
                  loading={generating}
                  disabled={generating}
                  className="self-start"
                >
                  <Sparkles aria-hidden="true" />
                  Generate from my Growth Journey
                </Button>

                <details
                  className="rounded-control border border-border bg-surface-sunken p-3 text-body-sm"
                  open={showAdvanced}
                  onToggle={(e) => setShowAdvanced((e.target as HTMLDetailsElement).open)}
                >
                  <summary className="cursor-pointer select-none font-medium text-foreground">
                    Advanced: customize a setting before generating
                  </summary>
                  <div className="mt-3 flex flex-col gap-3">
                    <Field label="Objective" help="Optional — overrides the auto-determined objective.">
                      <Textarea value={objectiveOverride} onChange={(e) => setObjectiveOverride(e.target.value)} rows={2} />
                    </Field>
                    <div className="grid grid-cols-2 gap-3">
                      <Field label="Target ICP" help="Optional — defaults to your approved ICP.">
                        <select
                          value={targetIcpOverride}
                          onChange={(e) => setTargetIcpOverride(e.target.value)}
                          className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                        >
                          <option value="">Use approved ICP</option>
                          {icpOptions.map((icp) => (
                            <option key={icp.id} value={icp.id}>
                              {icp.name}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field label="Tone" help="Optional — defaults to your brand voice.">
                        <select
                          value={toneOverride}
                          onChange={(e) => setToneOverride(e.target.value as (typeof TONES)[number] | "")}
                          className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                        >
                          <option value="">Auto</option>
                          {TONES.map((t) => (
                            <option key={t} value={t}>
                              {t}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field label="Number of steps" help="Optional.">
                        <Input
                          type="number"
                          min={1}
                          max={20}
                          value={stepCountOverride}
                          onChange={(e) => setStepCountOverride(e.target.value ? Number(e.target.value) : "")}
                        />
                      </Field>
                      <Field label="Total duration (days)" help="Optional.">
                        <Input
                          type="number"
                          min={1}
                          max={365}
                          value={durationOverride}
                          onChange={(e) => setDurationOverride(e.target.value ? Number(e.target.value) : "")}
                        />
                      </Field>
                    </div>
                    <Field label="Preferred channels" help="Optional — defaults to channels you've actually connected.">
                      <div className="flex flex-wrap gap-2">
                        {["email", "whatsapp", "call", "linkedin"].map((c) => (
                          <label key={c} className="flex items-center gap-1.5 text-body-sm">
                            <input
                              type="checkbox"
                              checked={channelOverrides.includes(c)}
                              onChange={(e) =>
                                setChannelOverrides((prev) => (e.target.checked ? [...prev, c] : prev.filter((x) => x !== c)))
                              }
                            />
                            {c}
                          </label>
                        ))}
                      </div>
                    </Field>
                    <Field label="Main offer / CTA" help="Optional — defaults to your recorded value proposition.">
                      <Input value={offerOverride} onChange={(e) => setOfferOverride(e.target.value)} placeholder="e.g. Book a 15-minute demo" />
                    </Field>
                  </div>
                </details>
              </>
            ) : (
              <div className="flex flex-col gap-3">
                {preview.contextSources.length > 0 ? (
                  <div>
                    <p className="text-caption font-medium text-muted-foreground">Built from:</p>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {preview.contextSources.map((s) => (
                        <Badge key={s} tone="info">
                          {s}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ) : null}
                {preview.warnings.length > 0 ? (
                  <div className="rounded-control border border-warning/40 bg-warning/10 p-3 text-body-sm text-foreground">
                    {preview.warnings.map((w) => (
                      <p key={w}>{w}</p>
                    ))}
                  </div>
                ) : null}
                <div className="rounded-control border border-border bg-surface-sunken p-3">
                  <p className="font-heading text-body font-semibold text-foreground">{preview.sequence!.name}</p>
                  {preview.sequence!.objective ? (
                    <p className="mt-1 text-body-sm text-muted-foreground">{preview.sequence!.objective}</p>
                  ) : null}
                  <ul className="mt-2 flex flex-col gap-1 text-caption text-subtle-foreground">
                    {(preview.steps ?? []).map((s, i) => (
                      <li key={i}>
                        Day {s.day_offset} — {STEP_TYPE_CHANNEL_LABEL[s.step_type] ?? s.step_type}
                        {s.task_instructions ? `: ${s.task_instructions}` : ""}
                      </li>
                    ))}
                  </ul>
                </div>
                <div className="flex gap-2">
                  <Button onClick={() => onCreated(preview.sequence!.id)}>Review & approve</Button>
                  <Button variant="secondary" loading={generating} onClick={handleGenerateFromGrowthJourney}>
                    Regenerate
                  </Button>
                </div>
              </div>
            )}

            {!preview ? (
              <p className="text-caption text-muted-foreground">
                Creates a draft only — nothing is sent. You review and approve before any lead is enrolled.
              </p>
            ) : null}
          </TabsContent>

          <TabsContent value="manual" className="flex flex-col gap-3 pt-3">
            {createError ? <ErrorState message={createError} compact /> : null}
            <Field label="Name">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. New lead nurture" />
            </Field>
            <Field label="Description" help="Optional — shown on the sequence card.">
              <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
            </Field>
            <Field label="Target ICP" help="Optional.">
              <select
                value={manualTargetIcpProfileId}
                onChange={(e) => setManualTargetIcpProfileId(e.target.value)}
                className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
              >
                <option value="">No specific ICP</option>
                {icpOptions.map((icp) => (
                  <option key={icp.id} value={icp.id}>
                    {icp.name}
                  </option>
                ))}
              </select>
            </Field>
            <Button onClick={handleManualCreate} loading={creating} disabled={!name.trim() || creating} className="self-start">
              Create draft sequence
            </Button>
            <p className="text-caption text-muted-foreground">
              Created as a draft. Add steps, then submit for approval before leads can be enrolled.
            </p>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
