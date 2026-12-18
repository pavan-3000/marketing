import type { PoolClient } from "pg";
import { checkSendEligibility } from "./suppression.js";
import { getEmailProvider, NotConfiguredError, type EmailProvider } from "./emailProvider.js";
import {
  getWhatsAppProviderForTenant,
  NotConfiguredError as ChannelNotConfiguredError,
  type WhatsAppProvider,
} from "./channelProviders.js";
import { recordCommunicationEvent } from "./communicationEvents.js";
import { checkLeadQualificationGate } from "./leadQualification.js";
import { assignVariant, type ExperimentVariant } from "./experimentEngine.js";
import { syncCampaignExecutionStatusForProject } from "./campaignExecutionStatus.js";

/**
 * advanceDueEnrollments: the real, working engine behind roadmap item 10
 * ("Build editable sequences... Day 0 email, Day 3 call task, Day 7
 * follow-up email, Day 14 final note").
 *
 * For every 'active' sequence_enrollments row in the given tenant/project
 * whose sequence is_active, this finds the step at current_step_order and,
 * if `now() >= enrolled_at + (step.day_offset * enrollment.cadence_multiplier)
 * days`, processes it. `cadence_multiplier` (554_add_cadence_multiplier_to_
 * sequence_enrollments.sql) is how qualification scoring now affects
 * follow-up pacing (Phase 6a): it is set once at enrollment time from the
 * lead's qualification/score via routes/sequences.ts's POST
 * .../enrollments (see lib/leadPromotion.ts's computeCadenceMultiplier) —
 * a well-qualified or high-scoring lead gets a multiplier < 1, so every
 * step in the sequence fires sooner than the sequence's authored
 * day_offset; an unscored/not-yet-qualified lead gets the default 1 (no
 * change from this feature's pre-existing behavior):
 *
 *   - call_task / linkedin_task  -> inserts an open crm_tasks row (roadmap
 *     item 11: "Calls and manual LinkedIn messages as tasks in the CRM, not
 *     automation") with sequence_enrollment_id set, then advances the step.
 *   - email / follow_up_email    -> looks up a matching message_draft_variants
 *     row for this lead + channel that has ALSO passed the real
 *     message_drafts/approvals human approval gate (status = 'approved' —
 *     see apps/api/src/workflow/stages/approvalAndExecution.ts for the
 *     "never flip a draft to approved automatically" rule this respects).
 *     If one exists, a real send is now attempted via emailProvider.send()
 *     (apps/api/src/lib/emailProvider.ts):
 *       - if no EmailProvider is configured in this environment
 *         (NotConfiguredEmailProvider, the default), the send throws
 *         NotConfiguredError, which is caught here and treated exactly as
 *         before this feature existed: the step still advances (that is as
 *         far as "sending" goes without a configured provider), and
 *         nothing is fabricated — and no communication_events row is
 *         written either (no real provider was ever reached).
 *       - if a real SmtpEmailProvider IS configured and the send succeeds,
 *         the step advances, `emailsSent` is incremented, and a real,
 *         persistent `message_attempted` + `provider_accepted` (or
 *         `failed`, if the recipient appears in SMTP's own `rejected`
 *         array) pair is written to `communication_events`
 *         (742_create_communication_events.sql / lib/communicationEvents.ts)
 *         — this replaces the old ephemeral-only per-tick counter the
 *         Outreach funnel/overview routes previously had to report as
 *         "Not tracked".
 *       - if a real provider is configured but the send genuinely fails
 *         (network/auth/etc.), the step is NOT advanced (retried next
 *         call), recorded in `skipped`, AND a real `failed`
 *         communication_events row is written — exactly like any other
 *         not-ready-yet step, but now with a persisted, auditable reason.
 *     If no approved, matching draft variant exists at all, the step is
 *     left un-advanced (retried on the next call) and recorded in
 *     `skipped`, since fabricating message content is never acceptable.
 *     Section 15 ("A/B testing experimentation"): before sending, this real
 *     subject (see resolveEmailSubjectOverride) can be overridden by a real,
 *     per-lead stable-hashed 'email_subject' growth_experiments variant
 *     assignment, or by a previously-applied winning variant stored on this
 *     step's own subject_override column — see that function's own doc.
 *   - whatsapp                    -> the real WhatsApp Business Cloud API
 *     send path (apps/api/src/lib/whatsAppProvider.ts /
 *     channelProviders.ts's getWhatsAppProviderForTenant()), wired in
 *     exactly like the email step type above — this was previously a
 *     genuine, working HTTP client with ZERO caller anywhere in the send
 *     pipeline. task_instructions on a 'whatsapp' step holds the WhatsApp
 *     message TEMPLATE NAME to send (Meta's Cloud API can only send
 *     pre-approved templates outside an open 24-hour customer-service
 *     window — see whatsAppProvider.ts's header comment); the matching
 *     approved message_draft_variants row (channel = 'whatsapp') supplies
 *     the one personalized template parameter from its `body` column —
 *     never fabricated. The lead's phone number is read from the most
 *     recently created `contacts` row linked to this lead (leads itself
 *     carries no phone column — see 015_create_leads.sql / 307_create_
 *     contacts.sql); no linked contact phone means nowhere real to send,
 *     so the step is skipped, not advanced.
 *       - no WhatsAppProvider configured (NotConfiguredWhatsAppCloudApiProvider,
 *         the default in this environment) -> the send throws
 *         NotConfiguredError and the step still advances, exactly the
 *         email step's "advancing is as far as sending goes" convention —
 *         and, same as email, no communication_events row is written.
 *       - a real provider configured and the send succeeds -> step
 *         advances, `whatsappSent` increments, and a real
 *         `message_attempted` + `provider_accepted` pair is written to
 *         `communication_events`, keyed by the provider's own messageId so
 *         routes/whatsappWebhooks.ts can later correlate a real
 *         'delivered'/'opened'/'failed' delivery-status webhook back to
 *         this exact send.
 *       - a real provider configured but the send genuinely fails -> step
 *         is NOT advanced, recorded in `skipped`, and a real `failed`
 *         communication_events row is written.
 *   - final_note                 -> a plain internal note step with no
 *     external dependency; always advances once due.
 *
 * Before processing an email/whatsapp/call_task step, checkSendEligibility()
 * (see apps/api/src/lib/suppression.ts, roadmap item 18) is consulted so a
 * suppressed/non-consenting lead's step is skipped rather than fired. An
 * ineligible step is NOT advanced (so it is retried once eligibility
 * changes) and its enrollment/reason is recorded in `skipped` — this never
 * fails the whole batch.
 *
 * linkedin_task is a manual, human-driven CRM task (not an automated send),
 * and checkSendEligibility()'s channel union (email/whatsapp/phone/sms) has
 * no "linkedin" member — so no eligibility check applies to it; this is a
 * deliberate scope choice, not an oversight.
 *
 * STOP ON REPLY: before any due step is processed, every 'active'
 * enrollment whose lead has an inbound reply (lead_replies, see
 * apps/api/src/lib/classifyReply.ts) recorded since it enrolled is halted —
 * status set to 'stopped_replied' — regardless of the reply's
 * classification. This is a deliberate "any reply means a human is now in
 * the loop, stop the automated cadence" rule: continuing to fire a Day-7
 * follow-up at someone who already replied (even "not now") is exactly the
 * kind of tone-deaf automation this sequence engine must not produce.
 * (unsubscribe replies already additionally insert a suppression_list row
 * and get caught by checkSendEligibility too — see routes/replies.ts — this
 * is what makes replies of EVERY classification halt the sequence, not just
 * unsubscribes.) A halted enrollment is excluded from the "due" query below
 * because it only selects status = 'active'.
 *
 * Once current_step_order moves past the last step in the sequence, the
 * enrollment is marked 'completed'.
 *
 * A real recurring caller now exists: apps/worker/src/jobs/
 * sequenceSchedulerCron.ts calls this function on an interval (default
 * every 15 minutes) across every tenant/project with an active sequence —
 * see that file's header comment for exactly how it is wired in. The
 * manual POST .../sequences/advance endpoint in routes/sequences.ts still
 * works too (useful for an on-demand "run it now").
 */

