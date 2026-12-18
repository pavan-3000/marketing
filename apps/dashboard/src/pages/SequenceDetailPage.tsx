import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Check, ChevronDown, ChevronUp, Plus, Sparkles, Trash2 } from "lucide-react";
import { Layout } from "../components/Layout";
import { PageHeader, moduleCrumbs } from "../components/page/PageHeader";
import { Button } from "../ui/Button";
import { Card, CardContent, StatCard, StatGrid } from "../ui/Card";
import { Badge, type BadgeTone } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { Field } from "../ui/Field";
import { Input } from "../ui/Input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/Tabs";
import { api, ApiError } from "../api/client";
import type { Project } from "../api/types";
import type { Sequence, SequenceStatus } from "./FollowUpSequencesPage";

const STEP_TYPES = ["email", "follow_up_email", "call_task", "linkedin_task", "whatsapp", "final_note"] as const;
type StepType = (typeof STEP_TYPES)[number];
const DRAFT_VARIANT_CHANNELS = ["email", "whatsapp", "call_script", "linkedin_note"] as const;
type DraftVariantChannel = (typeof DRAFT_VARIANT_CHANNELS)[number];
const STOP_REASONS = ["replied", "unsubscribed", "bounced", "meeting_booked", "manual"] as const;

interface SequenceStep {
  id: string;
  sequence_id: string;
  step_order: number;
  day_offset: number;
  step_type: StepType;
  message_draft_variant_channel: DraftVariantChannel | null;
  task_instructions: string | null;
}

interface SequenceEnrollment {
  id: string;
  sequence_id: string;
  lead_id: string;
  status: string;
  current_step_order: number;
  cadence_multiplier: string | number;
  enrolled_at: string;
  stopped_at: string | null;
}

interface EligibleLead {
  id: string;
  name: string | null;
  email: string | null;
  company: string | null;
  status: string;
  score: number | null;
  eligible: boolean;
  reasons: string[];
}

interface ActivityEvent {
  type: "reply" | "task_created" | "enrollment_stopped";
  occurred_at: string;
  lead_id: string;
  lead_name: string | null;
  detail: string;
}

interface ApprovalRow {
  id: string;
  sequence_id: string | null;
  status: "pending" | "approved" | "rejected" | "expired";
  requested_at: string;
}

interface DraftStep {
  dayOffset: number;
  stepType: StepType;
  messageDraftVariantChannel: DraftVariantChannel | "";
  taskInstructions: string;
}

function toDraftStep(s: SequenceStep): DraftStep {
  return {
    dayOffset: s.day_offset,
    stepType: s.step_type,
    messageDraftVariantChannel: s.message_draft_variant_channel ?? "",
    taskInstructions: s.task_instructions ?? "",
  };
}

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

function enrollmentStatusTone(status: string): BadgeTone {
  switch (status) {
    case "active":
      return "brand";
    case "completed":
    case "stopped_meeting_booked":
      return "success";
    case "stopped_replied":
      return "info";
    case "stopped_unsubscribed":
    case "stopped_bounced":
    case "stopped_failed":
      return "danger";
    default:
      return "neutral";
  }
}

