import { useCallback, useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "../../ui/Dialog";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { Input, Textarea } from "../../ui/Input";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "../../ui/Select";
import { Badge } from "../../components/Badge";
import { ErrorBanner } from "../../components/ErrorBanner";
import { api, ApiError } from "../../api/client";
import type { Deal, DealStage, PriorityQueueLead, PriorityQueueResponse } from "../../api/types";
import { STAGE_LABELS, STAGE_ORDER } from "./salesConversionShared";
import type { SalesConversionData } from "./useSalesConversionData";

interface Membership {
  user_id: string;
  role: string;
  status: string;
  email: string;
  full_name: string | null;
}

/**
 * "Create deal" — Growth Journey Stage 9 spec section 3: convert an
 * existing QUALIFIED lead into a deal. Deliberately NOT a blank deal form:
 * the only way into this dialog is picking a real lead first (defaults to
 * the real GET .../priority-queue?status=qualified list — the same
 * qualified+scored leads the Priority Queue page already shows), so a deal
 * is never created detached from the lead/score/ICP evidence that
 * justified it. `leadId` lets a caller (e.g. LeadDetailPage's "Create a
 * deal from this lead" link) deep-link a specific lead in, skipping the
 * picker step.
 *
 * Growth Journey Stage 8/9 fix section 3 ("create a deal from an existing
 * CRM contact/company"): added a second `mode`, "contact" — every deal in
 * this schema still REQUIRES a lead_id (278_create_deals.sql: "a deal only
 * ever exists because a lead became qualified"), so this mode calls the new
 * POST .../deals/resolve-lead-for-contact first (reuses the contact's
 * existing lead if one is already linked — never creates a duplicate —
 * otherwise creates one minimal real lead row) to get a real leadId, then
 * creates the deal through this exact same, unchanged POST .../deals call
 * every other path already uses.
 */
export function CreateDealDialog({
  tenantId,
  projectId,
  open,
  onOpenChange,
  data,
  initialLeadId,
  onCreated,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: SalesConversionData;
  initialLeadId?: string | null;
  onCreated: (deal: Deal) => void;
}) {
  const [qualifiedLeads, setQualifiedLeads] = useState<PriorityQueueLead[] | null>(null);
  const [leadsError, setLeadsError] = useState<string | null>(null);
  const [members, setMembers] = useState<Membership[] | null>(null);
  const [selectedLeadId, setSelectedLeadId] = useState<string>("");
  const [existingOpenDeal, setExistingOpenDeal] = useState<Deal | null>(null);
  // "lead": the original, default flow (pick a qualified Stage 5 prospect).
  // "contact": start from an existing CRM company/contact instead — see
  // this file's header comment and resolveLeadForContact() below.
  const [mode, setMode] = useState<"lead" | "contact">("lead");

  const [name, setName] = useState("");
  const [stage, setStage] = useState<DealStage>("qualified");
  const [valueAmount, setValueAmount] = useState("");
  const [currency, setCurrency] = useState("USD");
  const [expectedCloseDate, setExpectedCloseDate] = useState("");
  const [ownerUserId, setOwnerUserId] = useState<string>("");
  const [companyId, setCompanyId] = useState<string>("");
  const [contactId, setContactId] = useState<string>("");
  const [sourceCampaignId, setSourceCampaignId] = useState<string>("");
  const [productService, setProductService] = useState("");
  const [description, setDescription] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const loadPickerData = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const [leadsRes, membersRes] = await Promise.all([
        api.get<PriorityQueueResponse>(
          `/tenants/${tenantId}/projects/${projectId}/priority-queue?status=qualified&pageSize=100`,
        ),
        api.get<{ memberships: Membership[] }>(`/tenants/${tenantId}/memberships`),
      ]);
      setQualifiedLeads(leadsRes.leads);
      setMembers(membersRes.memberships.filter((m) => m.status === "active"));
    } catch (err) {
      setLeadsError(err instanceof ApiError ? err.message : "Could not load qualified leads.");
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    if (open) {
      loadPickerData();
      setSelectedLeadId(initialLeadId ?? "");
      setMode("lead");
      setSubmitError(null);
    }
  }, [open, loadPickerData, initialLeadId]);

  // When a lead is picked, prefill the company link from the lead's own
  // leads.company_id (never guessed beyond what's already recorded) and
  // warn — never block — if this lead already has an open deal, matching
  // the spec's "do not automatically create a deal for every lead" /
  // "avoid duplicate deals" guidance with a visible warning rather than a
  // silent block (a tenant may legitimately want a second deal, e.g. an
  // upsell after the first one won).
  useEffect(() => {
    if (!selectedLeadId) {
      setCompanyId("");
      setExistingOpenDeal(null);
      return;
    }
    const lead = data.leadById.get(selectedLeadId);
    setCompanyId(lead?.company_id ?? "");
    const openDeal = (data.deals ?? []).find(
      (d) => d.lead_id === selectedLeadId && d.stage !== "won" && d.stage !== "lost",
    );
    setExistingOpenDeal(openDeal ?? null);
  }, [selectedLeadId, data.leadById, data.deals]);

  const selectedLead = selectedLeadId ? data.leadById.get(selectedLeadId) ?? null : null;
  const selectedQueueLead = qualifiedLeads?.find((l) => l.id === selectedLeadId) ?? null;

  const contactsForCompany = useMemo(
    () => (companyId ? (data.contacts ?? []).filter((c) => c.company_id === companyId) : []),
    [companyId, data.contacts],
  );

  const resetForm = useCallback(() => {
    setName("");
    setStage("qualified");
    setValueAmount("");
    setCurrency("USD");
    setExpectedCloseDate("");
    setOwnerUserId("");
    setContactId("");
    setSourceCampaignId("");
    setProductService("");
    setDescription("");
  }, []);

  const canSubmit = mode === "lead" ? Boolean(selectedLeadId) : Boolean(companyId || contactId);

  const handleSubmit = useCallback(async () => {
    if (!tenantId || !projectId || !canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      // Growth Journey Stage 8/9 fix section 3: "contact" mode has no
      // qualified lead picked yet — resolve (or create, dedup'd server-side)
      // a real lead for the chosen company/contact first, then create the
      // deal exactly the same way the "lead" mode always has.
      let leadId = selectedLeadId;
      if (mode === "contact") {
        const resolved = await api.post<{ leadId: string; reused: boolean }>(
          `/tenants/${tenantId}/projects/${projectId}/deals/resolve-lead-for-contact`,
          {
            contactId: contactId || undefined,
            companyId: companyId || undefined,
            name: name.trim() || undefined,
          },
        );
        leadId = resolved.leadId;
      }

      const res = await api.post<{ deal: Deal }>(`/tenants/${tenantId}/projects/${projectId}/deals`, {
        leadId,
        stage,
        name: name.trim() || undefined,
        valueAmount: valueAmount ? Number(valueAmount) : undefined,
        currency: currency || undefined,
        expectedCloseDate: expectedCloseDate || undefined,
        ownerUserId: ownerUserId || undefined,
        companyId: companyId || undefined,
        contactId: contactId || undefined,
        sourceCampaignId: sourceCampaignId || undefined,
        productService: productService.trim() || undefined,
        description: description.trim() || undefined,
      });
      onCreated(res.deal);
      resetForm();
      onOpenChange(false);
    } catch (err) {
      setSubmitError(err instanceof ApiError ? err.message : "Could not create this deal.");
    } finally {
      setSubmitting(false);
    }
  }, [
    tenantId,
    projectId,
    canSubmit,
    mode,
    selectedLeadId,
    stage,
    name,
    valueAmount,
    currency,
    expectedCloseDate,
    ownerUserId,
    companyId,
    contactId,
    sourceCampaignId,
    productService,
    description,
    onCreated,
    onOpenChange,
    resetForm,
  ]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Create deal</DialogTitle>
          <DialogDescription>
            {mode === "lead"
              ? "Convert a qualified lead into a real, trackable deal — linked to its lead, company and (where known) campaign source."
              : "Start a deal from an existing company or contact — a real lead record backs it, same as every other deal here."}
          </DialogDescription>
        </DialogHeader>

        <ErrorBanner message={leadsError} />
        <ErrorBanner message={submitError} />

        {!initialLeadId ? (
          <div className="flex gap-2" role="radiogroup" aria-label="Start this deal from">
            <Button type="button" size="sm" variant={mode === "lead" ? "primary" : "secondary"} onClick={() => setMode("lead")}>
              From a qualified lead
            </Button>
            <Button
              type="button"
              size="sm"
              variant={mode === "contact" ? "primary" : "secondary"}
              onClick={() => setMode("contact")}
            >
              From an existing company/contact
            </Button>
          </div>
        ) : null}

        <div className="flex flex-col gap-4">
          {mode === "lead" ? (
            <Field label="Qualified lead" required help="Only leads marked qualified or scored ≥ 50 are listed.">
              <Select value={selectedLeadId} onValueChange={setSelectedLeadId} disabled={Boolean(initialLeadId)}>
                <SelectTrigger>
                  <SelectValue placeholder="Select a qualified lead..." />
                </SelectTrigger>
                <SelectContent>
                  {(qualifiedLeads ?? []).length === 0 ? (
                    <div className="px-3 py-2 text-body-sm text-muted-foreground">
                      No qualified leads yet. Qualify a lead first.
                    </div>
                  ) : (
                    qualifiedLeads!.map((l) => (
                      <SelectItem key={l.id} value={l.id}>
                        {l.name ?? l.email ?? "Unnamed lead"}
                        {l.score ? ` — score ${l.score.totalScore}` : ""}
                        {l.company ? ` (${l.company})` : ""}
                      </SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
            </Field>
          ) : (
            <div className="rounded-control border border-border bg-surface-muted p-3 text-body-sm text-muted-foreground">
              Pick the company and/or contact below — a real lead record will be created (or reused, if this contact
              already has one) to back this deal, same as every other deal in this pipeline.
            </div>
          )}

          {selectedLead ? (
            <div className="rounded-control border border-border bg-surface-muted p-3 text-body-sm">
              <p className="m-0">
                <strong>Company:</strong> {selectedLead.company ?? "—"} &nbsp; <strong>Email:</strong>{" "}
                {selectedLead.email ?? "—"}
              </p>
              {selectedQueueLead?.score ? (
                <p className="m-0 mt-1 text-muted-foreground">
                  Lead score {selectedQueueLead.score.totalScore}/100 — {selectedQueueLead.score.whySummary}
                </p>
              ) : (
                <p className="m-0 mt-1 text-muted-foreground">This lead has not been scored yet.</p>
              )}
              {existingOpenDeal ? (
                <p className="m-0 mt-1">
                  <Badge tone="warn">Already has an open deal</Badge> — in stage &quot;
                  {STAGE_LABELS[existingOpenDeal.stage]}&quot;. Creating another deal for this lead is still allowed,
                  but check it isn't a duplicate first.
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Deal name" help="Defaults to the lead's name if left blank.">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Acme Corp — annual plan" />
            </Field>
            <Field label="Initial stage">
              <Select value={stage} onValueChange={(v) => setStage(v as DealStage)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {STAGE_ORDER.filter((s) => s !== "won" && s !== "lost").map((s) => (
                    <SelectItem key={s} value={s}>
                      {STAGE_LABELS[s]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Deal value">
              <Input
                type="number"
                min="0"
                step="0.01"
                value={valueAmount}
                onChange={(e) => setValueAmount(e.target.value)}
                placeholder="0.00"
              />
            </Field>
            <Field label="Currency" help="3-letter ISO code (e.g. USD, EUR, INR).">
              <Input
                value={currency}
                maxLength={3}
                onChange={(e) => setCurrency(e.target.value.toUpperCase())}
              />
            </Field>
            <Field label="Expected close date">
              <Input type="date" value={expectedCloseDate} onChange={(e) => setExpectedCloseDate(e.target.value)} />
            </Field>
            <Field label="Owner">
              <Select value={ownerUserId} onValueChange={setOwnerUserId}>
                <SelectTrigger>
                  <SelectValue placeholder="Unassigned" />
                </SelectTrigger>
                <SelectContent>
                  {(members ?? []).map((m) => (
                    <SelectItem key={m.user_id} value={m.user_id}>
                      {m.full_name ?? m.email}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Company" help="Linked companies page record, not just the lead's free-text company.">
              <Select value={companyId} onValueChange={(v) => { setCompanyId(v); setContactId(""); }}>
                <SelectTrigger>
                  <SelectValue placeholder="No company linked" />
                </SelectTrigger>
                <SelectContent>
                  {(data.companies ?? []).map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Contact">
              <Select value={contactId} onValueChange={setContactId} disabled={!companyId}>
                <SelectTrigger>
                  <SelectValue placeholder={companyId ? "No contact linked" : "Pick a company first"} />
                </SelectTrigger>
                <SelectContent>
                  {contactsForCompany.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Source campaign" help="Attribution — which outbound campaign this deal traces back to.">
              <Select value={sourceCampaignId} onValueChange={setSourceCampaignId}>
                <SelectTrigger>
                  <SelectValue placeholder="No campaign attributed" />
                </SelectTrigger>
                <SelectContent>
                  {(data.campaigns ?? []).map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Product or service">
              <Input value={productService} onChange={(e) => setProductService(e.target.value)} />
            </Field>
          </div>

          <Field label="Description">
            <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
          </Field>
        </div>

        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} loading={submitting} disabled={!canSubmit}>
            Create deal
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
