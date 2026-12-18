import { useCallback, useEffect, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "../../ui/Dialog";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { Input, Textarea } from "../../ui/Input";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "../../ui/Select";
import { ErrorBanner } from "../../components/ErrorBanner";
import { api, ApiError } from "../../api/client";
import type { CrmTask, CrmTaskType, Deal, Lead, Meeting, MeetingType } from "../../api/types";

/** Section 6 ("Meetings"): schedule a meeting linked to a lead/contact and
 * (optionally) a deal — manual-entry recording, the one path that is
 * always available (apps/api/src/routes/meetings.ts's own header comment:
 * no real Calendly/Google Calendar credential is configured in this
 * environment, so this dialog only ever offers the real 'manual' path and
 * is upfront that nothing gets externally synced or invited). */
export function ScheduleMeetingDialog({
  tenantId,
  projectId,
  open,
  onOpenChange,
  leads,
  deals,
  initialLeadId,
  initialDealId,
  onCreated,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  leads: Lead[];
  deals: Deal[];
  initialLeadId?: string | null;
  initialDealId?: string | null;
  onCreated: (meeting: Meeting) => void;
}) {
  const [leadId, setLeadId] = useState("");
  const [dealId, setDealId] = useState("");
  const [type, setType] = useState<MeetingType>("call");
  const [scheduledAt, setScheduledAt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setLeadId(initialLeadId ?? "");
      setDealId(initialDealId ?? "");
      setType("call");
      setScheduledAt("");
      setError(null);
    }
  }, [open, initialLeadId, initialDealId]);

  const dealsForLead = deals.filter((d) => d.lead_id === leadId && d.stage !== "won" && d.stage !== "lost");

  const handleSubmit = useCallback(async () => {
    if (!tenantId || !projectId || !leadId || !scheduledAt) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.post<{ meeting: Meeting }>(`/tenants/${tenantId}/projects/${projectId}/meetings`, {
        leadId,
        dealId: dealId || undefined,
        type,
        scheduledAt: new Date(scheduledAt).toISOString(),
        bookingProvider: "manual",
      });
      onCreated(res.meeting);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not schedule this meeting.");
    } finally {
      setSubmitting(false);
    }
  }, [tenantId, projectId, leadId, dealId, type, scheduledAt, onCreated, onOpenChange]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Schedule meeting</DialogTitle>
          <DialogDescription>
            Recorded directly in the CRM. No calendar provider is connected in this environment, so no invitation is
            sent — this is a manual record, not a synced calendar event.
          </DialogDescription>
        </DialogHeader>
        <ErrorBanner message={error} />
        <div className="flex flex-col gap-4">
          <Field label="Lead" required>
            <Select value={leadId} onValueChange={(v) => { setLeadId(v); setDealId(""); }} disabled={Boolean(initialLeadId)}>
              <SelectTrigger>
                <SelectValue placeholder="Select a lead..." />
              </SelectTrigger>
              <SelectContent>
                {leads.map((l) => (
                  <SelectItem key={l.id} value={l.id}>
                    {l.name ?? l.email ?? "Unnamed lead"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Deal" help="Optional — links the meeting to one of this lead's open deals.">
            <Select value={dealId} onValueChange={setDealId} disabled={!leadId || dealsForLead.length === 0}>
              <SelectTrigger>
                <SelectValue placeholder={dealsForLead.length === 0 ? "No open deal for this lead" : "No deal linked"} />
              </SelectTrigger>
              <SelectContent>
                {dealsForLead.map((d) => (
                  <SelectItem key={d.id} value={d.id}>
                    {d.name ?? "Untitled deal"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Meeting type" required>
            <Select value={type} onValueChange={(v) => setType(v as MeetingType)}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="call">Call</SelectItem>
                <SelectItem value="demo">Demo</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="Date & time" required>
            <Input type="datetime-local" value={scheduledAt} onChange={(e) => setScheduledAt(e.target.value)} />
          </Field>
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} loading={submitting} disabled={!leadId || !scheduledAt}>
            Schedule
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const OUTCOME_OPTIONS = [
  { value: "completed", label: "Completed" },
  { value: "no_show", label: "No-show" },
  { value: "rescheduled", label: "Rescheduled" },
  { value: "cancelled", label: "Cancelled" },
] as const;

/** Section 6: record a meeting outcome (and optional next step / follow-up
 * task creation, handled server-side by salesPipeline.ts's
 * createMeetingOutcomeFollowUpIfNeeded — see PATCH .../meetings/:id/outcome). */
export function RecordMeetingOutcomeDialog({
  tenantId,
  projectId,
  meeting,
  open,
  onOpenChange,
  onUpdated,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  meeting: Meeting | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdated: (meeting: Meeting, followUpCreated: unknown) => void;
}) {
  const [status, setStatus] = useState<(typeof OUTCOME_OPTIONS)[number]["value"]>("completed");
  const [outcomeNotes, setOutcomeNotes] = useState("");
  const [nextStep, setNextStep] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setStatus("completed");
      setOutcomeNotes("");
      setNextStep("");
      setError(null);
    }
  }, [open]);

  const handleSubmit = useCallback(async () => {
    if (!tenantId || !projectId || !meeting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.patch<{ meeting: Meeting; followUpCreated: unknown }>(
        `/tenants/${tenantId}/projects/${projectId}/meetings/${meeting.id}/outcome`,
        { status, outcomeNotes: outcomeNotes.trim() || undefined, nextStep: nextStep.trim() || undefined },
      );
      onUpdated(res.meeting, res.followUpCreated);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not record this meeting's outcome.");
    } finally {
      setSubmitting(false);
    }
  }, [tenantId, projectId, meeting, status, outcomeNotes, nextStep, onUpdated, onOpenChange]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Record meeting outcome</DialogTitle>
          <DialogDescription>
            A no-show, or a completed meeting with a next step, automatically creates a follow-up task.
          </DialogDescription>
        </DialogHeader>
        <ErrorBanner message={error} />
        <div className="flex flex-col gap-4">
          <Field label="Outcome" required>
            <Select value={status} onValueChange={(v) => setStatus(v as typeof status)}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {OUTCOME_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Notes">
            <Textarea value={outcomeNotes} onChange={(e) => setOutcomeNotes(e.target.value)} rows={3} />
          </Field>
          <Field label="Next step" help="If set on a completed meeting, a follow-up task is created automatically.">
            <Textarea value={nextStep} onChange={(e) => setNextStep(e.target.value)} rows={2} />
          </Field>
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} loading={submitting} disabled={!meeting}>
            Save outcome
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const TASK_TYPE_OPTIONS: { value: CrmTaskType; label: string }[] = [
  { value: "call", label: "Call" },
  { value: "linkedin_message", label: "LinkedIn message" },
  { value: "follow_up", label: "Follow-up" },
  { value: "other", label: "Other / note" },
];

/** Sections 2/7 ("Add sales activity" / tasks): a general CRM task creator —
 * covers "log a call" (taskType: call, optionally created already-completed)
 * and plain follow-up tasks, reusing the existing crm_tasks table. */
export function LogActivityDialog({
  tenantId,
  projectId,
  open,
  onOpenChange,
  leads,
  initialLeadId,
  onCreated,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  leads: Lead[];
  initialLeadId?: string | null;
  onCreated: (task: CrmTask) => void;
}) {
  const [leadId, setLeadId] = useState("");
  const [taskType, setTaskType] = useState<CrmTaskType>("call");
  const [title, setTitle] = useState("");
  const [instructions, setInstructions] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [markCompleted, setMarkCompleted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setLeadId(initialLeadId ?? "");
      setTaskType("call");
      setTitle("");
      setInstructions("");
      setDueAt("");
      setMarkCompleted(false);
      setError(null);
    }
  }, [open, initialLeadId]);

  const handleSubmit = useCallback(async () => {
    if (!tenantId || !projectId || !title.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.post<{ task: CrmTask }>(`/tenants/${tenantId}/projects/${projectId}/crm-tasks`, {
        taskType,
        title: title.trim(),
        instructions: instructions.trim() || undefined,
        dueAt: dueAt ? new Date(dueAt).toISOString() : undefined,
        leadId: leadId || undefined,
      });
      let task = res.task;
      if (markCompleted) {
        const completedRes = await api.patch<{ task: CrmTask }>(
          `/tenants/${tenantId}/projects/${projectId}/crm-tasks/${task.id}/complete`,
          { status: "completed" },
        );
        task = completedRes.task;
      }
      onCreated(task);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save this activity.");
    } finally {
      setSubmitting(false);
    }
  }, [tenantId, projectId, taskType, title, instructions, dueAt, leadId, markCompleted, onCreated, onOpenChange]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add sales activity</DialogTitle>
          <DialogDescription>Log a call, a LinkedIn touch, or any other follow-up task.</DialogDescription>
        </DialogHeader>
        <ErrorBanner message={error} />
        <div className="flex flex-col gap-4">
          <Field label="Lead" help="Optional — attach this activity to a lead.">
            <Select value={leadId} onValueChange={setLeadId} disabled={Boolean(initialLeadId)}>
              <SelectTrigger>
                <SelectValue placeholder="No lead attached" />
              </SelectTrigger>
              <SelectContent>
                {leads.map((l) => (
                  <SelectItem key={l.id} value={l.id}>
                    {l.name ?? l.email ?? "Unnamed lead"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Activity type" required>
            <Select value={taskType} onValueChange={(v) => setTaskType(v as CrmTaskType)}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TASK_TYPE_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Title" required>
            <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Called to confirm budget" />
          </Field>
          <Field label="Details">
            <Textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={3} />
          </Field>
          <Field label="Due date" help="Leave blank for an activity you're logging as already done.">
            <Input type="datetime-local" value={dueAt} onChange={(e) => setDueAt(e.target.value)} />
          </Field>
          <label className="flex items-center gap-2 text-body-sm text-foreground">
            <input type="checkbox" checked={markCompleted} onChange={(e) => setMarkCompleted(e.target.checked)} />
            Mark as already completed (e.g. logging a call you just made)
          </label>
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} loading={submitting} disabled={!title.trim()}>
            Save activity
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
