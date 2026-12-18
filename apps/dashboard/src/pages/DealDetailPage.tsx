import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Layout } from "../components/Layout";
import { ErrorBanner } from "../components/ErrorBanner";
import { EmptyState } from "../components/EmptyState";
import { Badge } from "../components/Badge";
import { StatCard, StatGrid } from "../components/StatCard";
import { IconTarget, IconZap, IconUsers } from "../components/Icons";
import { ActivityTimeline } from "../components/ActivityTimeline";
import { NotesPanel } from "../components/NotesPanel";
import { Button } from "../ui/Button";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "../ui/Select";
import { Input } from "../ui/Input";
import { Field } from "../ui/Field";
import { api, ApiError } from "../api/client";
import type {
  Company,
  Contact,
  Deal,
  DealHealth,
  DealOutreach,
  DealOutreachTimelineEventType,
  DealStage,
  Lead,
  Meeting,
  Project,
} from "../api/types";
import { STAGE_LABELS, STAGE_ORDER, TERMINAL_STAGES, formatCurrency, formatDateTime } from "./sales-conversion/salesConversionShared";
import { MarkWonDialog, MarkLostDialog } from "./sales-conversion/DealOutcomeDialogs";
import { ScheduleMeetingDialog, LogActivityDialog, RecordMeetingOutcomeDialog } from "./sales-conversion/ActionDialogs";

interface Membership {
  user_id: string;
  role: string;
  status: string;
  email: string;
  full_name: string | null;
}

interface DealHandoffSummary {
  dealId: string;
  deterministic: { stage: DealStage; score: number; why: string[]; recentActivity: unknown[] };
  llm: { status: "ok" | "not_configured" | "budget_exceeded" | "error"; text: string | null };
}

type BadgeTone = "neutral" | "info" | "success" | "warn" | "danger";

function sequenceStatusTone(status: string): BadgeTone {
  switch (status) {
    case "active":
      return "success";
    case "pending_approval":
      return "warn";
    case "completed":
      return "info";
    case "archived":
      return "neutral";
    default: // draft, paused
      return "neutral";
  }
}

function enrollmentStatusTone(status: string): BadgeTone {
  switch (status) {
    case "active":
      return "success";
    case "completed":
    case "stopped_meeting_booked":
      return "success";
    case "stopped_replied":
      return "info";
    case "stopped_unsubscribed":
    case "stopped_bounced":
      return "danger";
    default: // stopped_manual
      return "neutral";
  }
}

const OUTREACH_TIMELINE_LABELS: Record<DealOutreachTimelineEventType, string> = {
  enrolled: "Enrolled",
  message_prepared: "Message prepared",
  message_approved: "Approved",
  message_rejected: "Rejected",
  task_created: "Task created",
  reply_received: "Reply received",
  enrollment_stopped: "Sequence stopped",
  enrollment_completed: "Sequence completed",
};

const OUTREACH_TIMELINE_TONES: Record<DealOutreachTimelineEventType, BadgeTone> = {
  enrolled: "info",
  message_prepared: "neutral",
  message_approved: "success",
  message_rejected: "danger",
  task_created: "neutral",
  reply_received: "info",
  enrollment_stopped: "warn",
  enrollment_completed: "success",
};

/**
 * Growth Journey Stage 9 spec section 5 ("Deal detail workspace"). Every
 * section below is a real read from an existing endpoint — deal overview
 * (GET .../deals/:id), health + evidence (GET .../deals/:id/health,
 * apps/api/src/lib/dealHealth.ts — never a re-derived/invented score),
 * activity timeline (the existing <ActivityTimeline /> component, reused
 * verbatim), notes (<NotesPanel />, reused verbatim), meetings for this
 * deal, tasks for this deal's lead, and the AI sales assistant's handoff
 * summary (apps/api/src/routes/aiSalesAssistant.ts).
 */
