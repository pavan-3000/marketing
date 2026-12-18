import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { Layout } from "../components/Layout";
import { PageHeader, moduleCrumbs, revealSection } from "../components/page/PageHeader";
import { WorkspaceTabs } from "../components/page/WorkspaceTabs";
import { engagementTabs } from "./engagement/engagementTabs";
import { Button } from "../ui/Button";
import { EmptyState } from "../components/EmptyState";
import { ErrorBanner } from "../components/ErrorBanner";
import { Badge } from "../components/Badge";
import { api, ApiError } from "../api/client";
import type { Lead, Project } from "../api/types";

// This page is the real frontend for apps/api/src/routes/messaging.ts
// (roadmap items 9 "Personalized message drafting" and 12 "Approval
// screen") — a fully built, human-approval-gated outreach drafting
// pipeline with no dashboard surface at all before this page. It mirrors
// the API's shapes exactly rather than adding to api/types.ts.
//
// HARD CONSTRAINT this page is built to surface honestly, never bypass:
// a message is never sent from here. Approving a draft only flips its
// status to 'approved' (via the shared approvals table) — the real send
// only happens later, per-step, inside the sequence engine
// (apps/api/src/lib/advanceSequences.ts), which itself re-checks
// suppression/consent (checkSendEligibility) immediately before every
// send and only counts a message as sent when the configured provider's
// call actually succeeds. This page shows that same sendEligibility
// result on every draft so a reviewer can see a blocked recipient before
// approving anything.

type DraftStatus = "draft" | "pending_approval" | "approved" | "rejected";

interface MessageDraft {
  id: string;
  lead_id: string;
  status: DraftStatus;
  approval_id: string | null;
  evidence_summary: string;
  unsourced_claims: string[];
  created_at: string;
  updated_at: string;
}

interface MessageDraftVariant {
  id: string;
  channel: string;
  subject: string | null;
  body: string;
  recipient_display: string | null;
  sender_identity: string;
}

interface SendEligibility {
  eligible: boolean;
  blockReasons: string[];
}

function statusTone(status: DraftStatus): "neutral" | "info" | "success" | "warn" | "danger" {
  switch (status) {
    case "approved":
      return "success";
    case "rejected":
      return "danger";
    case "pending_approval":
      return "warn";
    default:
      return "info";
  }
}

