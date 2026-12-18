import { useCallback, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "../../ui/Dialog";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { Input, Textarea } from "../../ui/Input";
import { ErrorBanner } from "../../components/ErrorBanner";
import { api, ApiError } from "../../api/client";
import type { Deal } from "../../api/types";

/**
 * Section 9 ("Won and lost deals"): the only two UI paths that move a deal
 * into a terminal stage. Both go through the SAME PATCH .../deals/:id this
 * app already has (apps/api/src/routes/deals.ts) — no new endpoint.
 *
 * Won: `valueAmount` here is optional and, when filled in, overwrites
 * value_amount — this schema has exactly one value column (no separate
 * "forecasted" vs "actual closed" amount), so leaving it blank keeps the
 * deal's existing value as the real closed revenue, and filling it in lets
 * a rep correct the forecast to what the deal actually closed for. Either
 * way the number that ends up in value_amount at the moment of winning is
 * what growthRevenueAnalytics.ts / the `customers` view / crmDashboard.ts
 * all read as real revenue won — never a separately-fabricated number.
 *
 * Lost: lostReason is required by the backend (updateDealSchema's
 * superRefine) — enforced here too so the dialog can't submit without one.
 */

function useDealPatch(tenantId: string | undefined, projectId: string | undefined, onUpdated: (deal: Deal) => void) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const patch = useCallback(
    async (dealId: string, body: Record<string, unknown>) => {
      if (!tenantId || !projectId) return;
      setSubmitting(true);
      setError(null);
      try {
        const res = await api.patch<{ deal: Deal }>(`/tenants/${tenantId}/projects/${projectId}/deals/${dealId}`, body);
        onUpdated(res.deal);
        return true;
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not update this deal.");
        return false;
      } finally {
        setSubmitting(false);
      }
    },
    [tenantId, projectId, onUpdated],
  );

  return { patch, submitting, error, setError };
}

export function MarkWonDialog({
  tenantId,
  projectId,
  deal,
  open,
  onOpenChange,
  onUpdated,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  deal: Deal | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdated: (deal: Deal) => void;
}) {
  const { patch, submitting, error, setError } = useDealPatch(tenantId, projectId, onUpdated);
  const [actualValue, setActualValue] = useState("");
  const [wonReason, setWonReason] = useState("");

  const handleSubmit = useCallback(async () => {
    if (!deal) return;
    const ok = await patch(deal.id, {
      stage: "won",
      ...(actualValue ? { valueAmount: Number(actualValue) } : {}),
      ...(wonReason.trim() ? { wonReason: wonReason.trim() } : {}),
    });
    if (ok) {
      setActualValue("");
      setWonReason("");
      onOpenChange(false);
    }
  }, [deal, actualValue, wonReason, patch, onOpenChange]);

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) setError(null);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Mark deal as won</DialogTitle>
          <DialogDescription>
            Records the actual close date (now) and makes this a real customer in revenue analytics.
          </DialogDescription>
        </DialogHeader>
        <ErrorBanner message={error} />
        <div className="flex flex-col gap-4">
          <Field
            label="Actual closed revenue"
            help={`Leave blank to keep the deal's current value (${deal?.value_amount ?? "none set"} ${deal?.currency ?? ""}) as the closed amount. Fill in only if the real final amount differs.`}
          >
            <Input type="number" min="0" step="0.01" value={actualValue} onChange={(e) => setActualValue(e.target.value)} />
          </Field>
          <Field label="Notes (optional)">
            <Textarea value={wonReason} onChange={(e) => setWonReason(e.target.value)} rows={3} placeholder="Why this deal closed, for the CRM timeline." />
          </Field>
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} loading={submitting} disabled={!deal}>
            Mark won
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function MarkLostDialog({
  tenantId,
  projectId,
  deal,
  open,
  onOpenChange,
  onUpdated,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  deal: Deal | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdated: (deal: Deal) => void;
}) {
  const { patch, submitting, error, setError } = useDealPatch(tenantId, projectId, onUpdated);
  const [lostReason, setLostReason] = useState("");

  const handleSubmit = useCallback(async () => {
    if (!deal || !lostReason.trim()) return;
    const ok = await patch(deal.id, { stage: "lost", lostReason: lostReason.trim() });
    if (ok) {
      setLostReason("");
      onOpenChange(false);
    }
  }, [deal, lostReason, patch, onOpenChange]);

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) setError(null);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Mark deal as lost</DialogTitle>
          <DialogDescription>
            A loss reason is required — it feeds real lost-deal pattern analysis (Sales Intelligence tab).
          </DialogDescription>
        </DialogHeader>
        <ErrorBanner message={error} />
        <Field label="Loss reason" required>
          <Textarea value={lostReason} onChange={(e) => setLostReason(e.target.value)} rows={3} placeholder="e.g. Chose a competitor on price." />
        </Field>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="danger" onClick={handleSubmit} loading={submitting} disabled={!deal || !lostReason.trim()}>
            Mark lost
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
