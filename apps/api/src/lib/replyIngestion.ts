import type { PoolClient } from "pg";
import { classifyReply, classifyReplyIntent, REPLY_INTENT_NEXT_ACTION, type ReplyIntent } from "./classifyReply.js";
import { recomputeLeadScore } from "../routes/scoring.js";
import { logger } from "./logger.js";

/**
 * replyIngestion: the real, shared "record and act on one classified
 * reply" logic, extracted out of routes/replies.ts so it has exactly one
 * implementation reachable from two real callers:
 *
 *   1. routes/replies.ts's POST handler -- the existing manual/webhook
 *      paste-in path (a human, or any future webhook-shaped integration,
 *      POSTs a reply's raw text).
 *   2. apps/worker/src/jobs/inboxPollingCron.ts -- the new real IMAP
 *      ingestion path (Stage 7 Phase 1): a genuine reply read from the
 *      sending mailbox, already correlated to a real tenant/project/lead
 *      via communication_events's provider_message_id, is routed through
 *      this exact same function, with the exact same classification
 *      (classifyReply.ts) and exact same downstream effects (CRM task,
 *      draft skeleton, suppression, sequence-stop, lead-score recompute)
 *      -- never a second, parallel, possibly-inconsistent implementation.
 *
 * This is a pure extraction, not a rewrite: every side effect, SAVEPOINT,
 * and defensive "relation does not exist" (42P01) handling below is
 * unchanged from what routes/replies.ts's POST handler already did before
 * this file existed -- see that file's own (still-accurate) header comment
 * for the full rationale.
 */

export interface IngestReplyInput {
  tenantId: string;
  projectId: string;
  leadId: string;
  channel: "email" | "whatsapp" | "linkedin" | "phone" | "other";
  content: string;
  /** The user id to attribute an auto-created draft to, when ingestion happens inside an authenticated HTTP request. Null for a system/cron-ingested reply (no human initiated it). */
  userId?: string | null;
}

export interface IngestReplySideEffects {
  crmTaskCreated: boolean;
  draftCreated: boolean;
  suppressed: boolean;
  enrollmentsStopped: number;
}

/**
 * Phase 3 ("Conversion") side effects driven by the NEW, independent
 * classifyReplyIntent() taxonomy (see classifyReply.ts's module doc for why
 * this is a separate field/namespace, never mixed into the legacy
 * `sideEffects`/`notes` above — those keep their EXACT existing shape and
 * meaning for the original 5 classification values, unchanged).
 */
export interface IngestReplyIntentSideEffects {
  /** A real, honest "requested, not-yet-scheduled" meetings row was created (see 757_add_reply_intent_and_meeting_requested.sql) — never a fabricated time. */
  meetingCreated: boolean;
  meetingId: string | null;
  /** A crm_tasks row (task_type='follow_up') telling a human to actually schedule the requested meeting. */
  meetingTaskCreated: boolean;
  /** A crm_tasks row flagging a pricing question for a human (no approved-pricing-content source exists in this codebase to answer it automatically). */
  pricingTaskCreated: boolean;
  /** A message_drafts skeleton was created for one of the draft-worthy intents (positive_interest/meeting_request/pricing_inquiry/request_for_information/objection). */
  draftCreated: boolean;
  /** A crm_tasks row was created for an out-of-office reply (due_at set to the reliably-stated return date, when one exists). */
  outOfOfficeTaskCreated: boolean;
  /** A crm_tasks row was created to flag an 'unknown'-intent reply for human review. */
  unknownReviewTaskCreated: boolean;
}

export interface IngestReplyIntentResult {
  intent: ReplyIntent;
  confidence: string;
  evidence: string | null;
  outOfOfficeReturnDate: string | null;
  nextAction: string;
}

export interface IngestReplyResult {
  reply: Record<string, unknown>;
  classification: { classification: string; confidence: string };
  sideEffects: IngestReplySideEffects;
  notes: string[];
  /** The new, richer Phase 3 classification — additive, see module doc. */
  intent: IngestReplyIntentResult;
  intentSideEffects: IngestReplyIntentSideEffects;
}