export interface AdvanceSkipReason {
  enrollmentId: string;
  reason: string;
}

export interface AdvanceResult {
  advanced: number;
  tasksCreated: number;
  skipped: AdvanceSkipReason[];
  /** Enrollments halted (status -> 'stopped_replied') because the lead replied since enrolling. */
  stoppedForReply: number;
  /** Real emails actually sent via a configured EmailProvider (SmtpEmailProvider) this call. */
  emailsSent: number;
  /** Real WhatsApp template messages actually sent via a configured WhatsAppProvider this call. */
  whatsappSent: number;
}

export interface AdvanceOptions {
  /** Injectable for tests / alternate providers. Defaults to emailProvider.ts's getEmailProvider(). */
  emailProvider?: EmailProvider;
  /** Injectable for tests / alternate providers. Defaults to channelProviders.ts's getWhatsAppProviderForTenant(). */
  whatsAppProvider?: WhatsAppProvider;
}

// Retry/backoff + circuit breaker (Stage 7 hardening, docs/STAGE_6_7_GAP_REPORT.md):
// a genuine provider failure (not NotConfiguredError — see the email/whatsapp
// branches below) previously retried on every 15-minute tick forever, with no
// backoff and no cap. Exponential backoff, capped at 24h; after
// MAX_CONSECUTIVE_FAILURES in a row, the enrollment is stopped
// ('stopped_failed') rather than retried indefinitely against a dead
// credential or a permanently-rejecting recipient.
const MAX_CONSECUTIVE_FAILURES = 5;
const BASE_BACKOFF_MINUTES = 15;
const MAX_BACKOFF_MINUTES = 24 * 60;

