import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useParams } from "react-router-dom";
import { Layout } from "../components/Layout";
import { EmptyState } from "../components/EmptyState";
import { ErrorBanner } from "../components/ErrorBanner";
import { Badge, campaignStatusTone, sourceBadgeTone, sourceLabel } from "../components/Badge";
import { ApproveCampaignDialog, RejectCampaignDialog } from "../components/campaigns/CampaignDecisionDialogs";
import { api, ApiError } from "../api/client";
import type { Approval, Campaign, CampaignMember, Lead, Project } from "../api/types";

interface CampaignAttribution {
  member_count: number;
  active_member_count: number;
  sequence_enrollment_count: number;
  sequence_active_count: number;
  sequence_completed_count: number;
  conversion_count: number;
  unsubscribed_count: number;
  bounced_count: number;
  stopped_for_reply_count: number;
  reply_count: number;
  interested_reply_count: number;
  post_count: number;
  post_queued_count: number;
  post_published_count: number;
  post_failed_count: number;
  landing_page_count: number;
}

export function CampaignDetailPage() {
  const { tenantId, projectId, campaignId } = useParams<{
    tenantId: string;
    projectId: string;
    campaignId: string;
  }>();

  const [project, setProject] = useState<Project | null>(null);
  const [campaign, setCampaign] = useState<Campaign | null>(null);
  const [members, setMembers] = useState<CampaignMember[] | null>(null);
  const [approvals, setApprovals] = useState<Approval[] | null>(null);
  const [leads, setLeads] = useState<Lead[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Gap closed (Stage 6 hardening, docs/STAGE_6_7_GAP_REPORT.md Workstream D):
  // this page previously had a hardcoded "sending integration not yet
  // connected, nothing has been sent" callout for every approved campaign —
  // stale now that posts/landing pages/sequences can carry a real
  // campaign_id link. attribution is a real read (campaign_attribution
  // view, migration 753) — never fabricated, absent instead of guessed when
  // this campaign has no linked execution yet.
  const [attribution, setAttribution] = useState<CampaignAttribution | null>(null);
  const [attributionError, setAttributionError] = useState<string | null>(null);

  const [selectedLeadId, setSelectedLeadId] = useState("");
  const [addingMember, setAddingMember] = useState(false);
  const [memberError, setMemberError] = useState<string | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [regenerating, setRegenerating] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  // Inline approve/reject confirmation — stays on this same nested detail
  // view; neither dialog nor its onConfirm ever navigates elsewhere.
  const [confirmingApprove, setConfirmingApprove] = useState(false);
  const [confirmingReject, setConfirmingReject] = useState(false);

  const load = useCallback(async () => {
    if (!tenantId || !projectId || !campaignId) return;
    try {
      const [projectRes, detailRes, leadsRes] = await Promise.all([
        api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
        api.get<{ campaign: Campaign; members: CampaignMember[]; approvals: Approval[] }>(
          `/tenants/${tenantId}/projects/${projectId}/campaigns/${campaignId}`,
        ),
        api.get<{ leads: Lead[] }>(`/tenants/${tenantId}/projects/${projectId}/leads`),
      ]);
      setProject(projectRes.project);
      setCampaign(detailRes.campaign);
      setMembers(detailRes.members);
      setApprovals(detailRes.approvals);
      setLeads(leadsRes.leads);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load this campaign.");
    }

    // Separate try/catch: this is a secondary, read-only panel — a failure
    // here (e.g. the attribution endpoint not yet available in an older
    // deployment) must never block the core campaign detail from loading.
    try {
      const attributionRes = await api.get<{ campaignAttribution: CampaignAttribution }>(
        `/tenants/${tenantId}/projects/${projectId}/campaign-attribution/${campaignId}`,
      );
      setAttribution(attributionRes.campaignAttribution);
    } catch (err) {
      setAttributionError(err instanceof ApiError ? err.message : "Could not load execution evidence.");
    }
  }, [tenantId, projectId, campaignId]);

  useEffect(() => {
    load();
  }, [load]);

  const attachedLeadIds = new Set((members ?? []).map((m) => m.lead_id));
  const availableLeads = (leads ?? []).filter((l) => !attachedLeadIds.has(l.id));
  const pendingApproval = (approvals ?? []).find((a) => a.status === "pending") ?? null;
  // The real approval row that actually decided this campaign (requested_at
  // DESC from the API, so [0] of the matching rows is the most recent) —
  // used only to show an honest decided date/reason; never fabricated when
  // no such row exists (e.g. a draft rejected before ever being submitted).
  const decidedApproval =
    campaign && (campaign.status === "approved" || campaign.status === "rejected")
      ? ((approvals ?? []).find((a) => a.status === campaign.status) ?? null)
      : null;

  async function handleAddMember(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !projectId || !campaignId || !selectedLeadId) return;
    setMemberError(null);
    setAddingMember(true);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/campaigns/${campaignId}/members`, {
        leadId: selectedLeadId,
      });
      setSelectedLeadId("");
      await load();
    } catch (err) {
      setMemberError(err instanceof ApiError ? err.message : "Could not attach this lead.");
    } finally {
      setAddingMember(false);
    }
  }

  async function handleSubmitForApproval() {
    if (!tenantId || !projectId || !campaignId) return;
    setActionError(null);
    setSubmitting(true);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/campaigns/${campaignId}/submit-for-approval`);
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not submit this campaign for approval.");
    } finally {
      setSubmitting(false);
    }
  }

  /**
   * Real decision via the existing approvals endpoint (POST
   * /tenants/:tenantId/approvals/:approvalId/decision) — the only place a
   * campaign's status actually flips to approved/rejected. Never
   * optimistic: only reloads (and stays on this same page) after a genuine
   * 2xx; on failure the confirmation dialog shows the real error and the
   * campaign's displayed status is untouched.
   */
  async function decideApproval(decision: "approved" | "rejected", notes: string) {
    if (!tenantId || !pendingApproval) return;
    await api.post(`/tenants/${tenantId}/approvals/${pendingApproval.id}/decision`, {
      decision,
      notes: notes || undefined,
    });
    await load();
  }

  async function handleRegenerate() {
    if (!tenantId || !projectId || !campaignId) return;
    setActionError(null);
    setRegenerating(true);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/campaigns/${campaignId}/regenerate`, {});
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not regenerate this campaign.");
    } finally {
      setRegenerating(false);
    }
  }

  async function handleReject() {
    if (!tenantId || !projectId || !campaignId) return;
    setActionError(null);
    setRejecting(true);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/campaigns/${campaignId}/reject`, {});
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not reject this campaign.");
    } finally {
      setRejecting(false);
    }
  }

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: "Organization", to: `/tenants/${tenantId}` },
        { label: project?.name ?? "...", to: `/tenants/${tenantId}/projects/${projectId}` },
        { label: "Campaigns", to: `/tenants/${tenantId}/projects/${projectId}/campaigns` },
        { label: campaign?.name ?? "..." },
      ]}
      projectName={project?.name}
    >
      <ErrorBanner message={loadError} />

      {campaign ? (
        <section className="panel">
          <h1>
            {campaign.name} <Badge tone={campaignStatusTone(campaign.status)}>{campaign.status.replace("_", " ")}</Badge>
            {campaign.generation_source === "ai" ? <Badge tone="info">AI generated</Badge> : null}
          </h1>
          <dl className="detail-grid">
            <div>
              <dt>Channel</dt>
              <dd>{campaign.channel}</dd>
            </div>
            <div>
              <dt>Campaign type</dt>
              <dd>{campaign.campaign_type ?? "—"}</dd>
            </div>
            <div>
              <dt>Objective</dt>
              <dd>{campaign.objective || "—"}</dd>
            </div>
            <div>
              <dt>Audience</dt>
              <dd>{campaign.audience_description || "—"}</dd>
            </div>
            <div>
              <dt>Budget</dt>
              <dd>{campaign.budget !== null ? `$${campaign.budget}` : "—"}</dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>{new Date(campaign.created_at).toLocaleString()}</dd>
            </div>
          </dl>

          {campaign.strategy ? (
            <div className="panel" style={{ marginTop: 16 }}>
              <h2>AI strategy</h2>
              <p className="muted">{campaign.strategy.whyRecommended}</p>
              <dl className="detail-grid">
                <div>
                  <dt>Target audience</dt>
                  <dd>{campaign.strategy.targetAudience}</dd>
                </div>
                <div>
                  <dt>Customer problem</dt>
                  <dd>{campaign.strategy.customerProblem}</dd>
                </div>
                <div>
                  <dt>Proposed solution</dt>
                  <dd>{campaign.strategy.proposedSolution}</dd>
                </div>
                <div>
                  <dt>Value proposition</dt>
                  <dd>{campaign.strategy.valueProposition}</dd>
                </div>
                <div>
                  <dt>Messaging angle</dt>
                  <dd>{campaign.strategy.messagingAngle}</dd>
                </div>
                <div>
                  <dt>Call to action</dt>
                  <dd>{campaign.strategy.cta}</dd>
                </div>
                <div>
                  <dt>Recommended channels</dt>
                  <dd>{campaign.strategy.recommendedChannels.join(", ")}</dd>
                </div>
                <div>
                  <dt>Success metrics</dt>
                  <dd>{campaign.strategy.successMetrics.join("; ")}</dd>
                </div>
                <div>
                  <dt>Confidence</dt>
                  <dd>{campaign.strategy.confidence}</dd>
                </div>
                <div>
                  <dt>Data sources used</dt>
                  <dd>{campaign.strategy.dataSourcesUsed.join(", ") || "—"}</dd>
                </div>
              </dl>
            </div>
          ) : null}

          <ErrorBanner message={actionError} />

          {campaign.status === "draft" ? (
            <div className="form-actions">
              <button type="button" className="btn btn-primary" onClick={handleSubmitForApproval} disabled={submitting}>
                {submitting ? "Submitting..." : "Submit for approval"}
              </button>
              {campaign.generation_source === "ai" ? (
                <>
                  <button type="button" className="btn btn-secondary" onClick={handleRegenerate} disabled={regenerating}>
                    {regenerating ? "Regenerating..." : "Regenerate"}
                  </button>
                  <button type="button" className="btn btn-secondary" onClick={handleReject} disabled={rejecting}>
                    {rejecting ? "Rejecting..." : "Reject"}
                  </button>
                </>
              ) : null}
            </div>
          ) : null}

          {campaign.status === "pending_approval" && pendingApproval ? (
            <div className="form-actions">
              <button type="button" className="btn btn-primary" onClick={() => setConfirmingApprove(true)}>
                Approve
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setConfirmingReject(true)}>
                Reject
              </button>
            </div>
          ) : null}

          {campaign.status === "approved" ? (
            <div className="callout">
              Approved{decidedApproval?.reviewed_at ? ` on ${new Date(decidedApproval.reviewed_at).toLocaleString()}` : ""}.
              This status only means a human signed off — approval itself never sends or publishes anything. See
              "Execution evidence" below for what has actually run against this campaign (social posts, landing
              pages, sequence enrollments), each tagged at creation time via this campaign's id.
            </div>
          ) : null}

          {campaign.status === "rejected" ? (
            <div className="callout">
              This campaign was rejected{decidedApproval?.reviewed_at ? ` on ${new Date(decidedApproval.reviewed_at).toLocaleString()}` : ""}
              {decidedApproval?.decision_notes ? ` — reason: "${decidedApproval.decision_notes}"` : ""} and will not
              proceed.
            </div>
          ) : null}
        </section>
      ) : (
        <p className="muted">Loading...</p>
      )}

      <section className="panel">
        <h2>Attached leads</h2>

        {members === null ? (
          <p className="muted">Loading...</p>
        ) : members.length === 0 ? (
          <EmptyState title="No leads attached yet" hint="Attach leads from this project below." />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Email</th>
                  <th>Company</th>
                  <th>Source</th>
                  <th>Attached</th>
                </tr>
              </thead>
              <tbody>
                {members.map((m) => (
                  <tr key={m.id}>
                    <td>{m.name ?? "—"}</td>
                    <td>{m.email ?? "—"}</td>
                    <td>{m.company ?? "—"}</td>
                    <td>
                      <Badge tone={sourceBadgeTone(m.source)}>{sourceLabel(m.source)}</Badge>
                    </td>
                    <td>{new Date(m.created_at).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {campaign && campaign.status === "draft" ? (
          <form className="form form-inline" onSubmit={handleAddMember}>
            <ErrorBanner message={memberError} />
            <label className="field">
              <span>Lead</span>
              <select
                required
                value={selectedLeadId}
                onChange={(e) => setSelectedLeadId(e.target.value)}
                disabled={availableLeads.length === 0}
              >
                <option value="" disabled>
                  {availableLeads.length === 0 ? "No more leads to attach" : "Select a lead"}
                </option>
                {availableLeads.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name ?? l.email ?? l.id}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="btn btn-secondary" disabled={addingMember || !selectedLeadId}>
              {addingMember ? "Attaching..." : "Attach lead"}
            </button>
          </form>
        ) : null}
      </section>

      <section className="panel">
        <h2>Execution evidence</h2>
        <p className="muted">
          What has actually run against this campaign, from real records — never a fabricated "sent" count. Posts/
          landing pages only appear here when created with this campaign's id; sequence enrollments/replies are
          attributed via shared leads (correlation, not causation — see the attribution note below).
        </p>
        <ErrorBanner message={attributionError} />
        {attribution === null && !attributionError ? (
          <p className="muted">Loading...</p>
        ) : attribution ? (
          <dl className="detail-grid">
            <div>
              <dt>Social posts</dt>
              <dd>
                {attribution.post_count} total — {attribution.post_queued_count} queued/scheduled,{" "}
                {attribution.post_published_count} confirmed published, {attribution.post_failed_count} failed
              </dd>
            </div>
            <div>
              <dt>Landing pages</dt>
              <dd>{attribution.landing_page_count}</dd>
            </div>
            <div>
              <dt>Leads attached / active</dt>
              <dd>
                {attribution.member_count} / {attribution.active_member_count}
              </dd>
            </div>
            <div>
              <dt>Sequence enrollments</dt>
              <dd>
                {attribution.sequence_enrollment_count} total — {attribution.sequence_active_count} active,{" "}
                {attribution.sequence_completed_count} completed
              </dd>
            </div>
            <div>
              <dt>Replies</dt>
              <dd>
                {attribution.reply_count} total ({attribution.interested_reply_count} interested)
              </dd>
            </div>
            <div>
              <dt>Meetings booked (correlated)</dt>
              <dd>{attribution.conversion_count}</dd>
            </div>
          </dl>
        ) : null}
      </section>

      {campaign ? (
        <>
          <ApproveCampaignDialog
            open={confirmingApprove}
            onOpenChange={setConfirmingApprove}
            campaignName={campaign.name}
            details={[
              { label: "Campaign", value: campaign.name },
              { label: "Audience", value: campaign.audience_description || "Not specified" },
              { label: "Channel", value: campaign.channel },
              { label: "Current status", value: campaign.status.replace("_", " ") },
            ]}
            onConfirm={() => decideApproval("approved", "")}
          />
          <RejectCampaignDialog
            open={confirmingReject}
            onOpenChange={setConfirmingReject}
            campaignName={campaign.name}
            onConfirm={(reason) => decideApproval("rejected", reason)}
          />
        </>
      ) : null}
    </Layout>
  );
}