export function SequenceDetailPage() {
  const { tenantId, projectId, sequenceId } = useParams<{ tenantId: string; projectId: string; sequenceId: string }>();
  const P = `/tenants/${tenantId}/projects/${projectId}`;

  const [project, setProject] = useState<Project | null>(null);
  const [sequence, setSequence] = useState<Sequence | null>(null);
  const [steps, setSteps] = useState<SequenceStep[] | null>(null);
  const [enrollments, setEnrollments] = useState<SequenceEnrollment[] | null>(null);
  const [activity, setActivity] = useState<ActivityEvent[] | null>(null);
  const [pendingApproval, setPendingApproval] = useState<ApprovalRow | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [draftSteps, setDraftSteps] = useState<DraftStep[]>([]);
  const [savingSteps, setSavingSteps] = useState(false);
  const [stepsError, setStepsError] = useState<string | null>(null);
  const [stepsDirty, setStepsDirty] = useState(false);

  const [actionError, setActionError] = useState<string | null>(null);
  const [acting, setActing] = useState(false);

  const [statusFilter, setStatusFilter] = useState("");
  const [minScore, setMinScore] = useState("");
  const [search, setSearch] = useState("");
  const [eligibleLeads, setEligibleLeads] = useState<EligibleLead[] | null>(null);
  const [selectedLeadIds, setSelectedLeadIds] = useState<Set<string>>(new Set());
  const [enrolling, setEnrolling] = useState(false);
  const [enrollError, setEnrollError] = useState<string | null>(null);
  const [preparingId, setPreparingId] = useState<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!tenantId || !projectId || !sequenceId) return;
    try {
      const [projectRes, detailRes, enrollmentsRes, activityRes, approvalsRes] = await Promise.all([
        api.get<{ project: Project }>(`${P}`),
        api.get<{ sequence: Sequence; steps: SequenceStep[] }>(`${P}/sequences/${sequenceId}`),
        api.get<{ enrollments: SequenceEnrollment[] }>(`${P}/sequences/${sequenceId}/enrollments`),
        api.get<{ activity: ActivityEvent[] }>(`${P}/sequences/${sequenceId}/activity`),
        api.get<{ approvals: ApprovalRow[] }>(`/tenants/${tenantId}/approvals?status=pending`).catch(() => ({ approvals: [] })),
      ]);
      setProject(projectRes.project);
      setSequence(detailRes.sequence);
      setSteps(detailRes.steps);
      setDraftSteps(detailRes.steps.map(toDraftStep));
      setStepsDirty(false);
      setEnrollments(enrollmentsRes.enrollments);
      setActivity(activityRes.activity);
      setPendingApproval(approvalsRes.approvals.find((a) => a.sequence_id === sequenceId) ?? null);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load this sequence.");
    }
  }, [tenantId, projectId, sequenceId, P]);

  useEffect(() => {
    load();
  }, [load]);

  const loadEligibleLeads = useCallback(async () => {
    if (!tenantId || !projectId || !sequenceId) return;
    try {
      const params = new URLSearchParams();
      if (statusFilter) params.set("status", statusFilter);
      if (minScore.trim()) params.set("minScore", minScore.trim());
      if (search.trim()) params.set("q", search.trim());
      const res = await api.get<{ leads: EligibleLead[]; eligibleCount: number; excludedCount: number }>(
        `${P}/sequences/${sequenceId}/eligible-leads?${params.toString()}`,
      );
      setEligibleLeads(res.leads);
    } catch (err) {
      setEnrollError(err instanceof ApiError ? err.message : "Could not load eligible leads.");
    }
  }, [tenantId, projectId, sequenceId, P, statusFilter, minScore, search]);

  useEffect(() => {
    loadEligibleLeads();
  }, [loadEligibleLeads]);

  function updateStep(index: number, patch: Partial<DraftStep>) {
    setDraftSteps((prev) => prev.map((s, i) => (i === index ? { ...s, ...patch } : s)));
    setStepsDirty(true);
  }
  function addStep() {
    setDraftSteps((prev) => [
      ...prev,
      { dayOffset: (prev[prev.length - 1]?.dayOffset ?? 0) + 1, stepType: "email", messageDraftVariantChannel: "email", taskInstructions: "" },
    ]);
    setStepsDirty(true);
  }
  function removeStep(index: number) {
    setDraftSteps((prev) => prev.filter((_, i) => i !== index));
    setStepsDirty(true);
  }
  function moveStep(index: number, direction: -1 | 1) {
    setDraftSteps((prev) => {
      const next = [...prev];
      const target = index + direction;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setStepsDirty(true);
  }

  async function handleSaveSteps() {
    if (!tenantId || !projectId || !sequenceId) return;
    setStepsError(null);
    setSavingSteps(true);
    try {
      await api.patch(`${P}/sequences/${sequenceId}`, {
        steps: draftSteps.map((s, i) => ({
          stepOrder: i,
          dayOffset: s.dayOffset,
          stepType: s.stepType,
          messageDraftVariantChannel: s.messageDraftVariantChannel || undefined,
          taskInstructions: s.taskInstructions.trim() || undefined,
        })),
      });
      await load();
    } catch (err) {
      setStepsError(err instanceof ApiError ? err.message : "Could not save these steps.");
    } finally {
      setSavingSteps(false);
    }
  }

  async function handleLifecycleAction(action: "submit-for-approval" | "pause" | "resume" | "archive" | "complete") {
    if (!tenantId || !projectId || !sequenceId) return;
    setActionError(null);
    setActing(true);
    try {
      await api.post(`${P}/sequences/${sequenceId}/${action}`);
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : `Could not ${action.replace(/-/g, " ")} this sequence.`);
    } finally {
      setActing(false);
    }
  }

  async function handleApprovalDecision(decision: "approved" | "rejected") {
    if (!tenantId || !pendingApproval) return;
    setActionError(null);
    setActing(true);
    try {
      await api.post(`/tenants/${tenantId}/approvals/${pendingApproval.id}/decision`, { decision });
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not record this decision.");
    } finally {
      setActing(false);
    }
  }

  function toggleLead(leadId: string) {
    setSelectedLeadIds((prev) => {
      const next = new Set(prev);
      if (next.has(leadId)) next.delete(leadId);
      else next.add(leadId);
      return next;
    });
  }

  async function handleEnrollSelected() {
    if (!tenantId || !projectId || !sequenceId || selectedLeadIds.size === 0) return;
    setEnrollError(null);
    setEnrolling(true);
    let failed = 0;
    try {
      for (const leadId of selectedLeadIds) {
        try {
          await api.post(`${P}/sequences/${sequenceId}/enrollments`, { leadId });
        } catch {
          failed += 1;
        }
      }
      setSelectedLeadIds(new Set());
      await Promise.all([load(), loadEligibleLeads()]);
      if (failed > 0) setEnrollError(`${failed} lead(s) could not be enrolled (see eligibility reasons above).`);
    } finally {
      setEnrolling(false);
    }
  }

  async function handlePrepareDraft(enrollmentId: string) {
    if (!tenantId || !projectId || !sequenceId) return;
    setPreparingId(enrollmentId);
    setActionError(null);
    try {
      await api.post(`${P}/sequences/${sequenceId}/enrollments/${enrollmentId}/prepare-draft`);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not prepare a message for this enrollment.");
    } finally {
      setPreparingId(null);
    }
  }

  async function handleStop(enrollmentId: string, reason: (typeof STOP_REASONS)[number]) {
    if (!tenantId || !projectId || !sequenceId) return;
    setStoppingId(enrollmentId);
    setActionError(null);
    try {
      await api.post(`${P}/sequences/${sequenceId}/enrollments/${enrollmentId}/stop`, { reason });
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not stop this enrollment.");
    } finally {
      setStoppingId(null);
    }
  }

  const enrolledLeadIds = useMemo(() => new Set((enrollments ?? []).map((e) => e.lead_id)), [enrollments]);
  const selectableLeads = (eligibleLeads ?? []).filter((l) => l.eligible && !enrolledLeadIds.has(l.id));
  const activeEnrollments = (enrollments ?? []).filter((e) => e.status === "active").length;
  const completedOrStoppedEnrollments = (enrollments ?? []).length - activeEnrollments;

  if (loadError) {
    return (
      <Layout crumbs={moduleCrumbs(tenantId, projectId, "follow-ups")}>
        <ErrorState message={loadError} onRetry={load} />
      </Layout>
    );
  }
  if (!sequence || !steps) {
    return (
      <Layout crumbs={moduleCrumbs(tenantId, projectId, "follow-ups")}>
        <div className="flex flex-col gap-4">
          <Card>
            <CardContent className="p-5">Loading…</CardContent>
          </Card>
        </div>
      </Layout>
    );
  }

  return (
    <Layout crumbs={[...moduleCrumbs(tenantId, projectId, "follow-ups").slice(0, -1), { label: sequence.name }]} projectName={project?.name}>
      <div data-ui className="flex flex-col gap-4 font-sans">
        <PageHeader guideId="follow-ups" tenantId={tenantId} projectId={projectId} />

        <Card>
          <CardContent className="flex flex-col gap-3 p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-heading text-title font-semibold text-foreground">{sequence.name}</h2>
                  <Badge tone={statusTone(sequence.status)}>{sequence.status.replace(/_/g, " ")}</Badge>
                  {sequence.generation_source === "ai" ? (
                    <Badge tone="brand">
                      <Sparkles aria-hidden="true" /> AI
                    </Badge>
                  ) : null}
                </div>
                {sequence.description ? <p className="mt-1 text-body-sm text-muted-foreground">{sequence.description}</p> : null}
                {sequence.objective ? (
                  <p className="mt-1 text-body-sm text-foreground">
                    <span className="font-medium">Objective: </span>
                    {sequence.objective}
                  </p>
                ) : null}
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                {sequence.status === "draft" ? (
                  <Button loading={acting} onClick={() => handleLifecycleAction("submit-for-approval")}>
                    Submit for approval
                  </Button>
                ) : null}
                {sequence.status === "active" ? (
                  <Button variant="secondary" loading={acting} onClick={() => handleLifecycleAction("pause")}>
                    Pause
                  </Button>
                ) : null}
                {sequence.status === "paused" ? (
                  <>
                    <Button variant="secondary" loading={acting} onClick={() => handleLifecycleAction("resume")}>
                      Resume
                    </Button>
                    <Button variant="ghost" loading={acting} onClick={() => handleLifecycleAction("complete")}>
                      Mark complete
                    </Button>
                  </>
                ) : null}
                {(["draft", "paused", "completed"] as SequenceStatus[]).includes(sequence.status) ? (
                  <Button variant="ghost" loading={acting} onClick={() => handleLifecycleAction("archive")}>
                    Archive
                  </Button>
                ) : null}
              </div>
            </div>

            {sequence.status === "pending_approval" && pendingApproval ? (
              <div className="flex flex-wrap items-center gap-3 rounded-control bg-warning-bg px-3 py-2.5">
                <p className="text-body-sm text-warning-fg">
                  Awaiting approval — requested {new Date(pendingApproval.requested_at).toLocaleString()}.
                </p>
                <div className="flex gap-2">
                  <Button size="sm" loading={acting} onClick={() => handleApprovalDecision("approved")}>
                    <Check aria-hidden="true" /> Approve &amp; activate
                  </Button>
                  <Button size="sm" variant="secondary" loading={acting} onClick={() => handleApprovalDecision("rejected")}>
                    Reject
                  </Button>
                </div>
              </div>
            ) : sequence.status === "pending_approval" ? (
              <ErrorState
                message="This sequence is pending approval. Open the Approvals queue to review and decide."
                compact
              />
            ) : null}

            {actionError ? <ErrorState message={actionError} compact /> : null}

            <StatGrid className="sm:grid-cols-4">
              <StatCard label="Total steps" value={steps.length} />
              <StatCard label="Enrolled leads" value={enrollments?.length ?? null} />
              <StatCard label="Active enrollments" value={activeEnrollments} />
              <StatCard label="Completed / stopped" value={completedOrStoppedEnrollments} />
            </StatGrid>
          </CardContent>
        </Card>

        <Tabs defaultValue="builder">
          <TabsList>
            <TabsTrigger value="builder">Builder</TabsTrigger>
            <TabsTrigger value="enroll">Enroll leads</TabsTrigger>
            <TabsTrigger value="enrolled">Enrolled leads</TabsTrigger>
            <TabsTrigger value="activity">Activity</TabsTrigger>
            <TabsTrigger value="performance">Performance</TabsTrigger>
          </TabsList>

          <TabsContent value="builder" className="pt-3">
            <Card>
              <CardContent className="flex flex-col gap-3 p-5">
                {stepsError ? <ErrorState message={stepsError} compact /> : null}
                <div className="overflow-x-auto rounded-control border border-border">
                  <table className="w-full text-body-sm">
                    <thead>
                      <tr className="border-b border-border bg-surface-sunken text-left text-caption text-muted-foreground uppercase">
                        <th className="px-3 py-2">Order</th>
                        <th className="px-3 py-2">Day offset</th>
                        <th className="px-3 py-2">Step type</th>
                        <th className="px-3 py-2">Channel</th>
                        <th className="px-3 py-2">Task instructions / WhatsApp template</th>
                        <th className="px-3 py-2"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {draftSteps.map((s, i) => (
                        <tr key={i} className="border-b border-border last:border-0">
                          <td className="px-3 py-2 align-top">
                            <div className="flex flex-col gap-0.5">
                              <button type="button" disabled={i === 0} onClick={() => moveStep(i, -1)} className="disabled:opacity-30">
                                <ChevronUp className="size-3.5" aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                disabled={i === draftSteps.length - 1}
                                onClick={() => moveStep(i, 1)}
                                className="disabled:opacity-30"
                              >
                                <ChevronDown className="size-3.5" aria-hidden="true" />
                              </button>
                            </div>
                          </td>
                          <td className="px-3 py-2 align-top">
                            <Input
                              type="number"
                              min={0}
                              className="w-20"
                              value={s.dayOffset}
                              onChange={(e) => updateStep(i, { dayOffset: Number(e.target.value) })}
                            />
                          </td>
                          <td className="px-3 py-2 align-top">
                            <select
                              value={s.stepType}
                              onChange={(e) => updateStep(i, { stepType: e.target.value as StepType })}
                              className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                            >
                              {STEP_TYPES.map((t) => (
                                <option key={t} value={t}>
                                  {t}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td className="px-3 py-2 align-top">
                            <select
                              value={s.messageDraftVariantChannel}
                              onChange={(e) => updateStep(i, { messageDraftVariantChannel: e.target.value as DraftVariantChannel | "" })}
                              className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                            >
                              <option value="">(default)</option>
                              {DRAFT_VARIANT_CHANNELS.map((c) => (
                                <option key={c} value={c}>
                                  {c}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td className="px-3 py-2 align-top">
                            <Input
                              value={s.taskInstructions}
                              onChange={(e) => updateStep(i, { taskInstructions: e.target.value })}
                              placeholder={s.stepType === "whatsapp" ? "Approved WhatsApp template name" : "Optional"}
                            />
                          </td>
                          <td className="px-3 py-2 align-top">
                            <Button size="sm" variant="ghost" onClick={() => removeStep(i)}>
                              <Trash2 className="size-4" aria-hidden="true" />
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="secondary" onClick={addStep}>
                    <Plus aria-hidden="true" /> Add step
                  </Button>
                  <Button size="sm" loading={savingSteps} disabled={!stepsDirty} onClick={handleSaveSteps}>
                    Save as draft
                  </Button>
                </div>
                <p className="text-caption text-muted-foreground">
                  Message subject/body are not authored here — once leads are enrolled, each lead's actual message is generated from their
                  real, evidence-grounded profile (score rubric evidence, buying signals, ICP match) and goes through the normal{" "}
                  <Link to={`/tenants/${tenantId}/approvals`} className="text-primary-text hover:underline">
                    message approval queue
                  </Link>{" "}
                  before it can ever send. Personalization uses real fields only (name, company, email) — nothing is invented.
                </p>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="enroll" className="pt-3">
            <Card>
              <CardContent className="flex flex-col gap-3 p-5">
                <div className="flex flex-wrap items-end gap-3">
                  <Field label="Search" className="w-48">
                    <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, company, email" />
                  </Field>
                  <Field label="Status" className="w-36">
                    <select
                      value={statusFilter}
                      onChange={(e) => setStatusFilter(e.target.value)}
                      className="h-9 rounded-control border border-border-strong bg-surface px-2 text-body-sm"
                    >
                      <option value="">Any</option>
                      <option value="new">new</option>
                      <option value="qualified">qualified</option>
                      <option value="approved_for_outreach">approved_for_outreach</option>
                    </select>
                  </Field>
                  <Field label="Min score" className="w-28">
                    <Input type="number" min={0} max={100} value={minScore} onChange={(e) => setMinScore(e.target.value)} />
                  </Field>
                </div>

                {enrollError ? <ErrorState message={enrollError} compact /> : null}

                {eligibleLeads === null ? null : eligibleLeads.length === 0 ? (
                  <EmptyState title="No leads match these filters" />
                ) : (
                  <>
                    <div className="overflow-x-auto rounded-control border border-border">
                      <table className="w-full text-body-sm">
                        <thead>
                          <tr className="border-b border-border bg-surface-sunken text-left text-caption text-muted-foreground uppercase">
                            <th className="w-9 px-3 py-2"></th>
                            <th className="px-3 py-2">Lead</th>
                            <th className="px-3 py-2">Status</th>
                            <th className="px-3 py-2">Score</th>
                            <th className="px-3 py-2">Eligibility</th>
                          </tr>
                        </thead>
                        <tbody>
                          {eligibleLeads.map((l) => {
                            const alreadyEnrolled = enrolledLeadIds.has(l.id);
                            return (
                              <tr key={l.id} className="border-b border-border last:border-0">
                                <td className="px-3 py-2 align-top">
                                  <input
                                    type="checkbox"
                                    checked={selectedLeadIds.has(l.id)}
                                    disabled={!l.eligible || alreadyEnrolled}
                                    onChange={() => toggleLead(l.id)}
                                  />
                                </td>
                                <td className="px-3 py-2 align-top">
                                  <p className="font-medium text-foreground">{l.name ?? "Unnamed"}</p>
                                  <p className="text-caption text-muted-foreground">{l.company ?? l.email ?? "—"}</p>
                                </td>
                                <td className="px-3 py-2 align-top">{l.status}</td>
                                <td className="px-3 py-2 align-top">{l.score ?? "—"}</td>
                                <td className="px-3 py-2 align-top">
                                  {alreadyEnrolled ? (
                                    <Badge tone="neutral">already enrolled</Badge>
                                  ) : l.eligible ? (
                                    <Badge tone="success">eligible</Badge>
                                  ) : (
                                    <Badge tone="danger" title={l.reasons.join(", ")}>
                                      {l.reasons[0] ?? "ineligible"}
                                    </Badge>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        loading={enrolling}
                        disabled={selectedLeadIds.size === 0 || enrolling}
                        onClick={handleEnrollSelected}
                      >
                        Enroll {selectedLeadIds.size} selected lead(s)
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={selectableLeads.length === 0 || enrolling}
                        onClick={() => setSelectedLeadIds(new Set(selectableLeads.map((l) => l.id)))}
                      >
                        Select all eligible ({selectableLeads.length})
                      </Button>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="enrolled" className="pt-3">
            <Card>
              <CardContent className="p-5">
                {enrollments === null ? null : enrollments.length === 0 ? (
                  <EmptyState title="No leads enrolled yet" description="Use the Enroll leads tab to add eligible leads to this sequence." />
                ) : (
                  <div className="overflow-x-auto rounded-control border border-border">
                    <table className="w-full text-body-sm">
                      <thead>
                        <tr className="border-b border-border bg-surface-sunken text-left text-caption text-muted-foreground uppercase">
                          <th className="px-3 py-2">Lead</th>
                          <th className="px-3 py-2">Status</th>
                          <th className="px-3 py-2">Current step</th>
                          <th className="px-3 py-2">Cadence</th>
                          <th className="px-3 py-2">Enrolled</th>
                          <th className="px-3 py-2"></th>
                        </tr>
                      </thead>
                      <tbody>
                        {enrollments.map((e) => (
                          <tr key={e.id} className="border-b border-border last:border-0">
                            <td className="px-3 py-2 align-top">
                              <Link to={`${P}/leads/${e.lead_id}`} className="text-primary-text hover:underline">
                                {e.lead_id}
                              </Link>
                            </td>
                            <td className="px-3 py-2 align-top">
                              <Badge tone={enrollmentStatusTone(e.status)}>{e.status.replace(/_/g, " ")}</Badge>
                            </td>
                            <td className="px-3 py-2 align-top">
                              {e.current_step_order} / {steps.length}
                            </td>
                            <td className="px-3 py-2 align-top">{e.cadence_multiplier}x</td>
                            <td className="px-3 py-2 align-top">{new Date(e.enrolled_at).toLocaleDateString()}</td>
                            <td className="px-3 py-2 align-top">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  loading={preparingId === e.id}
                                  onClick={() => handlePrepareDraft(e.id)}
                                >
                                  Prepare message
                                </Button>
                                {e.status === "active" ? (
                                  <select
                                    disabled={stoppingId === e.id}
                                    defaultValue=""
                                    onChange={(ev) => {
                                      const reason = ev.target.value as (typeof STOP_REASONS)[number];
                                      if (reason) void handleStop(e.id, reason);
                                    }}
                                    className="h-8 rounded-control border border-border-strong bg-surface px-1.5 text-caption"
                                  >
                                    <option value="" disabled>
                                      Stop…
                                    </option>
                                    {STOP_REASONS.map((r) => (
                                      <option key={r} value={r}>
                                        {r}
                                      </option>
                                    ))}
                                  </select>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="activity" className="pt-3">
            <Card>
              <CardContent className="p-5">
                {activity === null ? null : activity.length === 0 ? (
                  <EmptyState
                    title="No activity yet"
                    description="Replies, tasks created from call/LinkedIn steps, and enrollment stops will show up here."
                  />
                ) : (
                  <ul className="flex flex-col gap-2">
                    {activity.map((ev, i) => (
                      <li key={i} className="flex items-center justify-between gap-3 rounded-control bg-surface-sunken px-3 py-2.5">
                        <div className="min-w-0">
                          <p className="text-body-sm font-medium text-foreground">
                            {ev.type === "reply" ? "Reply received" : ev.type === "task_created" ? "Task created" : "Enrollment stopped"}
                            {" — "}
                            {ev.lead_name ?? ev.lead_id}
                          </p>
                          <p className="text-caption text-muted-foreground">{ev.detail}</p>
                        </div>
                        <span className="shrink-0 text-caption text-subtle-foreground">{new Date(ev.occurred_at).toLocaleString()}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <p className="mt-3 text-caption text-subtle-foreground">
                  No persistent "message actually sent" log exists in this schema yet — delivered/opened/clicked counts are not shown here
                  because this app cannot honestly report them, not because they are zero.
                </p>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="performance" className="pt-3">
            <Card>
              <CardContent className="p-5">
                <StatGrid className="sm:grid-cols-3">
                  <StatCard label="Enrolled" value={enrollments?.length ?? null} />
                  <StatCard label="Replied" value={(enrollments ?? []).filter((e) => e.status === "stopped_replied").length} />
                  <StatCard label="Meeting booked" value={(enrollments ?? []).filter((e) => e.status === "stopped_meeting_booked").length} />
                  <StatCard label="Unsubscribed" value={(enrollments ?? []).filter((e) => e.status === "stopped_unsubscribed").length} />
                  <StatCard label="Bounced" value={(enrollments ?? []).filter((e) => e.status === "stopped_bounced").length} />
                  <StatCard label="Failed (needs attention)" value={(enrollments ?? []).filter((e) => e.status === "stopped_failed").length} />
                  <StatCard label="Completed" value={(enrollments ?? []).filter((e) => e.status === "completed").length} />
                </StatGrid>
                <p className="mt-3 text-caption text-subtle-foreground">
                  "Sent", "delivered", "opened" and "clicked" are not shown — this codebase has no persistent send-event log or open/click
                  tracking for sequence steps today. Every number above is a real, current enrollment status count.
                </p>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </Layout>
  );
}