function computeBackoffMinutes(consecutiveFailureCount: number): number {
  return Math.min(BASE_BACKOFF_MINUTES * 2 ** consecutiveFailureCount, MAX_BACKOFF_MINUTES);
}

async function recordSendFailureAndMaybeTrip(
  tenantDb: PoolClient,
  tenantId: string,
  enrollmentId: string,
): Promise<{ stopped: boolean; consecutiveFailureCount: number }> {
  const updated = await tenantDb.query<{ consecutive_failure_count: number }>(
    `UPDATE sequence_enrollments
     SET consecutive_failure_count = consecutive_failure_count + 1
     WHERE id = $1 AND tenant_id = $2
     RETURNING consecutive_failure_count`,
    [enrollmentId, tenantId],
  );
  const consecutiveFailureCount = updated.rows[0]?.consecutive_failure_count ?? 1;

  if (consecutiveFailureCount >= MAX_CONSECUTIVE_FAILURES) {
    await tenantDb.query(
      `UPDATE sequence_enrollments SET status = 'stopped_failed', stopped_at = now(), next_retry_at = NULL
       WHERE id = $1 AND tenant_id = $2 AND status = 'active'`,
      [enrollmentId, tenantId],
    );
    await tenantDb.query(
      `INSERT INTO audit_events (tenant_id, actor_type, action, entity_type, entity_id, metadata)
       VALUES ($1, 'system', 'sequence_enrollment.stopped_failed', 'sequence_enrollment', $2, $3::jsonb)`,
      [tenantId, enrollmentId, JSON.stringify({ consecutiveFailureCount })],
    );
    return { stopped: true, consecutiveFailureCount };
  }

  const backoffMinutes = computeBackoffMinutes(consecutiveFailureCount);
  await tenantDb.query(
    `UPDATE sequence_enrollments SET next_retry_at = now() + ($3 * interval '1 minute')
     WHERE id = $1 AND tenant_id = $2`,
    [enrollmentId, tenantId, backoffMinutes],
  );
  return { stopped: false, consecutiveFailureCount };
}

// suppression_list reasons (suppression.ts) that represent a PERMANENT
// contact-level stop, mapped to the matching sequence_enrollments.status
// (schema: migration 749 + 761). A previous version of this gate only
// skipped the due step forever on any ineligibility, silently leaving the
// enrollment 'active' even for a hard bounce or an explicit unsubscribe --
// those two statuses existed in the CHECK constraint and in
// campaign_attribution's reporting query (migrations 276/753) but no code
// path ever actually set them. "consent_required"/"country_not_allowed"
// block reasons are deliberately NOT mapped here: consent/country policy can
// change, so those stay a per-tick skip-and-retry, never a permanent stop.
const PERMANENT_SUPPRESSION_STOP_STATUS: Record<string, string> = {
  bounced: "stopped_bounced",
  unsubscribed: "stopped_unsubscribed",
  complained: "stopped_complaint",
  manual: "stopped_manual",
  legal_request: "stopped_manual",
};

async function stopEnrollmentForSuppression(
  tenantDb: PoolClient,
  tenantId: string,
  enrollmentId: string,
  blockReasons: string[],
): Promise<void> {
  const suppressionReason = blockReasons
    .map((r) => (r.startsWith("suppressed:") ? r.slice("suppressed:".length) : null))
    .find((r): r is string => r !== null);
  const status = suppressionReason ? PERMANENT_SUPPRESSION_STOP_STATUS[suppressionReason] : undefined;
  if (!status) return; // no permanent suppression reason among blockReasons -- leave active, retry later

  await tenantDb.query(
    `UPDATE sequence_enrollments SET status = $3, stopped_at = now(), next_retry_at = NULL
     WHERE id = $1 AND tenant_id = $2 AND status = 'active'`,
    [enrollmentId, tenantId, status],
  );
  await tenantDb.query(
    `INSERT INTO audit_events (tenant_id, actor_type, action, entity_type, entity_id, metadata)
     VALUES ($1, 'system', $3, 'sequence_enrollment', $2, $4::jsonb)`,
    [tenantId, enrollmentId, `sequence_enrollment.${status}`, JSON.stringify({ suppressionReason, blockReasons })],
  );
}

const TASK_STEP_TYPES = new Set(["call_task", "linkedin_task"]);
const EMAIL_STEP_TYPES = new Set(["email", "follow_up_email"]);
const WHATSAPP_STEP_TYPES = new Set(["whatsapp"]);

