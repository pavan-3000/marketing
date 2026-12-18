import type pg from "pg";
import { loadLeadEvidence } from "./leadEvidence.js";
import { draftMessage, type DraftMessageVariant } from "./draftMessage.js";
import { generatePersonalizedDraft } from "./aiMessagePersonalization.js";
import { checkSendEligibility, type SendEligibilityResult } from "./suppression.js";
import { Errors } from "./httpError.js";
import { logger } from "./logger.js";

/**
 * sequenceDrafts.ts — "Prepare messages" for a sequence enrollment (Outreach
 * Automation Workspace, approval workflow section). This is explicitly a
 * SEPARATE, user-triggered action (a button, not an automatic side effect
 * of enrolling) — see routes/sequences.ts's POST .../enrollments/:id/
 * prepare-draft — so reviewing a batch of enrollments' messages before
 * approval never implies 50 evidence-gathers firing invisibly inside one
 * enrollment request.
 *
 * Reuses the EXISTING evidence-assembly + templating + approval pipeline
 * exactly as routes/messaging.ts's POST /message-drafts does — this module
 * is a thin, enrollment-aware wrapper around lib/leadEvidence.ts's
 * loadLeadEvidence() and lib/draftMessage.ts's draftMessage(), NOT a second
 * drafting engine. One message_drafts row (with all 4 channel variants, the
 * same shape messaging.ts already produces) is created per enrollment, not
 * per step — the real message-drafting system has no concept of "sequence
 * step", only "lead" (see 713_outreach_sequences_workspace.sql's header
 * comment) — tagged with sequence_enrollment_id so
 * lib/advanceSequences.ts's send-time lookup can prefer it over any other
 * approved draft for the same lead.
 *
 * Idempotent: calling this twice for the same enrollment returns the
 * existing draft (if one was already created and not rejected) instead of
 * creating a duplicate.
 *
 * Phase 2a (AI Personalization Engine, lib/aiMessagePersonalization.ts):
 * once real evidence is loaded, this now tries generatePersonalizedDraft()
 * FIRST — a real, evidence-grounded LLM call, same honest not_configured/
 * budget_exceeded/error/ok status union as every other LLM generator in
 * this codebase. Only when that call does not return status "ok" (no
 * provider configured, budget exhausted, or the output failed validation/
 * grounding checks even after a retry) does this fall back to the EXISTING
 * draftMessage.ts deterministic template, completely unchanged — this is an
 * ADDITIVE enhancement layered on top of the deterministic path's existing
 * guarantee, never a replacement of it. Either way, the result goes through
 * the exact same human-approval gate below (one message_drafts row, status
 * defaults to pending review) — no new send path, no approval bypass.
 */

export interface PreparedDraftResult {
  draftId: string;
  alreadyExisted: boolean;
  evidenceAutoAssembled: boolean;
  sendEligibility: SendEligibilityResult;
  /** "ai_personalized" when lib/aiMessagePersonalization.ts's LLM call
   * returned status "ok" and its output was used; "deterministic_template"
   * when it fell back to draftMessage.ts (not configured, budget exceeded,
   * or a failed validation/grounding check). `null` only on the
   * already-existed idempotent branch, where no generation happened this
   * call. */
  generationMethod: "ai_personalized" | "deterministic_template" | null;
}

interface EnrollmentRow {
  id: string;
  lead_id: string;
  sequence_id: string;
}