export function EmailOutreachPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();

  const [project, setProject] = useState<Project | null>(null);
  const [leads, setLeads] = useState<Lead[] | null>(null);
  const [drafts, setDrafts] = useState<MessageDraft[] | null>(null);
  const [statusFilter, setStatusFilter] = useState<DraftStatus | "">("");
  const [loadError, setLoadError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [leadId, setLeadId] = useState("");
  const [approvedClaims, setApprovedClaims] = useState("");
  const [senderIdentity, setSenderIdentity] = useState("");
  const [evidenceOverride, setEvidenceOverride] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createdInfo, setCreatedInfo] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [variants, setVariants] = useState<MessageDraftVariant[] | null>(null);
  const [eligibility, setEligibility] = useState<SendEligibility | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [approving, setApproving] = useState(false);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const qs = statusFilter ? `?status=${statusFilter}` : "";
      const [projectRes, leadsRes, draftsRes] = await Promise.all([
        api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
        api.get<{ leads: Lead[] }>(`/tenants/${tenantId}/projects/${projectId}/leads`),
        api.get<{ messageDrafts: MessageDraft[] }>(`/tenants/${tenantId}/projects/${projectId}/message-drafts${qs}`),
      ]);
      setProject(projectRes.project);
      setLeads(leadsRes.leads);
      setDrafts(draftsRes.messageDrafts);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load message drafts for this project.");
    }
  }, [tenantId, projectId, statusFilter]);

  useEffect(() => {
    load();
  }, [load]);

  const loadDetail = useCallback(
    async (draftId: string) => {
      if (!tenantId || !projectId) return;
      setDetailError(null);
      try {
        const res = await api.get<{ messageDraft: MessageDraft; variants: MessageDraftVariant[]; sendEligibility: SendEligibility }>(
          `/tenants/${tenantId}/projects/${projectId}/message-drafts/${draftId}`,
        );
        setVariants(res.variants);
        setEligibility(res.sendEligibility);
      } catch (err) {
        setDetailError(err instanceof ApiError ? err.message : "Could not load this draft's detail.");
      }
    },
    [tenantId, projectId],
  );

  function select(draftId: string) {
    setSelectedId(draftId);
    setVariants(null);
    setEligibility(null);
    loadDetail(draftId);
  }

  async function handleCreate() {
    if (!tenantId || !projectId || !leadId) return;
    setCreateError(null);
    setCreatedInfo(null);
    setCreating(true);
    try {
      const claims = approvedClaims
        .split("\n")
        .map((c) => c.trim())
        .filter((c) => c.length > 0);
      const res = await api.post<{ evidenceAutoAssembled: boolean; sendEligibility: SendEligibility }>(
        `/tenants/${tenantId}/projects/${projectId}/message-drafts`,
        {
          leadId,
          approvedClaims: claims,
          senderIdentity: senderIdentity.trim() || undefined,
          evidenceSummary: evidenceOverride.trim() || undefined,
        },
      );
      setCreatedInfo(
        res.evidenceAutoAssembled
          ? "Drafted using this lead's own real evidence (score, buying signals, ICP match) — nothing fabricated."
          : "Drafted using the evidence summary you supplied.",
      );
      setLeadId("");
      setApprovedClaims("");
      setSenderIdentity("");
      setEvidenceOverride("");
      setFormOpen(false);
      await load();
    } catch (err) {
      setCreateError(err instanceof ApiError ? err.message : "Could not create this draft.");
    } finally {
      setCreating(false);
    }
  }

  async function handleSubmitForApproval(draftId: string) {
    if (!tenantId || !projectId) return;
    setSubmitting(true);
    setDetailError(null);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/message-drafts/${draftId}/submit-for-approval`);
      await load();
      await loadDetail(draftId);
    } catch (err) {
      setDetailError(err instanceof ApiError ? err.message : "Could not submit this draft for approval.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleApprove(draftId: string) {
    if (!tenantId || !projectId) return;
    setApproving(true);
    setDetailError(null);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/message-drafts/batch-approve`, {
        draftIds: [draftId],
      });
      await load();
      await loadDetail(draftId);
    } catch (err) {
      setDetailError(err instanceof ApiError ? err.message : "Could not approve this draft (the tenant's daily approval limit may already be reached).");
    } finally {
      setApproving(false);
    }
  }

  const selectedDraft = drafts?.find((d) => d.id === selectedId) ?? null;

  return (
    <Layout
      crumbs={moduleCrumbs(tenantId, projectId, "email-outreach")}
      projectName={project?.name}
      secondaryNav={<WorkspaceTabs items={engagementTabs(tenantId, projectId)} activeId="email-outreach" />}
    >
      <ErrorBanner message={loadError} />

      <PageHeader
        guideId="email-outreach"
        tenantId={tenantId}
        projectId={projectId}
        actions={
          <Button
            onClick={() => {
              setFormOpen(true);
              revealSection("draft-list");
            }}
          >
            New draft
          </Button>
        }
      />

      <section className="panel" id="draft-list">
        <div className="form-row">
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as DraftStatus | "")}>
            <option value="">All statuses</option>
            <option value="draft">Draft</option>
            <option value="pending_approval">Pending approval</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
          </select>
        </div>

        {loadError ? null : drafts === null ? (
          <p className="muted">Loading...</p>
        ) : drafts.length === 0 ? (
          <EmptyState title="No message drafts yet" hint="Create one below from a lead's real, already-computed evidence." />
        ) : (
          <ul className="card-list">
            {drafts.map((d) => (
              <li key={d.id} className="card-list-item" onClick={() => select(d.id)}>
                <div>
                  <strong>Lead {d.lead_id}</strong>
                  <span className="muted"> · {new Date(d.created_at).toLocaleString()}</span>
                </div>
                <Badge tone={statusTone(d.status)}>{d.status.replace("_", " ")}</Badge>
              </li>
            ))}
          </ul>
        )}

        {!formOpen ? (
          <button type="button" className="btn btn-primary" onClick={() => setFormOpen(true)}>
            New draft
          </button>
        ) : (
          <div className="form">
            <ErrorBanner message={createError} />
            <label className="field">
              <span>Lead</span>
              <select required value={leadId} onChange={(e) => setLeadId(e.target.value)}>
                <option value="" disabled>
                  Select a lead
                </option>
                {(leads ?? []).map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name ?? l.email ?? l.id}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Approved claims (one per line — optional; only facts you've approved saying about this lead/offer)</span>
              <textarea
                value={approvedClaims}
                onChange={(e) => setApprovedClaims(e.target.value)}
                placeholder={"e.g. We've helped 50+ companies in your industry\nOur onboarding takes under a week"}
              />
            </label>
            <label className="field">
              <span>Evidence override (optional — leave blank to auto-assemble from this lead's score/signals/ICP match)</span>
              <textarea value={evidenceOverride} onChange={(e) => setEvidenceOverride(e.target.value)} placeholder="Leave blank unless you have better context than the stored evidence" />
            </label>
            <label className="field">
              <span>Sender identity (optional)</span>
              <input value={senderIdentity} onChange={(e) => setSenderIdentity(e.target.value)} placeholder="e.g. Jane at Acme" />
            </label>
            <div className="form-actions">
              <button type="button" className="btn btn-primary" disabled={creating || !leadId} onClick={handleCreate}>
                {creating ? "Drafting..." : "Draft message"}
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setFormOpen(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {createdInfo ? <p className="muted">{createdInfo}</p> : null}
      </section>

      {selectedDraft ? (
        <section className="panel">
          <h2>
            Draft for lead {selectedDraft.lead_id} <Badge tone={statusTone(selectedDraft.status)}>{selectedDraft.status.replace("_", " ")}</Badge>
          </h2>
          <ErrorBanner message={detailError} />

          <p className="muted">{selectedDraft.evidence_summary}</p>
          {selectedDraft.unsourced_claims.length > 0 ? (
            <div className="callout">
              These claims could not be matched to this lead's real evidence and were dropped, not fabricated:{" "}
              {selectedDraft.unsourced_claims.join("; ")}
            </div>
          ) : null}

          {eligibility ? (
            eligibility.eligible ? (
              <Badge tone="success">Eligible to send — no suppression, consent, or country-policy block on file</Badge>
            ) : (
              <div className="error-banner" role="alert">
                This lead is NOT eligible to be sent to: {eligibility.blockReasons.join(", ")}. Approving this draft
                never overrides that — the sequence engine re-checks eligibility immediately before every send and
                will skip this lead regardless.
              </div>
            )
          ) : null}

          <h3>Variants</h3>
          {variants === null ? (
            <p className="muted">Loading...</p>
          ) : (
            <ul className="card-list card-list-static">
              {variants.map((v) => (
                <li key={v.id} className="card-list-item-static" style={{ flexDirection: "column", alignItems: "stretch", gap: 4 }}>
                  <div style={{ display: "flex", justifyContent: "space-between" }}>
                    <strong>{v.channel}</strong>
                    <span className="muted">to {v.recipient_display ?? "—"} · from {v.sender_identity}</span>
                  </div>
                  {v.subject ? <div className="muted">Subject: {v.subject}</div> : null}
                  <div style={{ whiteSpace: "pre-wrap" }}>{v.body}</div>
                </li>
              ))}
            </ul>
          )}

          <div className="form-actions">
            {selectedDraft.status === "draft" ? (
              <button type="button" className="btn btn-primary" disabled={submitting} onClick={() => handleSubmitForApproval(selectedDraft.id)}>
                {submitting ? "Submitting..." : "Submit for approval"}
              </button>
            ) : null}
            {selectedDraft.status === "pending_approval" ? (
              <button type="button" className="btn btn-primary" disabled={approving} onClick={() => handleApprove(selectedDraft.id)}>
                {approving ? "Approving..." : "Approve"}
              </button>
            ) : null}
            {selectedDraft.status === "approved" ? (
              <div className="callout">
                Approved — this only clears the human approval gate. Nothing is sent from here: the sequence engine
                sends it later, per its own schedule, and only once a real provider confirms it, never optimistically.
              </div>
            ) : null}
          </div>
        </section>
      ) : null}
    </Layout>
  );
}