const REPLY_COLUMNS = `id, tenant_id, project_id, lead_id, channel, raw_content, classification,
       classification_confidence, draft_response_id, crm_task_id, received_at, created_at,
       intent, intent_confidence, intent_evidence, out_of_office_return_date`;

function isMissingRelationError(err: unknown): boolean {
  return (err as { code?: string } | undefined)?.code === "42P01";
}

export interface ReplyLeadRow {
  id: string;
  name: string | null;
  email: string | null;
}

export async function loadLeadForReplyOr404(
  tenantDb: Pick<PoolClient, "query">,
  tenantId: string,
  projectId: string,
  leadId: string,
): Promise<ReplyLeadRow | null> {
  const result = await tenantDb.query(
    `SELECT id, name, email FROM leads WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [leadId, tenantId, projectId],
  );
  if (result.rowCount === 0) return null;
  return result.rows[0] as ReplyLeadRow;
}

/**
 * Classifies `input.content`, records it as a lead_replies row, and runs
 * every classification-driven side effect (CRM task + draft skeleton for
 * 'interested', suppression + sequence-stop for 'unsubscribe') -- the
 * exact same logic routes/replies.ts's POST handler ran inline before this
 * extraction. The caller must already have loaded and validated the lead
 * (see loadLeadForReplyOr404) and opened a tenant-scoped client (RLS
 * context already set via app.current_tenant_id, same as
 * req.tenantDb/withTenantContext everywhere else in this codebase).
 */
export async function ingestClassifiedReply(
  db: Pick<PoolClient, "query">,
  lead: ReplyLeadRow,
  input: IngestReplyInput,
): Promise<IngestReplyResult> {
  const { tenantId, projectId, leadId, channel, content, userId } = input;
  const { classification, confidence } = classifyReply(content);
  // Independent, additive Phase 3 classification — computed from the same
  // raw text, stored alongside `classification` in NEW nullable columns,
  // never influencing the legacy classification/side-effects above it.
  const intentResult = classifyReplyIntent(content);

  const notes: string[] = [];
  const sideEffects: IngestReplySideEffects = {
    crmTaskCreated: false,
    draftCreated: false,
    suppressed: false,
    enrollmentsStopped: 0,
  };

  let crmTaskId: string | null = null;
  let draftResponseId: string | null = null;

  if (classification === "interested") {
    await db.query("SAVEPOINT reply_crm_task");
    try {
      const leadLabel = lead.name ?? lead.email ?? leadId;
      const taskResult = await db.query(
        `INSERT INTO crm_tasks (tenant_id, project_id, lead_id, task_type, title, instructions, status)
         VALUES ($1, $2, $3, 'review_reply', $4, $5, 'open')
         RETURNING id`,
        [
          tenantId,
          projectId,
          leadId,
          `Review positive reply from ${leadLabel}`,
          "Lead replied with interest. Review the reply and approve/edit the drafted response.",
        ],
      );
      crmTaskId = taskResult.rows[0].id;
      sideEffects.crmTaskCreated = true;
      await db.query("RELEASE SAVEPOINT reply_crm_task");
    } catch (err) {
      await db.query("ROLLBACK TO SAVEPOINT reply_crm_task").catch(() => undefined);
      if (isMissingRelationError(err)) {
        notes.push("crm_tasks table not available yet, skipped CRM task creation");
      } else {
        throw err;
      }
    }

    await db.query("SAVEPOINT reply_draft");
    try {
      const draftResult = await db.query(
        `INSERT INTO message_drafts (tenant_id, project_id, lead_id, status, evidence_summary, unsourced_claims, created_by)
         VALUES ($1, $2, $3, 'draft', $4, '[]'::jsonb, $5)
         RETURNING id`,
        [
          tenantId,
          projectId,
          leadId,
          "Reply-response draft: lead replied with interest; awaiting a human-authored (or future AI-drafted) response.",
          userId ?? null,
        ],
      );
      draftResponseId = draftResult.rows[0].id;
      sideEffects.draftCreated = true;
      await db.query("RELEASE SAVEPOINT reply_draft");
    } catch (err) {
      await db.query("ROLLBACK TO SAVEPOINT reply_draft").catch(() => undefined);
      if (isMissingRelationError(err)) {
        notes.push("message_drafts table not available yet, skipped draft response creation");
      } else {
        throw err;
      }
    }
  } else if (classification === "unsubscribe") {
    if (lead.email) {
      await db.query("SAVEPOINT reply_suppression");
      try {
        await db.query(
          `INSERT INTO suppression_list (tenant_id, email, reason, channel, source_note)
           VALUES ($1, $2, 'unsubscribed', 'all', $3)
           ON CONFLICT DO NOTHING`,
          [tenantId, lead.email, `Unsubscribe reply received on lead ${leadId}`],
        );
        sideEffects.suppressed = true;
        await db.query("RELEASE SAVEPOINT reply_suppression");
      } catch (err) {
        await db.query("ROLLBACK TO SAVEPOINT reply_suppression").catch(() => undefined);
        if (isMissingRelationError(err)) {
          notes.push("suppression_list table not available yet, skipped suppression");
        } else {
          throw err;
        }
      }
    } else {
      notes.push("Lead has no email on file, skipped suppression_list insert");
    }

    await db.query("SAVEPOINT reply_stop_enrollments");
    try {
      const stopResult = await db.query(
        `UPDATE sequence_enrollments SET status = 'stopped_unsubscribed', stopped_at = now()
         WHERE lead_id = $1 AND status = 'active'`,
        [leadId],
      );
      sideEffects.enrollmentsStopped = stopResult.rowCount ?? 0;
      await db.query("RELEASE SAVEPOINT reply_stop_enrollments");
    } catch (err) {
      await db.query("ROLLBACK TO SAVEPOINT reply_stop_enrollments").catch(() => undefined);
      if (isMissingRelationError(err)) {
        notes.push("sequence_enrollments table not available yet, skipped stopping enrollments");
      } else {
        throw err;
      }
    }
  }

  const replyResult = await db.query(
    `INSERT INTO lead_replies (tenant_id, project_id, lead_id, channel, raw_content, classification,
                                classification_confidence, draft_response_id, crm_task_id,
                                intent, intent_confidence, intent_evidence, out_of_office_return_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING ${REPLY_COLUMNS}`,
    [
      tenantId,
      projectId,
      leadId,
      channel,
      content,
      classification,
      confidence,
      draftResponseId,
      crmTaskId,
      intentResult.intent,
      intentResult.confidence,
      intentResult.evidence,
      intentResult.outOfOfficeReturnDate,
    ],
  );
  const replyRow = replyResult.rows[0] as Record<string, unknown>;

  try {
    await recomputeLeadScore(db as PoolClient, tenantId, projectId, leadId);
  } catch (err) {
    logger.error({ err, leadId, projectId }, "lead score recompute after reply classification failed");
  }

  // ---------------------------------------------------------------------
  // Phase 3 intent-driven side effects. Deliberately placed AFTER the
  // lead_replies INSERT above (and after recomputeLeadScore): every new
  // query added here is strictly ADDITIONAL to the existing call sequence,
  // so it can never shift the position of an existing mocked DB call in
  // apps/api/test/replies.test.ts's pre-existing, positional query-mock
  // tests. Each block is independently try/caught (same convention as
  // recomputeLeadScore just above — these are all long-established, always-
  // present tables, not a parallel-effort table that might not exist yet,
  // so the SAVEPOINT/42P01-specific dance above isn't needed here).
  // ---------------------------------------------------------------------
  const leadLabel = lead.name ?? lead.email ?? leadId;
  const intentSideEffects: IngestReplyIntentSideEffects = {
    meetingCreated: false,
    meetingId: null,
    meetingTaskCreated: false,
    pricingTaskCreated: false,
    draftCreated: false,
    outOfOfficeTaskCreated: false,
    unknownReviewTaskCreated: false,
  };

  // Meeting workflow: a reply that asked for a meeting (new 'meeting_request'
  // intent — which also matches every text the LEGACY classifier's own
  // "book a meeting/call/time" regex would have caught, since that exact
  // phrasing is one of this intent's own patterns, so the legacy-regex
  // compatibility the spec asks for is satisfied automatically, not via a
  // second parallel check). Creates a REAL, honest "requested, not yet
  // scheduled" meetings row — NEVER a guessed time. A human schedules the
  // real time via the existing PATCH .../meetings/:id/reschedule endpoint,
  // which already accepts any current status.
  if (intentResult.intent === "meeting_request") {
    try {
      const meetingResult = await db.query<{ id: string }>(
        `INSERT INTO meetings (tenant_id, project_id, lead_id, type, status, booking_provider)
         VALUES ($1, $2, $3, 'call', 'requested', 'reply_detected')
         RETURNING id`,
        [tenantId, projectId, leadId],
      );
      const meetingId = meetingResult.rows[0].id;

      const meetingTaskResult = await db.query<{ id: string }>(
        `INSERT INTO crm_tasks (tenant_id, project_id, lead_id, task_type, title, instructions, status)
         VALUES ($1, $2, $3, 'follow_up', $4, $5, 'open')
         RETURNING id`,
        [
          tenantId,
          projectId,
          leadId,
          `Schedule meeting requested by ${leadLabel}`,
          `Lead asked for a meeting in their reply, with no concrete time stated — reach out to schedule it, ` +
            `then record the real time via PATCH .../meetings/${meetingId}/reschedule. Evidence: "${intentResult.evidence ?? ""}"`,
        ],
      );
      const meetingTaskId = meetingTaskResult.rows[0].id;

      await db.query(
        `INSERT INTO follow_up_tasks (tenant_id, project_id, lead_id, meeting_id, crm_task_id, trigger_reason)
         VALUES ($1, $2, $3, $4, $5, 'meeting_requested')`,
        [tenantId, projectId, leadId, meetingId, meetingTaskId],
      );

      intentSideEffects.meetingCreated = true;
      intentSideEffects.meetingId = meetingId;
      intentSideEffects.meetingTaskCreated = true;

      if (crmTaskId === null) {
        await db.query(`UPDATE lead_replies SET crm_task_id = $1 WHERE id = $2`, [meetingTaskId, replyRow.id]);
        replyRow.crm_task_id = meetingTaskId;
      }
    } catch (err) {
      logger.error({ err, leadId, projectId }, "meeting-request workflow failed after reply classification");
    }
  }

  // Pricing inquiry: this codebase has no approved-pricing-content source
  // to draft an automatic answer from (verified: no pricing_plan/
  // approved_pricing table or module exists) — always flag for a human
  // rather than fabricate pricing information.
  if (intentResult.intent === "pricing_inquiry" && crmTaskId === null) {
    try {
      const task = await db.query<{ id: string }>(
        `INSERT INTO crm_tasks (tenant_id, project_id, lead_id, task_type, title, instructions, status)
         VALUES ($1, $2, $3, 'follow_up', $4, $5, 'open')
         RETURNING id`,
        [
          tenantId,
          projectId,
          leadId,
          `Pricing question from ${leadLabel}`,
          `No approved-pricing-content source is configured in this codebase — respond to this pricing question ` +
            `manually rather than relying on an automated reply. Evidence: "${intentResult.evidence ?? ""}"`,
        ],
      );
      intentSideEffects.pricingTaskCreated = true;
      await db.query(`UPDATE lead_replies SET crm_task_id = $1 WHERE id = $2`, [task.rows[0].id, replyRow.id]);
      replyRow.crm_task_id = task.rows[0].id;
    } catch (err) {
      logger.error({ err, leadId, projectId }, "pricing-inquiry human-flag task failed after reply classification");
    }
  }

  // Out-of-office: respects a reliably-stated return date (due_at), never
  // guesses one when the text didn't clearly state it (see
  // classifyReplyIntent()'s own doc for the "year required" rule).
  if (intentResult.intent === "out_of_office" && crmTaskId === null) {
    try {
      const returnDate = intentResult.outOfOfficeReturnDate;
      const instructions = returnDate
        ? `Out-of-office auto-reply received; the message stated a return date of ${returnDate}. Retry outreach on or after that date.`
        : "Out-of-office auto-reply received; no reliable return date was stated in the message — retry later rather than guessing.";
      const task = await db.query<{ id: string }>(
        `INSERT INTO crm_tasks (tenant_id, project_id, lead_id, task_type, title, instructions, status, due_at)
         VALUES ($1, $2, $3, 'follow_up', $4, $5, 'open', $6)
         RETURNING id`,
        [tenantId, projectId, leadId, `Retry outreach to ${leadLabel} (out of office)`, instructions, returnDate],
      );
      intentSideEffects.outOfOfficeTaskCreated = true;
      await db.query(`UPDATE lead_replies SET crm_task_id = $1 WHERE id = $2`, [task.rows[0].id, replyRow.id]);
      replyRow.crm_task_id = task.rows[0].id;
    } catch (err) {
      logger.error({ err, leadId, projectId }, "out-of-office retry task failed after reply classification");
    }
  }

  // Unknown: flag for human review — the one case the legacy classifier's
  // own 'unclassified' bucket never created a CRM task for (dailyTaskList.ts
  // instead surfaces it passively via crm_task_id IS NULL). This gives
  // 'unknown' a real, actionable task.
  if (intentResult.intent === "unknown" && crmTaskId === null) {
    try {
      const task = await db.query<{ id: string }>(
        `INSERT INTO crm_tasks (tenant_id, project_id, lead_id, task_type, title, instructions, status)
         VALUES ($1, $2, $3, 'review_reply', $4, $5, 'open')
         RETURNING id`,
        [
          tenantId,
          projectId,
          leadId,
          `Review unclear reply from ${leadLabel}`,
          `Could not confidently classify this reply's intent. Evidence: "${intentResult.evidence ?? ""}"`,
        ],
      );
      intentSideEffects.unknownReviewTaskCreated = true;
      await db.query(`UPDATE lead_replies SET crm_task_id = $1 WHERE id = $2`, [task.rows[0].id, replyRow.id]);
      replyRow.crm_task_id = task.rows[0].id;
    } catch (err) {
      logger.error({ err, leadId, projectId }, "unknown-intent review task failed after reply classification");
    }
  }

  // Draft preparation: positive_interest/meeting_request/pricing_inquiry/
  // request_for_information/objection all warrant a prepared response per
  // the Phase 3 spec. Skipped when the legacy block above already created
  // one (classification === 'interested') so the same reply never gets two
  // redundant draft skeletons.
  const DRAFT_WORTHY_INTENTS: ReplyIntent[] = [
    "positive_interest",
    "meeting_request",
    "pricing_inquiry",
    "request_for_information",
    "objection",
  ];
  if (draftResponseId === null && DRAFT_WORTHY_INTENTS.includes(intentResult.intent)) {
    try {
      const summary =
        `Reply-response draft (intent: ${intentResult.intent}, confidence: ${intentResult.confidence}). ` +
        `${REPLY_INTENT_NEXT_ACTION[intentResult.intent]} Evidence: "${intentResult.evidence ?? ""}". ` +
        "Awaiting a human-authored (or future AI-drafted) response.";
      const draft = await db.query<{ id: string }>(
        `INSERT INTO message_drafts (tenant_id, project_id, lead_id, status, evidence_summary, unsourced_claims, created_by)
         VALUES ($1, $2, $3, 'draft', $4, '[]'::jsonb, $5)
         RETURNING id`,
        [tenantId, projectId, leadId, summary, userId ?? null],
      );
      intentSideEffects.draftCreated = true;
      await db.query(`UPDATE lead_replies SET draft_response_id = $1 WHERE id = $2`, [draft.rows[0].id, replyRow.id]);
      replyRow.draft_response_id = draft.rows[0].id;
    } catch (err) {
      logger.error({ err, leadId, projectId }, "intent-driven draft creation failed after reply classification");
    }
  }

  return {
    reply: replyRow,
    classification: { classification, confidence },
    sideEffects,
    notes,
    intent: {
      intent: intentResult.intent,
      confidence: intentResult.confidence,
      evidence: intentResult.evidence,
      outOfOfficeReturnDate: intentResult.outOfOfficeReturnDate,
      nextAction: REPLY_INTENT_NEXT_ACTION[intentResult.intent],
    },
    intentSideEffects,
  };
}
