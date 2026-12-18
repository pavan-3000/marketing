import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";

/**
 * Mounted at the SAME base path as dealsRouter
 * (/api/v1/tenants/:tenantId/projects/:projectId/deals,
 * apps/api/src/routes/deals.ts) but kept in this wholly separate, additive
 * file — deals.ts is being concurrently edited by another workstream and is
 * never touched here, same convention dealHealth.ts already established for
 * exactly this reason (see that file's own header comment).
 *
 * GET /:dealId/outreach — Deal Detail "Outreach" tab data source.
 *
 * REAL RELATIONSHIP PATH (verified against the actual migrations, nothing
 * assumed):
 *   deals.lead_id (NOT NULL FK -> leads, packages/db/migrations/
 *   278_create_deals.sql) is the one reliable, always-present link from a
 *   deal to a lead. deals.contact_id/company_id (714_add_sales_conversion_
 *   workspace_fields_to_deals.sql) are separate, independently-nullable
 *   direct shortcuts added later for Kanban-card display — they are NOT
 *   used to reach outreach data here, because sequence_enrollments links to
 *   a lead directly (sequence_enrollments.lead_id, 048_create_sequence_
 *   enrollments.sql), never to a contact_id/company_id. So the real,
 *   reliable path this endpoint walks is:
 *
 *     deals.lead_id -> sequence_enrollments.lead_id -> sequences
 *                    -> message_drafts.lead_id (+ message_draft_variants)
 *                    -> lead_replies.lead_id
 *                    -> crm_tasks.sequence_enrollment_id (call_task/
 *                       linkedin_task steps only — see advanceSequences.ts)
 *
 *   deals.lead_id is NOT NULL at the DB layer, so every deal has exactly
 *   one real lead to look up outreach through; there is no ambiguous/
 *   guessed attribution here. If that lead happens to have zero
 *   enrollments, the response is an honest empty shape (sequences: [],
 *   messages: [], replies: [], timeline: []), not an error — the frontend
 *   renders the required empty state for that case.
 *
 * NO FABRICATED "SENT" STATUS: this codebase has no persisted "message
 * actually sent" log (confirmed by reading apps/api/src/lib/
 * advanceSequences.ts and apps/dashboard/src/pages/SequenceDetailPage.tsx's
 * own documented limitation — a real send is attempted via emailProvider.
 * send()/WhatsApp provider, but nothing is written back to the DB recording
 * that attempt). So this endpoint — and the timeline it builds — never
 * reports a message as "sent"; it reports only what IS persisted: a
 * message_drafts row's lifecycle status (draft/pending_approval/approved/
 * rejected) and, separately, the real approvals row's decision
 * (approved/rejected) and when it was reviewed. Approval is surfaced as
 * approval, never as delivery.
 */
export const dealOutreachRouter = Router({ mergeParams: true });
dealOutreachRouter.use(requireAuth, requireTenantMembership);

function paramId(req: Request, name: string): string {
  return z.string().uuid().parse((req.params as Record<string, string>)[name]);
}

async function assertProjectInTenant(req: Request, projectId: string) {
  const r = await req.tenantDb!.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
    projectId,
    req.tenantId,
  ]);
  if (r.rowCount === 0) throw Errors.notFound("Project not found");
}

interface EnrollmentRow {
  enrollment_id: string;
  sequence_id: string;
  enrollment_status: string;
  current_step_order: number;
  enrolled_at: string;
  stopped_at: string | null;
  enrollment_updated_at: string;
  sequence_name: string;
  sequence_status: string;
  campaign_id: string | null;
  campaign_name: string | null;
  total_steps: string; // count(*) comes back as text
}

interface MessageDraftRow {
  draft_id: string;
  draft_status: string;
  draft_created_at: string;
  draft_updated_at: string;
  sequence_enrollment_id: string | null;
  approval_id: string | null;
  approval_status: string | null;
  approval_requested_at: string | null;
  approval_reviewed_at: string | null;
  approval_reason: string | null;
  variant_id: string | null;
  channel: string | null;
  subject: string | null;
  body: string | null;
  recipient_display: string | null;
  variant_created_at: string | null;
}

