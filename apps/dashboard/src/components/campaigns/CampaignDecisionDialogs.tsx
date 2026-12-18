import { useState } from "react";
import { Button } from "../../ui/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/Dialog";
import { ConfirmDialog, type ConfirmDetail } from "../../ui/ConfirmDialog";
import { Field } from "../../ui/Field";
import { Textarea } from "../../ui/Input";
import { ApiError } from "../../api/client";

/**
 * Inline approve/reject confirmation for a campaign's pending approval —
 * reuses the existing ConfirmDialog/Dialog primitives (apps/dashboard/src/ui)
 * rather than a new confirmation pattern. Both dialogs call the real
 * approvals decision endpoint (POST /tenants/:tenantId/approvals/:approvalId/
 * decision) through `onConfirm`/`onReject`, which the caller wires to that
 * endpoint plus a reload of real data — never an optimistic status flip.
 * Approving only records a human sign-off; it never triggers any
 * send/publish side effect (there is no such integration in this codebase
 * yet — see apps/api/src/routes/campaigns.ts's module doc comment).
 */

export function ApproveCampaignDialog({
  open,
  onOpenChange,
  campaignName,
  details,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  campaignName: string;
  details: ConfirmDetail[];
  onConfirm: () => Promise<void>;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Approve "${campaignName}"?`}
      description="This records a human sign-off only. No email, social post, or ad spend is sent or scheduled by this action — there is no outbound send integration wired up yet."
      details={details}
      confirmLabel="Approve"
      onConfirm={onConfirm}
    />
  );
}

export function RejectCampaignDialog({
  open,
  onOpenChange,
  campaignName,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  campaignName: string;
  /** Receives the optional reason text (trimmed; "" if left blank). */
  onConfirm: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleOpenChange(next: boolean) {
    if (pending) return; // don't close mid-request
    if (!next) {
      setError(null);
      setReason("");
    }
    onOpenChange(next);
  }

  async function handleConfirm() {
    setPending(true);
    setError(null);
    try {
      await onConfirm(reason.trim());
      setReason("");
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : "Could not reject this campaign.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent role="alertdialog" className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Reject &ldquo;{campaignName}&rdquo;?</DialogTitle>
          <DialogDescription>
            The campaign will be marked rejected and will not proceed. You can optionally record why — the reason is
            saved on the approval record.
          </DialogDescription>
        </DialogHeader>
        <Field label="Reason" help="Optional.">
          <Textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            disabled={pending}
            rows={3}
            placeholder="Why is this campaign being rejected? (optional)"
          />
        </Field>
        {error ? (
          <p role="alert" className="m-0 rounded-control bg-danger-bg px-3 py-2.5 text-body text-danger-fg">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button variant="secondary" onClick={() => handleOpenChange(false)} disabled={pending}>
            Cancel
          </Button>
          <Button variant="danger" onClick={handleConfirm} disabled={pending} loading={pending}>
            Reject
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