interface DueRow {
  enrollment_id: string;
  sequence_id: string;
  lead_id: string;
  current_step_order: number;
  step_id: string;
  step_order: number;
  step_type: string;
  message_draft_variant_channel: string | null;
  task_instructions: string | null;
  subject_override: string | null;
  lead_email: string | null;
  lead_phone: string | null;
  lead_custom_fields: unknown;
}

interface EmailVariantRow {
  id: string;
  subject: string | null;
  body: string;
  sender_identity: string;
}

interface WhatsAppVariantRow {
  id: string;
  body: string;
}

function mapStepTypeToChannel(stepType: string): "email" | "phone" | "whatsapp" | null {
  if (EMAIL_STEP_TYPES.has(stepType)) return "email";
  if (stepType === "call_task") return "phone";
  if (WHATSAPP_STEP_TYPES.has(stepType)) return "whatsapp";
  return null; // linkedin_task / final_note: no eligibility-checked channel
}

interface SubjectOverrideResult {
  subject: string | null;
  experimentId: string | null;
  variantKey: string | null;
}

/**
 * Section 15 ("A/B testing experimentation") real wiring: resolves what this
 * exact send should use for its subject line, in priority order:
 *   1. A 'running' growth_experiments row with target_entity_type =
 *      'email_subject' and target_entity_id = this sequence_steps row's own
 *      id — this lead gets a real, stable, hash-based variant assignment
 *      (experimentEngine.ts's assignVariant, the SAME function/table
 *      (experiment_exposures) the landing-page/CTA experiment path already
 *      uses — never a second, parallel assignment mechanism) and that
 *      variant's own `subject` field (an experiment-author-supplied,
 *      free-form field on each variant — see
 *      routes/growthExperiments.ts's variantSchema) is used, when present.
 *      A variant missing a `subject` field falls through to step 2/3 below
 *      rather than sending an empty/garbled subject.
 *   2. This step's own subject_override column (758_add_subject_override_
 *      to_sequence_steps.sql) — set once a human approves a WINNING variant
 *      for a now-concluded experiment on this step (see
 *      experimentEngine.ts's executeApprovedExperimentAction 'email_subject'
 *      branch). This is what keeps using the proven winner after the
 *      experiment itself stops being 'running'.
 *   3. null — the caller then falls back to the approved draft's own
 *      subject, exactly today's pre-existing behavior for any step that has
 *      never had an experiment run against it.
 * A step with zero experiments ever created against it issues exactly one
 * extra, cheap, indexed (target_entity_type, target_entity_id) query and
 * otherwise changes nothing.
 */
async function resolveEmailSubjectOverride(
  tenantDb: PoolClient,
  tenantId: string,
  stepId: string,
  leadId: string,
  stepSubjectOverride: string | null,
): Promise<SubjectOverrideResult> {
  const experimentResult = await tenantDb.query<{ id: string; variants: ExperimentVariant[] }>(
    `SELECT id, variants FROM growth_experiments
     WHERE tenant_id = $1 AND target_entity_type = 'email_subject' AND target_entity_id = $2 AND status = 'running'
     LIMIT 1`,
    [tenantId, stepId],
  );
  const experiment = experimentResult.rows[0];
  if (experiment) {
    const variantKey = await assignVariant(tenantDb, tenantId, experiment.id, leadId);
    const variant = experiment.variants.find((v) => v.key === variantKey);
    const variantSubject = typeof variant?.subject === "string" ? variant.subject : null;
    if (variantSubject) {
      return { subject: variantSubject, experimentId: experiment.id, variantKey };
    }
  }
  return { subject: stepSubjectOverride, experimentId: null, variantKey: null };
}