interface ReplyRow {
  id: string;
  channel: string;
  raw_content: string;
  classification: string;
  classification_confidence: string;
  draft_response_id: string | null;
  received_at: string;
}

interface OutreachTaskRow {
  id: string;
  sequence_enrollment_id: string;
  task_type: string;
  title: string;
  status: string;
  created_at: string;
}

export type OutreachTimelineEventType =
  | "enrolled"
  | "message_prepared"
  | "message_approved"
  | "message_rejected"
  | "task_created"
  | "reply_received"
  | "enrollment_stopped"
  | "enrollment_completed";

export interface OutreachTimelineEvent {
  type: OutreachTimelineEventType;
  timestamp: string;
  summary: string;
  detail: string | null;
  channel: string | null;
  sourceId: string;
}

/**
 * GET /:dealId/outreach
 */
dealOutreachRouter.get("/:dealId/outreach", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const dealId = paramId(req, "dealId");
    await assertProjectInTenant(req, projectId);

    const dealResult = await req.tenantDb!.query<{ id: string; lead_id: string | null }>(
      `SELECT id, lead_id FROM deals WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
      [dealId, req.tenantId, projectId],
    );
    if (dealResult.rowCount === 0) throw Errors.notFound("Deal not found");
    const leadId = dealResult.rows[0].lead_id;

    // deals.lead_id is NOT NULL at the schema level (278_create_deals.sql),
    // so this branch should be unreachable in practice — kept as an honest
    // fallback rather than assuming the column is always populated, per the
    // task's "show unavailable rather than guessing" rule.
    if (!leadId) {
      res.json({
        available: false,
        reason: "no_lead_linked",
        leadId: null,
        summary: null,
        sequences: [],
        timeline: [],
        replies: [],
      });
      return;
    }

    const [enrollments, drafts, replies, tasks] = await Promise.all([
      req.tenantDb!.query<EnrollmentRow>(
        `SELECT se.id AS enrollment_id, se.sequence_id, se.status AS enrollment_status,
                se.current_step_order, se.enrolled_at, se.stopped_at, se.updated_at AS enrollment_updated_at,
                s.name AS sequence_name, s.status AS sequence_status, s.campaign_id,
                c.name AS campaign_name,
                (SELECT count(*) FROM sequence_steps ss WHERE ss.sequence_id = s.id AND ss.tenant_id = s.tenant_id) AS total_steps
         FROM sequence_enrollments se
         JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
         LEFT JOIN campaigns c ON c.id = s.campaign_id AND c.tenant_id = s.tenant_id
         WHERE se.tenant_id = $1 AND se.lead_id = $2 AND s.project_id = $3
         ORDER BY se.enrolled_at DESC`,
        [req.tenantId, leadId, projectId],
      ),
      // message_drafts.lead_id scopes this to the deal's own lead — never
      // every draft in the project. LEFT JOIN approvals via the draft's own
      // approval_id (052_create_message_drafts.sql) and message_draft_
      // variants via message_draft_id (one draft can have 2-3 channel
      // variants, 053_create_message_draft_variants.sql) — a 1:N join, a
      // single query, no N+1.
      req.tenantDb!.query<MessageDraftRow>(
        `SELECT md.id AS draft_id, md.status AS draft_status, md.created_at AS draft_created_at,
                md.updated_at AS draft_updated_at, md.sequence_enrollment_id,
                a.id AS approval_id, a.status AS approval_status, a.requested_at AS approval_requested_at,
                a.reviewed_at AS approval_reviewed_at, a.reason AS approval_reason,
                mdv.id AS variant_id, mdv.channel, mdv.subject, mdv.body, mdv.recipient_display,
                mdv.created_at AS variant_created_at
         FROM message_drafts md
         LEFT JOIN approvals a ON a.id = md.approval_id AND a.tenant_id = md.tenant_id
         LEFT JOIN message_draft_variants mdv ON mdv.message_draft_id = md.id AND mdv.tenant_id = md.tenant_id
         WHERE md.tenant_id = $1 AND md.project_id = $2 AND md.lead_id = $3
         ORDER BY md.created_at DESC`,
        [req.tenantId, projectId, leadId],
      ),
      req.tenantDb!.query<ReplyRow>(
        `SELECT id, channel, raw_content, classification, classification_confidence, draft_response_id, received_at
         FROM lead_replies
         WHERE tenant_id = $1 AND project_id = $2 AND lead_id = $3
         ORDER BY received_at DESC`,
        [req.tenantId, projectId, leadId],
      ),
      // Only tasks created by the sequence engine for a call_task/
      // linkedin_task step (sequence_enrollment_id set) — see
      // advanceSequences.ts. General CRM tasks not tied to a sequence are
      // out of scope for an "outreach" timeline (they already show on the
      // lead's main Activity timeline).
      req.tenantDb!.query<OutreachTaskRow>(
        `SELECT ct.id, ct.sequence_enrollment_id, ct.task_type, ct.title, ct.status, ct.created_at
         FROM crm_tasks ct
         JOIN sequence_enrollments se ON se.id = ct.sequence_enrollment_id AND se.tenant_id = ct.tenant_id
         WHERE ct.tenant_id = $1 AND ct.project_id = $2 AND ct.lead_id = $3 AND ct.sequence_enrollment_id IS NOT NULL
         ORDER BY ct.created_at DESC`,
        [req.tenantId, projectId, leadId],
      ),
    ]);

    const sequences = enrollments.rows.map((r) => ({
      enrollmentId: r.enrollment_id,
      sequenceId: r.sequence_id,
      sequenceName: r.sequence_name,
      sequenceStatus: r.sequence_status,
      enrollmentStatus: r.enrollment_status,
      currentStepOrder: r.current_step_order,
      totalSteps: Number(r.total_steps),
      enrolledAt: r.enrolled_at,
      stoppedAt: r.stopped_at,
      campaignId: r.campaign_id,
      campaignName: r.campaign_name,
      lastActivityAt: r.stopped_at ?? r.enrollment_updated_at,
    }));

    // Timeline — every item below is keyed by a real row's own primary key
    // (sourceId), so re-rendering or re-fetching this endpoint can never
    // produce a duplicate entry for the same underlying record.
    const timeline: OutreachTimelineEvent[] = [];

    for (const r of enrollments.rows) {
      timeline.push({
        type: "enrolled",
        timestamp: r.enrolled_at,
        summary: `Enrolled in sequence "${r.sequence_name}"`,
        detail: r.campaign_name ? `Campaign: ${r.campaign_name}` : null,
        channel: null,
        sourceId: r.enrollment_id,
      });
      if (r.stopped_at) {
        timeline.push({
          type: "enrollment_stopped",
          timestamp: r.stopped_at,
          summary: `Sequence "${r.sequence_name}" stopped — ${r.enrollment_status.replace(/^stopped_/, "").replace(/_/g, " ")}`,
          detail: null,
          channel: null,
          sourceId: r.enrollment_id,
        });
      } else if (r.enrollment_status === "completed") {
        // completed enrollments have no dedicated "completed_at" column
        // (048_create_sequence_enrollments.sql) — updated_at is the best
        // real signal available, same documented limitation this codebase
        // already accepts elsewhere (see activityTimeline.ts's 'task' item).
        timeline.push({
          type: "enrollment_completed",
          timestamp: r.enrollment_updated_at,
          summary: `Sequence "${r.sequence_name}" completed`,
          detail: null,
          channel: null,
          sourceId: r.enrollment_id,
        });
      }
    }

    for (const r of tasks.rows) {
      timeline.push({
        type: "task_created",
        timestamp: r.created_at,
        summary: `${r.task_type === "call" ? "Call" : "LinkedIn"} task created: ${r.title}`,
        detail: `Status: ${r.status}`,
        channel: r.task_type === "call" ? "phone" : "linkedin",
        sourceId: r.id,
      });
    }

    for (const r of replies.rows) {
      timeline.push({
        type: "reply_received",
        timestamp: r.received_at,
        summary: `Reply received via ${r.channel} — classified "${r.classification}" (${r.classification_confidence} confidence)`,
        detail: r.raw_content.length > 400 ? `${r.raw_content.slice(0, 400)}…` : r.raw_content,
        channel: r.channel,
        sourceId: r.id,
      });
    }

    // message_drafts: one row can have several variant rows joined in — the
    // "prepared" event fires once per draft, not once per joined variant
    // row, so de-dupe here explicitly (a Set of draft ids already emitted).
    const preparedEmitted = new Set<string>();
    let messagesPreparedCount = 0;
    let messagesApprovedCount = 0;
    for (const r of drafts.rows) {
      if (!preparedEmitted.has(r.draft_id)) {
        preparedEmitted.add(r.draft_id);
        messagesPreparedCount += 1;
        if (r.approval_status === "approved") messagesApprovedCount += 1;
        const channelsForDraft = drafts.rows
          .filter((x) => x.draft_id === r.draft_id && x.channel)
          .map((x) => x.channel as string);
        timeline.push({
          type: "message_prepared",
          timestamp: r.draft_created_at,
          summary: `Message prepared (${r.draft_status.replace(/_/g, " ")})`,
          detail: channelsForDraft.length > 0 ? `Channel(s): ${Array.from(new Set(channelsForDraft)).join(", ")}` : null,
          channel: channelsForDraft[0] ?? null,
          sourceId: r.draft_id,
        });
        // Approval must NOT be represented as successful delivery — this is
        // a distinct, separately-labeled event from "prepared", and is only
        // ever emitted when the real approvals row was actually reviewed
        // (reviewed_at present), never inferred from a pending/requested
        // state.
        if (r.approval_status === "approved" && r.approval_reviewed_at) {
          timeline.push({
            type: "message_approved",
            timestamp: r.approval_reviewed_at,
            summary: "Message approved for sending (approval only — not a delivery confirmation)",
            detail: r.approval_reason,
            channel: channelsForDraft[0] ?? null,
            sourceId: r.draft_id,
          });
        } else if (r.approval_status === "rejected" && r.approval_reviewed_at) {
          timeline.push({
            type: "message_rejected",
            timestamp: r.approval_reviewed_at,
            summary: "Message rejected — never sent",
            detail: r.approval_reason,
            channel: channelsForDraft[0] ?? null,
            sourceId: r.draft_id,
          });
        }
      }
    }

    timeline.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    const allTimestamps = timeline.map((t) => new Date(t.timestamp).getTime()).filter((t) => !Number.isNaN(t));
    const latestCommunicationAt = allTimestamps.length > 0 ? new Date(Math.max(...allTimestamps)).toISOString() : null;

    res.json({
      available: true,
      leadId,
      summary: {
        sequenceCount: sequences.length,
        activeSequenceCount: sequences.filter((s) => s.enrollmentStatus === "active").length,
        messagesPreparedCount,
        messagesApprovedCount,
        repliesReceivedCount: replies.rowCount ?? 0,
        latestCommunicationAt,
      },
      sequences,
      timeline,
      replies: replies.rows.map((r) => ({
        id: r.id,
        channel: r.channel,
        classification: r.classification,
        classificationConfidence: r.classification_confidence,
        receivedAt: r.received_at,
        rawContent: r.raw_content,
        draftResponseId: r.draft_response_id,
      })),
    });
  } catch (err) {
    next(err);
  }
});