export function DealDetailPage() {
  const { tenantId, projectId, dealId } = useParams<{ tenantId: string; projectId: string; dealId: string }>();

  const [project, setProject] = useState<Project | null>(null);
  const [deal, setDeal] = useState<Deal | null>(null);
  const [lead, setLead] = useState<Lead | null>(null);
  const [company, setCompany] = useState<Company | null>(null);
  const [contact, setContact] = useState<Contact | null>(null);
  const [health, setHealth] = useState<DealHealth | null>(null);
  const [meetings, setMeetings] = useState<Meeting[] | null>(null);
  const [members, setMembers] = useState<Membership[] | null>(null);
  const [handoff, setHandoff] = useState<DealHandoffSummary | null>(null);
  const [outreach, setOutreach] = useState<DealOutreach | null>(null);
  const [outreachError, setOutreachError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [logActivityOpen, setLogActivityOpen] = useState(false);
  const [outcomeMeeting, setOutcomeMeeting] = useState<Meeting | null>(null);
  const [wonOpen, setWonOpen] = useState(false);
  const [lostOpen, setLostOpen] = useState(false);
  const [stageSaving, setStageSaving] = useState(false);
  const [stageError, setStageError] = useState<string | null>(null);
  const [closeDateDraft, setCloseDateDraft] = useState("");
  const [ownerDraft, setOwnerDraft] = useState("");

  const load = useCallback(async () => {
    if (!tenantId || !projectId || !dealId) return;
    try {
      const base = `/tenants/${tenantId}/projects/${projectId}`;
      const [projectRes, dealRes, healthRes, meetingsRes, membersRes] = await Promise.all([
        api.get<{ project: Project }>(base),
        api.get<{ deal: Deal }>(`${base}/deals/${dealId}`),
        api.get<{ dealId: string; score: number; why: string[] }>(`${base}/deals/${dealId}/health`),
        api.get<{ meetings: Meeting[] }>(`${base}/meetings?dealId=${dealId}`),
        api.get<{ memberships: Membership[] }>(`/tenants/${tenantId}/memberships`),
      ]);
      setProject(projectRes.project);
      setDeal(dealRes.deal);
      setHealth({ dealId: healthRes.dealId, score: healthRes.score, why: healthRes.why });
      setMeetings(meetingsRes.meetings);
      setMembers(membersRes.memberships.filter((m) => m.status === "active"));
      setCloseDateDraft(dealRes.deal.expected_close_date ?? "");
      setOwnerDraft(dealRes.deal.owner_user_id ?? "");

      const [leadRes, companyRes, contactRes] = await Promise.all([
        api.get<{ lead: Lead }>(`${base}/leads/${dealRes.deal.lead_id}`).catch(() => null),
        dealRes.deal.company_id ? api.get<{ company: Company }>(`${base}/companies/${dealRes.deal.company_id}`).catch(() => null) : null,
        dealRes.deal.contact_id ? api.get<{ contact: Contact }>(`${base}/contacts/${dealRes.deal.contact_id}`).catch(() => null) : null,
      ]);
      setLead(leadRes?.lead ?? null);
      setCompany(companyRes?.company ?? null);
      setContact(contactRes?.contact ?? null);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load this deal.");
    }
  }, [tenantId, projectId, dealId]);

  useEffect(() => {
    load();
  }, [load]);

  // AI sales assistant handoff summary (section 8, "sales intelligence") —
  // loaded separately since it's a heavier, optional read that always
  // returns a real deterministic result plus an honest llm.status (this
  // environment has no LLM provider configured, so llm.status will read
  // "not_configured" — never faked as "ok").
  useEffect(() => {
    if (!tenantId || !projectId || !dealId) return;
    api
      .get<{ summary: DealHandoffSummary }>(`/tenants/${tenantId}/projects/${projectId}/deals/${dealId}/ai-assistant/handoff-summary`)
      .then((res) => setHandoff(res.summary))
      .catch(() => setHandoff(null));
  }, [tenantId, projectId, dealId]);

  // Outreach tab (section 5 of this feature's spec): a separate, optional
  // read via GET .../deals/:id/outreach (apps/api/src/routes/
  // dealOutreach.ts), same "load independently of the main deal fetch"
  // pattern as the AI sales assistant handoff summary above. Walks the one
  // real, always-present relationship a deal has (deal.lead_id -> the same
  // leads row every sequence_enrollments/message_drafts/lead_replies row
  // already keys off of) — never a guessed/contact_id-based path.
  const loadOutreach = useCallback(async () => {
    if (!tenantId || !projectId || !dealId) return;
    try {
      const res = await api.get<DealOutreach>(`/tenants/${tenantId}/projects/${projectId}/deals/${dealId}/outreach`);
      setOutreach(res);
      setOutreachError(null);
    } catch (err) {
      setOutreachError(err instanceof ApiError ? err.message : "Could not load outreach history for this deal.");
    }
  }, [tenantId, projectId, dealId]);

  useEffect(() => {
    loadOutreach();
  }, [loadOutreach]);

  const saveStage = useCallback(
    async (stage: DealStage) => {
      if (!tenantId || !projectId || !dealId) return;
      setStageSaving(true);
      setStageError(null);
      try {
        const res = await api.patch<{ deal: Deal }>(`/tenants/${tenantId}/projects/${projectId}/deals/${dealId}`, { stage });
        setDeal(res.deal);
      } catch (err) {
        setStageError(err instanceof ApiError ? err.message : "Could not update this deal's stage.");
      } finally {
        setStageSaving(false);
      }
    },
    [tenantId, projectId, dealId],
  );

  const saveCloseDate = useCallback(async () => {
    if (!tenantId || !projectId || !dealId) return;
    setStageError(null);
    try {
      const res = await api.patch<{ deal: Deal }>(`/tenants/${tenantId}/projects/${projectId}/deals/${dealId}`, {
        expectedCloseDate: closeDateDraft || null,
      });
      setDeal(res.deal);
    } catch (err) {
      setStageError(err instanceof ApiError ? err.message : "Could not update the expected close date.");
    }
  }, [tenantId, projectId, dealId, closeDateDraft]);

  const saveOwner = useCallback(
    async (value: string) => {
      if (!tenantId || !projectId || !dealId) return;
      setOwnerDraft(value);
      setStageError(null);
      try {
        const res = await api.patch<{ deal: Deal }>(`/tenants/${tenantId}/projects/${projectId}/deals/${dealId}`, {
          ownerUserId: value,
        });
        setDeal(res.deal);
      } catch (err) {
        setStageError(err instanceof ApiError ? err.message : "Could not update the owner.");
      }
    },
    [tenantId, projectId, dealId],
  );

  if (loadError) {
    return (
      <Layout crumbs={[{ label: "Sales Conversion", to: `/tenants/${tenantId}/projects/${projectId}/sales-pipeline` }, { label: "Deal" }]}>
        <ErrorBanner message={loadError} />
      </Layout>
    );
  }

  if (!deal) {
    return (
      <Layout crumbs={[{ label: "Sales Conversion", to: `/tenants/${tenantId}/projects/${projectId}/sales-pipeline` }, { label: "Deal" }]}>
        <p className="muted">Loading...</p>
      </Layout>
    );
  }

  const terminal = TERMINAL_STAGES.has(deal.stage);
  const owner = members?.find((m) => m.user_id === deal.owner_user_id) ?? null;

  return (
    <Layout
      crumbs={[
        { label: "Sales Conversion", to: `/tenants/${tenantId}/projects/${projectId}/sales-pipeline` },
        { label: deal.name ?? lead?.name ?? lead?.email ?? "Deal" },
      ]}
      projectName={project?.name}
    >
      <ErrorBanner message={stageError} />

      <section className="panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="m-0">{deal.name ?? lead?.name ?? lead?.email ?? "Untitled deal"}</h1>
          <div className="flex gap-2">
            {!terminal ? (
              <>
                <Button variant="secondary" onClick={() => setWonOpen(true)}>
                  Mark won
                </Button>
                <Button variant="danger" onClick={() => setLostOpen(true)}>
                  Mark lost
                </Button>
              </>
            ) : (
              <Badge tone={deal.stage === "won" ? "success" : "danger"}>{STAGE_LABELS[deal.stage]} (terminal)</Badge>
            )}
          </div>
        </div>

        <StatGrid>
          <StatCard icon={<IconTarget />} label="Value" value={formatCurrency(deal.value_amount, deal.currency)} />
          <StatCard icon={<IconZap />} label="Stage" value={STAGE_LABELS[deal.stage]} />
          <StatCard icon={<IconUsers />} label="Contact / Company" value={contact?.name ?? company?.name ?? lead?.name ?? "—"} />
        </StatGrid>

        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Field label="Stage">
            <Select value={deal.stage} onValueChange={(v) => saveStage(v as DealStage)} disabled={stageSaving || terminal}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {STAGE_ORDER.map((s) => (
                  <SelectItem key={s} value={s}>
                    {STAGE_LABELS[s]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Owner">
            <Select value={ownerDraft} onValueChange={saveOwner}>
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
          <Field label="Expected close date">
            <div className="flex gap-2">
              <Input type="date" value={closeDateDraft} onChange={(e) => setCloseDateDraft(e.target.value)} />
              <Button variant="secondary" size="sm" onClick={saveCloseDate}>
                Save
              </Button>
            </div>
          </Field>
          <Field label="Source / campaign attribution">
            <p className="m-0 text-body-sm">
              {deal.source_campaign_id ? "Linked to a campaign (see Revenue & Reporting tab for its rollup)." : "No campaign attribution recorded for this deal."}
            </p>
          </Field>
        </div>

        {owner ? <p className="muted mt-2">Owner: {owner.full_name ?? owner.email}</p> : null}
        {deal.description ? <p className="mt-2">{deal.description}</p> : null}
        {deal.lost_reason ? (
          <p className="mt-2">
            <strong>Lost reason:</strong> {deal.lost_reason}
          </p>
        ) : null}
        {deal.won_reason ? (
          <p className="mt-2">
            <strong>Won notes:</strong> {deal.won_reason}
          </p>
        ) : null}
      </section>

      <section className="panel">
        <h2>Deal health</h2>
        {health === null ? (
          <p className="muted">Loading...</p>
        ) : (
          <>
            <p>
              <strong>{health.score}/100</strong>
            </p>
            <ul>
              {health.why.map((reason, i) => (
                <li key={i}>{reason}</li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section className="panel">
        <h2>Next steps</h2>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => setScheduleOpen(true)}>
            Schedule meeting
          </Button>
          <Button variant="secondary" onClick={() => setLogActivityOpen(true)}>
            Log call / add task
          </Button>
        </div>
      </section>

      <section className="panel">
        <h2>Meetings</h2>
        {meetings === null ? (
          <p className="muted">Loading...</p>
        ) : meetings.length === 0 ? (
          <EmptyState title="No meetings for this deal yet" hint="Schedule one above." />
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Type</th>
                <th>Scheduled</th>
                <th>Status</th>
                <th>Next step</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {meetings.map((m) => (
                <tr key={m.id}>
                  <td>{m.type}</td>
                  <td>{formatDateTime(m.scheduled_at)}</td>
                  <td>
                    <Badge tone="neutral">{m.status}</Badge>
                  </td>
                  <td>{m.next_step ?? "—"}</td>
                  <td>
                    {m.status === "scheduled" ? (
                      <Button size="sm" variant="secondary" onClick={() => setOutcomeMeeting(m)}>
                        Record outcome
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="panel">
        <h2>Sales intelligence — handoff summary</h2>
        {handoff === null ? (
          <p className="muted">Not available.</p>
        ) : (
          <>
            <p className="muted">
              Deterministic, evidence-based summary — score {handoff.deterministic.score}/100 in stage{" "}
              {handoff.deterministic.stage}.
            </p>
            {handoff.llm.status === "ok" && handoff.llm.text ? (
              <p>{handoff.llm.text}</p>
            ) : (
              <p className="muted">
                AI-generated narrative: {handoff.llm.status === "not_configured" ? "no LLM provider is configured in this environment." : handoff.llm.status}
              </p>
            )}
          </>
        )}
      </section>

      <section className="panel">
        <h2>Outreach</h2>
        <p className="muted">
          Every sequence, prepared/approved message, reply and sequence-engine task for this deal's own lead — the
          same lead every other section on this page already uses, never a different deal's communications.
        </p>
        <ErrorBanner message={outreachError} />

        {outreach === null && outreachError === null ? (
          <p className="muted">Loading...</p>
        ) : outreach &&
          (!outreach.available ||
            (outreach.sequences.length === 0 && outreach.timeline.length === 0 && outreach.replies.length === 0)) ? (
          <EmptyState title="No outreach activity is linked to this deal yet. Once an associated lead or contact participates in an outreach sequence, its communication history will appear here." />
        ) : outreach && outreach.summary ? (
          <>
            <StatGrid>
              <StatCard icon={<IconZap />} label="Sequences" value={outreach.summary.sequenceCount} />
              <StatCard icon={<IconZap />} label="Active sequences" value={outreach.summary.activeSequenceCount} />
              <StatCard icon={<IconTarget />} label="Messages prepared" value={outreach.summary.messagesPreparedCount} />
              <StatCard icon={<IconTarget />} label="Messages approved" value={outreach.summary.messagesApprovedCount} />
              <StatCard icon={<IconUsers />} label="Replies received" value={outreach.summary.repliesReceivedCount} />
            </StatGrid>
            {outreach.summary.latestCommunicationAt ? (
              <p className="muted mt-2">Latest communication: {formatDateTime(outreach.summary.latestCommunicationAt)}</p>
            ) : null}
            <p className="muted mt-2">
              "Approved" means a human cleared this message for the sequence engine to transmit — it does not
              confirm delivery. This schema keeps no persistent record of outbound transmission, so no such status
              is ever shown here.
            </p>

            <h3 className="mt-4">Sequence history</h3>
            {outreach.sequences.length === 0 ? (
              <EmptyState title="No sequences for this deal's lead." />
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Sequence</th>
                    <th>Enrolled</th>
                    <th>Status</th>
                    <th>Progress</th>
                    <th>Campaign / source</th>
                    <th>Last activity</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {outreach.sequences.map((s) => (
                    <tr key={s.enrollmentId}>
                      <td>{s.sequenceName}</td>
                      <td>{formatDateTime(s.enrolledAt)}</td>
                      <td>
                        <Badge tone={enrollmentStatusTone(s.enrollmentStatus)}>{s.enrollmentStatus.replace(/_/g, " ")}</Badge>{" "}
                        <Badge tone={sequenceStatusTone(s.sequenceStatus)}>{s.sequenceStatus.replace(/_/g, " ")}</Badge>
                      </td>
                      <td>
                        {s.currentStepOrder} / {s.totalSteps}
                      </td>
                      <td>{s.campaignName ?? "No campaign attribution recorded"}</td>
                      <td>{formatDateTime(s.lastActivityAt)}</td>
                      <td>
                        <Link to={`/tenants/${tenantId}/projects/${projectId}/follow-ups/${s.sequenceId}`} className="link">
                          View sequence
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <h3 className="mt-4">Communication timeline</h3>
            {outreach.timeline.length === 0 ? (
              <EmptyState title="No communication events recorded yet." />
            ) : (
              <ul className="activity-timeline">
                {outreach.timeline.map((ev) => (
                  <li key={`${ev.type}-${ev.sourceId}-${ev.timestamp}`} className="activity-item">
                    <div className="activity-item-header">
                      <span className={`badge badge-${OUTREACH_TIMELINE_TONES[ev.type]}`}>{OUTREACH_TIMELINE_LABELS[ev.type]}</span>
                      {ev.channel ? <span className="muted">{ev.channel}</span> : null}
                      <time dateTime={ev.timestamp}>{formatDateTime(ev.timestamp)}</time>
                    </div>
                    <p className="activity-item-summary">{ev.summary}</p>
                    {ev.detail ? <p className="muted activity-item-detail">{ev.detail}</p> : null}
                  </li>
                ))}
              </ul>
            )}

            <h3 className="mt-4">Reply history</h3>
            {outreach.replies.length === 0 ? (
              <EmptyState title="No replies received yet." />
            ) : (
              <ul className="activity-timeline">
                {outreach.replies.map((r) => (
                  <li key={r.id} className="activity-item">
                    <div className="activity-item-header">
                      <Badge tone="info">{r.classification.replace(/_/g, " ")}</Badge>
                      <span className="muted">{r.channel}</span>
                      <time dateTime={r.receivedAt}>{formatDateTime(r.receivedAt)}</time>
                    </div>
                    <p className="activity-item-summary">{r.rawContent}</p>
                    <p className="muted activity-item-detail">Confidence: {r.classificationConfidence}</p>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : null}
      </section>

      {lead ? <ActivityTimeline tenantId={tenantId} projectId={projectId} leadId={lead.id} /> : null}
      <NotesPanel tenantId={tenantId} projectId={projectId} target={{ dealId: deal.id }} />

      <ScheduleMeetingDialog
        tenantId={tenantId}
        projectId={projectId}
        open={scheduleOpen}
        onOpenChange={setScheduleOpen}
        leads={lead ? [lead] : []}
        deals={[deal]}
        initialLeadId={deal.lead_id}
        initialDealId={deal.id}
        onCreated={() => load()}
      />
      <LogActivityDialog
        tenantId={tenantId}
        projectId={projectId}
        open={logActivityOpen}
        onOpenChange={setLogActivityOpen}
        leads={lead ? [lead] : []}
        initialLeadId={deal.lead_id}
        onCreated={() => load()}
      />
      <RecordMeetingOutcomeDialog
        tenantId={tenantId}
        projectId={projectId}
        meeting={outcomeMeeting}
        open={outcomeMeeting !== null}
        onOpenChange={(o) => {
          if (!o) setOutcomeMeeting(null);
        }}
        onUpdated={() => {
          setOutcomeMeeting(null);
          load();
        }}
      />
      <MarkWonDialog
        tenantId={tenantId}
        projectId={projectId}
        deal={deal}
        open={wonOpen}
        onOpenChange={setWonOpen}
        onUpdated={(updated) => {
          setDeal(updated);
          setWonOpen(false);
        }}
      />
      <MarkLostDialog
        tenantId={tenantId}
        projectId={projectId}
        deal={deal}
        open={lostOpen}
        onOpenChange={setLostOpen}
        onUpdated={(updated) => {
          setDeal(updated);
          setLostOpen(false);
        }}
      />
    </Layout>
  );
}
