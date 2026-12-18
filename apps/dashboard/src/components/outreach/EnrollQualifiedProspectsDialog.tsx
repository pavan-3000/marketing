import { useCallback, useEffect, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../ui/Dialog";
import { Button } from "../../ui/Button";
import { Badge } from "../../ui/Badge";
import { EmptyState } from "../../ui/EmptyState";
import { ErrorState } from "../../ui/ErrorState";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/Select";
import { api, ApiError } from "../../api/client";
import type { Sequence } from "../../pages/FollowUpSequencesPage";

/**
 * Stage 5 -> Outreach enrollment entry point (Sprint 1.5, spec section 6).
 *
 * Reads the REAL, already-existing Stage 5 endpoints owned by the discovery
 * workstream — never modified here, never duplicated:
 *   GET  .../qualified-leads                      (apps/api/src/routes/qualifiedLeads.ts)
 *   POST .../discovered-organizations/:id/promote-to-lead (apps/api/src/routes/discovery.ts)
 * and the existing sequence enrollment safety surface
 * (apps/api/src/routes/sequences.ts, unchanged logic — only read via these
 * calls):
 *   GET  .../sequences/:id/eligible-leads (real checkSendEligibility() gate)
 *   POST .../sequences/:sequenceId/enrollments (duplicate-enrollment +
 *        suppression + verified-contact checks all enforced server-side,
 *        exactly as for manual enrollment on SequenceDetailPage)
 *
 * This dialog is a thin orchestration layer: it never re-implements
 * qualification, suppression or duplicate-enrollment logic — every one of
 * those checks already happens inside the endpoints above and is simply
 * surfaced here.
 */

interface QualifiedLead {
  organization_id: string;
  status: string;
  promoted_lead_id: string | null;
  organization_name: string;
  organization_domain: string | null;
  evaluated_at: string;
}

interface EligibleLeadRow {
  id: string;
  name: string;
  email: string | null;
  eligible: boolean;
  reasons: string[];
}

export function EnrollQualifiedProspectsDialog({
  open,
  onOpenChange,
  P,
  sequences,
  onEnrolled,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  P: string;
  sequences: Sequence[];
  onEnrolled: () => void;
}) {
  const [qualifiedLeads, setQualifiedLeads] = useState<QualifiedLead[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sequenceId, setSequenceId] = useState<string>("");
  const [eligibleByLeadId, setEligibleByLeadId] = useState<Record<string, EligibleLeadRow>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [promotingOrgId, setPromotingOrgId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<{ enrolled: number; failed: { name: string; reason: string }[] } | null>(null);

  const loadQualified = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await api.get<{ qualifiedLeads: QualifiedLead[] }>(`${P}/qualified-leads?status=qualified`);
      setQualifiedLeads(res.qualifiedLeads);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load qualified prospects.");
    }
  }, [P]);

  useEffect(() => {
    if (open) {
      setResult(null);
      setSelected(new Set());
      loadQualified();
    }
  }, [open, loadQualified]);

  const loadEligibility = useCallback(
    async (seqId: string) => {
      if (!seqId) return;
      try {
        const res = await api.get<{ leads: EligibleLeadRow[] }>(`${P}/sequences/${seqId}/eligible-leads?pageSize=100`);
        setEligibleByLeadId(Object.fromEntries(res.leads.map((l) => [l.id, l])));
      } catch {
        setEligibleByLeadId({});
      }
    },
    [P],
  );

  useEffect(() => {
    if (sequenceId) loadEligibility(sequenceId);
  }, [sequenceId, loadEligibility]);

  async function handlePromote(organizationId: string) {
    setPromotingOrgId(organizationId);
    try {
      await api.post(`${P}/discovered-organizations/${organizationId}/promote-to-lead`, {});
      await loadQualified();
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not promote this organization to a lead.");
    } finally {
      setPromotingOrgId(null);
    }
  }

  function toggleSelected(leadId: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(leadId)) next.delete(leadId);
      else next.add(leadId);
      return next;
    });
  }

  async function handleConfirmEnroll() {
    setConfirming(true);
    const failed: { name: string; reason: string }[] = [];
    let enrolled = 0;
    for (const leadId of selected) {
      try {
        await api.post(`${P}/sequences/${sequenceId}/enrollments`, { leadId });
        enrolled += 1;
      } catch (err) {
        const row = eligibleByLeadId[leadId];
        failed.push({ name: row?.name ?? leadId, reason: err instanceof ApiError ? err.message : "Enrollment failed" });
      }
    }
    setResult({ enrolled, failed });
    setConfirming(false);
    if (enrolled > 0) onEnrolled();
  }

  const promotedQualified = (qualifiedLeads ?? []).filter((q) => q.promoted_lead_id);
  const unpromotedQualified = (qualifiedLeads ?? []).filter((q) => !q.promoted_lead_id);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Enroll qualified prospects</DialogTitle>
          <DialogDescription>
            Choose a sequence, then select prospects that passed Stage 5 qualification (verified company, decision-maker and
            contact). Every safety check — suppression, duplicate enrollment, verified contact — is enforced the same way as a
            manual enrollment.
          </DialogDescription>
        </DialogHeader>

        {loadError ? <ErrorState message={loadError} compact /> : null}

        {result ? (
          <div className="flex flex-col gap-3 py-2">
            <p className="text-body-sm text-foreground">
              Enrolled {result.enrolled} prospect(s).
              {result.failed.length > 0 ? ` ${result.failed.length} could not be enrolled.` : ""}
            </p>
            {result.failed.length > 0 ? (
              <div className="flex flex-col gap-1">
                {result.failed.map((f, i) => (
                  <p key={i} className="text-caption text-muted-foreground">
                    {f.name}: {f.reason}
                  </p>
                ))}
              </div>
            ) : null}
            <Button onClick={() => onOpenChange(false)}>Done</Button>
          </div>
        ) : (
          <div className="flex flex-col gap-4 py-2">
            <div className="flex flex-col gap-1.5">
              <span className="text-body-sm font-medium text-foreground">Sequence to enroll into</span>
              <Select value={sequenceId} onValueChange={setSequenceId}>
                <SelectTrigger>
                  <SelectValue placeholder="Select an active sequence" />
                </SelectTrigger>
                <SelectContent>
                  {sequences.map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {s.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {sequences.length === 0 ? (
                <p className="text-caption text-muted-foreground">No active sequences yet — activate one first.</p>
              ) : null}
            </div>

            {qualifiedLeads === null ? (
              <p className="text-body-sm text-muted-foreground">Loading qualified prospects…</p>
            ) : qualifiedLeads.length === 0 ? (
              <EmptyState title="No qualified prospects yet" description="Run Stage 5 qualification from Qualified Leads first." />
            ) : (
              <div className="flex max-h-80 flex-col gap-2 overflow-y-auto pr-1">
                {promotedQualified.map((q) => {
                  const leadId = q.promoted_lead_id!;
                  const eligibility = eligibleByLeadId[leadId];
                  const alreadySelected = selected.has(leadId);
                  const canEnroll = !!sequenceId && !!eligibility?.eligible;
                  return (
                    <label
                      key={q.organization_id}
                      className="flex items-start gap-3 rounded-control border border-border bg-surface-sunken p-3"
                    >
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={alreadySelected}
                        disabled={!canEnroll}
                        onChange={() => toggleSelected(leadId)}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="text-body-sm font-medium text-foreground">{q.organization_name}</p>
                        <p className="text-caption text-muted-foreground">{q.organization_domain ?? "No domain on file"}</p>
                        {!sequenceId ? (
                          <Badge tone="neutral">Select a sequence to check eligibility</Badge>
                        ) : eligibility === undefined ? (
                          <Badge tone="neutral">Checking…</Badge>
                        ) : eligibility.eligible ? (
                          <Badge tone="success">Eligible</Badge>
                        ) : (
                          <Badge tone="warning">{eligibility.reasons.join(", ") || "Not eligible"}</Badge>
                        )}
                      </div>
                    </label>
                  );
                })}
                {unpromotedQualified.map((q) => (
                  <div
                    key={q.organization_id}
                    className="flex items-start justify-between gap-3 rounded-control border border-border bg-surface-sunken p-3"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-body-sm font-medium text-foreground">{q.organization_name}</p>
                      <p className="text-caption text-muted-foreground">Qualified, not yet promoted to a CRM lead</p>
                    </div>
                    <Button size="sm" variant="secondary" loading={promotingOrgId === q.organization_id} onClick={() => handlePromote(q.organization_id)}>
                      Promote to lead
                    </Button>
                  </div>
                ))}
              </div>
            )}

            <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
              <span className="text-body-sm text-muted-foreground">{selected.size} selected</span>
              <Button disabled={selected.size === 0 || !sequenceId} loading={confirming} onClick={handleConfirmEnroll}>
                Confirm enrollment
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