export async function prepareDraftForEnrollment(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
  enrollmentId: string,
  userId: string | null,
): Promise<PreparedDraftResult> {
  const enrollmentResult = await tenantDb.query<EnrollmentRow>(
    `SELECT se.id, se.lead_id, se.sequence_id
     FROM sequence_enrollments se
     JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
     WHERE se.id = $1 AND se.tenant_id = $2 AND s.project_id = $3`,
    [enrollmentId, tenantId, projectId],
  );
  if (enrollmentResult.rowCount === 0) throw Errors.notFound("Enrollment not found");
  const enrollment = enrollmentResult.rows[0];

  // Idempotent: a non-rejected draft already prepared for this exact
  // enrollment is reused rather than duplicated (rejected is excluded so a
  // human can explicitly ask for a fresh attempt after rejecting one).
  const existing = await tenantDb.query<{ id: string }>(
    `SELECT id FROM message_drafts
     WHERE tenant_id = $1 AND sequence_enrollment_id = $2 AND status != 'rejected'
     ORDER BY created_at DESC LIMIT 1`,
    [tenantId, enrollmentId],
  );
  if ((existing.rowCount ?? 0) > 0) {
    const draftId = existing.rows[0].id;
    const lead = await tenantDb.query<{ email: string | null }>(
      `SELECT email FROM leads WHERE id = $1 AND tenant_id = $2`,
      [enrollment.lead_id, tenantId],
    );
    const sendEligibility = await checkSendEligibility(tenantDb, tenantId, {
      leadId: enrollment.lead_id,
      email: lead.rows[0]?.email ?? null,
      channel: "email",
    });
    return { draftId, alreadyExisted: true, evidenceAutoAssembled: false, sendEligibility, generationMethod: null };
  }

  const lead = await tenantDb.query<{ id: string; name: string | null; email: string | null }>(
    `SELECT id, name, email FROM leads WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [enrollment.lead_id, tenantId, projectId],
  );
  if (lead.rowCount === 0) throw Errors.notFound("Lead not found");
  const leadRow = lead.rows[0];

  const evidence = await loadLeadEvidence(tenantDb, tenantId, projectId, enrollment.lead_id);
  if (!evidence) {
    throw Errors.badRequest(
      "This lead has no lead score, buying signal, or ICP match yet to build an evidence-grounded message from. " +
        "Compute a lead score (POST .../lead-scores/:leadId/recompute), detect buying signals, or run ICP matching for this lead first.",
    );
  }

  let variants: DraftMessageVariant[];
  let unsourcedClaims: string[];
  let generationMethod: "ai_personalized" | "deterministic_template" = "deterministic_template";
  let aiStatus: string | null = null;

  const aiResult = await generatePersonalizedDraft(tenantDb, tenantId, projectId, evidence, {
    recipientName: leadRow.name,
    companyName: null,
    messageType: "first_contact",
  });
  aiStatus = aiResult.status;

  if (aiResult.status === "ok" && aiResult.variants) {
    variants = aiResult.variants;
    unsourcedClaims = aiResult.unsourcedClaims;
    generationMethod = "ai_personalized";
  } else {
    if (aiResult.status === "error") {
      logger.warn(
        { tenantId, projectId, enrollmentId, leadId: enrollment.lead_id, message: aiResult.message },
        "sequenceDrafts: AI personalization did not return a usable draft — falling back to the deterministic template",
      );
    }
    ({ variants, unsourcedClaims } = draftMessage([], evidence));
    generationMethod = "deterministic_template";
  }

  const senderIdentity = "Unconfigured sender identity (no sending integration connected)";
  const recipientDisplay =
    leadRow.name && leadRow.email ? `${leadRow.name} <${leadRow.email}>` : leadRow.email ?? leadRow.name ?? null;

  const draftResult = await tenantDb.query<{ id: string }>(
    `INSERT INTO message_drafts (tenant_id, project_id, lead_id, sequence_enrollment_id, evidence_summary, unsourced_claims, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     RETURNING id`,
    [tenantId, projectId, enrollment.lead_id, enrollmentId, evidence.summary, JSON.stringify(unsourcedClaims), userId],
  );
  const draftId = draftResult.rows[0].id;

  for (const variant of variants) {
    await tenantDb.query(
      `INSERT INTO message_draft_variants (tenant_id, message_draft_id, channel, subject, body, recipient_display, sender_identity)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [tenantId, draftId, variant.channel, variant.subject ?? null, variant.body, recipientDisplay, senderIdentity],
    );
  }

  await tenantDb.query(
    `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
     VALUES ($1, 'user', $2, 'message_draft.created', 'message_draft', $3, $4::jsonb)`,
    [
      tenantId,
      userId,
      draftId,
      JSON.stringify({ leadId: enrollment.lead_id, sequenceEnrollmentId: enrollmentId, unsourcedClaims, generationMethod, aiStatus }),
    ],
  );

  const sendEligibility = await checkSendEligibility(tenantDb, tenantId, {
    leadId: enrollment.lead_id,
    email: leadRow.email,
    channel: "email",
  });

  return { draftId, alreadyExisted: false, evidenceAutoAssembled: true, sendEligibility, generationMethod };
}