export async function advanceDueEnrollments(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  options: AdvanceOptions = {},
): Promise<AdvanceResult> {
  const result: AdvanceResult = {
    advanced: 0,
    tasksCreated: 0,
    skipped: [],
    stoppedForReply: 0,
    emailsSent: 0,
    whatsappSent: 0,
  };
  const emailProvider = options.emailProvider ?? getEmailProvider();
  // Resolved lazily (only the first time a 'whatsapp' step is actually due)
  // rather than eagerly here: resolving it unconditionally would issue an
  // extra credential-lookup query on every call, even for tenants/projects
  // with no whatsapp step in any sequence.
  let whatsAppProvider: WhatsAppProvider | null = options.whatsAppProvider ?? null;
  async function resolveWhatsAppProvider(): Promise<WhatsAppProvider> {
    if (!whatsAppProvider) {
      whatsAppProvider = await getWhatsAppProviderForTenant(tenantDb, tenantId, projectId);
    }
    return whatsAppProvider;
  }

  // 1. Enrollments that have run past the last step of their sequence are
  // marked completed (no sequence_steps row left at their current_step_order).
  await tenantDb.query(
    `UPDATE sequence_enrollments se
     SET status = 'completed'
     FROM sequences s
     WHERE se.sequence_id = s.id
       AND se.tenant_id = $1
       AND s.project_id = $2
       AND se.status = 'active'
       AND NOT EXISTS (
         SELECT 1 FROM sequence_steps ss
         WHERE ss.sequence_id = se.sequence_id AND ss.tenant_id = se.tenant_id AND ss.step_order = se.current_step_order
       )`,
    [tenantId, projectId],
  );

  // 1b. STOP ON REPLY (see module doc): halt every still-active enrollment
  // whose lead has replied (any classification) since enrolling, BEFORE
  // selecting due steps, so a just-replied lead never gets a step fired in
  // this same tick.
  const stopForReply = await tenantDb.query(
    `UPDATE sequence_enrollments se
     SET status = 'stopped_replied', stopped_at = now()
     FROM sequences s
     WHERE se.sequence_id = s.id
       AND se.tenant_id = $1
       AND s.project_id = $2
       AND se.status = 'active'
       AND EXISTS (
         SELECT 1 FROM lead_replies lr
         WHERE lr.tenant_id = se.tenant_id AND lr.lead_id = se.lead_id AND lr.received_at >= se.enrolled_at
       )`,
    [tenantId, projectId],
  );
  result.stoppedForReply = stopForReply.rowCount ?? 0;

  // 2. Enrollments whose current step is due to fire now.
  // lead_phone: leads itself carries no phone column (015_create_leads.sql)
  // — the most recently created contacts row linked to this lead
  // (307_create_contacts.sql's lead_id) supplies it, when one exists.
  //
  // FOR UPDATE OF se SKIP LOCKED: this function is called both by
  // sequenceSchedulerCron.ts's 15-minute tick and by the manual
  // POST .../sequences/advance route, each inside its own BEGIN/COMMIT
  // transaction (withTenantContext / tenant.ts middleware). Without a lock
  // here, an overlapping tick + manual trigger (or two overlapping ticks)
  // could both select the same due enrollment row and both actually send a
  // real email/WhatsApp message to the same prospect before either
  // transaction's advanceEnrollmentStep() UPDATE commits. Locking se here
  // (and skipping rows already locked by a concurrent in-flight call) makes
  // that double-send structurally impossible instead of merely unlikely.
  const due = await tenantDb.query<DueRow>(
    `SELECT se.id AS enrollment_id, se.sequence_id, se.lead_id, se.current_step_order,
            ss.id AS step_id, ss.step_order, ss.step_type, ss.message_draft_variant_channel,
            ss.task_instructions, ss.subject_override,
            l.email AS lead_email, l.custom_fields AS lead_custom_fields,
            (SELECT c.phone FROM contacts c
             WHERE c.tenant_id = se.tenant_id AND c.lead_id = se.lead_id AND c.phone IS NOT NULL
             ORDER BY c.created_at DESC LIMIT 1) AS lead_phone
     FROM sequence_enrollments se
     JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
     JOIN sequence_steps ss ON ss.sequence_id = se.sequence_id AND ss.tenant_id = se.tenant_id AND ss.step_order = se.current_step_order
     JOIN leads l ON l.id = se.lead_id AND l.tenant_id = se.tenant_id
     WHERE se.tenant_id = $1
       AND s.project_id = $2
       AND se.status = 'active'
       AND s.is_active = true
       AND now() >= se.enrolled_at + (ss.day_offset * se.cadence_multiplier * interval '1 day')
       AND (se.next_retry_at IS NULL OR se.next_retry_at <= now())
     FOR UPDATE OF se SKIP LOCKED`,
    [tenantId, projectId],
  );

  for (const row of due.rows) {
    const channel = mapStepTypeToChannel(row.step_type);

    // Core Hardening Sprint Priority 1 ("Recheck eligibility before sending
    // where appropriate"): a real contact action (email/whatsapp send, or a
    // call/LinkedIn task telling a human to reach out) is never fired for a
    // Stage-5-Discovery-sourced lead that is not (or no longer) 'qualified'/
    // 'promoted' — see lib/leadQualification.ts's checkLeadQualificationGate
    // for exactly which leads this applies to (non-discovery leads are
    // exempt, same as at enrollment time). final_note is a plain internal
    // note with no external contact, so it is deliberately excluded here.
    if (channel || TASK_STEP_TYPES.has(row.step_type)) {
      const qualificationGate = await checkLeadQualificationGate(tenantDb, tenantId, row.lead_custom_fields);
      if (qualificationGate.gated && !qualificationGate.qualified) {
        result.skipped.push({
          enrollmentId: row.enrollment_id,
          reason: `not_qualified:${qualificationGate.reasons.join(" ")}`,
        });
        continue;
      }
    }

    if (channel) {
      const eligibility = await checkSendEligibility(tenantDb, tenantId, {
        leadId: row.lead_id,
        email: row.lead_email,
        phone: row.lead_phone,
        channel,
      });
      if (!eligibility.eligible) {
        await stopEnrollmentForSuppression(tenantDb, tenantId, row.enrollment_id, eligibility.blockReasons);
        result.skipped.push({
          enrollmentId: row.enrollment_id,
          reason: `ineligible:${eligibility.blockReasons.join(",")}`,
        });
        continue; // do NOT advance — retried once eligible (unless a permanent suppression just stopped it above)
      }
    }

    if (TASK_STEP_TYPES.has(row.step_type)) {
      await tenantDb.query(
        `INSERT INTO crm_tasks (tenant_id, project_id, lead_id, task_type, title, instructions, status, due_at, sequence_enrollment_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'open', now(), $7)`,
        [
          tenantId,
          projectId,
          row.lead_id,
          row.step_type === "call_task" ? "call" : "linkedin_message",
          `Sequence step: ${row.step_type} (step ${row.step_order})`,
          row.task_instructions,
          row.enrollment_id,
        ],
      );
      result.tasksCreated += 1;
      await advanceEnrollmentStep(tenantDb, tenantId, row.enrollment_id, row.step_order);
      result.advanced += 1;
      continue;
    }

    if (EMAIL_STEP_TYPES.has(row.step_type)) {
      const draftChannel = row.message_draft_variant_channel ?? "email";
      // AND md.status = 'approved' is the approval-gate enforcement (item
      // 7, "approval gate preserved"): a draft that is still 'draft' or
      // 'pending_approval' (or was 'rejected') is NEVER a valid send
      // target, no matter how due the step is — see
      // apps/api/src/workflow/stages/approvalAndExecution.ts's identical
      // rule for the Phase 4 workflow path.
      // Prefer a draft explicitly prepared for THIS enrollment (see
      // lib/sequenceDrafts.ts / 713_outreach_sequences_workspace.sql) over
      // the previous "any approved draft for this lead+channel" match, which
      // was ambiguous whenever a lead was enrolled in more than one
      // sequence. The ORDER BY tie-break (not a WHERE-clause narrowing) keeps
      // this fully backward compatible: a draft with no sequence_enrollment_id
      // set (every draft created before this change, or created outside the
      // sequence flow) still matches exactly as before.
      const variant = await tenantDb.query<EmailVariantRow>(
        `SELECT mdv.id, mdv.subject, mdv.body, mdv.sender_identity
         FROM message_draft_variants mdv
         JOIN message_drafts md ON md.id = mdv.message_draft_id AND md.tenant_id = mdv.tenant_id
         WHERE mdv.tenant_id = $1 AND md.lead_id = $2 AND mdv.channel = $3 AND md.status = 'approved'
         ORDER BY (md.sequence_enrollment_id = $4) DESC, mdv.created_at DESC
         LIMIT 1`,
        [tenantId, row.lead_id, draftChannel, row.enrollment_id],
      );
      if ((variant.rowCount ?? 0) === 0) {
        result.skipped.push({ enrollmentId: row.enrollment_id, reason: "no_matching_draft_variant" });
        continue; // do NOT advance — no approved content to act on, don't fabricate
      }

      if (!row.lead_email) {
        result.skipped.push({ enrollmentId: row.enrollment_id, reason: "lead_has_no_email" });
        continue; // do NOT advance — nowhere to send this real message
      }

      const draftVariant = variant.rows[0];
      // Section 15 (A/B testing) wiring: an 'email_subject' growth_experiment
      // targeting this exact sequence_steps row (target_entity_id = ss.id)
      // overrides the approved draft's own subject with this lead's real,
      // stable-hashed variant assignment (experimentEngine.ts's
      // assignVariant — same deterministic per-visitor logic the landing-page
      // path already uses, here keyed by this lead's id as the "visitor").
      // Falls back to subject_override (a PREVIOUSLY concluded/applied
      // winner for this exact step, written by
      // executeApprovedExperimentAction's new 'email_subject' branch) when no
      // experiment is currently running, and finally to the draft's own
      // subject when neither applies — never a behavior change for a step
      // with no experiment ever run against it.
      const subjectOverride = await resolveEmailSubjectOverride(
        tenantDb,
        tenantId,
        row.step_id,
        row.lead_id,
        row.subject_override,
      );
      const effectiveSubject = subjectOverride.subject ?? draftVariant.subject ?? "";
      let sent = false;
      let sendResult: Awaited<ReturnType<EmailProvider["send"]>> | null = null;
      try {
        // message_attempted is only ever recorded once we are actually
        // calling a REAL provider (see the NotConfiguredError branch below —
        // no real provider means no real attempt, so no event is written).
        sendResult = await emailProvider.send({
          to: row.lead_email,
          subject: effectiveSubject,
          body: draftVariant.body,
          from: draftVariant.sender_identity,
        });
        sent = true;
      } catch (err) {
        if (err instanceof NotConfiguredError) {
          // No real EmailProvider configured in this environment — this is
          // the honest "advancing the step is as far as sending goes"
          // behavior this engine has always had; not a failure.
          sent = false;
        } else {
          // A real provider IS configured but the send genuinely failed
          // (network/auth/rejected recipient/etc.) — do NOT advance, retry
          // next call. Persisted as a real 'failed' communication_events
          // row (742_create_communication_events.sql) — this is the actual
          // execution-tracking gap the Outreach engine's funnel/overview
          // routes previously had to report as "Not tracked".
          const message = err instanceof Error ? err.message : String(err);
          await recordCommunicationEvent(tenantDb, {
            tenantId,
            projectId,
            leadId: row.lead_id,
            sequenceEnrollmentId: row.enrollment_id,
            channel: "email",
            eventType: "failed",
            provider: emailProvider.name,
            detail: { error: message },
          });
          const breaker = await recordSendFailureAndMaybeTrip(tenantDb, tenantId, row.enrollment_id);
          result.skipped.push({
            enrollmentId: row.enrollment_id,
            reason: breaker.stopped
              ? `email_send_failed_circuit_breaker_tripped:${message}`
              : `email_send_failed:${message}`,
          });
          continue;
        }
      }

      if (sent && sendResult) {
        result.emailsSent += 1;
        await recordCommunicationEvent(tenantDb, {
          tenantId,
          projectId,
          leadId: row.lead_id,
          sequenceEnrollmentId: row.enrollment_id,
          channel: "email",
          eventType: "message_attempted",
          provider: sendResult.provider,
          providerMessageId: sendResult.messageId,
          // Real audit trail for Section 15's email-subject experiment
          // wiring — present only when a 'running' experiment actually
          // assigned this lead a variant for this send (see
          // resolveEmailSubjectOverride below); omitted entirely otherwise,
          // never a fabricated/empty experiment reference.
          detail: subjectOverride.experimentId
            ? { emailSubjectExperiment: { experimentId: subjectOverride.experimentId, variantKey: subjectOverride.variantKey } }
            : undefined,
        });
        // SMTP (the only real EmailProvider today) never raises for a
        // rejected recipient — it reports `accepted`/`rejected` arrays in
        // the same successful response (nodemailer's documented shape).
        // provider_accepted is only recorded when the recipient actually
        // appears in `accepted`; a recipient the server rejected was never
        // genuinely accepted for delivery, and is recorded as 'failed'
        // instead, never reported as if it was.
        const wasAccepted = sendResult.accepted.includes(row.lead_email);
        await recordCommunicationEvent(tenantDb, {
          tenantId,
          projectId,
          leadId: row.lead_id,
          sequenceEnrollmentId: row.enrollment_id,
          channel: "email",
          eventType: wasAccepted ? "provider_accepted" : "failed",
          provider: sendResult.provider,
          providerMessageId: sendResult.messageId,
          detail: wasAccepted ? undefined : { error: "recipient_rejected_by_provider", rejected: sendResult.rejected },
        });
      }
      await advanceEnrollmentStep(tenantDb, tenantId, row.enrollment_id, row.step_order);
      result.advanced += 1;
      continue;
    }

    if (WHATSAPP_STEP_TYPES.has(row.step_type)) {
      const templateName = row.task_instructions;
      if (!templateName) {
        result.skipped.push({ enrollmentId: row.enrollment_id, reason: "whatsapp_step_missing_template_name" });
        continue; // do NOT advance — no template configured to send, don't guess one
      }

      if (!row.lead_phone) {
        result.skipped.push({ enrollmentId: row.enrollment_id, reason: "lead_has_no_phone" });
        continue; // do NOT advance — nowhere to send this real message
      }

      // Same approval-gate rule as the email step type: only an approved
      // draft variant's (human-reviewed) body may be used as the template's
      // personalized parameter — never fabricated copy.
      const draftChannel = row.message_draft_variant_channel ?? "whatsapp";
      // Same enrollment-scoped preference as the email branch above.
      const variant = await tenantDb.query<WhatsAppVariantRow>(
        `SELECT mdv.id, mdv.body
         FROM message_draft_variants mdv
         JOIN message_drafts md ON md.id = mdv.message_draft_id AND md.tenant_id = mdv.tenant_id
         WHERE mdv.tenant_id = $1 AND md.lead_id = $2 AND mdv.channel = $3 AND md.status = 'approved'
         ORDER BY (md.sequence_enrollment_id = $4) DESC, mdv.created_at DESC
         LIMIT 1`,
        [tenantId, row.lead_id, draftChannel, row.enrollment_id],
      );
      if ((variant.rowCount ?? 0) === 0) {
        result.skipped.push({ enrollmentId: row.enrollment_id, reason: "no_matching_draft_variant" });
        continue; // do NOT advance — no approved content to act on, don't fabricate
      }

      const draftVariant = variant.rows[0];
      const provider = await resolveWhatsAppProvider();
      let sent = false;
      let sendResult: Awaited<ReturnType<WhatsAppProvider["sendTemplateMessage"]>> | null = null;
      try {
        // message_attempted/provider_accepted are only ever recorded once we
        // are actually calling a REAL provider (see the
        // ChannelNotConfiguredError branch below — no real provider means no
        // real attempt, so no event is written).
        sendResult = await provider.sendTemplateMessage({
          to: row.lead_phone,
          templateName,
          parameters: [draftVariant.body],
        });
        sent = true;
      } catch (err) {
        if (err instanceof ChannelNotConfiguredError) {
          // No real WhatsAppProvider configured in this environment — the
          // honest "advancing the step is as far as sending goes" behavior,
          // same convention as the email step type above.
          sent = false;
        } else {
          // A real provider IS configured but the send genuinely failed
          // (network/auth/invalid template/etc.) — do NOT advance, retry
          // next call. Persisted as a real 'failed' communication_events row
          // (742_create_communication_events.sql).
          const message = err instanceof Error ? err.message : String(err);
          await recordCommunicationEvent(tenantDb, {
            tenantId,
            projectId,
            leadId: row.lead_id,
            sequenceEnrollmentId: row.enrollment_id,
            channel: "whatsapp",
            eventType: "failed",
            provider: provider.name,
            detail: { error: message },
          });
          const breaker = await recordSendFailureAndMaybeTrip(tenantDb, tenantId, row.enrollment_id);
          result.skipped.push({
            enrollmentId: row.enrollment_id,
            reason: breaker.stopped
              ? `whatsapp_send_failed_circuit_breaker_tripped:${message}`
              : `whatsapp_send_failed:${message}`,
          });
          continue;
        }
      }

      if (sent && sendResult) {
        result.whatsappSent += 1;
        await recordCommunicationEvent(tenantDb, {
          tenantId,
          projectId,
          leadId: row.lead_id,
          sequenceEnrollmentId: row.enrollment_id,
          channel: "whatsapp",
          eventType: "message_attempted",
          provider: sendResult.provider,
          providerMessageId: sendResult.messageId,
        });
        // WhatsApp Cloud API's 2xx response IS the provider's own acceptance
        // (a real messageId it will later report delivery status against via
        // the webhook — see routes/whatsappWebhooks.ts) — unlike SMTP there
        // is no separate per-recipient accepted/rejected split at send time.
        await recordCommunicationEvent(tenantDb, {
          tenantId,
          projectId,
          leadId: row.lead_id,
          sequenceEnrollmentId: row.enrollment_id,
          channel: "whatsapp",
          eventType: "provider_accepted",
          provider: sendResult.provider,
          providerMessageId: sendResult.messageId,
        });
      }
      await advanceEnrollmentStep(tenantDb, tenantId, row.enrollment_id, row.step_order);
      result.advanced += 1;
      continue;
    }

    // final_note (or any other non-task, non-email, non-whatsapp step type):
    // no external dependency, advance directly once due.
    await advanceEnrollmentStep(tenantDb, tenantId, row.enrollment_id, row.step_order);
    result.advanced += 1;
  }

  // Stage 6 campaign lifecycle: any campaign-linked sequence this tick just
  // touched (new completion, new bounce/reply-stop, a fresh send) may have
  // changed that campaign's own real execution evidence — re-derive its
  // status from that evidence now rather than leaving it stale until some
  // unrelated future call happens to sync it. Cheap (one query, bounded to
  // this project) and never throws past this function (see
  // campaignExecutionStatus.ts's own per-campaign try/catch).
  await syncCampaignExecutionStatusForProject(tenantDb, tenantId, projectId);

  return result;
}

async function advanceEnrollmentStep(
  tenantDb: PoolClient,
  tenantId: string,
  enrollmentId: string,
  currentStepOrder: number,
): Promise<void> {
  await tenantDb.query(
    `UPDATE sequence_enrollments
     SET current_step_order = $3, consecutive_failure_count = 0, next_retry_at = NULL
     WHERE id = $1 AND tenant_id = $2 AND current_step_order = $4 AND status = 'active'`,
    [enrollmentId, tenantId, currentStepOrder + 1, currentStepOrder],
  );
}
