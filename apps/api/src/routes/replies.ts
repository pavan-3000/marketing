import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { loadLeadForReplyOr404, ingestClassifiedReply } from "../lib/replyIngestion.js";

/**
 * repliesRouter: mounted at
 * /api/v1/tenants/:tenantId/projects/:projectId/leads/:leadId/replies
 *
 * Roadmap item 13, "Reply handling": read replies, classify them
 * (interested, not now, wrong person, unsubscribe), and draft a response
 * for approval; create a CRM task for every positive reply.
 *
 * This started as a manual/webhook-only ingestion endpoint (no live inbox
 * integration existed in this codebase yet): a human pastes a reply in
 * here, or any future webhook-shaped integration can POST to this exact
 * same endpoint without any contract change. That real inbox integration
 * now exists (Stage 7 Phase 1, "Outreach foundation"): apps/worker/src/
 * jobs/inboxPollingCron.ts polls the sending mailbox over IMAP, correlates
 * a genuine reply to its tenant/project/lead via communication_events, and
 * calls lib/replyIngestion.ts's ingestClassifiedReply() directly -- the
 * exact same classification (classifyReply.ts) and downstream-effect logic
 * this route's POST handler below also calls, not a second implementation.
 *
 * message_drafts, crm_tasks, suppression_list, and sequence_enrollments are
 * owned by parallel efforts and may not exist on disk yet. Every write to
 * one of those tables is wrapped in its own SAVEPOINT and defensively
 * catches a "relation does not exist" (42P01) error: on that specific
 * error we roll back to the savepoint (not the whole request), skip just
 * that side effect, and note it in the response instead of failing the
 * whole request.
 */
export const repliesRouter = Router({ mergeParams: true });
repliesRouter.use(requireAuth, requireTenantMembership);

const CHANNELS = ["email", "whatsapp", "linkedin", "phone", "other"] as const;

const createReplySchema = z.object({
  channel: z.enum(CHANNELS),
  content: z.string().trim().min(1).max(20_000),
});

const REPLY_COLUMNS = `id, tenant_id, project_id, lead_id, channel, raw_content, classification,
       classification_confidence, draft_response_id, crm_task_id, received_at, created_at,
       intent, intent_confidence, intent_evidence, out_of_office_return_date`;

async function loadLeadOr404(
  tenantDb: import("pg").PoolClient,
  tenantId: string,
  projectId: string,
  leadId: string,
) {
  const lead = await loadLeadForReplyOr404(tenantDb, tenantId, projectId, leadId);
  if (!lead) throw Errors.notFound("Lead not found");
  return lead;
}

/** GET /api/v1/tenants/:tenantId/projects/:projectId/leads/:leadId/replies */
repliesRouter.get("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const leadId = z.string().uuid().parse((req.params as Record<string, string>).leadId);
    await loadLeadOr404(req.tenantDb!, req.tenantId!, projectId, leadId);

    const result = await req.tenantDb!.query(
      `SELECT ${REPLY_COLUMNS} FROM lead_replies
       WHERE tenant_id = $1 AND project_id = $2 AND lead_id = $3
       ORDER BY received_at DESC`,
      [req.tenantId, projectId, leadId],
    );
    res.json({ replies: result.rows });
  } catch (err) {
    next(err);
  }
});

/** POST /api/v1/tenants/:tenantId/projects/:projectId/leads/:leadId/replies */
repliesRouter.post("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const leadId = z.string().uuid().parse((req.params as Record<string, string>).leadId);
    const body = createReplySchema.parse(req.body);
    const lead = await loadLeadOr404(req.tenantDb!, req.tenantId!, projectId, leadId);

    // The real, shared ingestion logic (classification + every
    // classification-driven side effect) now lives in
    // lib/replyIngestion.ts, so this HTTP path and the real IMAP inbox
    // poller (apps/worker/src/jobs/inboxPollingCron.ts) run through
    // exactly the same code, not two parallel implementations.
    const result = await ingestClassifiedReply(req.tenantDb!, lead, {
      tenantId: req.tenantId!,
      projectId,
      leadId,
      channel: body.channel,
      content: body.content,
      userId: req.userId ?? null,
    });

    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});
